import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { adminTestToken } from "../integration/helpers/admin-session";
import { fixtureDatabase, openPaymentDatabase } from "./postgres";

const boundary = vi.hoisted(() => ({ getUser: vi.fn(), from: vi.fn(), rpc: vi.fn() }));

vi.mock("../../src/lib/supabase", () => ({
  supabase: { ...boundary, auth: { getUser: boundary.getUser } },
  supabaseAdmin: { from: boundary.from, rpc: boundary.rpc, auth: { getUser: boundary.getUser } },
  supabaseAuth: { auth: { getUser: boundary.getUser } },
}));
vi.mock("../../src/lib/auditLog", () => ({ appendAuditLog: vi.fn() }));

import app from "../../src/app";

// A02 : le filtre par service doit porter sur toute la base, au-delà de la
// limite de lignes du Data API (1 000 ici, comme db-max-rows par défaut).
const adminSession = { Authorization: `Bearer ${adminTestToken("admin-a02")}` };
const list = (query: string) => request(app).get(`/api/admin/all-orders?${query}`).set(adminSession);
let db: Awaited<ReturnType<typeof openPaymentDatabase>>;

const snapchatIds: string[] = [];
async function allPages(query: string, limit: number) {
  const ids: string[] = [];
  const first = await list(`${query}&limit=${limit}&page=1`).expect(200);
  for (let page = 1; page <= first.body.total_pages; page++) {
    const response = page === 1 ? first : await list(`${query}&limit=${limit}&page=${page}`).expect(200);
    ids.push(...response.body.orders.map((order: { order_id: string }) => order.order_id));
  }
  return { ids, total: first.body.total as number, pages: first.body.total_pages as number };
}

