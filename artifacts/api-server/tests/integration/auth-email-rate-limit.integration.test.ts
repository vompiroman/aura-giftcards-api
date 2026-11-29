import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

const state = vi.hoisted(() => ({ signIn: vi.fn(), signUp: vi.fn(), generateLink: vi.fn() }));

vi.mock("../../src/lib/supabase", () => ({
  createAuthClient: () => ({ auth: { refreshSession: vi.fn() } }),
  supabase: { auth: { getUser: vi.fn() } },
  supabaseAdmin: { auth: { admin: { generateLink: state.generateLink, signOut: vi.fn() } } },
  supabaseAuth: { auth: { signInWithPassword: state.signIn, signUp: state.signUp, getUser: vi.fn() } },
}));
vi.mock("../../src/lib/webSessionStore", async () => {
  const { createSessionCipher, createWebSessions } = await import("../../src/lib/webSession");
  const { memoryWebSessionStore } = await import("./helpers/web-session-store");
  const { store } = memoryWebSessionStore();
  const engine = createWebSessions({
    store,
    cipher: createSessionCipher("email-limit-tests-session-cipher-key-32-chars"),
    refresh: vi.fn(),
  });
  return { webSessions: () => engine };
});
vi.mock("../../src/lib/compromisedPassword", () => ({
  compromisedPasswordMessage: "compromis",
  isKnownCompromisedPassword: vi.fn(async () => false),
}));

import app from "../../src/app";

// Production keys the network limiters on one of a few Render edge relays.
// Each request here comes from its own relay, so only the email key can block.
let relay = 0;
const nextRelay = () => `198.51.100.${(relay++ % 250) + 1}, 10.200.${Math.floor(relay / 250)}.${relay % 250}`;
const post = (path: string, body: Record<string, unknown>) =>
  request(app).post(path).set("X-Forwarded-For", nextRelay()).send(body);

const user = (email: string) => ({ id: `user-${email}`, email, user_metadata: {}, app_metadata: {} });
const expiry = () => Math.floor(Date.now() / 1000) + 3600;

describe("limites par adresse e-mail sur les routes d'authentification", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.signIn.mockResolvedValue({ data: { session: null, user: null }, error: { code: "invalid_credentials" } });
    state.generateLink.mockResolvedValue({ data: null, error: { code: "user_not_found" } });
  });

  it("bloque la 9e connexion échouée sur un compte, quel que soit le relais", async () => {
    for (let i = 0; i < 8; i++) {
      await post("/api/login", { email: "cible@example.invalid", password: "mauvais-mot-de-passe" }).expect(401);
    }

    const blocked = await post("/api/login", { email: "cible@example.invalid", password: "mauvais-mot-de-passe" });
    expect(blocked.status).toBe(429);
    expect(blocked.body.error).toBe("Trop de tentatives de connexion. Réessayez dans quelques minutes.");
    expect(state.signIn).toHaveBeenCalledTimes(8);
  });

  it("compte la même adresse quelle que soit la casse ou les espaces", async () => {
    for (let i = 0; i < 8; i++) {
      await post("/api/login", { email: i % 2 ? " Casse@Example.invalid " : "casse@example.invalid", password: "x" }).expect(401);
    }

    await post("/api/login", { email: "CASSE@EXAMPLE.INVALID", password: "x" }).expect(429);
  });

  it("ne bloque pas un autre compte après l'épuisement d'un premier", async () => {
    for (let i = 0; i < 9; i++) await post("/api/login", { email: "epuise@example.invalid", password: "x" });

    await post("/api/login", { email: "voisin@example.invalid", password: "x" }).expect(401);
  });

  it("ne compte pas les connexions réussies", async () => {
    state.signIn.mockImplementation(async ({ email }: { email: string }) => ({
      data: {
        session: { access_token: "access", refresh_token: "refresh-token-long-enough", expires_at: expiry() },
        user: user(email),
      },
      error: null,
    }));

    for (let i = 0; i < 10; i++) {
      await post("/api/login", { email: "fidele@example.invalid", password: "mot-de-passe-fort-2026" }).expect(200);
    }
  });

  it("limite à 3 demandes de récupération par adresse", async () => {
    for (let i = 0; i < 3; i++) await post("/api/forgot-password", { email: "recup@example.invalid" }).expect(200);

    await post("/api/forgot-password", { email: "recup@example.invalid" }).expect(429);
    expect(state.generateLink).toHaveBeenCalledTimes(3);
    await post("/api/forgot-password", { email: "autre-recup@example.invalid" }).expect(200);
  });

  it("limite à 5 inscriptions par adresse", async () => {
    // A short password is rejected after the limiters, so no account is created.
    for (let i = 0; i < 5; i++) {
      await post("/api/register", { email: "inscription@example.invalid", password: "court" }).expect(400);
    }

    await post("/api/register", { email: "inscription@example.invalid", password: "court" }).expect(429);
    expect(state.signUp).not.toHaveBeenCalled();
  });

  it("ne compte pas les adresses mal formées, déjà refusées en 400", async () => {
    for (let i = 0; i < 12; i++) {
      await post("/api/login", { email: "pas-une-adresse", password: "x" }).expect(400);
    }
    expect(state.signIn).not.toHaveBeenCalled();
  });
});
