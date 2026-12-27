import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { adminTestToken } from "../integration/helpers/admin-session";
import { fixtureDatabase, openPaymentDatabase } from "./postgres";

const mock = vi.hoisted(() => ({ getUser: vi.fn(), from: vi.fn(), rpc: vi.fn() }));
vi.mock("../../src/lib/supabase", () => ({
  supabaseAdmin: { from: mock.from, rpc: mock.rpc }, supabaseAuth: { auth: { getUser: mock.getUser } },
}));
vi.mock("../../src/lib/notifyAdmin", () => ({ notifyAdmin: vi.fn() }));
import app from "../../src/app";

const admin = "50000000-0000-4000-a000-000000000099";
const owner = "50000000-0000-4000-a000-000000000001";
const email = "client@example.invalid";
const phone = "+213555123456";
const auth = { Authorization: `Bearer ${adminTestToken(admin)}` };
const search = (number = phone, params = "") => request(app).post("/api/admin/orders-by-phone" + params)
  .set(auth).send({ phone: number });
const body = { phone: "05 55 12 34 56", email, offer: "Netflix Premium 1 mois", expected_amount: 600, confirmed: true };
const create = (params = {}) => request(app).post("/api/admin/phone-order").set(auth).send({ ...body, ...params });
let db: Awaited<ReturnType<typeof openPaymentDatabase>>;

