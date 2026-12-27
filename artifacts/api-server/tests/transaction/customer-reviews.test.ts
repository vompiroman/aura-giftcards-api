import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";

it("keeps reviews private, single per customer and bounded", async () => {
  const { PGlite } = await import(/* @vite-ignore */ pathToFileURL(process.env.PGLITE_ENTRY!).href);
  const db = new PGlite();
  try {
    const a = "050e8400-e29b-41d4-a716-446655440000", b = "f50e8400-e29b-41d4-a716-446655440000";
    await db.exec(`
      create role anon; create role authenticated; create role service_role bypassrls;
      create schema auth; create table auth.users (id uuid primary key);
      insert into auth.users values ('${a}'), ('${b}');`);
    await db.exec(await readFile(new URL("../../../../supabase/migrations/20261227140000_customer_reviews.sql", import.meta.url), "utf8"));
    await db.exec("grant usage on schema public to anon, authenticated, service_role; set role service_role;");
    const add = (user: string, rating = 5, comment = "Très bien", service = "netflix") => db.query(
      "insert into public.customer_reviews (user_id,order_id,service,display_name,rating,comment) values ($1,'ORD-1',$4,'Amine',$2,$3) returning status",
      [user, rating, comment, service]);
    expect((await add(a)).rows).toEqual([{ status: "pending" }]);
    await expect(add(a)).rejects.toMatchObject({ code: "23505" });
    await expect(add(b, 6)).rejects.toMatchObject({ code: "23514" });
    await expect(add(b, 5, "x".repeat(501))).rejects.toMatchObject({ code: "23514" });
    await expect(add(b, 5, "Bien", "autre")).rejects.toMatchObject({ code: "23514" });
    for (const role of ["anon", "authenticated"]) {
      await db.exec(`reset role; set role ${role}`);
      await expect(db.query("select * from public.customer_reviews")).rejects.toMatchObject({ code: "42501" });
    }
    await db.exec(`reset role; delete from auth.users where id = '${a}'`);
    expect((await db.query("select count(*)::int n from public.customer_reviews")).rows).toEqual([{ n: 0 }]);
  } finally {
    await db.close();
  }
});
