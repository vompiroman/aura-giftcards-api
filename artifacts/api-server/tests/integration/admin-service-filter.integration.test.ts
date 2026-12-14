import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { adminTestToken } from "./helpers/admin-session";

const { fromMock, getUserMock } = vi.hoisted(() => ({
  fromMock: vi.fn(),
  getUserMock: vi.fn(),
}));
vi.mock("../../src/lib/supabase", () => ({
  supabase: { auth: { getUser: getUserMock }, from: fromMock },
  supabaseAuth: { auth: { getUser: getUserMock }, from: fromMock },
  supabaseAdmin: { auth: { getUser: getUserMock }, from: fromMock },
}));
import app from "../../src/app";

const orders = [
  { order_id: "ORD-netflix", items: [{ name: "Netflix Premium 1 mois" }] },
  { order_id: "ORD-snapchat-3", items: [{ name: "Snapchat+ 3 mois", snapchat_username: "client.snap" }] },
  { order_id: "ORD-snapchat-6", items: JSON.stringify([{ name: "Snapchat+ 6 mois" }]) },
  { order_id: "ORD-spotify", items: [{ name: "Spotify Family 1 mois" }] },
];

describe("admin order service filter", () => {
  let query: Record<string, any>;
  beforeEach(() => {
    getUserMock.mockResolvedValue({ data: { user: {
      id: "admin-123", email: "admin@example.com", app_metadata: { role: "admin" },
    } }, error: null });
    query = {};
    for (const method of ["select", "order", "eq", "or", "gte", "lte", "ilike"]) {
      query[method] = vi.fn(() => query);
    }
    query.range = vi.fn(async () => ({ data: orders, count: orders.length, error: null }));
    fromMock.mockReturnValue(query);
  });

  // The database filters and pages (see tests/transaction/admin-orders-service-filter.test.ts).
  it("filters by service in the database before the count and the page", async () => {
    query.range.mockResolvedValueOnce({ data: [orders[2]], count: 2, error: null });
    const response = await request(app).get("/api/admin/all-orders?service=Snapchat&page=2&limit=1")
      .set("Authorization", `Bearer ${adminTestToken("admin-123")}`).expect(200);
    expect(query.ilike).toHaveBeenCalledWith("admin_item_names", "%snapchat%");
    expect(query.range).toHaveBeenCalledWith(1, 1);
    expect(query.order).toHaveBeenLastCalledWith("order_id", { ascending: true });
    expect(response.body).toMatchObject({ total: 2, total_pages: 2, page: 2 });
  });

  it("ignores an unknown service", async () => {
    await request(app).get("/api/admin/all-orders?service=Unknown")
      .set("Authorization", `Bearer ${adminTestToken("admin-123")}`).expect(200);
    expect(query.ilike).not.toHaveBeenCalled();
  });

  it("keeps all services visible without a service filter", async () => {
    const response = await request(app).get("/api/admin/all-orders")
      .set("Authorization", `Bearer ${adminTestToken("admin-123")}`).expect(200);
    expect(response.body.orders).toHaveLength(4);
  });

  it("rejects non-administrators", async () => {
    getUserMock.mockResolvedValue({ data: { user: {
      id: "client-123", email: "client@example.com", app_metadata: {},
    } }, error: null });
    await request(app).get("/api/admin/all-orders?service=Snapchat")
      .set("Authorization", "Bearer test-token").expect(404);
    expect(fromMock).not.toHaveBeenCalled();
  });
});
