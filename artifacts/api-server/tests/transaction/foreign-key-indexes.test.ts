// A12 : les quatre clés étrangères signalées par le conseiller Supabase sont
// couvertes par un index. Montée depuis le schéma actuel avec des données
// fictives représentatives, plans relevés avant et après la migration.
import { readFile, writeFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openPaymentDatabase } from "./postgres";

const MIGRATION = "supabase/migrations/20261214170000_index_foreign_keys.sql";
const FLAGGED = [
  "netflix_login_requests.inventory_id",
  "netflix_login_requests.order_id",
  "partner_applications.reviewed_by",
  "wallet_transactions.order_id",
];
let db: Awaited<ReturnType<typeof openPaymentDatabase>>;

// Same rule as the Supabase advisor: a foreign key is covered when an index
// starts with its columns, in order.
async function uncoveredForeignKeys() {
  const { rows } = await db.query(`
    select c.conrelid::regclass::text || '.' || string_agg(a.attname, ',' order by k.n) as fk
      from pg_constraint c
      cross join lateral unnest(c.conkey) with ordinality k(attnum, n)
      join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum
     where c.contype = 'f' and c.connamespace = 'public'::regnamespace
       and not exists (
         select 1 from pg_index i
          where i.indrelid = c.conrelid
            and (i.indkey::int2[])[0:cardinality(c.conkey) - 1] = c.conkey)
     group by c.oid, c.conrelid
     order by 1`);
  return rows.map(row => String(row.fk).replace(/^public\./, ""));
}

// The lookups each index serves: FK checks run the same queries. Parent ids
// are resolved first so that only the child table is measured.
let lookups: Record<string, string> = {};
async function resolveLookups() {
  const id = async (sql: string) => String((await db.query(sql)).rows[0].id);
  const profile = await id("select id from public.inventory where profile_name = 'Profil 2500'");
  // Deleting an account that reviewed nothing, the usual case for this check.
  const account = await id("select id from auth.users where email = 'partner-7@example.invalid'");
  lookups = {
    "netflix_login_requests.order_id": "select 1 from public.netflix_login_requests where order_id = 'ORD-FK-2500'",
    "netflix_login_requests.inventory_id": `select 1 from public.netflix_login_requests where inventory_id = '${profile}'`,
    "partner_applications.reviewed_by": `select 1 from public.partner_applications where reviewed_by = '${account}'`,
    "wallet_transactions.order_id": "select 1 from public.wallet_transactions where order_id = 'ORD-FK-2500'",
  };
}

const NEW_INDEX: Record<string, string> = {
  "netflix_login_requests.inventory_id": "netflix_login_requests_inventory_id",
  "netflix_login_requests.order_id": "netflix_login_requests_order_id",
  "partner_applications.reviewed_by": "partner_applications_reviewed_by",
  "wallet_transactions.order_id": "wallet_transactions_order_id",
};

