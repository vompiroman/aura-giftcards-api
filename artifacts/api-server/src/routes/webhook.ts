import { Router, Request } from "express";
import rateLimit from "express-rate-limit";
import crypto from "crypto";
import { supabaseAdmin as supabase } from "../lib/supabase";
import { notifyAdmin } from "../lib/notifyAdmin";
import { recordPaymentFailure } from "../lib/paymentAlerts";
import { fetchSlickPayInvoice } from "../lib/slickpay";
import { fulfillVerifiedPayment } from "../lib/paymentFulfillment";
import { observeSlickPayPayment, reportDuplicateTransfer } from "../lib/slickpayObservation";
import { observeDeposit } from "../lib/partnerPayments";
import { PARTNER_SCHEMA_READY } from "../config/partnerTiers";

const router = Router();

const webhookLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { xForwardedForHeader: false, default: false },
  message: { error: "Too many requests." },
});

function validSecret(received: unknown): boolean {
  const expected = process.env.WEBHOOK_SECRET || "";
  if (typeof received !== "string" || !received || !expected) return false;
  const a = Buffer.from(received);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function webhookScalar(value: unknown): string {
  if (typeof value === "string" || typeof value === "number") return String(value).trim();
  return "";
}

function webhookMetadata(body: any): Record<string, unknown> {
  const raw = body?.webhook_meta_data ?? body?.meta_data ?? body?.data?.webhook_meta_data;
  if (Array.isArray(raw)) {
    return raw.find((entry) => entry && typeof entry === "object") || {};
  }
  return raw && typeof raw === "object" ? raw : {};
}

// A callback can name an invoice that has no order: an unrelated invoice, a
// forged request, or a paid invoice whose order no longer exists. Only the
// last case needs a person, so the provider decides whether to alert.
async function reportUnknownPaidInvoice(invoiceId: string, orderIdHint: string): Promise<void> {
  let provider;
  try {
    provider = await fetchSlickPayInvoice(invoiceId, 10_000);
  } catch {
    console.warn("Webhook: invoice inconnue non vérifiable auprès de SlickPay.");
    return;
  }
  if (provider.state !== "paid") return;

  const reference = invoiceId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80);
  const orderId = /^ORD-[A-Za-z0-9-]{6,40}$/.test(orderIdHint) ? orderIdHint : undefined;
  const amount = provider.amount === null ? "montant inconnu" : `${provider.amount} DA`;
  await notifyAdmin(
    `Paiement SlickPay confirmé (${amount}) pour la facture ${reference}, mais aucune commande ne correspond. `
      + "Retrouver le client et recréer la commande ou le rembourser.",
    { level: "critical", orderId, dedupeKey: `unknown-paid-invoice-${reference}` },
  );
  void recordPaymentFailure("webhook", orderId || reference);
}

