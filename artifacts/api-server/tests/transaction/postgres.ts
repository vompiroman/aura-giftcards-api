import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

type Row = Record<string, unknown>;
type Db = {
  query(sql: string, params?: unknown[]): Promise<{ rows: Row[] }>;
};

const identifier = (name: string) => {
  if (!/^[a-z][a-z0-9_]*$/.test(name)) throw new Error(`Invalid fixture identifier: ${name}`);
  return `"${name}"`;
};

const databaseValue = (value: unknown) =>
  value !== null && typeof value === "object" ? JSON.stringify(value) : value;

// A narrow PostgREST adapter. The routes and all stored procedures are real.
// maxRows mirrors the db-max-rows cap of the Supabase Data API.
export function fixtureDatabase(db: Db, options: { maxRows?: number } = {}) {
  const cap = (count: number) => options.maxRows ? Math.min(count, options.maxRows) : count;
  return {
    from(table: string) {
      const relation = `public.${identifier(table)}`;
      // Qualified so that computed fields (functions of the row) resolve too.
      const field = (name: string) => `${identifier(table)}.${identifier(name)}`;
      const filters: string[] = [];
      const params: unknown[] = [];
      const bind = (value: unknown) => `$${params.push(databaseValue(value))}`;
      let columns = "*";
      let countOnly = false;
      let countExact = false;
      let sort = "";
      let limit = options.maxRows ? ` limit ${options.maxRows}` : "";
      let insertion: Row | undefined;
      let update: Row | undefined;

      async function run(single: boolean, required = false) {
        const where = filters.length ? ` where ${filters.join(" and ")}` : "";
        let sql: string;
        if (insertion) {
          const entries = Object.entries(insertion);
          sql = `insert into ${relation} (${entries.map(([name]) => identifier(name)).join(",")}) values (${entries.map(([, value]) => bind(value)).join(",")}) returning ${columns}`;
        } else if (update) {
          const assignments = Object.entries(update).map(([name, value]) => `${identifier(name)} = ${bind(value)}`);
          if (!where) throw new Error("Fixture updates require a filter");
          sql = `update ${relation} set ${assignments.join(",")}${where} returning ${columns}`;
        } else {
          sql = `select ${countOnly ? "count(*)::int as count" : columns} from ${relation}${where}${sort}${countOnly ? "" : limit}`;
        }
        const result = await db.query(sql, params);
        const total = countExact && !insertion && !update
          ? (await db.query(`select count(*)::int as count from ${relation}${where}`, params)).rows[0].count
          : undefined;
        // PostgREST delivers timestamps as JSON strings.
        const rows = result.rows.map(row => Object.fromEntries(Object.entries(row).map(
          ([name, value]) => [name, value instanceof Date ? (["subscription_starts_on","baridimob_received_on"].includes(name)
            ? value.toISOString().slice(0,10) : value.toISOString()) : value],
        )));
        if (single && (rows.length > 1 || (required && !rows.length))) {
          return { data: null, error: { code: "PGRST116" } };
        }
        return { data: countOnly ? null : single ? rows[0] ?? null : rows, count: total ?? rows[0]?.count, error: null };
      }

      const query = {
        select(value: string, selectOptions?: { head?: boolean; count?: string }) {
          columns = value === "*" ? value : value.split(",").map(column => identifier(column.trim())).join(",");
          countOnly = selectOptions?.head === true;
          countExact = selectOptions?.count === "exact";
          return query;
        },
        eq(column: string, value: unknown) {
          filters.push(`${field(column)} = ${bind(value)}`);
          return query;
        },
        neq(column: string, value: unknown) {
          filters.push(`${field(column)} is distinct from ${bind(value)}`);
          return query;
        },
        gt(column: string, value: unknown) { filters.push(`${field(column)} > ${bind(value)}`); return query; },
        gte(column: string, value: unknown) { filters.push(`${field(column)} >= ${bind(value)}`); return query; },
        lte(column: string, value: unknown) { filters.push(`${field(column)} <= ${bind(value)}`); return query; },
        ilike(column: string, value: string) { filters.push(`${field(column)} ilike ${bind(value)}`); return query; },
        or(expression: string) {
          const alternatives = expression.split(",").map(part => {
            const [column, operator, ...rest] = part.split(".");
            if (operator !== "ilike") throw new Error("Fixture only supports ILIKE alternatives");
            return `${field(column)} ilike ${bind(rest.join("."))}`;
          });
          filters.push(`(${alternatives.join(" or ")})`);
          return query;
        },
        not(column: string, operator: string, value: null) {
          if (operator !== "is" || value !== null) throw new Error("Fixture only supports NOT IS NULL");
          filters.push(`${field(column)} is not null`);
          return query;
        },
        limit(count: number) { limit = ` limit ${cap(Math.trunc(count))}`; return query; },
        range(from: number, to: number) {
          limit = ` limit ${cap(Math.trunc(to) - Math.trunc(from) + 1)} offset ${Math.trunc(from)}`;
          return query;
        },
        is(column: string, value: null) {
          if (value !== null) throw new Error("Fixture only supports the IS NULL check");
          filters.push(`${field(column)} is null`);
          return query;
        },
        in(column: string, values: unknown[]) {
          filters.push(values.length ? `${field(column)} in (${values.map(bind).join(",")})` : "false");
          return query;
        },
        order(column: string, options?: { ascending?: boolean; nullsFirst?: boolean }) {
          sort += `${sort ? "," : " order by"} ${field(column)} ${options?.ascending === false ? "desc" : "asc"}${options?.nullsFirst ? " nulls first" : ""}`;
          return query;
        },
        insert(value: Row) { insertion = value; return query; },
        update(value: Row) { update = value; return query; },
        single() { return run(true, true); },
        maybeSingle() { return run(true); },
        then(resolve: (result: unknown) => unknown, reject: (reason: unknown) => unknown) {
          return run(false).then(resolve, reject);
        },
      };
      return query;
    },
    async rpc(name: string, inputs: Row = {}) {
      const args = Object.entries(inputs);
      const parameters = args.map(([key], index) => `${identifier(key)} => $${index + 1}`);
      const { rows } = await db.query(
        `select public.${identifier(name)}(${parameters.join(",")}) as result`,
        args.map(([key, value]) => key === "p_services" ? value : databaseValue(value)),
      );
      return { data: rows[0].result, error: null };
    },
  };
}

