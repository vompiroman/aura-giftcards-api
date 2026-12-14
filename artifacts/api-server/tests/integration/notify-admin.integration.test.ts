import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { notifyAdmin } from "../../src/lib/notifyAdmin";

describe("configuration Discord admin", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    delete process.env.DISCORD_ADMIN_WEBHOOK_URL;
    delete process.env.DISCORD_WEBHOOK_URL;
  });

  afterEach(() => {
    delete process.env.DISCORD_ADMIN_WEBHOOK_URL;
    delete process.env.DISCORD_WEBHOOK_URL;
  });

  it("n'utilise pas l'ancienne variable DISCORD_WEBHOOK_URL", async () => {
    process.env.DISCORD_WEBHOOK_URL = "https://discord.example/legacy";
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    await expect(notifyAdmin("test", { dedupeKey: "legacy-env-test" })).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("envoie via DISCORD_ADMIN_WEBHOOK_URL", async () => {
    process.env.DISCORD_ADMIN_WEBHOOK_URL = "https://discord.com/api/webhooks/123456789012345678/admin-test-token";
    const fetchMock = vi.fn(async () => ({ ok: true, status: 204 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(notifyAdmin("test", { dedupeKey: "admin-env-test" })).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://discord.com/api/webhooks/123456789012345678/admin-test-token",
      expect.objectContaining({ method: "POST", redirect: "error" }),
    );
  });

  it("refuse une destination externe avant toute transmission", async () => {
    process.env.DISCORD_ADMIN_WEBHOOK_URL = "https://example.com/api/webhooks/123456789012345678/admin-test-token";
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(notifyAdmin("test", { dedupeKey: "external-test" })).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("ne journalise jamais un lien secret inclus dans une erreur réseau", async () => {
    const secretUrl = "https://discord.com/api/webhooks/123456789012345678/admin-test-token";
    process.env.DISCORD_ADMIN_WEBHOOK_URL = secretUrl;
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error(`Network failure: ${secretUrl}`)));
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(notifyAdmin("test", { dedupeKey: "secret-log-test" })).resolves.toBe(false);
    expect(log).toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toContain(secretUrl);
    expect(JSON.stringify(log.mock.calls)).not.toContain("admin-test-token");
  });
});

// A01 : une réponse négative de Discord ne doit pas bloquer la reprise pendant
// la fenêtre de déduplication du processus.
describe("reprise après une panne Discord", () => {
  const webhookUrl = "https://discord.com/api/webhooks/123456789012345678/admin-test-token";

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.DISCORD_ADMIN_WEBHOOK_URL = webhookUrl;
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.DISCORD_ADMIN_WEBHOOK_URL;
  });

  it("renvoie l'alerte quand Discord répond 503 puis 204, sans doublon ensuite", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValue({ ok: true, status: 204 });
    vi.stubGlobal("fetch", fetchMock);

    await expect(notifyAdmin("panne", { dedupeKey: "a01-503-then-204" })).resolves.toBe(false);
    await expect(notifyAdmin("panne", { dedupeKey: "a01-503-then-204" })).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Une fois l'envoi réussi, la déduplication reprend son rôle.
    await expect(notifyAdmin("panne", { dedupeKey: "a01-503-then-204" })).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("n'envoie qu'une alerte quand deux appels simultanés partagent une clé", async () => {
    let answer!: (value: { ok: boolean; status: number }) => void;
    const fetchMock = vi.fn(() => new Promise(resolve => { answer = resolve; }));
    vi.stubGlobal("fetch", fetchMock);

    const first = notifyAdmin("simultané", { dedupeKey: "a01-concurrent" });
    const second = notifyAdmin("simultané", { dedupeKey: "a01-concurrent" });
    await expect(second).resolves.toBe(false);
    answer({ ok: true, status: 204 });
    await expect(first).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("libère la clé après une erreur réseau et signale un résultat incertain", async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new Error(`socket hang up ${webhookUrl}`))
      .mockResolvedValue({ ok: true, status: 204 });
    vi.stubGlobal("fetch", fetchMock);
    const log = vi.mocked(console.error);

    await expect(notifyAdmin("réseau", { dedupeKey: "a01-network" })).resolves.toBe(false);
    expect(JSON.stringify(log.mock.calls)).toContain("incertain");
    expect(JSON.stringify(log.mock.calls)).not.toContain("admin-test-token");
    await expect(notifyAdmin("réseau", { dedupeKey: "a01-network" })).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("laisse la base décider quand la déduplication locale est désactivée", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 204 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(notifyAdmin("bail en base", { dedupe: false })).resolves.toBe(true);
    await expect(notifyAdmin("bail en base", { dedupe: false })).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
