import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { Request } from "express";

const { signInMock } = vi.hoisted(() => ({ signInMock: vi.fn() }));

vi.mock("../../src/lib/supabase", () => {
  const auth = { signInWithPassword: signInMock, getUser: vi.fn() };
  return { createAuthClient: vi.fn(), supabase: { auth }, supabaseAdmin: { auth }, supabaseAuth: { auth } };
});

import app from "../../src/app";
import { PROXY_SECRET_HEADER, resetVisitorIpDiagnostics, trustedVisitorIp } from "../../src/lib/visitorIp";
import { logger } from "../../src/lib/logger";

const SECRET = "secret-partage-vercel-render-32-caracteres-min";

// Production chain: the last X-Forwarded-For entry is one of Render's edge
// relays (req.ip with trust proxy 1); the frontend middleware adds the visitor in x-aura-client-ip.
let relayCounter = 0;
const newRelay = () => `10.200.${Math.floor(++relayCounter / 250)}.${relayCounter % 250}`;

function viaVercel(path: string, visitor: string, relay: string, secret: string | null = SECRET) {
  const req = request(app).get(path)
    .set("X-Forwarded-For", `${visitor}, 76.76.21.9, ${relay}`)
    .set("x-aura-client-ip", visitor);
  return secret === null ? req : req.set(PROXY_SECRET_HEADER, secret);
}
const remaining = (res: request.Response) => Number(res.headers["ratelimit-remaining"]);

describe("IP du visiteur transmise par la réécriture Vercel", () => {
  beforeEach(() => {
    vi.stubEnv("TRUSTED_PROXY_SECRET", SECRET);
    signInMock.mockResolvedValue({ data: { session: null, user: null }, error: { code: "invalid_credentials" } });
  });
  afterEach(() => vi.unstubAllEnvs());

  it("sépare deux visiteurs qui passent par le même relais", async () => {
    const relay = newRelay();
    const first = await viaVercel("/api/partner/config", "198.51.100.1", relay);
    const second = await viaVercel("/api/partner/config", "198.51.100.2", relay);

    expect(remaining(first)).toBe(299);
    expect(remaining(second)).toBe(299);
  });

  it("garde le même compteur pour un visiteur qui change de relais", async () => {
    const first = await viaVercel("/api/partner/config", "198.51.100.3", newRelay());
    const second = await viaVercel("/api/partner/config", "198.51.100.3", newRelay());

    expect(remaining(second)).toBe(remaining(first) - 1);
  });

  it("n'empêche plus un client de se connecter après les échecs d'un autre visiteur", async () => {
    const relay = newRelay();
    for (let i = 0; i < 10; i++) {
      await request(app).post("/api/login")
        .set("X-Forwarded-For", `203.0.113.66, 76.76.21.9, ${relay}`).set("x-aura-client-ip", "203.0.113.66")
        .set(PROXY_SECRET_HEADER, SECRET)
        .send({ email: `essai-${i}@example.invalid`, password: "mauvais" })
        .expect(401);
    }

    await request(app).post("/api/login")
      .set("X-Forwarded-For", `198.51.100.10, 76.76.21.9, ${relay}`).set("x-aura-client-ip", "198.51.100.10")
      .set(PROXY_SECRET_HEADER, SECRET)
      .send({ email: "client@example.invalid", password: "mauvais" })
      .expect(401);
  });

  it("ignore x-aura-client-ip sans le secret : un appel direct garde la clé du relais", async () => {
    const relay = newRelay();
    const first = await viaVercel("/api/partner/config", "198.51.100.20", relay, null);
    const second = await viaVercel("/api/partner/config", "198.51.100.21", relay, null);

    expect(remaining(second)).toBe(remaining(first) - 1);
  });

  it("ignore x-aura-client-ip avec un secret faux", async () => {
    const relay = newRelay();
    const first = await viaVercel("/api/partner/config", "198.51.100.30", relay, "faux-secret-de-la-meme-longueur-ou-presque");
    const second = await viaVercel("/api/partner/config", "198.51.100.31", relay, "faux-secret-de-la-meme-longueur-ou-presque");

    expect(remaining(second)).toBe(remaining(first) - 1);
  });

  it("reste inactif tant que TRUSTED_PROXY_SECRET est absent ou trop court", async () => {
    for (const configured of ["", "trop-court"]) {
      vi.stubEnv("TRUSTED_PROXY_SECRET", configured);
      const relay = newRelay();
      const first = await viaVercel("/api/partner/config", "198.51.100.40", relay, configured || null);
      const second = await viaVercel("/api/partner/config", "198.51.100.41", relay, configured || null);
      expect(remaining(second)).toBe(remaining(first) - 1);
    }
  });

  it("garde la clé du relais si x-aura-client-ip n'est pas une adresse IP", async () => {
    const relay = newRelay();
    const first = await viaVercel("/api/partner/config", "pas-une-ip", relay);
    const second = await viaVercel("/api/partner/config", "pas-une-ip-non-plus", relay);

    expect(remaining(second)).toBe(remaining(first) - 1);
  });

  it("retire le secret de la requête avant les routes et les journaux", () => {
    const req = { headers: { [PROXY_SECRET_HEADER]: SECRET, "x-aura-client-ip": "2001:db8::1" } } as unknown as Request;

    expect(trustedVisitorIp(req)).toBe("2001:db8::1");
    expect(req.headers[PROXY_SECRET_HEADER]).toBeUndefined();
  });
});

