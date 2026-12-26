import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { adminTestToken } from "../integration/helpers/admin-session";
import { fixtureDatabase, openPaymentDatabase } from "./postgres";

const mocks = vi.hoisted(() => ({
  getUser: vi.fn(), from: vi.fn(), rpc: vi.fn(), fulfill: vi.fn(), fetchInvoice: vi.fn(), notify: vi.fn(),
}));
vi.mock("../../src/lib/supabase", () => ({
  supabaseAdmin: { from: mocks.from, rpc: mocks.rpc },
  supabaseAuth: { auth: { getUser: mocks.getUser } },
}));
vi.mock("../../src/lib/paymentFulfillment", () => ({ fulfillVerifiedPayment: mocks.fulfill }));
vi.mock("../../src/lib/slickpay", () => ({ fetchSlickPayInvoice: mocks.fetchInvoice }));
vi.mock("../../src/lib/notifyAdmin", () => ({ notifyAdmin: mocks.notify }));
import app from "../../src/app";
import { observeSlickPayPayment } from "../../src/lib/slickpayObservation";

const admin = "52059994-9e29-4cb1-a2f3-82b556180ac7";
const endpoint = "/api/admin/confirm-baridimob";
const session = { Authorization: `Bearer ${adminTestToken(admin)}` };
const body = { order_id: "ORD-TEST-ONE", reference: "ABC-12/34", verified: true, amount: 600 };
const confirm = (changes = {}) => request(app).post(endpoint).set(session).send({ ...body, ...changes });
let db: Awaited<ReturnType<typeof openPaymentDatabase>>;

