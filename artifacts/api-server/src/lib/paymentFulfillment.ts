import { supabaseAdmin } from "./supabase";
import { notifyAdmin } from "./notifyAdmin";
import { appendAuditLog } from "./auditLog";
import { recordPaymentFailure, resetPaymentFailure } from "./paymentAlerts";
import { clientPromoHash } from "./promos";
import { expiresAtFromItems } from "./payments";
import { deliverActivationNotificationsForOrder } from "../jobs/activationNotificationDelivery";
import { sameOrderOwner } from "./orderOwnership";

export interface PayableOrder {
  order_id: string;
  assigned_email?: string | null;
  customer_user_id?: string | null;
  status: string;
  payment_status: string;
  promo_code_id?: string | null;
  renewal_order_id?: string | null;
  subscription_starts_on?: string | null;
  expires_at?: string | null;
  items: any;
  amount: number;
}

export interface FulfillmentResult {
  payment_status: "paid";
  order_status: "pending" | "active" | "completed";
  expires_at?: string;
  waiting_for_stock?: boolean;
  awaiting_manual_activation?: boolean;
  promo_unavailable?: boolean;
  idempotent?: boolean;
}

type PromoRedemptionOutcome = "reserved" | "over_limit" | "unavailable";

// The code was checked before payment, but its last use or end date can be
// reached while the customer is on the SlickPay page. Once SlickPay has
// verified the payment, the customer has paid the discounted price, so the
// order is activated and the use is recorded even past the limit.
async function recordPaidPromoRedemption(
  promoCodeId: string,
  orderId: string,
  clientHash: string,
): Promise<PromoRedemptionOutcome> {
  // reserve_promo_redemption counts this order's own redemption, so a second
  // confirmation (webhook and customer return, or reconciliation) of a
  // single-use code would otherwise be refused.
  const { data: existing, error: existingError } = await supabaseAdmin.from("promo_redemptions")
    .select("order_id").eq("promo_code_id", promoCodeId).eq("order_id", orderId).maybeSingle();
  if (existingError) return "unavailable";
  if (existing) return "reserved";

  const { data: reserved, error: reserveError } = await supabaseAdmin.rpc("reserve_promo_redemption", {
    p_promo_code_id: promoCodeId,
    p_order_id: orderId,
    p_client_hash: clientHash,
  });
  if (reserveError) return "unavailable";
  if (reserved === true) return "reserved";

  const { error: recordError } = await supabaseAdmin.from("promo_redemptions").upsert(
    { promo_code_id: promoCodeId, order_id: orderId, client_hash: clientHash },
    { onConflict: "promo_code_id,order_id", ignoreDuplicates: true },
  );
  return recordError ? "unavailable" : "over_limit";
}

export async function fulfillVerifiedPayment(
  order: PayableOrder,
  source: "slickpay_return" | "slickpay_webhook" | "slickpay_reconcile" | "partner_wallet" | "baridimob",
  options: { paymentTransitioned: boolean },
): Promise<FulfillmentResult> {
  if (["active", "completed"].includes(order.status) && order.payment_status === "paid") {
    return { payment_status: "paid", order_status: order.status as "active" | "completed", idempotent: true };
  }

  if (typeof options.paymentTransitioned !== "boolean") {
    throw new Error("SLICKPAY_OBSERVATION_REQUIRED");
  }

  // Le paiement a déjà été confirmé par l'observation SlickPay ou le débit
  // atomique du portefeuille ou la confirmation BaridiMob par un administrateur.

  if (order.promo_code_id && source !== "partner_wallet") {
    const promoOutcome = await recordPaidPromoRedemption(order.promo_code_id, order.order_id,
      clientPromoHash(String(order.assigned_email || "")));
    if (promoOutcome === "unavailable") {
      await notifyAdmin(`Paiement confirmé mais code promo indisponible pour ${order.order_id}.`, {
        level: "critical",
        orderId: order.order_id,
        dedupeKey: `promo-reservation-${order.order_id}`,
      });
      return { payment_status: "paid", order_status: "pending", promo_unavailable: true };
    }
    if (promoOutcome === "over_limit") {
      await notifyAdmin(
        `Code promo épuisé ou expiré pendant le paiement de ${order.order_id}. Le client a payé le prix remisé : commande activée et utilisation enregistrée au-delà de la limite.`,
        { level: "warning", orderId: order.order_id, dedupeKey: `promo-over-limit-${order.order_id}` },
      );
    }
  }

  // Notify operations only once the payment has been confirmed. Credentials
  // stay in the encrypted order and the retry job handles delivery failures.
  void deliverActivationNotificationsForOrder(order.order_id, order.items).catch((error) => {
    console.warn("[activation] Immediate credential delivery failed.", { errorName: error?.name });
  });

  let renewalBaseDate: string | Date = new Date();
  if (order.renewal_order_id) {
    const { data: renewedOrder, error: renewedOrderError } = await supabaseAdmin
      .from("orders")
      .select("order_id, customer_user_id, payment_status, status, expires_at")
      .eq("order_id", order.renewal_order_id)
      .maybeSingle();
    if (
      renewedOrderError
      || !renewedOrder
      || !sameOrderOwner(order, renewedOrder)
      || renewedOrder.payment_status !== "paid"
      || !["active", "completed"].includes(String(renewedOrder.status))
    ) {
      throw new Error("RENEWAL_ORDER_INVALID");
    }
    renewalBaseDate = renewedOrder.expires_at || renewalBaseDate;
  }

  const expiresAt = order.subscription_starts_on && order.expires_at || expiresAtFromItems(
    Array.isArray(order.items) ? order.items : [],
    renewalBaseDate,
  );
  const { data: assignment, error: assignmentError } = await supabaseAdmin.rpc("assign_inventory_for_order", {
    p_order_id: order.order_id,
    p_expires_at: expiresAt,
  });

  if (assignmentError) {
    const waitingForStock = assignmentError.message?.includes("OUT_OF_STOCK");
    await notifyAdmin(
      waitingForStock
        ? `Paiement confirmé mais stock Netflix épuisé pour la commande ${order.order_id}.`
        : `Paiement confirmé mais attribution impossible pour ${order.order_id}.`,
      {
        level: waitingForStock ? "critical" : "warning",
        orderId: order.order_id,
        dedupeKey: `assignment-${order.order_id}`,
      },
    );
    void recordPaymentFailure(source === "slickpay_webhook" ? "webhook" : "blocked", order.order_id);
    if (waitingForStock) {
      return { payment_status: "paid", order_status: "pending", waiting_for_stock: true };
    }
    throw assignmentError;
  }

  resetPaymentFailure(source === "slickpay_webhook" ? "webhook" : "blocked", order.order_id);
  const assignmentStatus = String((assignment as any)?.status || "");
  const awaitingManualActivation = assignmentStatus === "awaiting_manual_activation";
  void appendAuditLog({
    action: "order_activation",
    targetType: "order",
    targetId: order.order_id,
    details: { source, awaiting_manual_activation: awaitingManualActivation },
  });
  return awaitingManualActivation
    ? { payment_status: "paid", order_status: "pending", awaiting_manual_activation: true }
    : { payment_status: "paid", order_status: "active", expires_at: expiresAt };
}
