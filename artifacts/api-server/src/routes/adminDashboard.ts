import { Router } from "express";
import rateLimit from "express-rate-limit";
import { requireAdmin } from "../middleware/requireAdmin";
import { supabaseAdmin } from "../lib/supabase";

const router = Router();
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_REPORT_DAYS = 366;
function parseDateOnly(value: unknown): string | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value ? null : value;
}

function dateRangeDays(startDate: string, endDate: string): number {
  return Math.floor((Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / DAY_MS) + 1;
}

const adminReadLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Trop de requêtes administrateur. Réessayez dans une minute." },
});

router.get("/admin/dashboard", adminReadLimiter, requireAdmin, async (req, res) => {
  const requestedStart = req.query.start_date;
  const requestedEnd = req.query.end_date;
  const hasCustomRange = requestedStart !== undefined || requestedEnd !== undefined;
  const startDate = parseDateOnly(requestedStart);
  const endDate = parseDateOnly(requestedEnd);

  if (hasCustomRange && (!startDate || !endDate)) {
    return res.status(400).json({ error: "Sélectionnez une date de début et une date de fin valides." });
  }

  const customDays = startDate && endDate ? dateRangeDays(startDate, endDate) : null;
  if (customDays !== null && (customDays < 1 || customDays > MAX_REPORT_DAYS)) {
    return res.status(400).json({ error: "La période doit contenir entre 1 et 366 jours." });
  }

  const parsedDays = Number.parseInt(String(req.query.days || "30"), 10);
  const days = customDays || (Number.isFinite(parsedDays) ? Math.max(7, Math.min(parsedDays, 365)) : 30);

  const { data, error } = startDate && endDate
    ? await supabaseAdmin.rpc("admin_dashboard_between", { p_start: startDate, p_end: endDate })
    : await supabaseAdmin.rpc("get_admin_dashboard_metrics", { p_days: days });

  if (error || !data || typeof data !== "object") {
    req.log?.error({ error }, "Admin dashboard metrics failed");
    return res.status(503).json({ error: "Les statistiques administrateur sont momentanément indisponibles." });
  }

  // Older versions of the reporting RPC include empty stock cards for services
  // that are activated manually. Only Netflix profiles belong to inventory.
  const stock = (Array.isArray(data.stock) ? data.stock : []).filter(
    (item: { service?: unknown }) => String(item?.service || "").trim().toLowerCase() === "netflix",
  );

  return res.json({
    generated_at: new Date().toISOString(),
    period_days: days,
    ...(startDate && endDate && { period_start: startDate, period_end: endDate }),
    ...(data as Record<string, unknown>),
    stock,
  });
});

router.get("/admin/audit-logs", adminReadLimiter, requireAdmin, async (req, res) => {
  const parsedLimit = Number.parseInt(String(req.query.limit || "30"), 10);
  const limit = Number.isFinite(parsedLimit) ? Math.max(1, Math.min(parsedLimit, 100)) : 30;

  const { data, error } = await supabaseAdmin
    .from("audit_logs")
    .select("id, created_at, action, target_type, target_id, details")
    .order("created_at", { ascending: false })
    .limit(limit);

  if (error) {
    req.log?.error({ error }, "Admin audit log read failed");
    return res.status(503).json({ error: "Le journal d’activité est momentanément indisponible." });
  }

  return res.json({ events: data || [] });
});

export default router;
