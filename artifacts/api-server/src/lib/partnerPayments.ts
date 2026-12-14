import { supabaseAdmin as db } from "./supabase";
import { fetchSlickPayInvoice, createSlickPayDepositInvoice } from "./slickpay";
import { notifyAdmin } from "./notifyAdmin";

export async function createDeposit(userId: string, email: string, key: string, amount: number) {
  const { data: tx, error } = await db.rpc("begin_wallet_deposit", { p_user:userId, p_key:key, p_amount:amount });
  if (error) throw error;
  if (!tx.create_invoice) {
    if (!tx.payment_url && tx.status === "PENDING") throw new Error("WALLET_INVOICE_IN_PROGRESS");
    return { id:tx.id, status:tx.status, payment_url:tx.status === "PENDING" ? tx.payment_url : null };
  }
  try {
    const invoice = await createSlickPayDepositInvoice(tx.id, email, amount);
    const { data, error: saveError } = await db.from("wallet_transactions")
      .update({ provider_invoice_id:invoice.id, payment_url:invoice.url })
      .eq("id",tx.id).eq("user_id",userId).eq("status","PENDING").is("provider_invoice_id",null).select("id").maybeSingle();
    if (saveError || !data) throw new Error("WALLET_INVOICE_SAVE_FAILED");
    return { id:tx.id, status:"PENDING", payment_url:invoice.url };
  } catch (error) {
    await db.from("wallet_transactions").update({status:"FAILED"}).eq("id",tx.id).eq("user_id",userId)
      .eq("status","PENDING").is("provider_invoice_id",null);
    throw error;
  }
}

function formatDinars(value: unknown): string {
  if (value === null || value === undefined || value === "") return "absent de la réponse SlickPay";
  const amount = Number(value);
  if (!Number.isFinite(amount)) return "illisible";
  return `${amount.toFixed(2).replace(/\.00$/, "")} DA`;
}

export type AmountAlertResult = "sent" | "failed" | "not_needed";

// Sends the single administrator alert of a blocked deposit. The database
// lease guarantees one sender even if the webhook, the partner's manual check
// and the reconciliation job reach the same deposit at once. The message
// carries only the deposit reference and the two amounts: no customer details.
export async function deliverDepositAmountAlert(depositId: string): Promise<AmountAlertResult> {
  const { data: claim, error } = await db.rpc("claim_wallet_amount_alert", { p_id:depositId });
  if (error) throw error;
  if (!claim?.claim) return "not_needed";
  let sent = false;
  try {
    sent = await notifyAdmin(
      "Recharge partenaire bloquée : le montant payé sur SlickPay ne correspond pas au montant attendu. "
        + `Référence du dépôt : ${claim.id}. Montant attendu : ${formatDinars(claim.expected_amount)}. `
        + `Montant reçu : ${formatDinars(claim.received_amount)}. `
        + "Le portefeuille n’a pas été crédité et les paliers ne sont pas débloqués. Vérification manuelle requise.",
      { level:"critical", dedupe:false },
    );
  } finally {
    const { error: finishError } = await db.rpc("finish_wallet_amount_alert", {
      p_id:depositId, p_claim:claim.claim, p_sent:sent,
    });
    if (finishError) throw finishError;
  }
  return sent ? "sent" : "failed";
}

export async function observeDeposit(tx: { id:string; status:string; provider_invoice_id:string | null }) {
  if (tx.status === "BLOCKED") {
    await deliverDepositAmountAlert(tx.id).catch(() => undefined);
    return tx.status;
  }
  if (!tx.provider_invoice_id || tx.status === "CONFIRMED") return tx.status;
  const provider = await fetchSlickPayInvoice(tx.provider_invoice_id, 8000);
  const { data, error } = await db.rpc("observe_wallet_deposit", {
    p_id:tx.id, p_invoice:tx.provider_invoice_id, p_provider_state:provider.state, p_amount:provider.amount,
  });
  if (error) throw error;
  const status = String(data);
  // The block is already durable; a failed alert is retried by reconciliation.
  if (status === "BLOCKED") await deliverDepositAmountAlert(tx.id).catch(() => undefined);
  return status;
}

// A failed alert waits longer after each attempt, and the least attempted
// alerts go first, so alerts Discord keeps refusing cannot hold back the rest.
export async function retryDepositAmountAlerts(limit = 12) {
  const { data, error } = await db.rpc("due_wallet_amount_alerts", { p_limit:limit });
  if (error) throw error;
  let sent = 0;
  let failed = 0;
  for (const id of (data as string[] | null) || []) {
    try {
      const result = await deliverDepositAmountAlert(id);
      if (result === "sent") sent++;
      if (result === "failed") failed++;
    } catch { failed++; }
  }
  return { sent, failed };
}

export async function reconcilePartnerDeposits() {
  const { error: expireError } = await db.rpc("expire_stalled_wallet_deposits");
  if (expireError) throw expireError;
  const { data, error } = await db.from("wallet_transactions").select("id,status,provider_invoice_id")
    .eq("kind","DEPOSIT").in("status",["PENDING","FAILED"]).not("provider_invoice_id","is",null)
    .gt("created_at",new Date(Date.now()-30*86400_000).toISOString())
    .order("checked_at",{ascending:true,nullsFirst:true}).limit(12);
  if (error) throw error;
  let confirmed = 0;
  let blocked = 0;
  let errors = 0;
  for (const tx of data || []) {
    try {
      const status = await observeDeposit(tx);
      if (status === "CONFIRMED") confirmed++;
      if (status === "BLOCKED") blocked++;
    }
    catch {
      errors++;
      await db.from("wallet_transactions").update({checked_at:new Date().toISOString()})
        .eq("id",tx.id).in("status",["PENDING","FAILED"]);
    }
  }
  const alerts = await retryDepositAmountAlerts();
  return { checked:data?.length || 0, confirmed, blocked, alerts_sent:alerts.sent, errors:errors + alerts.failed };
}
