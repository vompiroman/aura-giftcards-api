import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

type Db = {
  exec(sql: string): Promise<unknown>;
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  close(): Promise<void>;
};

const email = "client@example.invalid";
let db: Db;

async function insertOrder(orderId: string, options: { ageMinutes?: number; invoice?: string | null } = {}) {
  await db.query(
    `insert into public.orders (order_id, assigned_email, amount, status, payment_status, items, slickpay_invoice_id, created_at)
     values ($1, $2, 600, 'pending', 'unpaid', '[{"name":"Netflix Premium 1 mois","quantity":1}]',
             $3, (now() at time zone 'UTC') - make_interval(mins => $4))`,
    [orderId, email, options.invoice ?? null, options.ageMinutes ?? 0],
  );
}

async function orderIds(): Promise<string[]> {
  const { rows } = await db.query("select order_id from public.orders order by order_id");
  return rows.map(row => String(row.order_id));
}

describe("limite des commandes impayées", () => {
  beforeAll(async () => {
    const { PGlite } = await import(/* @vite-ignore */ pathToFileURL(process.env.PGLITE_ENTRY!).href);
    db = new PGlite();
    await db.exec(`
      create role anon; create role authenticated; create role service_role;
      create table public.orders (
        order_id text primary key, assigned_email text, amount numeric not null,
        status text not null, payment_status text not null, items jsonb not null,
        slickpay_invoice_id text unique,
        created_at timestamp without time zone not null default (now() at time zone 'UTC')
      );
    `);
    await db.exec(await readFile(new URL(
      "../../../../supabase/migrations/20261129173144_keep_invoiced_pending_orders.sql",
      import.meta.url,
    ), "utf8"));
  }, 25_000);

  afterAll(async () => { await db?.close(); });
  beforeEach(async () => { await db.exec("delete from public.orders"); });

  it("conserve une commande facturée de plus de 30 minutes quand le client recommande", async () => {
    await insertOrder("ORD-facturee-ancienne", { ageMinutes: 31, invoice: "INV-encore-payable" });

    await insertOrder("ORD-nouvelle");

    expect(await orderIds()).toEqual(["ORD-facturee-ancienne", "ORD-nouvelle"]);
  });

  it("refuse une quatrième commande impayée récente pour le même e-mail", async () => {
    for (const id of ["ORD-recente-1", "ORD-recente-2", "ORD-recente-3"]) await insertOrder(id);

    await expect(insertOrder("ORD-recente-4")).rejects.toThrow("PENDING_ORDER_LIMIT");
    expect(await orderIds()).toHaveLength(3);
  });

  it("ne compte pas les commandes impayées de plus de 30 minutes dans la limite", async () => {
    for (const id of ["ORD-ancienne-1", "ORD-ancienne-2", "ORD-ancienne-3"]) {
      await insertOrder(id, { ageMinutes: 45, invoice: `INV-${id}` });
    }

    await insertOrder("ORD-apres-anciennes");

    expect(await orderIds()).toHaveLength(4);
  });
});
