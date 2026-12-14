export async function verifyWompiSignature(
  body: string,
  signature: string,
  secret: string,
): Promise<boolean> {
  try {
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secret).slice().buffer,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const signatureBytes = await crypto.subtle.sign(
      "HMAC",
      key,
      encoder.encode(body).slice().buffer,
    );
    const computed = Array.from(new Uint8Array(signatureBytes))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");

    if (computed.length !== signature.length) return false;
    let difference = 0;
    for (let i = 0; i < computed.length; i++) {
      difference |= computed.charCodeAt(i) ^ signature.charCodeAt(i);
    }
    return difference === 0;
  } catch {
    return false;
  }
}