describe("diagnostic de l'IP du visiteur", () => {
  const fakeRequest = (headers: Record<string, string>) => ({ headers: { ...headers } }) as unknown as Request;
  let warn: ReturnType<typeof vi.spyOn>;
  let info: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetVisitorIpDiagnostics();
    vi.stubEnv("TRUSTED_PROXY_SECRET", SECRET);
    warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);
    info = vi.spyOn(logger, "info").mockImplementation(() => undefined as never);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  const loggedText = () => JSON.stringify([...warn.mock.calls, ...info.mock.calls]);

  it("accepte un secret entouré d'espaces des deux côtés", () => {
    vi.stubEnv("TRUSTED_PROXY_SECRET", `  ${SECRET}\n`);
    const req = fakeRequest({ [PROXY_SECRET_HEADER]: ` ${SECRET} `, "x-aura-client-ip": "198.51.100.90" });

    expect(trustedVisitorIp(req)).toBe("198.51.100.90");
    expect(info).toHaveBeenCalledWith({ visitorIp: { reason: "visitor_ip_trusted" } }, expect.any(String));
  });

  it("signale un secret différent avec les seules longueurs", () => {
    const req = fakeRequest({ [PROXY_SECRET_HEADER]: "x".repeat(40), "x-aura-client-ip": "198.51.100.91" });

    expect(trustedVisitorIp(req)).toBeNull();
    expect(warn).toHaveBeenCalledWith(
      { visitorIp: { reason: "secret_mismatch", receivedLength: 40, expectedLength: SECRET.length } },
      expect.any(String),
    );
    expect(loggedText()).not.toContain("x".repeat(40));
    expect(loggedText()).not.toContain(SECRET);
    expect(loggedText()).not.toContain("198.51.100.91");
  });

  it("signale l'absence d'adresse Vercel avec les seuls noms d'en-têtes", () => {
    const req = fakeRequest({
      [PROXY_SECRET_HEADER]: SECRET,
      "x-forwarded-for": "198.51.100.92, 10.200.0.1",
      "x-vercel-id": "cdg1::abc",
    });

    expect(trustedVisitorIp(req)).toBeNull();
    expect(warn).toHaveBeenCalledWith(
      { visitorIp: { reason: "visitor_ip_missing", addressHeaders: ["x-forwarded-for", "x-vercel-id"] } },
      expect.any(String),
    );
    expect(loggedText()).not.toContain("198.51.100.92");
    expect(loggedText()).not.toContain(SECRET);
  });

  it("signale une requête Vercel arrivée sans secret, pas un appel direct", () => {
    trustedVisitorIp(fakeRequest({ "x-aura-client-ip": "198.51.100.93" }));
    expect(warn).not.toHaveBeenCalled();

    trustedVisitorIp(fakeRequest({ "x-aura-client-ip": "198.51.100.93", "x-vercel-id": "cdg1::abc" }));
    expect(warn).toHaveBeenCalledWith({ visitorIp: { reason: "secret_absent" } }, expect.any(String));
  });

  it("signale un secret reçu alors que l'API n'en a pas", () => {
    vi.stubEnv("TRUSTED_PROXY_SECRET", "");

    trustedVisitorIp(fakeRequest({ [PROXY_SECRET_HEADER]: SECRET }));
    expect(warn).toHaveBeenCalledWith(
      { visitorIp: { reason: "secret_not_configured", configuredLength: 0 } },
      expect.any(String),
    );
  });

  it("n'écrit qu'une ligne par cause toutes les 10 minutes", () => {
    for (let i = 0; i < 5; i++) trustedVisitorIp(fakeRequest({ [PROXY_SECRET_HEADER]: "y".repeat(33) }));

    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe("source de l'adresse du visiteur", () => {
  const fakeRequest = (headers: Record<string, string>) => ({ headers: { ...headers } }) as unknown as Request;

  beforeEach(() => {
    resetVisitorIpDiagnostics();
    vi.stubEnv("TRUSTED_PROXY_SECRET", SECRET);
    vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);
    vi.spyOn(logger, "info").mockImplementation(() => undefined as never);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it("ne croit ni X-Real-IP ni x-vercel-forwarded-for, même avec le bon secret", () => {
    for (const header of ["x-real-ip", "x-vercel-forwarded-for", "x-forwarded-for"]) {
      expect(trustedVisitorIp(fakeRequest({ [PROXY_SECRET_HEADER]: SECRET, [header]: "203.0.113.50" }))).toBeNull();
    }
  });

  it("refuse une liste d'adresses dans l'en-tête du middleware", () => {
    const req = fakeRequest({ [PROXY_SECRET_HEADER]: SECRET, "x-aura-client-ip": "203.0.113.51, 198.51.100.52" });

    expect(trustedVisitorIp(req)).toBeNull();
  });

  it("retient l'adresse du middleware quand d'autres en-têtes d'adresse sont présents", () => {
    const req = fakeRequest({
      [PROXY_SECRET_HEADER]: SECRET,
      "x-real-ip": "203.0.113.53",
      "x-vercel-forwarded-for": "203.0.113.54",
      "x-aura-client-ip": "198.51.100.55",
    });

    expect(trustedVisitorIp(req)).toBe("198.51.100.55");
  });
});
