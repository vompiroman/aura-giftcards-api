import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureDatabase, openPaymentDatabase } from "./postgres";

const boundary = vi.hoisted(() => ({ getUser: vi.fn(), from: vi.fn(), rpc: vi.fn(), audit: vi.fn() }));

vi.mock("../../src/lib/supabase", () => ({
  supabase: boundary,
  supabaseAdmin: boundary,
  supabaseAuth: { auth: { getUser: boundary.getUser } },
}));
vi.mock("../../src/lib/notifyAdmin", () => ({ notifyAdmin: vi.fn(async () => true) }));
vi.mock("../../src/lib/auditLog", () => ({ appendAuditLog: boundary.audit }));

import app from "../../src/app";

const token = (sub: string, aal: string) => `x.${Buffer.from(JSON.stringify({ sub, aal })).toString("base64url")}.y`;
const admin = { id: randomUUID(), email: "admin@example.invalid", app_metadata: { role: "admin" } };
const customer = { id: randomUUID(), email: "customer@example.invalid" };
const nextCustomer = { id: randomUUID(), email: "next@example.invalid" };
const adminSession = { Authorization: `Bearer ${token(admin.id, "aal2")}` };
const adminWithoutMfa = { Authorization: `Bearer ${token(admin.id, "aal1")}` };
const customerSession = { Authorization: "Bearer fixture-customer" };
const netflix = (quantity = 1) => [{ name: "Netflix Premium 1 mois", quantity }];
let db: Awaited<ReturnType<typeof openPaymentDatabase>>;

async function asOwner<T>(run: () => Promise<T>): Promise<T> {
  await db.exec("reset role");
  try { return await run(); } finally { await db.exec("set role service_role"); }
}

function order(orderId: string, options: {
  status?: string; payment?: string; items?: unknown; owner?: { id: string; email: string };
  renewal?: string | null; invoice?: string | null;
} = {}) {
  const owner = options.owner ?? customer;
  return db.query(
    `insert into public.orders(order_id,assigned_email,customer_user_id,amount,status,payment_status,items,renewal_order_id,slickpay_invoice_id,expires_at)
     values ($1,$2,$3,600,$4,$5,$6,$7,$8,(now()+interval '20 days') at time zone 'UTC')`,
    [orderId, owner.email, owner.id, options.status ?? "active", options.payment ?? "paid",
      JSON.stringify(options.items ?? netflix()), options.renewal ?? null, options.invoice === undefined ? `inv-${orderId}` : options.invoice],
  );
}

async function profile(name: string, assignedOrder: string | null, account = "aurastream01@example.invalid") {
  const { rows } = await db.query(
    "insert into public.inventory(service,account_email,profile_name,profile_pin,is_used,assigned_order_id,assigned_at) values ('Netflix',$1,$2,null,$3,$4,case when $4::text is null then null else now() end) returning id",
    [account, name, assignedOrder !== null, assignedOrder],
  );
  return rows[0].id as string;
}

const cancel = (orderId: string, session = adminSession) =>
  request(app).post("/api/admin/update-order-status").set(session).send({ order_id: orderId, status: "cancelled" });
const restock = (inventoryId: string, body: Record<string, unknown> = { confirm_cleaned: true }, session = adminSession) =>
  request(app).post(`/api/admin/inventory/${inventoryId}/restock`).set(session).send(body);
const item = async (id: string) => (await db.query(
  "select is_used, assigned_order_id, cleanup_order_id, cleanup_requested_at, restocked_at, restocked_by from public.inventory where id=$1", [id],
)).rows[0] as Record<string, any>;
const orderRow = async (id: string) => (await db.query(
  "select status, payment_status, slickpay_invoice_id from public.orders where order_id=$1", [id],
)).rows[0];
const available = async () => (await request(app).get("/api/catalog/netflix-availability").expect(200)).body.available;

