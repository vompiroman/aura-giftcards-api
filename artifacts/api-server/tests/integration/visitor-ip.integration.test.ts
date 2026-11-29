import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { Request } from "express";

const { signInMock } = vi.hoisted(() => ({ signInMock: vi.fn() }));

vi.mock("../../src/lib/supabase", () => {
  const auth = { signInWithPassword: signInMock, getUser: vi.fn() };
  return { createAuthClient: vi.fn(), supabase: { auth }, supabaseAdmin: { auth }, supabaseAuth: { auth } };
});

import app from "../../src/app";
import { PROXY_SECRET_HEADER, trustedVisitorIp } from "../../src/lib/visitorIp";

const SECRET = "secret-partage-vercel-render-32-caracteres-min";

// Production chain: the last X-Forwarded-For entry is one of Render's edge
// relays (req.ip with trust proxy 1); Vercel adds the visitor in X-Real-IP.
let relayCounter = 0;
const newRelay = () => `10.200.${Math.floor(++relayCounter / 250)}.${relayCounter % 250}`;

function viaVercel(path: string, visitor: string, relay: string, secret: string | null = SECRET) {
  const req = request(app).get(path)
    .set("X-Forwarded-For", `${visitor}, 76.76.21.9, ${relay}`)
    .set("X-Real-IP", visitor);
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
        .set("X-Forwarded-For", `203.0.113.66, 76.76.21.9, ${relay}`).set("X-Real-IP", "203.0.113.66")
        .set(PROXY_SECRET_HEADER, SECRET)
        .send({ email: `essai-${i}@example.invalid`, password: "mauvais" })
        .expect(401);
    }

    await request(app).post("/api/login")
      .set("X-Forwarded-For", `198.51.100.10, 76.76.21.9, ${relay}`).set("X-Real-IP", "198.51.100.10")
      .set(PROXY_SECRET_HEADER, SECRET)
      .send({ email: "client@example.invalid", password: "mauvais" })
      .expect(401);
  });

  it("ignore X-Real-IP sans le secret : un appel direct garde la clé du relais", async () => {
    const relay = newRelay();
    const first = await viaVercel("/api/partner/config", "198.51.100.20", relay, null);
    const second = await viaVercel("/api/partner/config", "198.51.100.21", relay, null);

    expect(remaining(second)).toBe(remaining(first) - 1);
  });

  it("ignore X-Real-IP avec un secret faux", async () => {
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

  it("garde la clé du relais si X-Real-IP n'est pas une adresse IP", async () => {
    const relay = newRelay();
    const first = await viaVercel("/api/partner/config", "pas-une-ip", relay);
    const second = await viaVercel("/api/partner/config", "pas-une-ip-non-plus", relay);

    expect(remaining(second)).toBe(remaining(first) - 1);
  });

  it("retire le secret de la requête avant les routes et les journaux", () => {
    const req = { headers: { [PROXY_SECRET_HEADER]: SECRET, "x-real-ip": "2001:db8::1" } } as unknown as Request;

    expect(trustedVisitorIp(req)).toBe("2001:db8::1");
    expect(req.headers[PROXY_SECRET_HEADER]).toBeUndefined();
  });
});
