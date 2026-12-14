import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { adminTestToken } from "./helpers/admin-session";

const {
  authGetUserMock,
  fromMock,
  insertMock,
  rpcMock,
  fulfillWaitingMock,
  appendAuditLogMock,
} = vi.hoisted(() => ({
  authGetUserMock: vi.fn(),
  fromMock: vi.fn(),
  insertMock: vi.fn(),
  rpcMock: vi.fn(),
  fulfillWaitingMock: vi.fn(),
  appendAuditLogMock: vi.fn(),
}));

vi.mock("../../src/lib/supabase", () => ({
  supabaseAuth: { auth: { getUser: authGetUserMock } },
  supabaseAdmin: { from: fromMock, rpc: rpcMock },
  supabase: { auth: { getUser: authGetUserMock }, from: fromMock, rpc: vi.fn() },
}));
vi.mock("../../src/jobs/stockFulfillment", () => ({
  fulfillPaidOrdersWaitingForStock: fulfillWaitingMock,
}));
vi.mock("../../src/lib/auditLog", () => ({ appendAuditLog: appendAuditLogMock }));

import app from "../../src/app";
import { decryptInventorySecret, encryptInventorySecret } from "../../src/lib/inventoryCredentials";

const adminAuthorization = `Bearer ${adminTestToken("admin-id")}`;

