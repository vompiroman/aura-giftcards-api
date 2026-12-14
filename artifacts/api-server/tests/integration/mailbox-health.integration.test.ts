import crypto from "crypto";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adminTestToken } from "./helpers/admin-session";

const mocks = vi.hoisted(() => ({ getUser: vi.fn(), checkMailboxHealth: vi.fn() }));

vi.mock("../../src/lib/supabase", () => ({
  supabase: { auth: { getUser: mocks.getUser } },
  supabaseAuth: { auth: { getUser: mocks.getUser } },
  supabaseAdmin: { auth: { getUser: mocks.getUser } },
}));
vi.mock("../../src/jobs/imapCleanup", () => ({
  runCleanupCycle: vi.fn(async () => undefined),
  checkMailboxHealth: mocks.checkMailboxHealth,
}));

import app from "../../src/app";

// A11 : le jeton de santé IMAP est comparé en temps constant et une requête
// non autorisée reçoit toujours 404, sans que le jeton apparaisse dans les logs.
const healthToken = "fixture-health-token-0123456789";
const health = () => request(app).get("/api/health/mailbox");
const admin = { id: "admin-a11", email: "admin@example.invalid", app_metadata: { role: "admin" } };

describe("santé IMAP : contrôle du jeton", () => {
  beforeEach(() => {
    vi.stubEnv("HEALTH_TOKEN", healthToken);
    mocks.checkMailboxHealth.mockResolvedValue(undefined);
    mocks.getUser.mockResolvedValue({ data: { user: null }, error: { message: "invalid" } });
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("accepte le jeton exact et le compare en temps constant", async () => {
    const compare = vi.spyOn(crypto, "timingSafeEqual");
    await expect(health().set("x-health-token", healthToken).expect(200)).resolves.toMatchObject({ body: { ok: true, status: "healthy" } });
    expect(compare).toHaveBeenCalled();
    expect(mocks.checkMailboxHealth).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["absent", undefined],
    ["vide", ""],
    ["invalide de même longueur", healthToken.replace(/.$/, "X")],
    ["plus court", healthToken.slice(0, 8)],
    ["plus long", `${healthToken}-extra`],
  ])("répond 404 pour un jeton %s sans vérifier la boîte", async (_label, value) => {
    const req = health();
    if (value !== undefined) req.set("x-health-token", value);
    await req.expect(404);
    expect(mocks.checkMailboxHealth).not.toHaveBeenCalled();
  });

  it("ignore l'en-tête quand HEALTH_TOKEN n'est pas configuré", async () => {
    vi.stubEnv("HEALTH_TOKEN", "");
    await health().set("x-health-token", "").expect(404);
    await health().set("x-health-token", "anything").expect(404);
    expect(mocks.checkMailboxHealth).not.toHaveBeenCalled();
  });

  it("garde l'accès administrateur avec MFA et refuse sans MFA", async () => {
    mocks.getUser.mockResolvedValue({ data: { user: admin }, error: null });
    await health().set("Authorization", `Bearer ${adminTestToken(admin.id, "aal2")}`).expect(200);
    await health().set("Authorization", `Bearer ${adminTestToken(admin.id, "aal1")}`).expect(404);
    expect(mocks.checkMailboxHealth).toHaveBeenCalledTimes(1);
  });

  it("ne journalise jamais le jeton", async () => {
    const writes: string[] = [];
    const capture = (stream: NodeJS.WriteStream) => vi.spyOn(stream, "write").mockImplementation((chunk: any) => { writes.push(String(chunk)); return true; });
    capture(process.stdout); capture(process.stderr);
    const logs = ["log", "info", "warn", "error"].map(level => vi.spyOn(console, level as "log").mockImplementation((...args: unknown[]) => { writes.push(JSON.stringify(args)); }));
    await health().set("x-health-token", healthToken).expect(200);
    await health().set("x-health-token", `${healthToken}-wrong`).expect(404);
    mocks.checkMailboxHealth.mockRejectedValueOnce(new Error("IMAP down"));
    await health().set("x-health-token", healthToken).expect(500);
    logs.forEach(spy => spy.mockRestore());
    vi.restoreAllMocks();
    expect(writes.join("\n")).not.toContain(healthToken);
  });
});