describe("Profils Netflix à nettoyer après annulation", () => {
  beforeAll(async () => {
    db = await openPaymentDatabase(process.env.PGLITE_ENTRY!);
    boundary.from.mockImplementation(fixtureDatabase(db).from);
    boundary.rpc.mockImplementation(fixtureDatabase(db).rpc);
    await db.exec(`
      alter table public.inventory add column account_password text, add column imap_host text,
        add column imap_port integer, add column imap_user text, add column imap_password text;
      grant usage on schema public to service_role;
      grant select, insert, update, delete on public.inventory to service_role;
      set role service_role`);
  }, 25_000);

  afterAll(async () => { await db?.close(); });

  beforeEach(async () => {
    vi.stubEnv("PARTNER_PROGRAM_ENABLED", "true");
    vi.stubEnv("CLIENT_CREDENTIALS_KEY", "dedicated-client-credentials-key-32-chars");
    boundary.audit.mockReset();
    boundary.getUser.mockImplementation(async (value: string) => {
      if (value === "fixture-customer") return { data: { user: customer }, error: null };
      if (value.startsWith("x.")) return { data: { user: admin }, error: null };
      return { data: { user: null }, error: { status: 401 } };
    });
    // No external call is expected: SlickPay must never be asked to cancel or refund.
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("Unexpected network request"); }));
    await asOwner(() => db.exec("delete from public.inventory; delete from public.orders;"));
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it("annule, met le profil à nettoyer, le retire de la vente puis le remet en stock pour une nouvelle commande", async () => {
    await order("ORD-cancel-0001");
    const id = await profile("Aura01", "ORD-cancel-0001");
    await db.query(
      "insert into public.netflix_login_requests(mailbox_key,order_id,inventory_id,customer_user_id,started_at,expires_at) values ($1,'ORD-cancel-0001',$2,$3,now(),now()+interval '3 minutes')",
      ["a".repeat(64), id, customer.id],
    );
    expect((await request(app).get("/api/my-credentials").set(customerSession).expect(200)).body.credentials).toHaveLength(1);

    const cancelled = await cancel("ORD-cancel-0001").expect(200);
    expect(cancelled.body).toEqual({ success: true, status: "cancelled", cleanup_profiles: 1, preserved_profiles: 0 });
    expect(fetch).not.toHaveBeenCalled();
    expect(await orderRow("ORD-cancel-0001")).toEqual({ status: "cancelled", payment_status: "paid", slickpay_invoice_id: "inv-ORD-cancel-0001" });
    const queued = await item(id);
    expect(queued).toMatchObject({ is_used: true, assigned_order_id: null, cleanup_order_id: "ORD-cancel-0001", restocked_at: null });
    expect(queued.cleanup_requested_at).toBeInstanceOf(Date);
    expect((await db.query("select count(*)::int as count from public.netflix_login_requests")).rows[0].count).toBe(0);
    expect(boundary.audit).toHaveBeenCalledWith(expect.objectContaining({
      action: "admin_order_status_update", actorUserId: admin.id, targetId: "ORD-cancel-0001",
      details: expect.objectContaining({ status: "cancelled", cleanup_inventory_ids: [id] }),
    }));

    // The administrator sees the profile in the cleanup queue.
    const stock = (await request(app).get("/api/admin/inventory").set(adminSession).expect(200)).body.inventory;
    expect(stock).toEqual([expect.objectContaining({
      id, account_email: "aurastream01@example.invalid", profile_name: "Aura01", is_used: true, releasable: false,
      awaiting_cleanup: true, cleanup_order_id: "ORD-cancel-0001", cleanup_requested_at: queued.cleanup_requested_at.toISOString(),
    })]);

    // The profile is unavailable everywhere and the old order lost its access.
    expect(await available()).toBe(false);
    expect((await request(app).get("/api/my-credentials").set(customerSession).expect(200)).body.credentials).toEqual([]);
    await request(app).post("/api/get-netflix-otp").set(customerSession).send({ order_id: "ORD-cancel-0001", inventory_id: id }).expect(409);
    await request(app).get(`/api/admin/inventory/${id}/assignment-options`).set(adminSession).expect(409);
    const release = await request(app).post(`/api/admin/inventory/${id}/release`).set(adminSession).send({ confirm_disconnected: true }).expect(409);
    expect(release.body.error).toMatch(/nettoyage/);

    await order("ORD-waiting-0001", { status: "pending", owner: nextCustomer });
    expect((await db.query("select public.assign_inventory_for_order('ORD-waiting-0001', now()+interval '30 days') as r").catch(error => error)).message).toMatch(/OUT_OF_STOCK/);
    expect(await item(id)).toMatchObject({ is_used: true, assigned_order_id: null });

    // Only an administrator with MFA can confirm, and only explicitly.
    await restock(id, {}).expect(400);
    await restock(id, { confirm_cleaned: true }, customerSession).expect(404);
    await restock(id, { confirm_cleaned: true }, adminWithoutMfa).expect(403);
    expect(await item(id)).toMatchObject({ is_used: true, cleanup_order_id: "ORD-cancel-0001" });

    const restocked = await restock(id).expect(200);
    expect(restocked.body.stock_reconciliation).toMatchObject({ fulfilled: 1 });
    expect(await item(id)).toMatchObject({
      is_used: true, assigned_order_id: "ORD-waiting-0001", cleanup_order_id: null, cleanup_requested_at: null, restocked_by: admin.id,
    });
    expect((await item(id)).restocked_at).toBeInstanceOf(Date);
    expect((await orderRow("ORD-waiting-0001")).status).toBe("active");
    expect(boundary.audit).toHaveBeenCalledWith(expect.objectContaining({
      action: "admin_inventory_cleanup_restock", actorUserId: admin.id, targetId: id,
      details: expect.objectContaining({ cancelled_order_id: "ORD-cancel-0001" }),
    }));
    expect(fetch).not.toHaveBeenCalled();
  });

  it("traite séparément chaque profil d'une commande multi-profils", async () => {
    await order("ORD-multi-0001", { items: netflix(2) });
    const first = await profile("Aura01", "ORD-multi-0001");
    const second = await profile("Aura02", "ORD-multi-0001");
    expect((await cancel("ORD-multi-0001").expect(200)).body.cleanup_profiles).toBe(2);
    expect(await restock(first).expect(200)).toBeTruthy();
    expect(await item(first)).toMatchObject({ is_used: false, cleanup_requested_at: null });
    expect(await item(second)).toMatchObject({ is_used: true, cleanup_order_id: "ORD-multi-0001" });
    expect(await available()).toBe(true);
    const stock = (await request(app).get("/api/admin/inventory").set(adminSession).expect(200)).body.inventory;
    expect(stock.filter((entry: any) => entry.awaiting_cleanup).map((entry: any) => entry.id)).toEqual([second]);
  });

  it("annule une commande sans profil ou d'un autre service sans toucher au stock", async () => {
    await order("ORD-noprofile-01", { status: "pending" });
    await order("ORD-spotify-0001", { items: [{ name: "Spotify Family 1 mois", quantity: 1 }] });
    await order("ORD-keep-000001");
    const kept = await profile("Aura01", "ORD-keep-000001");
    expect((await cancel("ORD-noprofile-01").expect(200)).body).toMatchObject({ cleanup_profiles: 0 });
    expect((await cancel("ORD-spotify-0001").expect(200)).body).toMatchObject({ cleanup_profiles: 0 });
    expect((await orderRow("ORD-noprofile-01")).status).toBe("cancelled");
    expect((await orderRow("ORD-spotify-0001")).payment_status).toBe("paid");
    expect(await item(kept)).toMatchObject({ is_used: true, assigned_order_id: "ORD-keep-000001", cleanup_requested_at: null });
  });

  it("préserve le profil d'un renouvellement payé et bloque la remise en stock tant qu'un renouvellement est actif", async () => {
    await order("ORD-original-01");
    await order("ORD-renewal-001", { status: "pending", renewal: "ORD-original-01" });
    const renewed = await profile("Aura01", "ORD-original-01");
    const kept = await cancel("ORD-original-01").expect(200);
    expect(kept.body).toMatchObject({ cleanup_profiles: 0, preserved_profiles: 1 });
    expect(await item(renewed)).toMatchObject({ is_used: true, assigned_order_id: "ORD-renewal-001", cleanup_requested_at: null });
    expect((await restock(renewed).expect(409)).body.code).toBe("not_awaiting_cleanup");

    await order("ORD-original-02");
    await order("ORD-renewal-002", { status: "pending", payment: "unpaid", renewal: "ORD-original-02" });
    const queued = await profile("Aura02", "ORD-original-02");
    expect((await cancel("ORD-original-02").expect(200)).body).toMatchObject({ cleanup_profiles: 1, preserved_profiles: 0 });
    // The renewal is paid after the cancellation and still lacks its profile.
    await asOwner(() => db.query("update public.orders set payment_status='paid' where order_id='ORD-renewal-002'"));
    expect((await restock(queued).expect(409)).body.code).toBe("in_use");
    expect(await item(queued)).toMatchObject({ is_used: true, cleanup_order_id: "ORD-original-02" });
    await cancel("ORD-renewal-002").expect(200);
    await restock(queued).expect(200);
    expect(await item(queued)).toMatchObject({ is_used: false, cleanup_order_id: null });
  });

  it("ignore une annulation rejouée et ne remet en stock qu'une fois malgré les doubles clics", async () => {
    await order("ORD-replay-0001");
    const id = await profile("Aura01", "ORD-replay-0001");
    const [first, second] = await Promise.all([cancel("ORD-replay-0001"), cancel("ORD-replay-0001")]);
    expect([first.body.cleanup_profiles, second.body.cleanup_profiles].sort()).toEqual([0, 1]);
    expect([first.body.already_cancelled, second.body.already_cancelled]).toContain(true);
    const before = (await item(id)).cleanup_requested_at;
    expect((await cancel("ORD-replay-0001").expect(200)).body).toMatchObject({ already_cancelled: true, cleanup_profiles: 0 });
    expect((await item(id)).cleanup_requested_at).toEqual(before);

    const attempts = await Promise.all([restock(id), restock(id), restock(id)]);
    expect(attempts.map(attempt => attempt.status).sort()).toEqual([200, 409, 409]);
    expect(attempts.filter(attempt => attempt.status === 409).every(attempt => attempt.body.code === "already_restocked")).toBe(true);
    expect((await restock(id).expect(409)).body.code).toBe("already_restocked");
    expect(boundary.audit.mock.calls.filter(([entry]) => entry.action === "admin_inventory_cleanup_restock")).toHaveLength(1);
    expect(await item(id)).toMatchObject({ is_used: false, assigned_order_id: null, cleanup_requested_at: null });
    expect(fetch).not.toHaveBeenCalled();
  });
});