describe("admin Netflix inventory routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("INVENTORY_CREDENTIALS_KEY", "inventory-integration-test-key-only");
    authGetUserMock.mockResolvedValue({
      data: { user: { id: "admin-id", email: "admin@aura-stream.com", app_metadata: { role: "admin" } } },
      error: null,
    });
    insertMock.mockResolvedValue({ error: null });
    rpcMock.mockResolvedValue({ data: { result: "deleted", previous_order_id: null }, error: null });
    fromMock.mockImplementation((table: string) => {
      if (table === "inventory") return { insert: insertMock };
      return {};
    });
    fulfillWaitingMock.mockResolvedValue({
      checked: 1,
      fulfilled: 1,
      awaiting_manual_activation: 0,
      waiting_for_stock: 0,
      errors: 0,
    });
  });

  afterEach(() => vi.unstubAllEnvs());

  it("ajoute un profil OTP sans mot de passe Netflix historique", async () => {
    const response = await request(app)
      .post("/api/admin/inventory")
      .set("Authorization", adminAuthorization)
      .send({
        service: "netflix",
        account_email: "AuraStream06@Aura-Stream.com",
        profile_name: "Aura 6",
        profile_pin: "0606",
      });

    expect(response.status).toBe(201);
    expect(response.body.stock_reconciliation.fulfilled).toBe(1);
    expect(insertMock).toHaveBeenCalledWith([
      expect.objectContaining({
        service: "netflix",
        account_email: "aurastream06@aura-stream.com",
        account_password: null,
        imap_password: null,
        imap_host: null,
        imap_port: 993,
        imap_user: "aurastream06@aura-stream.com",
        profile_name: "Aura 6",
        profile_pin: expect.stringMatching(/^enc:v1:/),
        is_used: false,
      }),
    ]);
    expect(decryptInventorySecret(insertMock.mock.calls[0][0][0].profile_pin)).toBe("0606");
    expect(fulfillWaitingMock).toHaveBeenCalledTimes(1);
  });

  it("ajoute cinq profils avec un e-mail commun en une insertion et conserve l'attribution manuelle", async () => {
    const profiles = Array.from({ length: 5 }, (_, index) => ({ profile_name: `Aura0${index + 1}`, profile_pin: `000${index + 1}` }));
    const response = await request(app).post("/api/admin/inventory")
      .set("Authorization", adminAuthorization)
      .send({ account_email: "Account@Aura-Stream.com", profiles, manual_assignment: true });
    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({ added: 5, manual_assignment: true });
    expect(insertMock).toHaveBeenCalledTimes(1);
    expect(insertMock.mock.calls[0][0]).toHaveLength(5);
    for (const [index, row] of insertMock.mock.calls[0][0].entries()) {
      expect(row).toMatchObject({
        account_email: "account@aura-stream.com", service: "netflix", profile_name: profiles[index].profile_name,
        profile_pin: expect.stringMatching(/^enc:v1:/), is_used: false,
      });
      expect(decryptInventorySecret(row.profile_pin)).toBe(profiles[index].profile_pin);
    }
    expect(fulfillWaitingMock).not.toHaveBeenCalled();
  });

  it("limite la lecture du stock et ses compteurs aux profils Netflix", async () => {
    const netflixProfile = { id: "profile-netflix", service: "netflix", account_email: "demo@example.com", is_used: false, profile_pin: encryptInventorySecret("0123") };
    const serviceMock = vi.fn();
    const rangeMock = vi.fn(async () => ({ data: [netflixProfile], error: null }));
    // Count queries resolve directly; the row query is ordered then paged.
    const filtered = () => {
      const counted = Promise.resolve({ count: 1, error: null });
      return Object.assign(counted, {
        eq: () => Promise.resolve({ count: 1, error: null }),
        not: () => Promise.resolve({ count: 0, error: null }),
        order: () => ({ order: () => ({ range: rangeMock }) }),
      });
    };
    fromMock.mockReturnValue({ select: vi.fn(() => ({ ilike: serviceMock.mockImplementation(filtered) })) });
    const response = await request(app).get("/api/admin/inventory")
      .set("Authorization", adminAuthorization);
    expect(response.status).toBe(200);
    expect(serviceMock.mock.calls.every(call => call[0] === "service" && call[1] === "netflix")).toBe(true);
    expect(serviceMock).toHaveBeenCalledTimes(4);
    expect(rangeMock).toHaveBeenCalledWith(0, 499);
    expect(response.body.counts).toEqual({ total: 1, available: 1, cleanup: 0 });
    expect(response.body.inventory).toHaveLength(1);
    expect(response.body.inventory[0].service).toBe("netflix");
    expect(response.body.inventory[0].profile_pin).toBe("0123");
  });

  it("valide tous les profils avant insertion pour éviter un ajout partiel", async () => {
    const response = await request(app).post("/api/admin/inventory")
      .set("Authorization", adminAuthorization)
      .send({ account_email: "account@aura-stream.com", profiles: [
        { profile_name: "Aura01", profile_pin: "0001" },
        { profile_name: "Aura02", profile_pin: "bad" },
      ] });
    expect(response.status).toBe(400);
    expect(insertMock).not.toHaveBeenCalled();
    expect(fulfillWaitingMock).not.toHaveBeenCalled();
  });

  it.each([[], Array(6).fill({ profile_name: "Aura01", profile_pin: "0001" }), "invalid", [null]])("refuse les lots de profils invalides %j", async profiles => {
    await request(app).post("/api/admin/inventory").set("Authorization", adminAuthorization)
      .send({ account_email: "account@aura-stream.com", profiles }).expect(400);
    expect(insertMock).not.toHaveBeenCalled();
  });

  it("attribue automatiquement les profils d'un lot quand l'option manuelle est désactivée", async () => {
    const response = await request(app).post("/api/admin/inventory").set("Authorization", adminAuthorization)
      .send({ account_email: "account@aura-stream.com", profiles: [{ profile_name: "Aura01", profile_pin: "0001" }], manual_assignment: false }).expect(201);
    expect(response.body.added).toBe(1);
    expect(fulfillWaitingMock).toHaveBeenCalledTimes(1);
  });

  it("refuse un profil incomplet avant tout accès à la base", async () => {
    const response = await request(app)
      .post("/api/admin/inventory")
      .set("Authorization", adminAuthorization)
      .send({
        service: "netflix",
        account_email: "aurastream07@aura-stream.com",
        profile_name: "",
        profile_pin: "0707",
      });

    expect(response.status).toBe(400);
    expect(response.body.error).toContain("profil Netflix");
    expect(insertMock).not.toHaveBeenCalled();
  });

  it("retourne un message clair quand le profil existe déjà", async () => {
    insertMock.mockResolvedValueOnce({ error: { code: "23505" } });

    const response = await request(app)
      .post("/api/admin/inventory")
      .set("Authorization", adminAuthorization)
      .send({
        service: "netflix",
        account_email: "aurastream06@aura-stream.com",
        profile_name: "Aura 6",
        profile_pin: "0606",
      });

    expect(response.status).toBe(409);
    expect(response.body.error).toContain("existe déjà");
    expect(fulfillWaitingMock).not.toHaveBeenCalled();
  });

  it("supprime un profil disponible avec l'opération atomique", async () => {
    const inventoryId = "4973a601-68ac-4d08-b2ae-6b8613b005e4";
    const response = await request(app)
      .delete(`/api/admin/inventory/${inventoryId}`)
      .set("Authorization", adminAuthorization)
      .send({});

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true });
    expect(rpcMock).toHaveBeenCalledWith("delete_inactive_inventory_item", {
      p_inventory_id: inventoryId,
      p_confirm_disconnected: false,
    });
    expect(appendAuditLogMock).toHaveBeenCalledWith(expect.objectContaining({
      action: "admin_inventory_delete",
      actorUserId: "admin-id",
      targetId: inventoryId,
    }));
  });

  it("autorise la suppression confirmée d'un profil lié à une commande inactive", async () => {
    const inventoryId = "78dfcba1-52bd-4c7a-b47b-d2f43a6714fa";
    rpcMock.mockResolvedValueOnce({
      data: { result: "deleted", previous_order_id: "ORD-expired" },
      error: null,
    });

    const response = await request(app)
      .delete(`/api/admin/inventory/${inventoryId}`)
      .set("Authorization", adminAuthorization)
      .send({ confirm_disconnected: true });

    expect(response.status).toBe(200);
    expect(rpcMock).toHaveBeenCalledWith("delete_inactive_inventory_item", {
      p_inventory_id: inventoryId,
      p_confirm_disconnected: true,
    });
    expect(appendAuditLogMock).toHaveBeenCalledWith(expect.objectContaining({
      details: { previous_order_id: "ORD-expired" },
    }));
  });

  it("refuse de supprimer le profil d'un abonnement encore actif", async () => {
    rpcMock.mockResolvedValueOnce({ data: { result: "assigned_active" }, error: null });

    const response = await request(app)
      .delete("/api/admin/inventory/8907ce93-eb65-4fbd-9e95-3a7cc1c3071b")
      .set("Authorization", adminAuthorization)
      .send({ confirm_disconnected: true });

    expect(response.status).toBe(409);
    expect(response.body.error).toContain("encore actif");
    expect(appendAuditLogMock).not.toHaveBeenCalled();
  });
});