export async function openPaymentDatabase(entry: string) {
  const { PGlite } = await import(/* @vite-ignore */ pathToFileURL(resolve(entry)).href);
  const db = new PGlite();
  const files = [
    "scripts/fixtures/partner-schema.sql",
    "supabase/migrations/20260824110902_atomic_slickpay_observations.sql",
    "supabase/migrations/20260926142843_manual_inventory_assignment.sql",
    "supabase/migrations/20261114193941_partner_program.sql",
    "supabase/migrations/20261126184135_order_activation_revision.sql",
    "supabase/migrations/20261126185526_link_orders_to_customer_identity.sql",
    "supabase/migrations/20261126190322_expire_stalled_wallet_deposits.sql",
    "supabase/migrations/20261127220109_checkout_funnel.sql",
    "supabase/migrations/20261127222543_checkout_measurement_reliability.sql",
    "supabase/migrations/20261126190849_claim_netflix_login_requests.sql",
    "supabase/migrations/20261212124300_block_mismatched_wallet_deposits.sql",
    "supabase/migrations/20261212124327_netflix_profile_cleanup_queue.sql",
    "supabase/migrations/20261214150000_space_wallet_amount_alert_retries.sql",
    "supabase/migrations/20261214160000_admin_order_item_names.sql",
    "supabase/migrations/20261225211248_admin_baridimob_payment.sql",
    "supabase/migrations/20261225211252_admin_phone_orders.sql",
    "supabase/migrations/20261226175938_admin_customer_suggestions.sql",
    "supabase/migrations/20261226181601_admin_guest_phone_order.sql",
    "supabase/migrations/20261226182918_link_guest_orders.sql",
    "supabase/migrations/20261226225022_baridimob_received_date.sql",
    "supabase/migrations/20261226225613_baridimob_subscription_dates.sql",
  ];
  try {
    await db.exec("create schema cron; create function cron.schedule(text,text,text) returns bigint language sql as 'select 1::bigint'");
    for (const file of files) await db.exec(await readFile(new URL(`../../../../${file}`, import.meta.url), "utf8"));
    return db;
  } catch (error) {
    await db.close();
    throw error;
  }
}