describe("Virement BaridiMob en administration", () => {
  beforeAll(async () => {
    db = await openPaymentDatabase(process.env.PGLITE_ENTRY!);
    const fixture = fixtureDatabase(db);
    mocks.from.mockImplementation(fixture.from);
    mocks.rpc.mockImplementation(fixture.rpc);
  }, 60000);
  afterAll(async () => { await db?.close(); });
  beforeEach(async () => {
    mocks.getUser.mockResolvedValue({ data: { user: { id: admin, email: "admin@example.invalid", app_metadata: { role: "admin" } } } });
    mocks.fulfill.mockResolvedValue({ payment_status: "paid", order_status: "pending", waiting_for_stock: true });
    await db.exec(`truncate public.audit_logs;
      delete from public.inventory;
      delete from public.orders;
      insert into public.orders(order_id, assigned_email, amount, status, payment_status, items)
      values ('ORD-TEST-ONE','test@example.invalid',600,'pending','unpaid','[{"name":"Netflix"}]'),
             ('ORD-TEST-TWO','test@example.invalid',600,'pending','unpaid','[{"name":"Spotify"}]');`);
  });

  it("exige un administrateur MFA et réserve la fonction au rôle serveur", async () => {
    await request(app).post(endpoint).send(body).expect(401);
    await request(app).post(endpoint).set("Authorization", `Bearer ${adminTestToken(admin, "aal1")}`).send(body).expect(403);
    mocks.getUser.mockResolvedValueOnce({ data: { user: { id: admin, email: "client@example.invalid" } } });
    await confirm().expect(404);
    expect(mocks.rpc).not.toHaveBeenCalled();
    const permissions = await db.query(`select rolname, has_function_privilege(rolname,
      'public.confirm_baridimob_payment(text,numeric,text,uuid,text)', 'execute') as allowed
      from pg_roles where rolname in ('anon','authenticated','service_role') order by rolname`);
    expect(permissions.rows.map((r: any) => r.allowed)).toEqual([false, false, true]);
    const grants = await db.query(`select proname from pg_proc where proname in
      ('confirm_dated_baridimob_payment','admin_dashboard_between','get_admin_dashboard_metrics')
      and (has_function_privilege('anon',oid,'execute') or has_function_privilege('authenticated',oid,'execute'))`);
    expect(grants.rows).toEqual([]);
  });

  it("refuse les dates impossibles ou futures sans encaisser le virement", async () => {
    for (const received_on of [null, 42, "", "2026-02-29", "2026-1-12", "9999-12-31", "2025-10-01T00:00:00Z"]) {
      await confirm({ received_on }).expect(400);
    }
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect((await db.query("select count(*)::int as paid from orders where payment_status='paid'")).rows).toEqual([{paid:0}]);
  });

  it("synchronise encaissement, journal, export et revenus sans antidater la confirmation", async () => {
    const received_on = "2025-01-31";
    await db.exec("update orders set created_at='2025-02-05 09:00:00'; set role service_role");
    try {
      await confirm({ received_on }).expect(200);
      await confirm({ order_id: "ORD-TEST-TWO", received_on: "2025-02-01" }).expect(409);
      const range = await request(app).get("/api/admin/dashboard?start_date=2025-01-31&end_date=2025-02-01")
        .set(session).expect(200);
      expect(range.body.summary).toMatchObject({ revenue_total: 600, revenue_period: 600, paid_orders_period: 1 });
      expect(range.body.revenue_by_day).toEqual([
        {date: received_on, revenue: 600, sales: 1}, {date:"2025-02-01",revenue:0,sales:0},
      ]);
      const other = await request(app).get("/api/admin/dashboard?start_date=2025-02-05&end_date=2025-02-05")
        .set(session).expect(200);
      expect(other.body.summary.revenue_period).toBe(0);
      const csv = await request(app).get("/api/admin/orders-export.csv").set(session).expect(200);
      expect(csv.text).toContain("Date de réception BaridiMob");
      expect(csv.text).toContain(received_on);
    } finally { await db.exec("reset role"); }
    expect((await db.query(`select baridimob_received_on::text as day, payment_confirmed_at > '2025-02-05' as later,
      activated_at, expires_at from orders where payment_status='paid'`)).rows)
      .toEqual([{day:received_on,later:true,activated_at:null,expires_at:null}]);
    expect((await db.query("select details->>'received_on' as day from audit_logs where action='admin_baridimob_payment'")).rows)
      .toEqual([{day:received_on}]);
    await db.exec("update orders set payment_status='paid', created_at='2025-02-01 23:30:00' where order_id='ORD-TEST-TWO'");
    const next = await request(app).get("/api/admin/dashboard?start_date=2025-02-02&end_date=2025-02-02")
      .set(session).expect(200);
    expect(next.body.summary).toMatchObject({revenue_total:1200,revenue_period:600,paid_orders_period:1});
  });

  it("vérifie le montant, la référence, la confirmation et le statut", async () => {
    await confirm({ verified: false }).expect(400);
    await confirm({ reference: " --- " }).expect(400);
    await confirm({ amount: 601 }).expect(409);
    await db.exec("update orders set status='cancelled'");
    await confirm().expect(409);
    await db.exec("update orders set status='pending', payment_provider_status='paid'");
    await confirm().expect(409);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("comptabilise une seule fois, masque la référence et conserve le paiement si le stock manque", async () => {
    const response = await confirm().expect(200);
    expect(response.body).toMatchObject({ payment_status: "paid", waiting_for_stock: true });
    expect(mocks.fulfill).toHaveBeenCalledWith(expect.objectContaining({ order_id: body.order_id, payment_status: "paid" }),
      "baridimob", { paymentTransitioned: true });
    await confirm().expect(409);
    await confirm({ order_id: "ORD-TEST-TWO", reference: "abc1234" }).expect(409);
    const events = await db.query("select * from audit_logs");
    expect(events.rows).toEqual([{ action: "admin_baridimob_payment", target_id: body.order_id,
      actor_user_id: admin, target_type: "order", details: { amount: 600, currency: "DZD", received_on: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) } }]);
    const list = await request(app).get("/api/admin/all-orders").set(session).expect(200);
    expect(list.body.orders).toEqual(expect.arrayContaining([
      expect.objectContaining({ order_id: body.order_id, payment_confirmation_source: "baridimob", can_confirm_baridimob: false }),
      expect.objectContaining({ order_id: "ORD-TEST-TWO", payment_status: "unpaid", can_confirm_baridimob: true }),
    ]));
    expect(JSON.stringify(list.body)).not.toMatch(/ABC-12|reference_hash|slickpay_invoice_id/);
    expect(mocks.fulfill).toHaveBeenCalledTimes(1);
  });

  it("refuse une facture en création, payée, ambiguë ou inaccessible", async () => {
    await db.exec("update orders set slickpay_invoice_id='pending:123' where order_id='ORD-TEST-ONE'");
    await confirm().expect(409);
    expect(mocks.fetchInvoice).not.toHaveBeenCalled();
    await db.exec("update orders set slickpay_invoice_id='INV-1' where order_id='ORD-TEST-ONE'");
    mocks.fetchInvoice.mockResolvedValueOnce({ state: "paid" }).mockResolvedValueOnce({ state: "pending" })
      .mockRejectedValueOnce(new Error("timeout"));
    for (let i = 0; i < 3; i++) await confirm().expect(409);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("revérifie sous verrou après la lecture SlickPay", async () => {
    await db.exec("update orders set slickpay_invoice_id='INV-1' where order_id='ORD-TEST-ONE'");
    mocks.fetchInvoice.mockImplementationOnce(async () => {
      await db.exec("update orders set amount=700 where order_id='ORD-TEST-ONE'");
      return { state: "unpaid" };
    });
    await confirm().expect(409);
    expect(mocks.fulfill).not.toHaveBeenCalled();
    expect((await db.query("select * from audit_logs")).rows).toEqual([]);
  });

  it("signale un règlement carte tardif sans relivrer ni écraser la source", async () => {
    await db.exec("update orders set slickpay_invoice_id='INV-1' where order_id='ORD-TEST-ONE'");
    mocks.fetchInvoice.mockResolvedValueOnce({ state: "unpaid" }).mockResolvedValueOnce({ state: "paid" });
    await confirm().expect(200);
    await request(app).post("/api/webhook").send({ invoice_id: "INV-1" }).expect(200);
    expect(mocks.notify).toHaveBeenCalledWith(expect.stringContaining("double paiement"), expect.objectContaining({ orderId: body.order_id }));
    expect(mocks.fulfill).toHaveBeenCalledTimes(1);
    const observed = await observeSlickPayPayment(body.order_id, "INV-1", { state: "paid", amount: 600, payload: {} });
    expect(observed.duplicateTransfer).toBe(true);
    expect((await db.query("select payment_confirmation_source from orders where order_id='ORD-TEST-ONE'")).rows[0].payment_confirmation_source).toBe("baridimob");
  });

  it("annule le paiement si le journal ne peut pas être écrit", async () => {
    await db.exec("alter table audit_logs add constraint block_audit_for_test check (false)");
    try {
      await confirm().expect(503);
      expect((await db.query("select payment_status from orders where order_id='ORD-TEST-ONE'")).rows[0].payment_status).toBe("unpaid");
      expect(mocks.fulfill).not.toHaveBeenCalled();
    } finally {
      await db.exec("alter table audit_logs drop constraint block_audit_for_test");
    }
  });

  it("ne livre qu’une fois en cas de double validation simultanée", async () => {
    const responses = await Promise.all([confirm(), confirm()]);
    expect(responses.map(r => r.status).sort()).toEqual([200, 409]);
    expect(mocks.fulfill).toHaveBeenCalledTimes(1);
    expect((await db.query("select * from audit_logs")).rows).toHaveLength(1);
  });

  it("utilise le circuit de livraison réel sur une commande fictive", async () => {
    const { fulfillVerifiedPayment } = await vi.importActual<typeof import("../../src/lib/paymentFulfillment")>("../../src/lib/paymentFulfillment");
    mocks.fulfill.mockImplementationOnce(fulfillVerifiedPayment);
    await db.exec("insert into inventory(service, is_used, profile_name) values ('Netflix', false, 'Test')");
    const result = await confirm().expect(200);
    expect(result.body).toMatchObject({ payment_status: "paid", order_status: "active" });
    expect((await db.query("select assigned_order_id from inventory where is_used")).rows).toEqual([{ assigned_order_id: body.order_id }]);
  });

  it("distingue un incident de livraison d’un échec de confirmation", async () => {
    mocks.fulfill.mockRejectedValueOnce(new Error("assignment"));
    expect((await confirm().expect(202)).body).toMatchObject({ payment_status: "paid", fulfillment_review: true });
    await confirm().expect(409);
  });
});