router.post("/webhook", webhookLimiter, async (req, res) => {
  try {
    const receivedSecret = req.headers["x-webhook-secret"]
      ?? req.headers["x-slickpay-signature"]
      ?? req.body?.webhook_signature
      ?? req.body?.data?.webhook_signature
      ?? req.body?.signature;
    const receivedExplicitSecret = webhookScalar(receivedSecret);
    const signatureVerified = validSecret(receivedSecret);
    if (receivedExplicitSecret && !signatureVerified) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    // SlickPay does not consistently echo webhook_signature in production.
    // An unsigned callback is treated only as a wake-up signal: no status or
    // amount from its body is trusted. The invoice is always re-fetched from
    // SlickPay with our server-side API key before any payment transition.
    if (!signatureVerified) {
      console.warn("Webhook received without a verifiable signature; revalidating with SlickPay.");
    }

    const metadata = webhookMetadata(req.body);
    const invoiceObject = req.body?.invoice && typeof req.body.invoice === "object" ? req.body.invoice : null;
    const invoiceId = webhookScalar(
      req.body?.invoice_id
      ?? req.body?.id
      ?? invoiceObject?.id
      ?? req.body?.data?.invoice?.id
      ?? req.body?.invoice
      ?? req.body?.data?.invoice_id
      ?? req.body?.data?.id
      ?? metadata.invoice_id,
    );
    const orderIdParam = webhookScalar(req.body?.order_id ?? req.body?.data?.order_id ?? metadata.order_id);
    
    if (!invoiceId || invoiceId.length > 160) return res.status(400).json({ error: "invoice_id manquant" });

    if (PARTNER_SCHEMA_READY()) {
      const {data:deposit,error:depositError}=await supabase.from("wallet_transactions")
        .select("id,status,provider_invoice_id").eq("provider_invoice_id",invoiceId).eq("kind","DEPOSIT").maybeSingle();
      if (depositError) {
        req.log?.error({code:depositError.code},"Wallet callback lookup failed");
        return res.status(503).json({error:"Vérification du dépôt indisponible."});
      }
      if (deposit) {
        if (signatureVerified && metadata.wallet_deposit_id && metadata.wallet_deposit_id !== deposit.id) {
          return res.status(400).json({error:"Références incohérentes"});
        }
        let depositStatus: string;
        try { depositStatus = await observeDeposit(deposit); }
        catch {
          req.log?.warn({depositId:deposit.id},"Wallet callback verification deferred");
          return res.status(503).json({error:"Vérification du dépôt indisponible."});
        }
        // A blocked deposit is final for SlickPay: acknowledging it stops the
        // retries while the administrator alert is handled on our side.
        if (depositStatus === "BLOCKED") return res.status(200).json({received:true,blocked:true});
        return res.status(200).json({received:true});
      }
    }

    const query = supabase
      .from("orders")
      .select("order_id, assigned_email, customer_user_id, status, payment_status, promo_code_id, renewal_order_id, items, amount, slickpay_invoice_id, payment_confirmation_source")
      .eq("slickpay_invoice_id", invoiceId);

    const { data: order, error: fetchErr } = await query.single();

    if (fetchErr || !order) {
      console.warn("Webhook: invoice inconnue");
      await reportUnknownPaidInvoice(invoiceId, signatureVerified ? orderIdParam : "");
      return res.status(200).json({ received: true });
    }

    if (signatureVerified && orderIdParam && orderIdParam !== order.order_id) {
      return res.status(400).json({ error: "Références incohérentes" });
    }

    if (order.payment_confirmation_source === "baridimob") {
      // The original card link may still be open. Never deliver twice.
      const invoice = await fetchSlickPayInvoice(invoiceId, 10_000);
      if (invoice.state === "paid") {
        await reportDuplicateTransfer(order.order_id);
      }
      return res.json({ received: true, idempotent: true });
    }

    if (order.status === "active" || order.status === "completed") {
      return res.status(200).json({ received: true, idempotent: true });
    }

    const verified = await fetchSlickPayInvoice(invoiceId, 10_000);
    const observation = await observeSlickPayPayment(order.order_id, invoiceId, verified);

    if (observation.duplicateTransfer) return res.json({ received: true, idempotent: true });
    if (observation.result === "amount_missing") {
      await notifyAdmin("Montant SlickPay absent de la vérification. Activation bloquée.", {
        level: "critical",
        orderId: order.order_id,
        dedupeKey: `amount-missing-${order.order_id}`,
      });
      return res.status(200).json({ received: true, amount_unavailable: true });
    }
    if (observation.result === "amount_mismatch") {
      await notifyAdmin("Montant SlickPay différent du montant de commande. Activation bloquée.", {
        level: "critical",
        orderId: order.order_id,
        dedupeKey: `amount-mismatch-${order.order_id}`,
      });
      return res.status(200).json({ received: true, amount_mismatch: true });
    }
    if (verified.state === "paid") {
      const result = await fulfillVerifiedPayment(order, "slickpay_webhook", {
        paymentTransitioned: observation.transitioned,
      });
      return res.status(200).json({
        received: true,
        activated: result.order_status === "active",
        needs_manual: result.order_status === "pending",
        ...result,
      });
    }
    return res.status(200).json({
      received: true,
      verified: true,
      payment_status: observation.payment_status || verified.state,
      order_status: observation.order_status || order.status,
    });
  } catch (err) {
    console.error("Webhook payment processing failed.");
    void recordPaymentFailure("webhook", String(req.body?.order_id || "unknown"));
    await notifyAdmin("Erreur inattendue dans le webhook de paiement.", {
      level: "warning",
    });
    return res.status(500).json({ error: "Erreur interne" });
  }
});

export default router;
