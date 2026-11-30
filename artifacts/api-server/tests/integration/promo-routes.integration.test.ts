import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { fromMock, rpcMock } = vi.hoisted(() => ({ fromMock: vi.fn(), rpcMock: vi.fn() }));

vi.mock("../../src/lib/supabase", () => ({
  supabaseAdmin: { from: fromMock, rpc: rpcMock },
  supabaseAuth: {
    auth: {
      getUser: vi.fn(async () => ({
        data: { user: { id: "33333333-3333-4333-8333-333333333333", email: "client@example.com" } },
        error: null,
      })),
    },
  },
}));
vi.mock("../../src/middleware/requireAdmin", () => ({
  requireAdmin: (req: any, _res: any, next: any) => {
    req.adminUserId = "22222222-2222-4222-8222-222222222222";
    next();
  },
}));
vi.mock("../../src/lib/auditLog", () => ({ appendAuditLog: vi.fn() }));

import promosRouter from "../../src/routes/promos";

const promo = {
  id: "11111111-1111-4111-8111-111111111111",
  code_prefix: "AURA",
  discount_type: "percentage",
  discount_value: 10,
  starts_at: null,
  ends_at: null,
  max_uses: 100,
  max_uses_per_client: 1,
  services: ["netflix"],
  active: true,
  created_at: "2026-07-26T00:00:00.000Z",
  created_by: "22222222-2222-4222-8222-222222222222",
};

describe("admin promo contract", () => {
  beforeEach(() => {
    fromMock.mockReset();
    rpcMock.mockReset();
    rpcMock.mockImplementation(async (name: string) => ({
      data: name === "get_admin_promo_stats"
        ? [{
            promo_code_id: promo.id,
            sales_count: 3,
            revenue_amount: 1620,
            gross_revenue: 1800,
            discount_total: 180,
            last_used_at: "2026-07-29T10:00:00.000Z",
          }]
        : [{ total_uses: 0, client_uses: 0 }],
      error: null,
    }));
  });

  it("returns masked codes and paid-sales statistics without redemption details", async () => {
    fromMock.mockReturnValueOnce({
      select: vi.fn(() => ({
        order: vi.fn(async () => ({ data: [promo], error: null })),
      })),
    });
    const app = express();
    app.use(express.json(), promosRouter);

    const response = await request(app).get("/admin/promo-codes").expect(200);
    expect(response.body.promo_codes[0]).toMatchObject({
      id: promo.id,
      masked_code: "AURA••••",
      usage_count: 3,
      sales_count: 3,
      revenue_amount: 1620,
      discount_total: 180,
    });
    expect(response.body.promo_codes[0]).not.toHaveProperty("promo_redemptions");
    expect(response.body.promo_codes[0]).not.toHaveProperty("code_hash");
  });

  it("validates all editable values before updating a promo", async () => {
    fromMock
      .mockReturnValueOnce({
        select: vi.fn(() => ({
          eq: vi.fn(() => ({
            single: vi.fn(async () => ({ data: promo, error: null })),
          })),
        })),
      })
      .mockReturnValueOnce({
        update: vi.fn(() => ({
          eq: vi.fn(() => ({
            select: vi.fn(() => ({
              single: vi.fn(async () => ({ data: { ...promo, active: false }, error: null })),
            })),
          })),
        })),
      });
    const app = express();
    app.use(express.json(), promosRouter);

    const response = await request(app)
      .patch("/admin/promo-codes")
      .send({ id: promo.id, active: false })
      .expect(200);
    expect(response.body.promo_code).toMatchObject({
      id: promo.id,
      active: false,
      masked_code: "AURA••••",
      sales_count: 3,
    });
  });

  it("rejects an invalid percentage update before touching the database", async () => {
    fromMock.mockReturnValueOnce({
      select: vi.fn(() => ({
        eq: vi.fn(() => ({
          single: vi.fn(async () => ({ data: promo, error: null })),
        })),
      })),
    });
    const app = express();
    app.use(express.json(), promosRouter);

    await request(app)
      .patch(`/admin/promo-codes/${promo.id}`)
      .send({ discount_value: 101 })
      .expect(400);
  });

  it("validates a promo server-side without reserving usage", async () => {
    fromMock.mockReturnValueOnce({
      select: vi.fn(() => ({
        eq: vi.fn(() => ({
          eq: vi.fn(() => ({
            single: vi.fn(async () => ({
              data: {
                id: promo.id,
                discount_type: "percentage",
                discount_value: 10,
                starts_at: null,
                ends_at: null,
                max_uses: 10,
                max_uses_per_client: 1,
                services: ["netflix"],
                active: true,
              },
              error: null,
            })),
          })),
        })),
      })),
    });
    const app = express();
    app.use(express.json(), promosRouter);

    const response = await request(app)
      .post("/validate-promo")
      .set("Authorization", "Bearer valid-token")
      .send({ code: "AURA10", items: [{ name: "Netflix Premium 1 mois", quantity: 1 }] })
      .expect(200);
    expect(response.body).toMatchObject({
      valid: true,
      discount_amount: 60,
      total: 540,
      subtotal: 600,
    });
  });
});

describe("code promo couvrant toute la commande", () => {
  const fullPromo = {
    id: promo.id, discount_type: "percentage", discount_value: 100, starts_at: null, ends_at: null,
    max_uses: 10, max_uses_per_client: 1, services: ["netflix"], active: true,
  };
  const promoQuery = () => ({
    select: vi.fn(() => ({ eq: vi.fn(() => ({ eq: vi.fn(() => ({ single: vi.fn(async () => ({ data: fullPromo, error: null })) })) })) })),
  });
  const partnerQuery = (status: string | null) => ({
    select: vi.fn(() => ({ eq: vi.fn(() => ({
      maybeSingle: vi.fn(async () => ({ data: status ? { partner_status: status } : null, error: null })),
    })) })),
  });
  const validate = () => {
    const app = express();
    app.use(express.json(), promosRouter);
    return request(app).post("/validate-promo").set("Authorization", "Bearer valid-token")
      .send({ code: "OFFERT100", items: [{ name: "Netflix Premium 1 mois", quantity: 1 }] });
  };

  beforeEach(() => {
    fromMock.mockReset();
    rpcMock.mockReset();
    rpcMock.mockResolvedValue({ data: [{ total_uses: 0, client_uses: 0 }], error: null });
  });
  afterEach(() => vi.unstubAllEnvs());

  it("refuse le code pour un client standard, qui ne pourrait pas payer 0 DA en ligne", async () => {
    fromMock.mockImplementation((table: string) => table === "promo_codes" ? promoQuery() : partnerQuery(null));

    const response = await validate().expect(400);

    expect(response.body).toMatchObject({ valid: false, code: "PROMO_COVERS_TOTAL" });
  });

  it("refuse aussi un partenaire non approuvé", async () => {
    vi.stubEnv("PARTNER_PROGRAM_ENABLED", "true");
    fromMock.mockImplementation((table: string) => table === "promo_codes" ? promoQuery() : partnerQuery("PENDING"));

    await validate().expect(400);
  });

  it("accepte le code pour un partenaire approuvé, qui paie 0 DA avec son portefeuille", async () => {
    vi.stubEnv("PARTNER_PROGRAM_ENABLED", "true");
    fromMock.mockImplementation((table: string) => table === "promo_codes" ? promoQuery() : partnerQuery("APPROVED"));

    const response = await validate().expect(200);

    expect(response.body).toMatchObject({ valid: true, total: 0, discount_amount: 600 });
  });
});
