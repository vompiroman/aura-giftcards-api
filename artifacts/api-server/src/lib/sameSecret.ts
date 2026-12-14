import crypto from "crypto";

// Compares a received secret with the expected one in constant time. Both are
// hashed first, so the duration reveals neither the matching prefix nor the
// expected length.
export function sameSecret(received: string, expected: string): boolean {
  const a = crypto.createHash("sha256").update(received).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}
