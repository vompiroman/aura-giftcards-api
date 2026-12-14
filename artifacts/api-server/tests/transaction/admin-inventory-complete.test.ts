// A07 : l'inventaire admin, la file « À nettoyer » et leurs compteurs
// portent sur toute la base, même au-delà de la limite de lignes d'une
// réponse Supabase. Données fictives dans PGlite ; les procédures sont réelles.
import { randomUUID } from "node:crypto";
import type { AddressInfo, Server } from "node:http";
import { readFile } from "node:fs/promises";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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

// A cap below the route page size (500) also checks that a short page does
// not end the read.
const MAX_ROWS = 100;
const PROFILES = 130;
const ASSIGNED = 110;
const token = (sub: string, aal: string) => `x.${Buffer.from(JSON.stringify({ sub, aal })).toString("base64url")}.y`;
const admin = { id: randomUUID(), email: "admin@example.invalid", app_metadata: { role: "admin" } };
const adminSession = { Authorization: `Bearer ${token(admin.id, "aal2")}` };
let db: Awaited<ReturnType<typeof openPaymentDatabase>>;
let oldestCleanup: string;
// Sizes of every `in` filter sent to the orders table.
const orderLookups: number[] = [];

// Inventory reads go through fetch on one server opened for the file: under
// parallel load on Windows, supertest sometimes never delivered a response
// the server had finished sending ("superagent: double callback bug").
let server: Server;
async function inventory(query = "") {
  const { port } = server.address() as AddressInfo;
  const response = await fetch(`http://127.0.0.1:${port}/api/admin/inventory${query}`, { headers: adminSession });
  expect(response.status).toBe(200);
  return { body: await response.json() as any };
}

