import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureDatabase, openPaymentDatabase } from "./postgres";

const boundary = vi.hoisted(() => ({ getUser: vi.fn(), from: vi.fn(), rpc: vi.fn(), notifyAdmin: vi.fn() }));

vi.mock("../../src/lib/supabase", () => ({
  supabase: boundary,
  supabaseAdmin: boundary,
  supabaseAuth: { auth: { getUser: boundary.getUser } },
}));
vi.mock("../../src/lib/notifyAdmin", () => ({ notifyAdmin: boundary.notifyAdmin }));
vi.mock("../../src/lib/auditLog", () => ({ appendAuditLog: vi.fn() }));

import app from "../../src/app";
import { runPaymentReconciliation } from "../../src/jobs/paymentReconciliation";
import { retryDepositAmountAlerts } from "../../src/lib/partnerPayments";

const partner = { id: randomUUID(), email: "partner@example.invalid" };
const partnerSession = { Authorization: "Bearer fixture-partner" };
const fixtureWebhook = { "x-webhook-secret": "local-payment-test" };
const invoicesPath = "/api/v2/users/invoices";
const invoices = new Map<string, { amount: number | null; paid: boolean }>();
const quietLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
let db: Awaited<ReturnType<typeof openPaymentDatabase>>;

const webhook = (invoice: string) => request(app).post("/api/webhook").set(fixtureWebhook).send({ invoice_id: invoice });
const verify = (id: string) => request(app).post(`/api/partner/wallet/deposits/${id}/verify`).set(partnerSession).send({});
const deliveredAlerts = () => boundary.notifyAdmin.mock.settledResults.filter(result => result.type === "fulfilled" && result.value === true).length;

async function as<T>(role: "service_role" | "postgres", run: () => Promise<T>): Promise<T> {
  await db.exec(role === "postgres" ? "reset role" : "set role service_role");
  try { return await run(); } finally { await db.exec("set role service_role"); }
}

async function newPartnerDeposit(amount: number, provider: { amount: number | null; paid: boolean }) {
  const invoice = `invoice-${randomUUID()}`;
  await as("postgres", () => db.query("update public.partner_accounts set wallet_balance=0, has_unlocked_tiers=false, partner_tier='LOCKED' where user_id=$1", [partner.id]));
  const { id } = (await db.query(
    "insert into public.wallet_transactions(user_id,kind,status,amount,request_key,provider_invoice_id) values ($1,'DEPOSIT','PENDING',$2,$3,$4) returning id",
    [partner.id, amount, randomUUID(), invoice],
  )).rows[0] as { id: string };
  invoices.set(invoice, provider);
  return { id, invoice };
}

// Moves the next permitted attempt into the past, as if the delay had elapsed.
async function expireAlertDelay(ids: string[]) {
  await as("postgres", () => db.query(
    "update public.wallet_transactions set amount_alert_claimed_until = now() - interval '1 second' where id = any($1::uuid[]) and amount_alert_claim is null",
    [ids],
  ));
}

async function blockWithoutAlert(amount: number, received: number, minutesAgo: number) {
  const { id, invoice } = await newPartnerDeposit(amount, { amount: received, paid: true });
  await db.query("select public.observe_wallet_deposit($1,$2,'paid',$3)", [id, invoice, received]);
  await as("postgres", () => db.query(
    "update public.wallet_transactions set blocked_at = now() - make_interval(mins => $2) where id=$1",
    [id, minutesAgo],
  ));
  return id;
}

async function depositState(id: string) {
  const tx = (await db.query(
    "select status, provider_amount, blocked_at is not null as blocked, amount_alert_sent_at is not null as alerted, amount_alert_attempts as attempts, balance_after from public.wallet_transactions where id=$1",
    [id],
  )).rows[0];
  const account = (await db.query(
    "select wallet_balance, has_unlocked_tiers, partner_tier from public.partner_accounts where user_id=$1",
    [partner.id],
  )).rows[0];
  return { ...tx, ...account } as Record<string, unknown>;
}

