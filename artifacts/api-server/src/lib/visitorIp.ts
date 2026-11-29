import crypto from "node:crypto";
import net from "node:net";
import type { NextFunction, Request, Response } from "express";

// Header added by the Vercel rewrite of www.aura-stream.com/api/*. Its value
// comes from a Vercel environment variable and must equal TRUSTED_PROXY_SECRET.
export const PROXY_SECRET_HEADER = "x-aura-proxy-secret";
const MIN_SECRET_LENGTH = 32;

function sameSecret(received: unknown, expected: string): boolean {
  if (typeof received !== "string" || !received) return false;
  // Hash both values so the comparison takes the same time whatever the length.
  const a = crypto.createHash("sha256").update(received).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

// Behind Render, req.ip is one of a few shared edge relays, not the visitor.
// Vercel sends the visitor's public address in X-Real-IP when it proxies to
// an external origin. That header is trusted only when the request also proves
// it came through the Vercel rewrite; direct calls to Render keep req.ip.
export function trustedVisitorIp(req: Request): string | null {
  const received = req.headers[PROXY_SECRET_HEADER];
  // Route handlers and logs never see the shared secret.
  delete req.headers[PROXY_SECRET_HEADER];

  const expected = process.env.TRUSTED_PROXY_SECRET || "";
  if (expected.length < MIN_SECRET_LENGTH || !sameSecret(received, expected)) return null;

  const raw = req.headers["x-real-ip"];
  const ip = typeof raw === "string" ? raw.trim() : "";
  return net.isIP(ip) ? ip : null;
}

export function attachVisitorIp(req: Request, _res: Response, next: NextFunction): void {
  const visitor = trustedVisitorIp(req);
  if (visitor) {
    // Every limiter keys on req.ip, so they all count per visitor from here.
    Object.defineProperty(req, "ip", { value: visitor, configurable: true, enumerable: true });
  }
  next();
}