describe("Commandes admin : filtre par service avant pagination", () => {
  beforeAll(async () => {
    db = await openPaymentDatabase(process.env.PGLITE_ENTRY!);
    const fixture = fixtureDatabase(db, { maxRows: 1000 });
    boundary.from.mockImplementation(fixture.from);
    boundary.rpc.mockImplementation(fixture.rpc);

    // 1 000 recent orders without Snapchat+ fill the first Data API batch.
    await db.query(`
      insert into public.orders(order_id, assigned_email, amount, status, payment_status, items, created_at)
      select format('ORD-NEW-%s', lpad(g::text, 5, '0')), format('client%s@example.invalid', g), 1000, 'active', 'paid',
             case when g % 2 = 0 then '[{"name":"Netflix Premium 1 mois"}]'::jsonb else '[{"name":"Spotify Family 1 mois"}]'::jsonb end,
             timestamp '2026-12-01 12:00' - make_interval(mins => g)
        from generate_series(1, 1000) g`);
    // Older Snapchat+ orders: 30 share the same date and amount.
    await db.query(`
      insert into public.orders(order_id, assigned_email, amount, status, payment_status, items, created_at)
      select format('ORD-SNAP-%s', lpad(g::text, 4, '0')), format('snap%s@example.invalid', g), 1500, 'active', 'paid',
             '[{"name":"Snapchat+ 3 mois","snapchat_username":"fixture.user"}]'::jsonb, timestamp '2026-10-01 12:00'
        from generate_series(1, 30) g`);
    // Older rows store the array as a JSON string.
    await db.query(`
      insert into public.orders(order_id, amount, status, payment_status, items, created_at)
      select format('ORD-SNAP-LEGACY-%s', g), 2500, 'completed', 'paid', to_jsonb('[{"name":"Snapchat+ 6 mois"}]'::text),
             timestamp '2026-09-01 12:00' - make_interval(mins => g)
        from generate_series(1, 5) g`);
    // Multi-service baskets, a service-only item and an unreadable legacy value.
    await db.query(`
      insert into public.orders(order_id, amount, status, payment_status, items, created_at) values
        ('ORD-MIXED-1', 1800, 'active', 'paid', '[{"name":"Netflix Premium 1 mois"},{"name":"Snapchat+ 1 mois"}]', timestamp '2026-08-01 12:00'),
        ('ORD-MIXED-2', 1800, 'pending', 'unpaid', '[{"name":"Snapchat+ 1 mois"},{"name":"Netflix Premium 1 mois"}]', timestamp '2026-08-01 12:00'),
        ('ORD-MIXED-3', 1800, 'active', 'paid', '[{"name":"Crunchyroll 1 mois"},{"name":"Netflix Premium 1 mois"},{"name":"Snapchat+ 12 mois"}]', timestamp '2026-08-01 11:00'),
        ('ORD-SERVICE-ONLY', 900, 'active', 'paid', '[{"name":"","service":"Snapchat"}]', timestamp '2026-07-01 12:00'),
        ('ORD-UNREADABLE', 900, 'active', 'paid', to_jsonb('not json'::text), timestamp '2026-07-01 12:00')`);
    snapchatIds.push(
      ...Array.from({ length: 30 }, (_, index) => `ORD-SNAP-${String(index + 1).padStart(4, "0")}`),
      ...Array.from({ length: 5 }, (_, index) => `ORD-SNAP-LEGACY-${index + 1}`),
      "ORD-MIXED-1", "ORD-MIXED-2", "ORD-MIXED-3", "ORD-SERVICE-ONLY",
    );
    await db.exec("grant usage on schema public to service_role; set role service_role");
  }, 30_000);

  afterAll(async () => { await db?.close(); });

  beforeEach(() => {
    boundary.getUser.mockResolvedValue({ data: { user: {
      id: "admin-a02", email: "admin@example.invalid", app_metadata: { role: "admin" },
    } }, error: null });
  });

  it("trouve les commandes Snapchat+ situées après les 1 000 premières lignes", async () => {
    const response = await list("service=Snapchat&limit=100").expect(200);
    expect(response.body).toMatchObject({ total: 39, total_pages: 1, page: 1 });
    expect(response.body.orders.map((order: { order_id: string }) => order.order_id).sort()).toEqual([...snapchatIds].sort());
  });

  it("garde des pages cohérentes, sans doublon ni oubli, malgré des dates identiques", async () => {
    const byDate = await allPages("service=Snapchat", 7);
    expect(byDate).toMatchObject({ total: 39, pages: 6 });
    expect(new Set(byDate.ids).size).toBe(39);
    expect([...byDate.ids].sort()).toEqual([...snapchatIds].sort());

    const byAmount = await allPages("service=Snapchat&sort=amount_asc", 4);
    expect(new Set(byAmount.ids).size).toBe(39);
    expect((await allPages("service=Snapchat&sort=amount_asc", 4)).ids).toEqual(byAmount.ids);
  });

  it("compte un panier multi-services dans chacun de ses services", async () => {
    const netflix = await allPages("service=Netflix", 100);
    expect(netflix.total).toBe(503);
    expect(new Set(netflix.ids).size).toBe(503);
    expect(netflix.ids).toEqual(expect.arrayContaining(["ORD-MIXED-1", "ORD-MIXED-2", "ORD-MIXED-3"]));
    expect((await list("service=Crunchyroll&limit=100").expect(200)).body.orders.map((order: { order_id: string }) => order.order_id))
      .toEqual(["ORD-MIXED-3"]);
  });

  it("combine le service avec la recherche, le statut et les dates", async () => {
    expect((await list("service=Snapchat&search=ORD-SNAP-0007").expect(200)).body).toMatchObject({ total: 1 });
    expect((await list("service=Snapchat&search=snap1").expect(200)).body.total).toBe(11);
    expect((await list("service=Snapchat&status=completed").expect(200)).body.total).toBe(5);
    expect((await list(`service=Snapchat&date_to=${encodeURIComponent("2026-08-31T00:00:00Z")}`).expect(200)).body.total).toBe(4);
  });

  it("garde la liste complète sans filtre de service", async () => {
    expect((await list("limit=50").expect(200)).body).toMatchObject({ total: 1040, total_pages: 21 });
  });

  it("refuse toujours les non-administrateurs", async () => {
    boundary.getUser.mockResolvedValue({ data: { user: { id: "client-a02", email: "client@example.invalid", app_metadata: {} } }, error: null });
    boundary.from.mockClear();
    await request(app).get("/api/admin/all-orders?service=Snapchat").set("Authorization", "Bearer test-token").expect(404);
    expect(boundary.from).not.toHaveBeenCalled();
  });
});
