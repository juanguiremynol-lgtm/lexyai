import { assertEquals } from "jsr:@std/assert";
import { verifyWompiSignature } from "./wompiSignature.ts";

const BODY = '{"event":"test","data":{"id":"tx_1"}}';
const SECRET = "wompi-secret";
// Reference HMAC-SHA256 of BODY under SECRET, hex-encoded.
const VALID = "599814986a7cdf1f9a4d8583cf268dc4a145d5b01fab90a6b0ac8b18404638f7";

Deno.test("verifyWompiSignature accepts the reference HMAC-SHA256 digest", async () => {
  assertEquals(await verifyWompiSignature(BODY, VALID, SECRET), true);
});

Deno.test("verifyWompiSignature accepts an uppercase hex digest", async () => {
  assertEquals(await verifyWompiSignature(BODY, VALID.toUpperCase(), SECRET), true);
});

Deno.test("verifyWompiSignature rejects a tampered body", async () => {
  assertEquals(await verifyWompiSignature(BODY + " ", VALID, SECRET), false);
});

Deno.test("verifyWompiSignature rejects a wrong secret", async () => {
  assertEquals(await verifyWompiSignature(BODY, VALID, "other-secret"), false);
});

Deno.test("verifyWompiSignature rejects empty inputs", async () => {
  assertEquals(await verifyWompiSignature("", VALID, SECRET), false);
  assertEquals(await verifyWompiSignature(BODY, "", SECRET), false);
  assertEquals(await verifyWompiSignature(BODY, VALID, ""), false);
});
