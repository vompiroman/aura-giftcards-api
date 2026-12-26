import { createHash } from "node:crypto";
import type { Response } from "express";
import type { AuthedRequest } from "../middleware/requireAdmin";
import { supabaseAdmin } from "../lib/supabase";
import { fetchSlickPayInvoice } from "../lib/slickpay";
import { durationMonthsFromItems } from "../lib/payments";
import { parseOrderItems } from "../lib/orderItems";
import { fulfillVerifiedPayment } from "../lib/paymentFulfillment";

export const transferColumns = "payment_confirmation_source, payment_confirmed_at, baridimob_received_on, subscription_starts_on, payment_provider_status, slickpay_invoice_id";

type Order = {
  status: string; payment_status: string; amount: number;
  partner_wallet_paid?: boolean; partner_wallet_refunded_at?: string | null;
  payment_confirmation_source: string | null; payment_confirmed_at: string | null;
  payment_provider_status: string | null; slickpay_invoice_id: string | null;
};

export function canConfirmTransfer(order: Order) {
  return order.status === "pending" && order.payment_status === "unpaid"
    && Number(order.amount) > 0 && !order.partner_wallet_paid && !order.partner_wallet_refunded_at
    && !order.payment_confirmation_source && !order.payment_confirmed_at
    && order.payment_provider_status !== "paid" && !order.slickpay_invoice_id?.startsWith("pending:");
}

export async function confirmBaridiMob(req: AuthedRequest, res: Response) {
  const { order_id, amount, reference, verified, received_on } = req.body ?? {};
  // Old clients omit the date. The existing RPC defaults to today in Algiers.
  if (received_on !== undefined) {
    const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Africa/Algiers" }).format(new Date());
    if (typeof received_on !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(received_on)
        || received_on < "0001-01-01" || received_on > today || !Number.isFinite(Date.parse(received_on))
        || new Date(received_on).toISOString().slice(0, 10) !== received_on) {
      return res.status(400).json({ error: "Date de réception invalide ou future." });
    }
  }
  if (typeof order_id !== "string" || !/^ORD-[A-Za-z0-9-]{6,40}$/.test(order_id)
      || verified !== true || typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0
      || typeof reference !== "string" || !/^[a-zA-Z0-9 /_-]{4,80}$/.test(reference)) {
    return res.status(400).json({ error: "Vérifie la commande, le montant reçu et la référence du virement." });
  }
  const normalized = reference.replace(/[ /_-]/g, "").toUpperCase();
  if (normalized.length < 4 || normalized.length > 64) {
    return res.status(400).json({ error: "Référence de virement invalide." });
  }

  try {
    const { data: order, error } = await supabaseAdmin.from("orders")
      .select(`status, payment_status, amount, items, activation_revision, partner_wallet_paid, partner_wallet_refunded_at, ${transferColumns}`)
      .eq("order_id", order_id).maybeSingle();
    if (error) throw error;
    if (!order || !canConfirmTransfer(order) || Number(order.amount) !== amount) {
      return res.status(409).json({ error: "Commande indisponible ou montant incorrect. Actualise la liste." });
    }

    // A checkout may already have opened the card payment page.
    if (order.slickpay_invoice_id != null) {
      const invoice = await fetchSlickPayInvoice(order.slickpay_invoice_id, 10_000).catch(() => null);
      if (!invoice || !["unpaid", "failed"].includes(invoice.state)) {
        return res.status(409).json({ error: "Vérifie la facture SlickPay avant de confirmer le virement." });
      }
    }

    const { data, error: paymentError } = await supabaseAdmin.rpc("confirm_baridimob_subscription", {
      p_received_on: received_on ?? null, p_revision: order.activation_revision,
      p_months: durationMonthsFromItems(parseOrderItems(order.items)),
      p_order_id: order_id, p_amount: amount, p_admin: req.adminUserId,
      p_reference_hash: createHash("sha256").update(normalized).digest("hex"),
      p_invoice_id: order.slickpay_invoice_id,
    });
    if (paymentError || !data) throw paymentError;
    if (data.result === "invalid_date") {
      return res.status(400).json({ error: "Date de réception invalide ou future." });
    }
    if (data.result === "duplicate") {
      return res.status(409).json({ error: "Cette référence de virement a déjà été utilisée." });
    }
    if (data.result !== "confirmed") {
      return res.status(409).json({ error: "La commande a changé. Actualise la page et réessaie." });
    }

    // Historical payments must not consume current stock or transfer an expired profile.
    if (Date.parse(data.order.expires_at) <= Date.now()) {
      return res.json({ payment_status: "paid", order_status: "pending", subscription_expired: true, expires_at: data.order.expires_at });
    }
    // A fulfillment problem must never invite the operator to book the payment again.
    try {
      const result = await fulfillVerifiedPayment(data.order, "baridimob", { paymentTransitioned: true });
      return res.json(result);
    } catch {
      req.log?.error({ orderId: order_id }, "BaridiMob payment recorded, fulfillment needs review");
      return res.status(202).json({ payment_status: "paid", order_status: "pending", fulfillment_review: true });
    }
  } catch {
    req.log?.error({ orderId: order_id }, "BaridiMob payment verification unavailable");
    return res.status(503).json({ error: "Confirmation indisponible. Vérifie le statut avant de réessayer." });
  }
}
