import crypto from "node:crypto";
import net from "node:net";
import type { NextFunction, Request, Response } from "express";
import { logger } from "./logger";

// Header added by the Vercel route of www.aura-stream.com/api/*. Its value
// comes from a Vercel environment variable and must equal TRUSTED_PROXY_SECRET.
export const PROXY_SECRET_HEADER = "x-aura-proxy-secret";
const MIN_SECRET_LENGTH = 32;

// Header names (never values) reported when the visitor address is missing.
const ADDRESS_HEADERS = [
  "x-real-ip",
  "x-forwarded-for",
  "x-vercel-forwarded-for",
  "x-vercel-id",
  "cf-connecting-ip",
  "true-client-ip",
] as const;

export type VisitorIpDiagnostic =
  | "secret_not_configured"
  | "secret_absent"
  | "secret_mismatch"
  | "visitor_ip_missing"
  | "visitor_ip_trusted";

const DIAGNOSTIC_INTERVAL_MS = 10 * 60 * 1000;
const lastDiagnostic = new Map<VisitorIpDiagnostic, number>();

export function resetVisitorIpDiagnostics(): void {
  lastDiagnostic.clear();
}

// One line per outcome every 10 minutes at most. Lengths and header names
// only: neither the shared secret nor any visitor address is ever logged.
function diagnose(reason: VisitorIpDiagnostic, details: Record<string, unknown> = {}): void {
  const now = Date.now();
  const last = lastDiagnostic.get(reason);
  if (last !== undefined && now - last < DIAGNOSTIC_INTERVAL_MS) return;
  lastDiagnostic.set(reason, now);
  const entry = { visitorIp: { reason, ...details } };
  if (reason === "visitor_ip_trusted") logger.info(entry, "Visitor IP taken from the Vercel proxy");
  else logger.warn(entry, "Visitor IP not taken from the Vercel proxy");
}

function headerText(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value.join(",") : value ?? "").trim();
}

function sameSecret(received: string, expected: string): boolean {
  // Hash both values so the comparison takes the same time whatever the length.
  const a = crypto.createHash("sha256").update(received).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

// The visitor address set by Vercel. The `routes` proxy that adds the secret
// sends x-vercel-forwarded-for but no X-Real-IP (seen in production logs on
// 29 November 2026), so X-Real-IP is never trusted: nothing guarantees Vercel
// overwrites a value a client sends. The last entry is the one Vercel adds,
// whether it overwrites the header or appends to a client-supplied value.
function vercelVisitorAddress(req: Request): string {
  const entries = headerText(req.headers["x-vercel-forwarded-for"]).split(",");
  return entries[entries.length - 1].trim();
}

// Behind Render, req.ip is one of a few shared edge relays, not the visitor.
// The address Vercel forwards is trusted only when the request also proves it
// came through the Vercel route; direct calls to Render keep req.ip.
export function trustedVisitorIp(req: Request): string | null {
  // Surrounding whitespace from a pasted secret must not disable the feature.
  const received = headerText(req.headers[PROXY_SECRET_HEADER]);
  // Route handlers and logs never see the shared secret.
  delete req.headers[PROXY_SECRET_HEADER];

  const expected = (process.env.TRUSTED_PROXY_SECRET || "").trim();
  if (expected.length < MIN_SECRET_LENGTH) {
    if (received) diagnose("secret_not_configured", { configuredLength: expected.length });
    return null;
  }
  if (!received) {
    // Direct calls (SlickPay webhook, scheduled jobs) legitimately have no
    // secret; only traffic that Vercel proxied is worth reporting.
    if (req.headers["x-vercel-id"]) diagnose("secret_absent");
    return null;
  }
  if (!sameSecret(received, expected)) {
    diagnose("secret_mismatch", { receivedLength: received.length, expectedLength: expected.length });
    return null;
  }

  const ip = vercelVisitorAddress(req);
  if (!net.isIP(ip)) {
    diagnose("visitor_ip_missing", {
      addressHeaders: ADDRESS_HEADERS.filter(name => req.headers[name] !== undefined),
    });
    return null;
  }
  diagnose("visitor_ip_trusted");
  return ip;
}

export function attachVisitorIp(req: Request, _res: Response, next: NextFunction): void {
  const visitor = trustedVisitorIp(req);
  if (visitor) {
    // Every limiter keys on req.ip, so they all count per visitor from here.
    Object.defineProperty(req, "ip", { value: visitor, configurable: true, enumerable: true });
  }
  next();
}
