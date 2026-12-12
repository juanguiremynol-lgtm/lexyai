/**
 * Wompi webhook signature verification (HMAC-SHA256 over the raw request body).
 *
 * Wompi signs the raw JSON body with the configured webhook secret and sends the
 * hex digest in the `X-Signature` header. The secret must be imported as a
 * CryptoKey — handing raw bytes to crypto.subtle.sign is a type error and would
 * never verify anything.
 */

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function verifyWompiSignature(
  rawBody: string,
  signature: string,
  secret: string,
): Promise<boolean> {
  if (!rawBody || !signature || !secret) return false;
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const mac = await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(rawBody),
    );
    return timingSafeEqualHex(toHex(mac), signature.trim().toLowerCase());
  } catch {
    return false;
  }
}