describe("Commandes par téléphone", () => {
  beforeAll(async () => {
    db = await openPaymentDatabase(process.env.PGLITE_ENTRY!);
    await db.exec(`create trigger orders_queue_purchase_confirmation_email before insert or update of payment_status
      on public.orders for each row execute function public.queue_purchase_confirmation_email()`);
    await db.exec("grant update(assigned_user_id) on public.inventory to service_role");
    const fixture = fixtureDatabase(db);
    mock.from.mockImplementation(fixture.from);
    mock.rpc.mockImplementation(fixture.rpc);
  }, 60000);
  afterAll(async () => { await db?.close(); });
  beforeEach(async () => {
    mock.getUser.mockResolvedValue({ data: { user: { id: admin, email: "admin@example.invalid", app_metadata: { role: "admin" } } } });
    await db.exec("truncate audit_logs; delete from inventory; delete from orders; delete from auth.users;");
    await db.query("insert into auth.users(id,email,email_confirmed_at,raw_user_meta_data) values($1,$2,now(),$3)",
      [owner, email, JSON.stringify({ phone })]);
  });

  it("protège recherche et création par MFA et valide les numéros complets", async () => {
    for (const path of ["orders-by-phone", "phone-order", "orders-by-customer", "customer-suggestions", "link-guest-orders"]) {
      await request(app).post("/api/admin/" + path).send(body).expect(401);
      await request(app).post("/api/admin/" + path).set("Authorization", `Bearer ${adminTestToken(admin, "aal1")}`).send(body).expect(403);
    }
    await search("05551234567").expect(400);
    await create({ phone: "xx0555123456" }).expect(400);
    await create({ expected_amount: 50 }).expect(409);
    await create({ confirmed: false }).expect(400);
    expect(mock.rpc).not.toHaveBeenCalled();
  });

  it("propose le compte unique, crée une seule commande non payée puis la retrouve", async () => {
    const empty = await search("00213 555 123 456").expect(200);
    expect(empty.body.creation).toMatchObject({ phone, email, offers: { [body.offer]: 600 } });
    const responses = await Promise.all([create({ payment_status: "paid", customer_user_id: admin, amount: 5 }), create()]);
    expect(responses.map(r => r.status).sort()).toEqual([201,409]);
    const created = responses.find(r => r.status === 201)!.body;
    expect(created).toMatchObject({ payment_status: "unpaid", status: "pending", amount: 600 });
    const rows = await db.query("select customer_user_id,customer_whatsapp,payment_status,amount::int,order_id from orders");
    expect(rows.rows).toEqual([{ customer_user_id: owner, customer_whatsapp: phone, payment_status: "unpaid", amount: 600, order_id: created.order_id }]);
    for (const value of ["0555123456", "555123456", "+213 5 55 12 34 56", "00213555123456"]) {
      const found = await search(value).expect(200);
      expect(found.body.creation).toMatchObject({ phone, email, offers: { [body.offer]: 600 } });
      expect(found.body.orders).toMatchObject([{ order_id: created.order_id, can_confirm_baridimob: true }]);
    }
    expect((await db.query("select actor_user_id,action from audit_logs")).rows)
      .toEqual([{ actor_user_id: admin, action: "admin_phone_order_create" }]);
  });

  it("livre une seule fois et uniquement après confirmation du virement", async () => {
    await db.exec("insert into inventory(service, is_used, profile_name) values ('Netflix', false, 'Test 1'), ('Netflix', false, 'Test 2')");
    const { body: order } = await create().expect(201);
    const assignments = async () => (await db.query("select assigned_order_id from inventory where is_used")).rows;
    expect(await assignments()).toEqual([]);
    const confirm = () => request(app).post("/api/admin/confirm-baridimob").set(auth)
      .send({ order_id: order.order_id, reference: "TEST-123456", verified: true, amount: order.amount });
    await confirm().expect(200);
    await confirm().expect(409);
    expect(await assignments()).toEqual([{ assigned_order_id: order.order_id }]);
    expect((await db.query("select purchase_email_requested_at is not null as queued from orders")).rows).toEqual([{ queued: true }]);
    expect((await search().expect(200)).body.orders).toMatchObject([{
      order_id: order.order_id, payment_status: "paid", status: "active",
      payment_confirmation_source: "baridimob", can_confirm_baridimob: false,
    }]);
  });

  it("crée sans e-mail, même si le numéro est partagé, sans rattacher de compte ni envoyer de mail", async () => {
    const guest = { guest: true, email: undefined };
    await create({ email: "" }).expect(400);
    await create({ ...guest, customer_user_id: owner }).expect(400);
    await create({ guest: true }).expect(400);
    await create({ ...guest, email: 12 }).expect(400);
    await db.exec("insert into inventory(service, is_used, profile_name) values ('Netflix', false, 'Test')");
    await db.exec("set role service_role");
    let order_id: string;
    try {
      order_id = (await create(guest).expect(201)).body.order_id;
      await create({ ...guest, email: " " }).expect(409);
      const account = await request(app).post("/api/admin/orders-by-customer").set(auth).send({ customer_user_id: owner }).expect(200);
      expect(account.body.total).toBe(0);
      expect((await search().expect(200)).body.orders).toMatchObject([{
        order_id, admin_phone_guest: true, customer_whatsapp: phone, assigned_email: null, payment_status: "unpaid",
      }]);
    } finally { await db.exec("reset role"); }
    await request(app).post("/api/admin/confirm-baridimob").set(auth)
      .send({ order_id, reference: "GUEST-123456", verified: true, amount: 600 }).expect(200);
    expect((await db.query("select status,customer_user_id,assigned_email,purchase_email_requested_at from orders")).rows)
      .toEqual([{ status: "active", customer_user_id: null, assigned_email: null, purchase_email_requested_at: null }]);
    expect((await db.query("select assigned_order_id from inventory where is_used")).rows).toEqual([{ assigned_order_id: order_id }]);
  });

  it("demande confirmation pour l’activation manuelle sans compte après paiement", async () => {
    const { order_id } = (await create({ guest: true, email: "", offer: "Spotify Family 1 mois", expected_amount: 800 }).expect(201)).body;
    const activate = (confirmed: boolean) => request(app).post("/api/admin/update-order-status").set(auth)
      .send({ order_id, status: "active", guest_activation_confirmed: confirmed });
    await activate(true).expect(409);
    await request(app).post("/api/admin/confirm-baridimob").set(auth)
      .send({ order_id, reference: "GUEST-123457", verified: true, amount: 800 }).expect(200);
    await activate(false).expect(409);
    await activate(true).expect(200);
  });

  const guest = { guest: true, email: "" };
  const matches = () => request(app).get("/api/admin/all-orders?matches=1&limit=1").set(auth);
  const link = (match: unknown) => request(app).post("/api/admin/link-guest-orders").set(auth).send({ match, confirmed: true });

  it("retrouve les commandes antérieures, sans accès avant le clic admin ni modification du paiement", async () => {
    await db.exec("delete from auth.users; insert into inventory(service,is_used,profile_name) values('Netflix',false,'Test')");
    const first = (await create(guest).expect(201)).body.order_id;
    await request(app).post("/api/admin/confirm-baridimob").set(auth)
      .send({ order_id: first, reference: "LINK-123456", verified: true, amount: 600 }).expect(200);
    const second = (await create(guest).expect(201)).body.order_id;
    expect((await matches().expect(200)).body.guest_matches).toEqual([]);
    await db.query("insert into auth.users(id,email,email_confirmed_at,raw_user_meta_data) values($1,$2,now(),$3)",
      [owner,email,JSON.stringify({phone:"00213 555 123 456"})]);
    await db.exec(`insert into orders(order_id,customer_whatsapp,admin_phone_guest,status,payment_status,amount,items)
      values('ORD-CANCELLED','+213555123456',true,'cancelled','paid',600,'[]'),
            ('ORD-LATER','+213555123456',true,'pending','unpaid',600,'[]');
      update orders set created_at=created_at+interval '1 day' where order_id='ORD-LATER'`);
    const myOrders = async () => {
      mock.getUser.mockResolvedValueOnce({ data: { user: { id: owner, email } } });
      return (await request(app).get("/api/my-orders").set(auth).expect(200)).body.orders;
    };
    expect(await myOrders()).toEqual([]);
    const match = { phone, email, customer_user_id: owner, order_ids: [first,second].sort() };
    await db.exec("set role service_role");
    try {
      expect((await matches().expect(200)).body.guest_matches).toEqual([match]);
      const byAccount = await request(app).post("/api/admin/orders-by-customer?matches=1").set(auth).send({ customer_user_id: owner }).expect(200);
      expect(byAccount.body.guest_matches).toEqual([match]);
      expect((await search("0555123456","?matches=1").expect(200)).body.guest_matches).toEqual([match]);
      expect((await search("0655123456","?matches=1").expect(200)).body.guest_matches).toEqual([]);
      await link({ ...match, order_ids: [first] }).expect(409);
      await link({ ...match, customer_user_id: admin }).expect(409);
      await link({ ...match, email: "other@example.invalid" }).expect(409);
      const responses = await Promise.all([link(match),link(match)]);
      expect(responses.map(r=>r.status).sort()).toEqual([200,409]);
      expect(responses.find(r=>r.status===200)?.body.linked).toBe(2);
      expect((await matches().expect(200)).body.guest_matches).toEqual([]);
    } finally { await db.exec("reset role"); }
    expect(await myOrders()).toMatchObject([{ order_id: first, status: "active", payment_status: "paid", accounts: [{profile_name:"Test"}] }]);
    expect((await db.query("select assigned_user_id,assigned_order_id from inventory")).rows)
      .toEqual([{assigned_user_id:email,assigned_order_id:first}]);
    expect((await db.query("select order_id from orders where admin_phone_guest order by order_id")).rows)
      .toEqual([{order_id:"ORD-CANCELLED"},{order_id:"ORD-LATER"}]);
    expect((await db.query("select payment_status,assigned_email,purchase_email_requested_at from orders where order_id=$1",[second])).rows)
      .toEqual([{payment_status:"unpaid",assigned_email:email,purchase_email_requested_at:null}]);
    expect((await db.query("select actor_user_id from audit_logs where action='admin_guest_order_link'")).rows)
      .toEqual([{actor_user_id:admin},{actor_user_id:admin}]);
  });

  it("bloque les numéros partagés, les comptes supprimés et les correspondances périmées", async () => {
    await create(guest).expect(201);
    await db.exec("update auth.users set created_at=now()");
    const [match] = (await matches().expect(200)).body.guest_matches;
    expect(match.email).toBe(email);
    await db.query("insert into auth.users(id,email,email_confirmed_at,raw_user_meta_data) values($1,'other@example.invalid',now(),$2)",
      [admin, JSON.stringify({phone:"05 55 12 34 56"})]);
    expect((await matches().expect(200)).body.guest_matches).toEqual([{phone,ambiguous:true}]);
    await link(match).expect(409);
    await db.query("delete from auth.users where id=$1",[admin]);
    await db.exec("update auth.users set email_confirmed_at=null");
    await link(match).expect(409);
    await db.exec("update auth.users set email_confirmed_at=now(),deleted_at=now()");
    await link(match).expect(409);
    await db.exec("update auth.users set deleted_at=null,raw_user_meta_data='{}'");
    await link(match).expect(409);
    expect((await db.query("select customer_user_id from orders")).rows).toEqual([{customer_user_id:null}]);
  });

  it("refuse toute liaison sans e-mail confirmé et ne choisit pas un compte arbitrairement", async () => {
    await db.query("insert into auth.users(id,email,email_confirmed_at,raw_user_meta_data) values($1,'other@example.invalid',now(),$2)",
      [admin, JSON.stringify({ phone: "0555123456" })]);
    expect((await search().expect(200)).body.creation.email).toBe("");
    await create({ email: "unknown@example.invalid" }).expect(409);
    await db.exec("update auth.users set deleted_at=now()");
    await create().expect(409);
    await db.exec("update auth.users set deleted_at=null, email_confirmed_at=null");
    await create().expect(409);
    expect((await db.query("select * from orders")).rows).toEqual([]);
  });

  it("filtre avant pagination, privilégie le numéro de commande et retrouve le compte en cas de numéro absent", async () => {
    await db.query(`insert into orders(order_id,assigned_email,status,payment_status,items,amount,customer_whatsapp)
      select 'ORD-' || g,$1,'active','paid','[{"name":"Netflix"}]',600,
      case when g=1 then null when g=2 then '05 55 12 34 56' else '+213655123456' end from generate_series(1,30) g`, [email]);
    const page = await search(phone,"?limit=1&page=2&service=Netflix").expect(200);
    expect(page.body.total).toBe(2);
    expect(page.body.orders).toHaveLength(1);
    expect((await search(phone,"?status=pending").expect(200)).body.total).toBe(0);
    expect((await search(phone,"?service=Spotify").expect(200)).body.total).toBe(0);
  });

  it("limite les fonctions au serveur et fonctionne sous le rôle de l’API", async () => {
    const grants = await db.query(`select proname from pg_proc
      where proname in ('guest_order_matches','admin_guest_order_matches','admin_link_guest_orders','admin_phone_account_hint','admin_order_phone','create_admin_phone_order','create_admin_guest_phone_order',
        'phone_order_owner','phone_account_hint','order_contact_phone','dz_mobile','admin_customer_suggestions','create_admin_selected_order')
      and (has_function_privilege('anon',oid,'execute')
        or has_function_privilege('authenticated',oid,'execute'))`);
    expect(grants.rows).toEqual([]);
    await db.exec("set role service_role");
    try {
      expect((await search().expect(200)).body.creation.email).toBe(email);
      await create().expect(201);
      expect((await search().expect(200)).body.total).toBe(1);
    } finally {
      await db.exec("reset role");
    }
  });

  const suggest = async (prefix: string) => {
    const response = await request(app).post("/api/admin/customer-suggestions").set(auth).send({ prefix }).expect(200);
    expect(response.headers["cache-control"]).toContain("no-store");
    return response.body.customers;
  };

  it("suggère les comptes confirmés par préfixe sans exposer les autres métadonnées", async () => {
    await db.query("update auth.users set raw_user_meta_data=$1", [JSON.stringify({ full_name: "Client Test", phone, extra: "private" })]);
    await db.exec("set role service_role");
    try {
      for (const prefix of ["+213555", "0555", "00213 555", "CLI", "client@exam"]) {
        expect(await suggest(prefix)).toEqual([{ id: owner, email, phone, name: "Client Test" }]);
      }
      for (const prefix of ["cl", "055", "+21355", "%_%", "ient", "0776"]) expect(await suggest(prefix)).toEqual([]);
      await create({ customer_user_id: owner }).expect(201);
    } finally { await db.exec("reset role"); }
    await db.exec("update auth.users set raw_user_meta_data='{}'");
    expect(await suggest("+213555")).toMatchObject([{ phone, email }]);
    await db.exec("update auth.users set deleted_at=now()");
    expect(await suggest("cli")).toEqual([]);
    await db.exec("update auth.users set deleted_at=null,email_confirmed_at=null");
    expect(await suggest("cli")).toEqual([]);
  });

  it("isole les commandes du compte choisi et refuse un destinataire différent", async () => {
    await db.query("insert into auth.users(id,email,email_confirmed_at,raw_user_meta_data) values($1,'client2@example.invalid',now(),$2)",
      [admin, JSON.stringify({ phone })]);
    expect(await suggest("0555")).toHaveLength(2);
    const byAccount = (id: string) => request(app).post("/api/admin/orders-by-customer").set(auth).send({ customer_user_id: id });
    await byAccount("").expect(400);
    await create({ customer_user_id: admin }).expect(409);
    expect((await byAccount(owner).expect(200)).body.creation.customer_user_id).toBe(owner);
    await create({ customer_user_id: owner }).expect(201);
    expect((await byAccount(admin).expect(200)).body.total).toBe(0);
    const history = (await byAccount(owner).expect(200)).body;
    expect(history.orders).toMatchObject([{ assigned_email: email }]);
    expect(history.creation).toMatchObject({ customer_user_id: owner, offers: { [body.offer]: 600 } });
    await create({ customer_user_id: owner }).expect(409);
    await db.exec("update orders set status='completed', payment_status='paid'");
    const shared = (await search().expect(200)).body;
    expect(shared.total).toBe(1);
    expect(shared.creation).toMatchObject({ phone, email: "", multiple_accounts: true });
    await create({ customer_user_id: owner }).expect(201);
    expect((await byAccount(owner).expect(200)).body.total).toBe(2);
    expect((await byAccount(admin).expect(200)).body.total).toBe(0);
    await db.exec("insert into auth.users(id,email,email_confirmed_at) select gen_random_uuid(),'client'||g||'@example.invalid',now() from generate_series(3,10) g");
    expect(await suggest("cli")).toHaveLength(6);
  });

  it("conserve les règles Snapchat et permet l’activation Spotify depuis le compte client", async () => {
    const snap = { offer: "Snapchat+ 3 mois", expected_amount: 2000 };
    await create(snap).expect(400);
    await create({ ...snap, snapchat_friend_added: true, snapchat_username: "test.abc" }).expect(201);
    await create({ offer: "Spotify Family 1 mois", expected_amount: 800 }).expect(201);
    expect((await search().expect(200)).body.total).toBe(2);
  });
});
