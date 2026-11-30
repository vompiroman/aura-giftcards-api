import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

const { getUserMock, rpcMock, fromMock } = vi.hoisted(() => ({
  getUserMock: vi.fn(),
  rpcMock: vi.fn(),
  fromMock: vi.fn(),
}));

vi.mock("../../src/lib/supabase", () => ({
  supabase: { from: fromMock, rpc: rpcMock },
  supabaseAdmin: { from: fromMock, rpc: rpcMock },
  supabaseAuth: { auth: { getUser: getUserMock } },
}));

import app from "../../src/app";
import { adminOrderItems } from "../../src/lib/orderItems";

const VALID_TOKEN = "valid-test-token";
const originalCredentialsKey = process.env.CLIENT_CREDENTIALS_KEY;

function orderInsertStub() {
  const builder: Record<string, any> = {};
  builder.delete = vi.fn(() => builder);
  builder.eq = vi.fn(() => builder);
  builder.lt = vi.fn(async () => ({ error: null }));
  builder.insert = vi.fn(() => builder);
  builder.select = vi.fn((_columns?: string, options?: { head?: boolean }) => {
    if (options?.head) {
      const countBuilder: Record<string, any> = {};
      countBuilder.eq = vi.fn(() => countBuilder);
      countBuilder.then = (resolve: (value: unknown) => unknown) => resolve({ count: 0, error: null });
      return countBuilder;
    }
    return Promise.resolve({ data: [{ order_id: "ORD-test" }], error: null });
  });
  return builder;
}

function orderSelectStub(data: Record<string, unknown>) {
  const builder: Record<string, any> = {};
  builder.select = vi.fn(() => builder);
  builder.eq = vi.fn(() => builder);
  builder.single = vi.fn(async () => ({ data, error: null }));
  return builder;
}

function renewalOrderSelectStub(data: Record<string, unknown> | null) {
  const builder: Record<string, any> = {};
  builder.select = vi.fn(() => builder);
  builder.eq = vi.fn(() => builder);
  builder.maybeSingle = vi.fn(async () => ({ data, error: null }));
  return builder;
}

function countQueryStub(count: number) {
  const builder: Record<string, any> = {};
  builder.select = vi.fn(() => builder);
  builder.eq = vi.fn(() => builder);
  builder.ilike = vi.fn(() => builder);
  builder.then = (resolve: (value: unknown) => unknown) => resolve({ count, error: null });
  return builder;
}

