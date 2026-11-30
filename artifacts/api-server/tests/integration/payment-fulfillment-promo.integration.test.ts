import { beforeEach, describe, expect, it, vi } from "vitest";

const { fromMock, rpcMock, notifyAdminMock } = vi.hoisted(() => ({
  fromMock: vi.fn(),
  rpcMock: vi.fn(),
  notifyAdminMock: vi.fn(),
}));

vi.mock("../../src/lib/supabase", () => ({ supabaseAdmin: { from: fromMock, rpc: rpcMock } }));
vi.mock("../../src/lib/notifyAdmin", () => ({ notifyAdmin: notifyAdminMock }));
vi.mock("../../src/lib/auditLog", () => ({ appendAuditLog: vi.fn() }));
vi.mock("../../src/lib/paymentAlerts", () => ({ recordPaymentFailure: vi.fn(), resetPaymentFailure: vi.fn() }));
vi.mock("../../src/lib/promos", () => ({ clientPromoHash: vi.fn(() => "client-hash") }));
vi.mock("../../src/jobs/activationNotificationDelivery", () => ({
  deliverActivationNotificationsForOrder: vi.fn(async () => undefined),
}));

import { fulfillVerifiedPayment } from "../../src/lib/paymentFulfillment";

const PROMO_ID = "11111111-1111-4111-8111-111111111111";
const order = {
  order_id: "ORD-promo-0001",
  assigned_email: "client@example.com",
  customer_user_id: "user-123",
  status: "pending",
  payment_status: "paid",
  promo_code_id: PROMO_ID,
  renewal_order_id: null,
  items: [{ name: "Netflix Premium 1 mois", quantity: 1 }],
  amount: 540,
};

let existingRedemption: Record<string, unknown> | null;
let upsertMock: ReturnType<typeof vi.fn>;

function promoRedemptionsTable() {
  const builder: Record<string, any> = {};
  builder.select = vi.fn(() => builder);
  builder.eq = vi.fn(() => builder);
  builder.maybeSingle = vi.fn(async () => ({ data: existingRedemption, error: null }));
  builder.upsert = upsertMock;
  return builder;
}

function reserveReturns(result: { data: unknown; error: unknown }) {
  rpcMock.mockImplementation(async (name: string) => {
    if (name === "reserve_promo_redemption") return result;
    if (name === "assign_inventory_for_order") return { data: { status: "assigned" }, error: null };
    return { data: null, error: null };
  });
}

const reserveCalls = () => rpcMock.mock.calls.filter(([name]) => name === "reserve_promo_redemption");
const assignCalls = () => rpcMock.mock.calls.filter(([name]) => name === "assign_inventory_for_order");

describe("code promo d'une commande payée", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    existingRedemption = null;
    upsertMock = vi.fn(async () => ({ error: null }));
    fromMock.mockImplementation((table: string) => {
      if (table !== "promo_redemptions") throw new Error(`Table inattendue : ${table}`);
      return promoRedemptionsTable();
    });
  });

  it("réserve l'utilisation puis active la commande", async () => {
    reserveReturns({ data: true, error: null });

    const result = await fulfillVerifiedPayment(order, "slickpay_webhook", { paymentTransitioned: true });

    expect(result.order_status).toBe("active");
    expect(reserveCalls()).toHaveLength(1);
    expect(upsertMock).not.toHaveBeenCalled();
    expect(notifyAdminMock).not.toHaveBeenCalled();
  });

  it("réutilise la réservation existante lors d'une seconde confirmation du même paiement", async () => {
    existingRedemption = { order_id: order.order_id };
    // With a single-use code the SQL function would count this order and refuse.
    reserveReturns({ data: false, error: null });

    const result = await fulfillVerifiedPayment(order, "slickpay_return", { paymentTransitioned: false });

    expect(result.order_status).toBe("active");
    expect(reserveCalls()).toHaveLength(0);
    expect(notifyAdminMock).not.toHaveBeenCalled();
  });

  it("active quand même une commande payée dont le code s'est épuisé pendant le paiement", async () => {
    reserveReturns({ data: false, error: null });

    const result = await fulfillVerifiedPayment(order, "slickpay_webhook", { paymentTransitioned: true });

    expect(result).toMatchObject({ payment_status: "paid", order_status: "active" });
    expect(result.promo_unavailable).toBeUndefined();
    expect(assignCalls()).toHaveLength(1);
    expect(upsertMock).toHaveBeenCalledWith(
      { promo_code_id: PROMO_ID, order_id: order.order_id, client_hash: "client-hash" },
      { onConflict: "promo_code_id,order_id", ignoreDuplicates: true },
    );
    expect(notifyAdminMock).toHaveBeenCalledWith(expect.stringContaining("commande activée"),
      expect.objectContaining({ level: "warning", orderId: order.order_id }));
  });

  it("bloque et alerte si la réservation échoue sur une erreur de base", async () => {
    reserveReturns({ data: null, error: { code: "57014" } });

    const result = await fulfillVerifiedPayment(order, "slickpay_webhook", { paymentTransitioned: true });

    expect(result).toMatchObject({ order_status: "pending", promo_unavailable: true });
    expect(assignCalls()).toHaveLength(0);
    expect(notifyAdminMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ level: "critical" }));
  });

  it("bloque et alerte si l'utilisation dépassée ne peut pas être enregistrée", async () => {
    reserveReturns({ data: false, error: null });
    upsertMock = vi.fn(async () => ({ error: { code: "57014" } }));

    const result = await fulfillVerifiedPayment(order, "slickpay_webhook", { paymentTransitioned: true });

    expect(result).toMatchObject({ order_status: "pending", promo_unavailable: true });
    expect(assignCalls()).toHaveLength(0);
  });
});