describe("Recharges partenaires : montant SlickPay incorrect", () => {
  beforeAll(async () => {
    db = await openPaymentDatabase(process.env.PGLITE_ENTRY!);
    const fixture = fixtureDatabase(db);
    boundary.from.mockImplementation(fixture.from);
    boundary.rpc.mockImplementation(fixture.rpc);
    await db.query("insert into auth.users(id,email,email_confirmed_at) values ($1,$2,now())", [partner.id, partner.email]);
    await db.query("insert into public.partner_accounts(user_id,partner_status) values ($1,'APPROVED')", [partner.id]);
    await db.exec("grant usage on schema public to service_role; set role service_role");
  }, 25_000);

  afterAll(async () => { await db?.close(); });

  beforeEach(() => {
    vi.stubEnv("PARTNER_PROGRAM_ENABLED", "true");
    vi.stubEnv("SLICKPAY_SANDBOX", "true");
    vi.stubEnv("SLICKPAY_PUBLIC_KEY", "fixture-only");
    vi.stubEnv("WEBHOOK_SECRET", fixtureWebhook["x-webhook-secret"]);
    boundary.notifyAdmin.mockReset();
    boundary.notifyAdmin.mockResolvedValue(true);
    boundary.getUser.mockImplementation(async (token: string) => ({
      data: { user: token === "fixture-partner" ? partner : null },
      error: null,
    }));
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, options?: RequestInit) => {
      const url = new URL(input);
      if (url.origin !== "https://devapi.slick-pay.com" || !url.pathname.startsWith(`${invoicesPath}/`) || options?.method) {
        throw new Error("The fixture only allows reading a SlickPay invoice");
      }
      const invoice = invoices.get(url.pathname.slice(invoicesPath.length + 1));
      if (!invoice) return new Response("", { status: 404 });
      return Response.json({ data: { amount: invoice.amount, payment_status: invoice.paid ? "paid" : "pending" } });
    }));
  });
  afterEach(() => { invoices.clear(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it("crédite un montant exact sans alerte et débloque les paliers", async () => {
    const { id, invoice } = await newPartnerDeposit(3000, { amount: 3000, paid: true });
    const receipt = await webhook(invoice).expect(200);
    expect(receipt.body).toEqual({ received: true });
    expect(await depositState(id)).toMatchObject({
      status: "CONFIRMED", blocked: false, alerted: false, wallet_balance: "3000.00", has_unlocked_tiers: true, partner_tier: "STARTER",
    });
    expect(boundary.notifyAdmin).not.toHaveBeenCalled();
  });

  it("bloque un montant incorrect, alerte une seule fois et ne crédite jamais, même rejoué", async () => {
    const { id, invoice } = await newPartnerDeposit(3000, { amount: 2500, paid: true });
    const receipt = await webhook(invoice).expect(200);
    expect(receipt.body).toEqual({ received: true, blocked: true });
    expect(await depositState(id)).toMatchObject({
      status: "BLOCKED", provider_amount: "2500.00", blocked: true, alerted: true, attempts: 1,
      balance_after: null, wallet_balance: "0.00", has_unlocked_tiers: false, partner_tier: "LOCKED",
    });
    expect(boundary.notifyAdmin).toHaveBeenCalledTimes(1);
    const [message, options] = boundary.notifyAdmin.mock.calls[0];
    expect(message).toContain(`Référence du dépôt : ${id}`);
    expect(message).toContain("Montant attendu : 3000 DA");
    expect(message).toContain("Montant reçu : 2500 DA");
    expect(message).not.toContain(partner.email);
    expect(message).not.toContain(partner.id);
    expect(message).not.toContain(invoice);
    expect(options).toEqual({ level: "critical", dedupe: false });

    // SlickPay replays the callback, then even reports the expected amount.
    await webhook(invoice).expect(200);
    invoices.set(invoice, { amount: 3000, paid: true });
    expect((await webhook(invoice).expect(200)).body).toEqual({ received: true, blocked: true });
    expect((await verify(id).expect(200)).body).toEqual({ status: "BLOCKED" });
    await runPaymentReconciliation(quietLog);
    expect(boundary.notifyAdmin).toHaveBeenCalledTimes(1);
    expect(await depositState(id)).toMatchObject({ status: "BLOCKED", wallet_balance: "0.00", has_unlocked_tiers: false, partner_tier: "LOCKED" });
  });

  it("bloque un paiement confirmé sans montant", async () => {
    const { id, invoice } = await newPartnerDeposit(3000, { amount: null, paid: true });
    expect((await verify(id).expect(200)).body).toEqual({ status: "BLOCKED" });
    expect(await depositState(id)).toMatchObject({ status: "BLOCKED", provider_amount: null, alerted: true, wallet_balance: "0.00", has_unlocked_tiers: false });
    expect(boundary.notifyAdmin).toHaveBeenCalledTimes(1);
    expect(boundary.notifyAdmin.mock.calls[0][0]).toContain("Montant reçu : absent de la réponse SlickPay");
    await webhook(invoice).expect(200);
    expect(boundary.notifyAdmin).toHaveBeenCalledTimes(1);
  });

  it("n'envoie qu'une alerte quand le webhook, la vérification manuelle et le rapprochement se croisent", async () => {
    const { id, invoice } = await newPartnerDeposit(5000, { amount: 500, paid: true });
    const [first, second, manual] = await Promise.all([
      webhook(invoice), webhook(invoice), verify(id), runPaymentReconciliation(quietLog),
    ]);
    expect([first.status, second.status, manual.status]).toEqual([200, 200, 200]);
    expect(manual.body).toEqual({ status: "BLOCKED" });
    expect(boundary.notifyAdmin).toHaveBeenCalledTimes(1);
    expect(await depositState(id)).toMatchObject({ status: "BLOCKED", alerted: true, attempts: 1, wallet_balance: "0.00", partner_tier: "LOCKED" });
  });

  it("garde le dépôt bloqué après un échec d'envoi et retente l'alerte au rapprochement", async () => {
    const { id, invoice } = await newPartnerDeposit(3000, { amount: 2999, paid: true });
    boundary.notifyAdmin.mockResolvedValueOnce(false);
    expect((await webhook(invoice).expect(200)).body).toEqual({ received: true, blocked: true });
    expect(await depositState(id)).toMatchObject({ status: "BLOCKED", alerted: false, attempts: 1, wallet_balance: "0.00", has_unlocked_tiers: false });
    expect(deliveredAlerts()).toBe(0);

    // The next attempt waits a minute: neither the operations wake-up nor an
    // immediate reconciliation sees the alert yet.
    const dueQuery = "select count(*)::int as count from public.wallet_transactions where id=$1 and status='BLOCKED' and amount_alert_sent_at is null and (amount_alert_claimed_until is null or amount_alert_claimed_until <= now())";
    expect((await db.query(dueQuery, [id])).rows[0].count).toBe(0);
    await runPaymentReconciliation(quietLog);
    expect(boundary.notifyAdmin).toHaveBeenCalledTimes(1);

    // Once the delay has passed, the scheduled operations wake-up sees it.
    await expireAlertDelay([id]);
    expect((await db.query(dueQuery, [id])).rows[0].count).toBe(1);

    const summary = await runPaymentReconciliation(quietLog);
    expect(summary).toMatchObject({ errors: 0 });
    expect(deliveredAlerts()).toBe(1);
    expect(await depositState(id)).toMatchObject({ status: "BLOCKED", alerted: true, attempts: 2, wallet_balance: "0.00" });
    await runPaymentReconciliation(quietLog);
    await webhook(invoice).expect(200);
    expect(boundary.notifyAdmin).toHaveBeenCalledTimes(2);
    expect(deliveredAlerts()).toBe(1);
  });

  it("refuse de terminer une alerte avec un bail expiré ou étranger", async () => {
    const { id } = await newPartnerDeposit(3000, { amount: 1, paid: true });
    await db.query("select public.observe_wallet_deposit($1,(select provider_invoice_id from public.wallet_transactions where id=$1),'paid',1)", [id]);
    const claim = (await db.query("select public.claim_wallet_amount_alert($1) as claim", [id])).rows[0].claim as { claim: string };
    expect((await db.query("select public.claim_wallet_amount_alert($1) as claim", [id])).rows[0].claim).toBeNull();
    expect((await db.query("select public.finish_wallet_amount_alert($1,$2,true) as done", [id, randomUUID()])).rows[0].done).toBe(false);
    expect((await db.query("select public.finish_wallet_amount_alert($1,$2,true) as done", [id, claim.claim])).rows[0].done).toBe(true);
    expect((await db.query("select public.finish_wallet_amount_alert($1,$2,true) as done", [id, claim.claim])).rows[0].done).toBe(false);
    expect((await db.query("select public.claim_wallet_amount_alert($1) as claim", [id])).rows[0].claim).toBeNull();
  });

  // A01 : une panne durable sur les 12 plus anciennes alertes ne doit pas
  // retarder les suivantes, et les nouvelles tentatives sont espacées.
  it("traite tout le lot quand les 12 plus anciennes alertes échouent durablement", async () => {
    const ids: string[] = [];
    for (let index = 0; index < 14; index++) ids.push(await blockWithoutAlert(3000, 1000 + index, 600 - index));
    const refused = new Set(ids.slice(0, 12));
    const referenceOf = (message: string) => ids.find(id => message.includes(id));
    const attemptsBy = () => {
      const counts = new Map<string, number>();
      for (const [message] of boundary.notifyAdmin.mock.calls) {
        const id = referenceOf(String(message));
        if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
      }
      return counts;
    };
    boundary.notifyAdmin.mockImplementation(async (message: string) => !refused.has(referenceOf(message) ?? ""));

    // First run: the 12 oldest are tried and refused.
    await runPaymentReconciliation(quietLog);
    expect([...attemptsBy().keys()].sort()).toEqual(ids.slice(0, 12).sort());

    // Second run, right after: the refused ones wait, the remaining two go out.
    await runPaymentReconciliation(quietLog);
    for (const id of ids.slice(12)) expect(await depositState(id)).toMatchObject({ alerted: true, attempts: 1 });

    // Nothing is retried while the delay runs.
    const before = boundary.notifyAdmin.mock.calls.length;
    await runPaymentReconciliation(quietLog);
    expect(boundary.notifyAdmin.mock.calls.length).toBe(before);
    const delays = (await db.query(
      "select round(extract(epoch from amount_alert_claimed_until - now()) / 60)::int as minutes from public.wallet_transactions where id = any($1::uuid[])",
      [ids.slice(0, 12)],
    )).rows.map(row => row.minutes);
    expect(new Set(delays)).toEqual(new Set([1]));

    // A second refusal doubles the delay.
    await expireAlertDelay(ids.slice(0, 12));
    await runPaymentReconciliation(quietLog);
    const doubled = (await db.query(
      "select round(extract(epoch from amount_alert_claimed_until - now()) / 60)::int as minutes, amount_alert_attempts as attempts from public.wallet_transactions where id=$1",
      [ids[0]],
    )).rows[0];
    expect(doubled).toEqual({ minutes: 2, attempts: 2 });

    // Discord is back: two concurrent retry passes send each alert exactly once.
    refused.clear();
    await expireAlertDelay(ids.slice(0, 12));
    const passes = await Promise.all([retryDepositAmountAlerts(), retryDepositAmountAlerts()]);
    expect(passes[0].sent + passes[1].sent).toBe(12);
    expect(passes[0].failed + passes[1].failed).toBe(0);
    const delivered = new Map<string, number>();
    boundary.notifyAdmin.mock.settledResults.forEach((result, index) => {
      const id = referenceOf(String(boundary.notifyAdmin.mock.calls[index][0]));
      if (id && result.type === "fulfilled" && result.value === true) delivered.set(id, (delivered.get(id) ?? 0) + 1);
    });
    expect(delivered.size).toBe(14);
    expect([...delivered.values()].every(count => count === 1)).toBe(true);

    // The deposits stay blocked and nothing was credited.
    for (const id of ids) {
      expect(await depositState(id)).toMatchObject({ status: "BLOCKED", alerted: true, balance_after: null, wallet_balance: "0.00", has_unlocked_tiers: false });
    }
    await runPaymentReconciliation(quietLog);
    expect(boundary.notifyAdmin.mock.settledResults.filter(result => result.type === "fulfilled" && result.value === true).length).toBe(14);
  });

  it("plafonne l'attente entre deux tentatives à une heure", async () => {
    const id = await blockWithoutAlert(3000, 10, 1);
    await as("postgres", () => db.query("update public.wallet_transactions set amount_alert_attempts = 20 where id=$1", [id]));
    const claim = (await db.query("select public.claim_wallet_amount_alert($1) as claim", [id])).rows[0].claim as { claim: string };
    expect((await db.query("select public.finish_wallet_amount_alert($1,$2,false) as done", [id, claim.claim])).rows[0].done).toBe(true);
    const wait = (await db.query(
      "select round(extract(epoch from amount_alert_claimed_until - now()) / 60)::int as minutes from public.wallet_transactions where id=$1",
      [id],
    )).rows[0].minutes;
    expect(wait).toBe(60);
    expect((await db.query("select public.due_wallet_amount_alerts(12) as due", [])).rows[0].due).not.toContain(id);
  });
});