describe("POST /api/create-order", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getUserMock.mockResolvedValue({
      data: { user: { id: "user-123", email: "e2e-tester@exemple.com" } },
      error: null,
    });
    fromMock.mockReturnValue(orderInsertStub());
    process.env.CLIENT_CREDENTIALS_KEY = "checkout-client-credentials-key-32-chars";
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (originalCredentialsKey === undefined) delete process.env.CLIENT_CREDENTIALS_KEY;
    else process.env.CLIENT_CREDENTIALS_KEY = originalCredentialsKey;
  });

  it.each([["Snapchat+ 3 mois", 2000], ["Snapchat+ 6 mois", 2500]])("enregistre %s au tarif serveur avec le pseudo", async (name, amount) => {
    const builder = orderInsertStub(); fromMock.mockReturnValue(builder);
    const res = await request(app).post("/api/create-order").set("Authorization", "Bearer " + VALID_TOKEN).send({
      items: [{ name, quantity: 1, price: 1, snapchat_username: "injected" }], amount: 1,
      customer_whatsapp: "+213555000000", snapchat_username: " @Client.snap ", snapchat_friend_added: true,
    });
    expect(res.status).toBe(201); expect(res.body.amount).toBe(amount);
    expect(builder.insert).toHaveBeenCalledWith(expect.objectContaining({ items: [expect.objectContaining({ name, snapchat_username: "client.snap", snapchat_friend_added: true })] }));
  });
  it.each([{snapchat_username: "invalid name", snapchat_friend_added: true}, {snapchat_username: "client.snap", snapchat_friend_added: false}, {snapchat_friend_added: true}])("refuse Snapchat sans pseudo valide et ajout confirmé", async details => {
    const res = await request(app).post("/api/create-order").set("Authorization", "Bearer " + VALID_TOKEN).send({items: [{name: "Snapchat+ 3 mois", quantity: 1}], customer_whatsapp: "+213555000000", ...details});
    expect(res.status).toBe(400); expect(fromMock).not.toHaveBeenCalled();
  });

  it("refuse un code promo qui couvre toute la commande d'un client standard", async () => {
    const orders = orderInsertStub();
    const fullPromo = {
      id: "11111111-1111-4111-8111-111111111111", discount_type: "fixed", discount_value: 1000,
      starts_at: null, ends_at: null, max_uses: null, max_uses_per_client: null, services: [], active: true,
    };
    fromMock.mockImplementation((table: string) => table === "promo_codes"
      ? { select: vi.fn(() => ({ eq: vi.fn(() => ({ eq: vi.fn(() => ({ single: vi.fn(async () => ({ data: fullPromo, error: null })) })) })) })) }
      : orders);
    rpcMock.mockResolvedValue({ data: [{ total_uses: 0, client_uses: 0 }], error: null });

    const res = await request(app).post("/api/create-order").set("Authorization", `Bearer ${VALID_TOKEN}`)
      .send({ items: [{ name: "Netflix Premium 1 mois", quantity: 1 }], promo_code: "OFFERT1000" });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("PROMO_COVERS_TOTAL");
    expect(orders.insert).not.toHaveBeenCalled();
    expect(rpcMock).not.toHaveBeenCalledWith("create_measured_checkout_order", expect.anything());
  });

  it("refuse une requête sans token", async () => {
    const res = await request(app)
      .post("/api/create-order")
      .send({ items: [{ name: "Netflix Premium 1 mois", quantity: 1 }] });

    expect(res.status).toBe(401);
    expect(fromMock).not.toHaveBeenCalled();
  });

  it("recalcule le montant côté serveur", async () => {
    const res = await request(app)
      .post("/api/create-order")
      .set("Authorization", `Bearer ${VALID_TOKEN}`)
      .send({
        items: [{ name: "Netflix Premium 1 mois", quantity: 1, price: 1 }],
        amount: 1,
      });

    expect(res.status).toBe(201);
    expect(res.body.order_id).toMatch(/^ORD-/);
    expect(res.body.amount).toBe(600);
  });

  it("transmet uniquement les prix catalogue et le compte authentifié à la transaction portefeuille", async () => {
    vi.stubEnv("PARTNER_PROGRAM_ENABLED","true");
    fromMock.mockReturnValue(renewalOrderSelectStub({partner_status:"APPROVED"}));
    rpcMock.mockResolvedValue({data:{order_id:"ORD-wallet-test",amount:570,payment_status:"paid",order_status:"pending",replayed:true},error:null});
    const checkout_key="219ae1fb-9200-4fc1-9ab6-5c7cc8dac57f";
    const response=await request(app).post("/api/create-order").set("Authorization",`Bearer ${VALID_TOKEN}`).send({
      items:[{name:"Netflix Premium 1 mois",quantity:1,price:1}],amount:1,expected_total:570,checkout_key,
      partner_user_id:"another-user",wallet_balance:99999,payment_method:"wallet",
    });
    expect(response.status).toBe(200);
    expect(response.body.payment_status).toBe("paid");
    expect(rpcMock).toHaveBeenCalledWith("create_partner_order",expect.objectContaining({
      p_user:"user-123",p_key:checkout_key,p_expected:570,p_wallet:true,
      p_order:expect.objectContaining({amount:600,subtotal_amount:600,items:[{name:"Netflix Premium 1 mois",quantity:1}]}),
    }));
    expect(rpcMock).toHaveBeenCalledTimes(1);
  });

  it("refuse le portefeuille à un compte en attente", async () => {
    vi.stubEnv("PARTNER_PROGRAM_ENABLED","true");
    fromMock.mockReturnValue(renewalOrderSelectStub({partner_status:"PENDING"}));
    const response=await request(app).post("/api/create-order").set("Authorization",`Bearer ${VALID_TOKEN}`).send({
      items:[{name:"Netflix Premium 1 mois",quantity:1}],payment_method:"wallet",
    });
    expect(response.status).toBe(403);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("ne supprime plus une ancienne commande sans vérification SlickPay", async () => {
    const builder = orderInsertStub();
    fromMock.mockReturnValue(builder);

    const res = await request(app)
      .post("/api/create-order")
      .set("Authorization", `Bearer ${VALID_TOKEN}`)
      .send({ items: [{ name: "Netflix Premium 1 mois", quantity: 1 }] });

    expect(res.status).toBe(201);
    expect(builder.delete).not.toHaveBeenCalled();
  });

  it("ignore les champs Meta envoyés par une ancienne version du frontend", async () => {
    const builder = orderInsertStub();
    fromMock.mockReturnValue(builder);

    const res = await request(app)
      .post("/api/create-order")
      .set("Authorization", `Bearer ${VALID_TOKEN}`)
      .send({
        items: [{ name: "Netflix Premium 1 mois", quantity: 1 }],
        marketing_consent: true,
        marketing_consent_version: "2026-07-26",
        marketing_consent_at: "2000-01-01T00:00:00.000Z",
      });

    expect(res.status).toBe(201);
    expect(builder.insert).toHaveBeenCalledWith(expect.objectContaining({
      marketing_consent: false,
    }));
    const inserted = builder.insert.mock.calls[0][0];
    expect(inserted).not.toHaveProperty("marketing_consent_at");
    expect(inserted).not.toHaveProperty("consent_version");
  });

  it("normalise et enregistre le WhatsApp sur la commande", async () => {
    const builder = orderInsertStub();
    fromMock.mockReturnValue(builder);

    const res = await request(app)
      .post("/api/create-order")
      .set("Authorization", `Bearer ${VALID_TOKEN}`)
      .send({
        items: [{ name: "Netflix Premium 1 mois", quantity: 1 }],
        customer_whatsapp: "+213 05 55 00 00 00",
      });

    expect(res.status).toBe(201);
    expect(builder.insert).toHaveBeenCalledWith(expect.objectContaining({
      customer_whatsapp: "+213555000000",
    }));
  });

  it("relie un renouvellement Netflix au profil déjà attribué du client", async () => {
    const insertBuilder = orderInsertStub();
    fromMock
      .mockReturnValueOnce(renewalOrderSelectStub({
        order_id: "ORD-renew-source",
        assigned_email: "e2e-tester@exemple.com",
        customer_user_id: "user-123",
        payment_status: "paid",
        status: "active",
        expires_at: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString(),
        items: [{ name: "Netflix Premium 1 mois", quantity: 1 }],
      }))
      .mockReturnValueOnce(countQueryStub(1))
      .mockReturnValueOnce(orderInsertStub())
      .mockReturnValueOnce(insertBuilder);

    const res = await request(app)
      .post("/api/create-order")
      .set("Authorization", `Bearer ${VALID_TOKEN}`)
      .send({
        items: [{ name: "Netflix Premium 1 mois", quantity: 1 }],
        renewal_order_id: "ORD-renew-source",
      });

    expect(res.status).toBe(201);
    expect(insertBuilder.insert).toHaveBeenCalledWith(expect.objectContaining({
      renewal_order_id: "ORD-renew-source",
      subtotal_amount: 600,
      discount_amount: 60,
      amount: 540,
    }));
    expect(res.body).toMatchObject({ amount: 540, subtotal: 600, discount: 60 });
  });

  it("applique la remise fidélité au renouvellement Spotify", async () => {
    const insertBuilder = orderInsertStub();
    fromMock
      .mockReturnValueOnce(renewalOrderSelectStub({
        order_id: "ORD-spotify-source",
        assigned_email: "e2e-tester@exemple.com",
        customer_user_id: "user-123",
        payment_status: "paid",
        status: "active",
        expires_at: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString(),
        items: [{ name: "Spotify Family 1 mois", quantity: 1 }],
      }))
      .mockReturnValueOnce(orderInsertStub())
      .mockReturnValueOnce(insertBuilder);

    const res = await request(app)
      .post("/api/create-order")
      .set("Authorization", `Bearer ${VALID_TOKEN}`)
      .send({
        items: [{ name: "Spotify Family 1 mois", quantity: 1 }],
        renewal_order_id: "ORD-spotify-source",
        customer_whatsapp: "+213555000000",
        activation_credentials: {
          spotify: { email: "spotify@example.com", password: "temporary-secret" },
        },
      });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ amount: 720, subtotal: 800, discount: 80 });
    expect(insertBuilder.insert).toHaveBeenCalledWith(expect.objectContaining({
      renewal_order_id: "ORD-spotify-source",
      subtotal_amount: 800,
      discount_amount: 80,
      amount: 720,
    }));
  });

  it("refuse de renouveler le profil Netflix d'un autre client", async () => {
    fromMock.mockReturnValueOnce(renewalOrderSelectStub({
      order_id: "ORD-renew-source",
      assigned_email: "other@example.com",
      customer_user_id: "other-user",
      payment_status: "paid",
      status: "active",
      expires_at: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString(),
      items: [{ name: "Netflix Premium 1 mois", quantity: 1 }],
    }));

    const res = await request(app)
      .post("/api/create-order")
      .set("Authorization", `Bearer ${VALID_TOKEN}`)
      .send({
        items: [{ name: "Netflix Premium 1 mois", quantity: 1 }],
        renewal_order_id: "ORD-renew-source",
      });

    expect(res.status).toBe(409);
    expect(res.body.error).toContain("ne peut pas être renouvelée");
  });

  it("refuse implicitement le suivi marketing sans consentement explicite", async () => {
    const builder = orderInsertStub();
    fromMock.mockReturnValue(builder);

    const res = await request(app)
      .post("/api/create-order")
      .set("Authorization", `Bearer ${VALID_TOKEN}`)
      .send({ items: [{ name: "Netflix Premium 1 mois", quantity: 1 }] });

    expect(res.status).toBe(201);
    expect(builder.insert).toHaveBeenCalledWith(expect.objectContaining({
      marketing_consent: false,
    }));
  });

  it.each([
    ["Spotify Family 1 mois", "Spotify"],
    ["Crunchyroll Mega Fan 1 mois", "Crunchyroll"],
  ])("exige les identifiants avant de créer une commande %s", async (product, service) => {
    const builder = orderInsertStub();
    fromMock.mockReturnValue(builder);

    const res = await request(app)
      .post("/api/create-order")
      .set("Authorization", `Bearer ${VALID_TOKEN}`)
      .send({
        items: [{ name: product, quantity: 1 }],
        customer_whatsapp: "+213555000000",
      });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain(service);
    expect(builder.insert).not.toHaveBeenCalled();
  });

  it("chiffre les identifiants Spotify reçus avant le paiement", async () => {
    const builder = orderInsertStub();
    fromMock.mockReturnValue(builder);

    const res = await request(app)
      .post("/api/create-order")
      .set("Authorization", `Bearer ${VALID_TOKEN}`)
      .send({
        items: [{ name: "Spotify Family 1 mois", quantity: 1 }],
        customer_whatsapp: "+213 05 55 00 00 00",
        activation_credentials: {
          spotify: {
            email: " Client.Spotify@Example.com ",
            password: "temporary-secret",
          },
        },
      });

    expect(res.status).toBe(201);
    const inserted = builder.insert.mock.calls[0][0];
    expect(res.body.amount).toBe(800);
    expect(inserted.amount).toBe(800);
    expect(JSON.stringify(inserted.items)).not.toContain("temporary-secret");
    expect(adminOrderItems(inserted.items)[0]).toMatchObject({
      client_credentials_submitted: true,
      client_credentials: {
        email: "client.spotify@example.com",
        password: "temporary-secret",
        whatsapp: "+213555000000",
      },
    });
  });

  it("exige les deux comptes pour un panier Spotify et Crunchyroll", async () => {
    const builder = orderInsertStub();
    fromMock.mockReturnValue(builder);

    const res = await request(app)
      .post("/api/create-order")
      .set("Authorization", `Bearer ${VALID_TOKEN}`)
      .send({
        items: [
          { name: "Spotify Family 1 mois", quantity: 1 },
          { name: "Crunchyroll Mega Fan 1 mois", quantity: 1 },
        ],
        customer_whatsapp: "+213555000000",
        activation_credentials: {
          spotify: { email: "spotify@example.com", password: "temporary" },
        },
      });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain("Crunchyroll");
    expect(builder.insert).not.toHaveBeenCalled();
  });

  it("retourne le montant serveur et les articles au propriétaire", async () => {
    fromMock.mockReturnValue(orderSelectStub({
      order_id: "ORD-owner-123",
      assigned_email: "e2e-tester@exemple.com",
      customer_user_id: "user-123",
      status: "pending",
      payment_status: "paid",
      expires_at: null,
      amount: 800,
      items: [{
        name: "Spotify 1 mois",
        client_credentials: { email: "secret@example.com", password: "secret" },
      }],
    }));

    const res = await request(app)
      .get("/api/validate-order?id=ORD-owner-123")
      .set("Authorization", `Bearer ${VALID_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body.amount).toBe(800);
    expect(res.body.items).toEqual([expect.objectContaining({
      name: "Spotify 1 mois",
      client_credentials_submitted: true,
    })]);
    expect(JSON.stringify(res.body)).not.toContain("secret@example.com");
  });

  it("ne divulgue ni montant ni articles à un autre client", async () => {
    fromMock.mockReturnValue(orderSelectStub({
      order_id: "ORD-other-123",
      assigned_email: "other@example.com",
      customer_user_id: "other-user",
      status: "pending",
      payment_status: "paid",
      expires_at: null,
      amount: 800,
      items: [{ name: "Netflix 1 mois" }],
    }));

    const res = await request(app)
      .get("/api/validate-order?id=ORD-other-123")
      .set("Authorization", `Bearer ${VALID_TOKEN}`);

    expect(res.status).toBe(403);
    expect(res.body.amount).toBeUndefined();
    expect(res.body.items).toBeUndefined();
  });

  it("rejette un article inconnu", async () => {
    const res = await request(app)
      .post("/api/create-order")
      .set("Authorization", `Bearer ${VALID_TOKEN}`)
      .send({ items: [{ name: "Article-Inexistant-XYZ", quantity: 1 }] });

    expect(res.status).toBe(400);
    expect(fromMock).not.toHaveBeenCalled();
  });

  it.each([
    { items: [] },
    { items: [{ name: "Netflix 1 mois", quantity: 0 }] },
  ])("rejette un panier invalide", async (body) => {
    const res = await request(app)
      .post("/api/create-order")
      .set("Authorization", `Bearer ${VALID_TOKEN}`)
      .send(body);

    expect(res.status).toBe(400);
  });
});
