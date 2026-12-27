import { Router, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { appendAuditLog } from "../lib/auditLog";
import { isTemporaryAuthError } from "../lib/authAvailability";
import { accessTokenFromRequest } from "../lib/sessionCookies";
import { supabaseAdmin, supabaseAuth } from "../lib/supabase";
import { requireAdmin, type AuthedRequest } from "../middleware/requireAdmin";

const router = Router();
const SERVICES = ["netflix", "spotify", "crunchyroll", "snapchat"] as const;
const PUBLIC_FIELDS = "display_name, rating, comment, service, created_at";
const ADMIN_FIELDS = `id, order_id, status, moderated_at, ${PUBLIC_FIELDS}`;
const PUBLIC_REVIEW_COUNT = 6;

const writeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Trop d’envois. Réessaie dans quelques minutes." },
});
const adminWriteLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Trop de modifications. Réessayez dans une minute." },
});

// Plain single-line text: control and text-direction override characters could
// disturb the page around a published review.
const plainText = (value: string) => value
  .replace(/\s+/g, " ")
  .replace(/[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu, "")
  .replace(/ {2,}/g, " ")
  .trim();

const reviewInput = z.object({
  order_id: z.string().regex(/^ORD-[A-Za-z0-9-]{6,40}$/),
  rating: z.number().int().min(1).max(5),
  comment: z.string().max(2000).transform(plainText).pipe(z.string().min(3).max(500)),
});
const moderationInput = z.object({ status: z.enum(["approved", "rejected"]) });

async function customer(req: Request, res: Response) {
  const token = accessTokenFromRequest(req);
  if (token) {
    const { data, error } = await supabaseAuth.auth.getUser(token);
    if (isTemporaryAuthError(error)) {
      res.status(503).json({ error: "Service d'authentification indisponible." });
      return null;
    }
    if (!error && data?.user?.id) return data.user;
  }
  res.status(401).json({ error: "Token invalide ou expiré." });
  return null;
}

function orderService(items: unknown) {
  const names = (Array.isArray(items) ? items : [])
    .map(item => String(item?.name || item?.service || "").toLowerCase());
  return SERVICES.find(service => names.some(name => name.includes(service)));
}

router.get("/reviews", async (req, res): Promise<any> => {
  const { data, error } = await supabaseAdmin.from("customer_reviews").select(PUBLIC_FIELDS)
    .eq("status", "approved")
    .order("created_at", { ascending: false })
    .limit(PUBLIC_REVIEW_COUNT);
  if (error) {
    req.log?.error({ code: error.code }, "Published reviews unavailable");
    return res.status(503).json({ error: "Avis momentanément indisponibles." });
  }
  res.setHeader("Cache-Control", "public, max-age=300");
  res.removeHeader("Pragma");
  return res.json({ reviews: data || [] });
});

router.get("/reviews/eligibility", async (req, res): Promise<any> => {
  const user = await customer(req, res);
  if (!user) return;
  const { data, error } = await supabaseAdmin.from("customer_reviews").select("id")
    .eq("user_id", user.id).maybeSingle();
  // The offer is optional: an unavailable table hides it.
  if (error) req.log?.error({ code: error.code }, "Review eligibility unavailable");
  return res.json({ can_review: !error && !data });
});

router.post("/reviews", writeLimiter, async (req, res): Promise<any> => {
  const input = reviewInput.safeParse(req.body);
  if (!input.success) {
    return res.status(400).json({ error: "Choisis une note et écris un commentaire de 3 à 500 caractères." });
  }
  const user = await customer(req, res);
  if (!user) return;
  const { order_id, rating, comment } = input.data;

  const { data: order, error: orderError } = await supabaseAdmin.from("orders").select("order_id, items")
    .eq("order_id", order_id)
    .eq("customer_user_id", user.id)
    .eq("payment_status", "paid")
    .in("status", ["active", "completed"])
    .maybeSingle();
  if (orderError) return res.status(503).json({ error: "Impossible d’enregistrer ton avis pour le moment." });
  const service = orderService(order?.items);
  if (!order || !service) return res.status(404).json({ error: "Aucune commande livrée ne correspond à cet avis." });

  const { error } = await supabaseAdmin.from("customer_reviews").insert({
    user_id: user.id,
    order_id,
    service,
    display_name: Array.from(plainText(String(user.user_metadata?.first_name || ""))).slice(0, 40).join("").trim() || "Client",
    rating,
    comment,
  });
  if (error?.code === "23505") return res.status(409).json({ error: "Tu as déjà laissé un avis. Merci !" });
  if (error) {
    req.log?.error({ code: error.code }, "Review creation failed");
    return res.status(503).json({ error: "Impossible d’enregistrer ton avis pour le moment." });
  }
  return res.status(201).json({ success: true });
});

router.get("/admin/reviews", requireAdmin, async (req, res): Promise<any> => {
  // "rejected" and "pending" sort before "approved": the oldest published
  // reviews are the first left out, never one still awaiting a decision.
  const { data, error } = await supabaseAdmin.from("customer_reviews").select(ADMIN_FIELDS)
    .order("status", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(200);
  if (error) {
    req.log?.error({ code: error.code }, "Admin review list failed");
    return res.status(503).json({ error: "Impossible de charger les avis." });
  }
  return res.json({ reviews: data || [] });
});

router.patch("/admin/reviews/:id", adminWriteLimiter, requireAdmin, async (req: AuthedRequest, res): Promise<any> => {
  const id = z.uuid().safeParse(req.params.id);
  const input = moderationInput.safeParse(req.body);
  if (!id.success || !input.success) return res.status(400).json({ error: "Modification de l’avis invalide." });
  const { data, error } = await supabaseAdmin.from("customer_reviews").update({
    status: input.data.status,
    moderated_at: new Date().toISOString(),
    moderated_by: req.adminUserId,
  }).eq("id", id.data).select("id, status").maybeSingle();
  if (error) return res.status(503).json({ error: "Impossible de modifier cet avis." });
  if (!data) return res.status(404).json({ error: "Avis introuvable." });
  void appendAuditLog({
    action: "admin_review_moderation",
    actorUserId: req.adminUserId,
    targetType: "review",
    targetId: id.data,
    details: { status: input.data.status },
  });
  return res.json({ review: data });
});

export default router;
