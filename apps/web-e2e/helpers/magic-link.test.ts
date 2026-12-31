import { strict as assert } from "node:assert";
import { test } from "node:test";
import { hashMagicToken, magicLinkIdentifier, magicLinkRecord } from "./magic-link.ts";

// Check the seed helper against a known value. The package runs these
// tests with `tsx --test` without a database. They never call the plugin,
// so a change to the plugin alone cannot make this comparison fail.

test("hashMagicToken is base64url SHA-256 without padding (the plugin's defaultKeyHasher)", () => {
  // SHA-256("abc") = ba7816bf…15ad, base64url-encoded.
  assert.equal(hashMagicToken("abc"), "ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0");
  // A 32-byte digest is 43 base64url characters — no `=` padding, no `+`/`/`.
  const hashed = hashMagicToken("0123456789abcdef0123456789abcdef");
  assert.match(hashed, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(hashed, "0123456789abcdef0123456789abcdef");
});

test("the seeded row's identifier is the plugin's namespaced hash (1.7's `magic-link:` prefix)", () => {
  assert.equal(
    magicLinkIdentifier("abc"),
    "magic-link:ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0",
  );
});

test("the seeded row's value is the plugin's typed record (1.7 parses it with a strict schema)", () => {
  // The plugin requires the `type` literal. This test also pins the key
  // order that our helper emits, though the plugin accepts either order.
  assert.equal(
    magicLinkRecord("first@example.test"),
    '{"type":"magic-link","email":"first@example.test"}',
  );
  assert.deepEqual(Object.keys(JSON.parse(magicLinkRecord("x@example.test"))), ["type", "email"]);
});
