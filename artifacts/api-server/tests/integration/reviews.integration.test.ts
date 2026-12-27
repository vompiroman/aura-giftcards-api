import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { fromMock, getUserMock, auditMock } = vi.hoisted(() => ({
  fromMock: vi.fn(), getUserMock: vi.fn(), auditMock: vi.fn(),
}));
vi.mock("../../src/lib/supabase", () => ({
  supabaseAdmin: { from: fromMock },
  supabaseAuth: { auth: { getUser: getUserMock } },
}));
vi.mock("../../src/lib/auditLog", () => ({ appendAuditLog: auditMock }));
vi.mock("../../src/middleware/requireAdmin", () => ({
  requireAdmin: (req: any, res: any, next: any) => {
    if (req.headers["x-test-admin"] !== "1") { res.status(403).json({ error: "admin" }); return; }
    req.adminUserId = "22222222-2222-4222-8222-222222222222";
    next();
  },
}));

const USER = "33333333-3333-4333-8333-333333333333";
const REVIEW = "11111111-1111-4111-8111-111111111111";
const ORDER = "ORD-84b44f37-571a-4f99-84d4-06cc3df7b605";
const calls: Array<{ table: string; method: string; args: unknown[] }> = [];
let answers: Record<string, unknown[]>;

// Records each filter; the answer comes from the queue of its table.
function chain(table: string) {
  const proxy: any = new Proxy({}, {
    get(_target, method: string) {
      if (method === "then") {
        const answer = answers[table]?.shift() ?? { data: null, error: { code: "42P01" } };
        return (resolve: (value: unknown) => unknown) => Promise.resolve(answer).then(resolve);
      }
      return (...args: unknown[]) => { calls.push({ table, method, args }); return proxy; };
    },
  });
  return proxy;
}
const called = (table: string, method: string) => calls.filter(c => c.table === table && c.method === method).map(c => c.args);

async function app() {
  vi.resetModules();
  const { default: router } = await import("../../src/routes/reviews");
  return express().use(express.json(), router);
}
const paidOrder = { order_id: ORDER, items: [{ name: "Netflix Premium 1 mois", quantity: 1 }] };
const body = { order_id: ORDER, rating: 5, comment: "  Livré en   deux minutes,\u0000 merci !  " };

describe("customer reviews", () => {
  beforeEach(() => {
    calls.length = 0;
    answers = {};
    fromMock.mockImplementation(chain);
    getUserMock.mockResolvedValue({
      data: { user: { id: USER, email: "client@example.com", user_metadata: { first_name: "  Amine ", last_name: "Secret" } } }, error: null,
    });
  });

  it("stores a pending review with the first name only, for the customer's own delivered order", async () => {
    answers = { orders: [{ data: paidOrder, error: null }], customer_reviews: [{ data: null, error: null }] };
    await request(await app()).post("/reviews").set("Authorization", "Bearer t").send({ ...body, status: "approved", display_name: "Faux" }).expect(201);
    expect(called("orders", "eq")).toEqual(expect.arrayContaining([
      ["order_id", ORDER], ["customer_user_id", USER], ["payment_status", "paid"],
    ]));
    expect(called("orders", "in")).toEqual([["status", ["active", "completed"]]]);
    expect(called("customer_reviews", "insert")).toEqual([[{
      user_id: USER, order_id: ORDER, service: "netflix", display_name: "Amine", rating: 5, comment: "Livré en deux minutes, merci !",
    }]]);
  });

  it.each([
    [{ ...body, rating: 0 }], [{ ...body, rating: 6 }], [{ ...body, rating: 4.5 }], [{ ...body, rating: "5" }],
    [{ ...body, comment: " a " }], [{ ...body, comment: "x".repeat(501) }], [{ ...body, order_id: "../1" }], [{}],
  ])("refuses an invalid review %#", async payload => {
    await request(await app()).post("/reviews").set("Authorization", "Bearer t").send(payload).expect(400);
    expect(fromMock).not.toHaveBeenCalled();
  });

  it("refuses a visitor, someone else's order and a second review", async () => {
    getUserMock.mockResolvedValueOnce({ data: { user: null }, error: { status: 401 } });
    await request(await app()).post("/reviews").set("Authorization", "Bearer t").send(body).expect(401);
    answers = { orders: [{ data: null, error: null }] };
    await request(await app()).post("/reviews").set("Authorization", "Bearer t").send(body).expect(404);
    expect(called("customer_reviews", "insert")).toEqual([]);
    answers = { orders: [{ data: paidOrder, error: null }], customer_reviews: [{ data: null, error: { code: "23505" } }] };
    await request(await app()).post("/reviews").set("Authorization", "Bearer t").send(body).expect(409);
  });

  it("offers a review only to a customer who has not left one", async () => {
    answers = { customer_reviews: [{ data: null, error: null }] };
    expect((await request(await app()).get("/reviews/eligibility").set("Authorization", "Bearer t").expect(200)).body).toEqual({ can_review: true });
    answers = { customer_reviews: [{ data: { id: REVIEW }, error: null }] };
    expect((await request(await app()).get("/reviews/eligibility").set("Authorization", "Bearer t").expect(200)).body).toEqual({ can_review: false });
    // Before the migration, the offer stays hidden instead of failing.
    answers = {};
    expect((await request(await app()).get("/reviews/eligibility").set("Authorization", "Bearer t").expect(200)).body).toEqual({ can_review: false });
  });

  it("publishes approved reviews only, without any customer identifier", async () => {
    const row = { display_name: "Amine", rating: 5, comment: "Rapide", service: "netflix", created_at: "2026-12-27T10:00:00.000Z" };
    answers = { customer_reviews: [{ data: [row], error: null }] };
    const response = await request(await app()).get("/reviews").expect(200);
    expect(response.body).toEqual({ reviews: [row] });
    expect(called("customer_reviews", "eq")).toEqual([["status", "approved"]]);
    expect(String(called("customer_reviews", "select")[0][0])).not.toMatch(/user_id|order_id|\*/);
    expect(response.headers["cache-control"]).toBe("public, max-age=300");
  });

  it("lets only an administrator list and moderate reviews", async () => {
    const server = await app();
    await request(server).get("/admin/reviews").expect(403);
    await request(server).patch(`/admin/reviews/${REVIEW}`).send({ status: "approved" }).expect(403);
    answers = { customer_reviews: [{ data: [{ id: REVIEW, status: "pending" }], error: null }, { data: { id: REVIEW, status: "approved" }, error: null }, { data: null, error: null }] };
    expect((await request(server).get("/admin/reviews").set("x-test-admin", "1").expect(200)).body.reviews).toHaveLength(1);
    await request(server).patch(`/admin/reviews/${REVIEW}`).set("x-test-admin", "1").send({ status: "approved", comment: "changé" }).expect(200);
    expect(called("customer_reviews", "update")).toEqual([[{
      status: "approved", moderated_at: expect.any(String), moderated_by: "22222222-2222-4222-8222-222222222222",
    }]]);
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: "admin_review_moderation", targetId: REVIEW, details: { status: "approved" } }));
    await request(server).patch(`/admin/reviews/${REVIEW}`).set("x-test-admin", "1").send({ status: "rejected" }).expect(404);
    await request(server).patch(`/admin/reviews/${REVIEW}`).set("x-test-admin", "1").send({ status: "deleted" }).expect(400);
    await request(server).patch("/admin/reviews/1").set("x-test-admin", "1").send({ status: "approved" }).expect(400);
  });
});
