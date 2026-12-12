import { assertEquals } from "jsr:@std/assert@1";
import { verifyWompiSignature } from "./wompiSignature.ts";

Deno.test("Wompi signature accepts the documented HMAC-SHA256 vector", async () => {
  const body = "The quick brown fox jumps over the lazy dog";
  const signature = "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8";

  assertEquals(await verifyWompiSignature(body, signature, "key"), true);
  assertEquals(await verifyWompiSignature(`${body} `, signature, "key"), false);
});