// Plan nodes on the child table (with any bitmap index under them) and pages
// read by the whole lookup.
async function plans() {
  await db.exec("analyze");
  const result: Record<string, { node: string; pages: number }> = {};
  for (const [name, sql] of Object.entries(lookups)) {
    const { rows } = await db.query(`explain (analyze, buffers, costs off, timing off, summary off) ${sql}`);
    const lines = rows.map(row => String(row["QUERY PLAN"]).trim());
    const table = name.split(".")[0];
    const node = lines
      .filter(line => line.includes(table) || line.includes("Bitmap Index Scan"))
      .map(line => line.replace(/\s+\(actual.*$/, "").replace(/^->\s*/, ""))
      .join(" / ");
    const pages = (lines.find(line => line.startsWith("Buffers:")) || "")
      .match(/(hit|read)=(\d+)/g)?.reduce((sum, part) => sum + Number(part.split("=")[1]), 0) ?? 0;
    result[name] = { node, pages };
  }
  return result;
}

describe("Index des clés étrangères (A12)", () => {
  beforeAll(async () => {
    db = await openPaymentDatabase(process.env.PGLITE_ENTRY!);
    await db.exec(`
      insert into auth.users(id, email)
      select gen_random_uuid(), 'partner-' || n || '@example.invalid' from generate_series(1, 3000) n;
      insert into auth.users(id, email)
      select gen_random_uuid(), 'admin-' || n || '@example.invalid' from generate_series(1, 20) n;
      insert into public.partner_accounts(user_id)
      select id from auth.users where email like 'partner-%';
      insert into public.orders(order_id, assigned_email, amount, status, payment_status, items)
      select 'ORD-FK-' || n, 'client' || n || '@example.invalid', 600, 'active', 'paid', '[]'::jsonb
        from generate_series(1, 5000) n;
      insert into public.inventory(service, account_email, profile_name, is_used, assigned_order_id)
      select 'Netflix', 'compte-' || (n / 5) || '@example.invalid', 'Profil ' || n, true, 'ORD-FK-' || n
        from generate_series(1, 5000) n;

      -- Rows written as during normal use; triggers are skipped to keep the
      -- fixture to the indexed columns.
      set session_replication_role = replica;
      insert into public.netflix_login_requests(mailbox_key, order_id, inventory_id, customer_user_id, started_at, expires_at)
      select md5('m' || n) || md5('k' || n), 'ORD-FK-' || n, i.id, gen_random_uuid(), now(), now() + interval '10 minutes'
        from generate_series(1, 5000) n join public.inventory i on i.profile_name = 'Profil ' || n;
      with partners as (select user_id, row_number() over (order by user_id) r from public.partner_accounts),
           admins as (select id, row_number() over (order by email) r from auth.users where email like 'admin-%')
      insert into public.partner_applications(user_id, email, monthly_volume, sales_channel, profile, products, quick_contact, status, reviewed_at, reviewed_by)
      select p.user_id, 'partner@example.invalid', 'UNDER_5000', 'WEB', 'INDEPENDENT', 'Netflix', '0555000000', 'APPROVED', now(), a.id
        from partners p join admins a on a.r = 1 + p.r % 20;
      insert into public.wallet_transactions(user_id, kind, status, amount, balance_after, order_id, created_at, confirmed_at)
      select p.user_id, 'PURCHASE', 'CONFIRMED', 600, 0, 'ORD-FK-' || n, now(), now()
        from generate_series(1, 5000) n
        join (select user_id, row_number() over (order by user_id) r from public.partner_accounts) p on p.r = 1 + n % 3000;
      set session_replication_role = origin;`);
    await resolveLookups();
  }, 60_000);

  afterAll(async () => { await db?.close(); });

  it("couvre les quatre clés signalées, en montée depuis le schéma actuel, et rien d’autre ne reste découvert", async () => {
    expect(await uncoveredForeignKeys()).toEqual(FLAGGED);
    const before = await plans();
    for (const name of FLAGGED) expect(before[name].node, name).not.toContain(NEW_INDEX[name]);

    await db.exec(await readFile(new URL(`../../../../${MIGRATION}`, import.meta.url), "utf8"));

    expect(await uncoveredForeignKeys()).toEqual([]);
    const after = await plans();
    for (const name of FLAGGED) {
      expect(after[name].node, name).toContain(NEW_INDEX[name]);
      expect(after[name].pages, name).toBeLessThan(before[name].pages);
    }
    // Before/after measurement for the pull request, on demand.
    if (process.env.A12_PLAN_REPORT) await writeFile(process.env.A12_PLAN_REPORT, JSON.stringify({ before, after }, null, 1));
  });

  it("se rejoue sans erreur et garde les contrôles de clés étrangères", async () => {
    await db.exec(await readFile(new URL(`../../../../${MIGRATION}`, import.meta.url), "utf8"));
    await expect(db.query("delete from public.orders where order_id = 'ORD-FK-2500'")).rejects.toThrow(/wallet_transactions/);
    await db.query("delete from public.inventory where profile_name = 'Profil 2501'");
    const { rows } = await db.query("select count(*)::int n from public.netflix_login_requests where order_id = 'ORD-FK-2501'");
    expect(rows[0].n).toBe(0);
  });
});