describe("Inventaire admin complet au-delà de la limite de lignes", () => {
  beforeAll(async () => {
    server = app.listen(0, "127.0.0.1");
    db = await openPaymentDatabase(process.env.PGLITE_ENTRY!);
    const database = fixtureDatabase(db, { maxRows: MAX_ROWS });
    boundary.from.mockImplementation((table: string) => {
      const query = database.from(table);
      if (table !== "orders") return query;
      const lookup = query.in;
      query.in = (column: string, values: unknown[]) => { orderLookups.push(values.length); return lookup(column, values); };
      return query;
    });
    boundary.rpc.mockImplementation(database.rpc);
    await db.exec(`
      alter table public.inventory add column account_password text, add column imap_host text,
        add column imap_port integer, add column imap_user text, add column imap_password text;

      -- 130 Netflix profiles, five per account. Rows 1-65 share one
      -- created_at, so only a tie-breaker keeps pages from overlapping.
      insert into public.inventory(service, account_email, profile_name, is_used, created_at)
      select 'Netflix', 'compte-' || lpad(((n - 1) / 5)::text, 4, '0') || '@example.invalid', 'Profil ' || n, false,
             case when n <= 65 then timestamptz '2026-12-01 10:00:00+00'
                  else timestamptz '2026-12-01 10:00:00+00' + (n || ' minutes')::interval end
        from generate_series(1, ${PROFILES}) n;
      insert into public.inventory(service, account_email, profile_name, is_used)
      values ('Spotify', 'spotify@example.invalid', 'Famille', false);

      -- The 110 newest profiles, apart from the three queued below, assigned to
      -- paid orders, one order each.
      insert into public.orders(order_id, assigned_email, amount, status, payment_status, items, expires_at)
      select 'ORD-A07-' || n, 'client' || n || '@example.invalid', 600, 'active', 'paid',
             '[{"name":"Netflix Premium 1 mois","quantity":1}]'::jsonb, (now() + interval '20 days') at time zone 'UTC'
        from generate_series(1, ${ASSIGNED}) n;
      with picked as (
        select id, row_number() over (order by created_at desc, id) n from public.inventory
         where service = 'Netflix' and profile_name not in ('Profil 1', 'Profil 11', 'Profil 12')
         order by created_at desc, id limit ${ASSIGNED})
      update public.inventory i set is_used = true, assigned_order_id = 'ORD-A07-' || picked.n, assigned_at = now()
        from picked where i.id = picked.id;

      -- Cancelled orders whose profiles wait for cleanup: the oldest profile
      -- of the stock (past the first 100 rows) and two profiles of one account.
      insert into public.orders(order_id, assigned_email, amount, status, payment_status, items)
      values ('ORD-A07-CANCEL-OLD', 'old@example.invalid', 600, 'cancelled', 'paid', '[]'::jsonb),
             ('ORD-A07-CANCEL-PAIR', 'pair@example.invalid', 1200, 'cancelled', 'paid', '[]'::jsonb);
      update public.inventory set is_used = true, cleanup_order_id = 'ORD-A07-CANCEL-OLD', cleanup_requested_at = now()
       where profile_name = 'Profil 1';
      update public.inventory set is_used = true, cleanup_order_id = 'ORD-A07-CANCEL-PAIR', cleanup_requested_at = now()
       where profile_name in ('Profil 11', 'Profil 12');

      grant usage on schema public to service_role;
      grant select, insert, update, delete on public.inventory to service_role;
      set role service_role`);
    oldestCleanup = (await db.query("select id from public.inventory where profile_name = 'Profil 1'")).rows[0].id as string;
  }, 30_000);

  afterAll(async () => {
    await new Promise(resolve => server?.close(resolve));
    await db?.close();
  });

  beforeEach(() => {
    vi.stubEnv("CLIENT_CREDENTIALS_KEY", "dedicated-client-credentials-key-32-chars");
    orderLookups.length = 0;
    boundary.getUser.mockImplementation(async (value: string) => value.startsWith("x.")
      ? { data: { user: admin }, error: null }
      : { data: { user: null }, error: { status: 401 } });
  });

  it("renvoie tous les profils Netflix, sans doublon, dans un ordre stable", async () => {
    const { body } = await inventory();
    const ids = body.inventory.map((item: any) => item.id);
    expect(ids).toHaveLength(PROFILES);
    expect(new Set(ids).size).toBe(PROFILES);
    expect(body.inventory.every((item: any) => item.service === "Netflix")).toBe(true);
    const dates = body.inventory.map((item: any) => Date.parse(item.created_at));
    expect(dates).toEqual([...dates].sort((a, b) => b - a));
    expect(ids).toContain(oldestCleanup);
    expect(body.truncated).toBe(false);
  });

  it("calcule les compteurs sur toute la base", async () => {
    const { body } = await inventory();
    expect(body.counts).toEqual({ total: PROFILES, available: PROFILES - ASSIGNED - 3, cleanup: 3 });
  });

  it("filtre la file « À nettoyer » côté serveur, profil le plus ancien compris", async () => {
    const { body } = await inventory("?view=cleanup");
    expect(body.view).toBe("cleanup");
    expect(body.inventory.map((item: any) => item.profile_name).sort()).toEqual(["Profil 1", "Profil 11", "Profil 12"]);
    expect(body.inventory.every((item: any) => item.awaiting_cleanup)).toBe(true);
    // The two profiles of the same cancelled order stay on one account.
    const pair = body.inventory.filter((item: any) => item.cleanup_order_id === "ORD-A07-CANCEL-PAIR");
    expect(new Set(pair.map((item: any) => item.account_email)).size).toBe(1);
    expect(body.counts).toEqual({ total: PROFILES, available: PROFILES - ASSIGNED - 3, cleanup: 3 });
    // No order is looked up for the cleanup view: its profiles are detached.
    expect(orderLookups).toEqual([]);
  });

  it("rattache chaque profil attribué à sa commande, par lots bornés", async () => {
    const { body } = await inventory();
    const assigned = body.inventory.filter((item: any) => item.assigned_order_id);
    expect(assigned).toHaveLength(ASSIGNED);
    expect(assigned.every((item: any) => item.order_status === "active" && item.order_expires_at)).toBe(true);
    expect(orderLookups.reduce((sum, size) => sum + size, 0)).toBe(ASSIGNED);
    // Each batch stays within the row cap, so no order is lost.
    expect(orderLookups).toEqual([100, 10]);
  });

  it("met à jour la file et les compteurs après une remise en stock", async () => {
    await request(app).post(`/api/admin/inventory/${oldestCleanup}/restock`).set(adminSession)
      .send({ confirm_cleaned: true }).expect(200);
    const cleanup = (await inventory("?view=cleanup")).body;
    expect(cleanup.inventory.map((item: any) => item.profile_name).sort()).toEqual(["Profil 11", "Profil 12"]);
    expect(cleanup.counts).toEqual({ total: PROFILES, available: PROFILES - ASSIGNED - 2, cleanup: 2 });
    const all = (await inventory()).body;
    expect(all.inventory.find((item: any) => item.id === oldestCleanup)).toMatchObject({ is_used: false, awaiting_cleanup: false });
  });

  it("l’inventaire de reprise liste, sans rien modifier, les profils restés sur une commande annulée avant la file", async () => {
    await db.exec("reset role");
    try {
      // State left by a cancellation made before the cleanup queue existed.
      await db.exec(`
        insert into public.orders(order_id, assigned_email, amount, status, payment_status, items)
        values ('ORD-A07-LEGACY', 'legacy@example.invalid', 600, 'cancelled', 'paid', '[]'::jsonb);
        update public.inventory set assigned_order_id = 'ORD-A07-LEGACY'
         where assigned_order_id = 'ORD-A07-1'`);
      const before = (await db.query("select md5(string_agg(i::text, ',' order by id)) h from public.inventory i")).rows[0].h;
      const report = await readFile(new URL("../../../../supabase/reports/netflix-cleanup-backlog.sql", import.meta.url), "utf8");
      await db.exec("begin transaction read only");
      const { rows } = await db.query(report);
      await db.exec("rollback");
      expect(rows).toEqual([expect.objectContaining({ cancelled_order_id: "ORD-A07-LEGACY", payment_status: "paid" })]);
      const after = (await db.query("select md5(string_agg(i::text, ',' order by id)) h from public.inventory i")).rows[0].h;
      expect(after).toBe(before);
      // Profiles already in the cleanup queue are not listed again.
      expect(rows.some((row: any) => ["Profil 11", "Profil 12"].includes(row.profile_name))).toBe(false);
    } finally {
      await db.exec("set role service_role");
    }
  });

  it("refuse l'accès sans MFA et ignore une vue inconnue", async () => {
    await request(app).get("/api/admin/inventory").set({ Authorization: `Bearer ${token(admin.id, "aal1")}` }).expect(403);
    const { body } = await inventory("?view=everything");
    expect(body.view).toBe("all");
    expect(body.inventory).toHaveLength(PROFILES);
  });
});
