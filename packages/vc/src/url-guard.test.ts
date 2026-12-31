import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  assertFetchableUrl,
  PRIVATE_USE_HOSTNAMES,
  UrlGuardError,
  type UrlGuardRefusalReason,
} from "./url-guard";

/**
 * Non-https, private/link-local, and origin-mismatched fetch targets are
 * refused before any request. The
 * guard throws — no fetch implementation is even reachable from here.
 *
 * The name-side cases are derived from the spec's stated classes. Coverage of
 * the token list is pinned from both directions, because one direction alone
 * is not a gate: the behaviour table ITERATES the guard's exported constant
 * (so a token added without support fails), and a separate test pins that
 * constant against a LITERAL (so a token removed fails — iterating alone would
 * drop its own coverage along with the token).
 */

/** [base address, prefix length] — the IPv4 blocks the guard refuses, from the IANA special-purpose registry. */
const SPECIAL_PURPOSE_V4: ReadonlyArray<readonly [number, number]> = [
  [0x00000000, 8], // 0.0.0.0/8
  [0x0a000000, 8], // 10.0.0.0/8
  [0x64400000, 10], // 100.64.0.0/10
  [0x7f000000, 8], // 127.0.0.0/8
  [0xa9fe0000, 16], // 169.254.0.0/16
  [0xac100000, 12], // 172.16.0.0/12
  [0xc0000000, 24], // 192.0.0.0/24
  [0xc0000200, 24], // 192.0.2.0/24
  [0xc0586300, 24], // 192.88.99.0/24
  [0xc0a80000, 16], // 192.168.0.0/16
  [0xc6120000, 15], // 198.18.0.0/15
  [0xc6336400, 24], // 198.51.100.0/24
  [0xcb007100, 24], // 203.0.113.0/24
  [0xe0000000, 4], // 224.0.0.0/4
  [0xf0000000, 4], // 240.0.0.0/4
];

/** [leading hex digits, prefix length] — the IPv6 blocks the guard refuses. */
const SPECIAL_PURPOSE_V6: ReadonlyArray<readonly [string, number]> = [
  ["000000000000000000000000", 96], // ::/96
  ["00000000000000000000ffff", 96], // ::ffff:0:0/96
  ["0000000000000000ffff0000", 96], // ::ffff:0:0:0/96
  ["0064ff9b", 32], // 64:ff9b::/32
  ["0100000000000000", 64], // 100::/64
  ["20010000", 32], // 2001::/32
  ["20010db8", 32], // 2001:db8::/32
  ["2002", 16], // 2002::/16
  ["3fff0", 20], // 3fff::/20
  ["fc", 7], // fc00::/7
  ["fe80", 10], // fe80::/10
  ["fec0", 10], // fec0::/10
  ["ff", 8], // ff00::/8
];

function reasonOf(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (error) {
    if (error instanceof UrlGuardError) return error.reason;
    throw error;
  }
}

describe("assertFetchableUrl", () => {
  it("refuses every non-https scheme", () => {
    expect(reasonOf(() => assertFetchableUrl("http://issuer.example.com/x"))).toBe("not_https");
    expect(reasonOf(() => assertFetchableUrl("ftp://issuer.example.com/x"))).toBe("not_https");
    expect(reasonOf(() => assertFetchableUrl("file:///etc/passwd"))).toBe("not_https");
  });

  it("refuses loopback, private, link-local, CGNAT and unspecified IPv4 literals", () => {
    for (const host of [
      "127.0.0.1",
      "10.0.0.8",
      "172.16.4.1",
      "172.31.255.255",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.1.1",
      "0.0.0.0",
      "192.0.0.1",
      "198.18.0.1",
    ]) {
      expect(reasonOf(() => assertFetchableUrl(`https://${host}/keys`))).toBe("private_address");
    }
    // Public v4 literals stay allowed (the guard blocks ranges, not literals).
    expect(assertFetchableUrl("https://93.184.216.34/keys")).toBeInstanceOf(URL);
  });

  it("refuses loopback, ULA, link-local and v4-mapped IPv6 literals", () => {
    for (const host of [
      "[::1]",
      "[fc00::1]",
      "[fd12:3456::1]",
      "[fe80::1]",
      "[::ffff:127.0.0.1]",
    ]) {
      expect(reasonOf(() => assertFetchableUrl(`https://${host}/keys`))).toBe("private_address");
    }
  });

  it("refuses the IPv6 ranges that smuggle a v4 address past the v4 checks", () => {
    for (const host of [
      "[64:ff9b::7f00:1]", // NAT64 well-known /96 carrying 127.0.0.1
      "[64:ff9b::]",
      "[64:ff9b:1::7f00:1]", // NAT64 local-use /48 (RFC 8215), same primitive
      "[fec0::1]", // deprecated site-local
      "[feff:ffff:ffff:ffff:ffff:ffff:ffff:ffff]", // fec0::/10 upper bound
      "[::7f00:1]", // IPv4-compatible ::/96, also 127.0.0.1
    ]) {
      expect(reasonOf(() => assertFetchableUrl(`https://${host}/keys`))).toBe("private_address");
    }
    // Negative controls: each sits just outside a range added above, so a rule
    // widened by one nibble refuses one of these.
    for (const host of ["[2606:4700::1]", "[fe00::1]", "[fe70::1]", "[64:ff9a::1]", "[::2:3:4]"]) {
      expect(assertFetchableUrl(`https://${host}/keys`)).toBeInstanceOf(URL);
    }
  });

  it("refuses exactly the special-purpose IPv4 blocks, and no other IPv4 literal", () => {
    const inBlock = (address: number) =>
      SPECIAL_PURPOSE_V4.some(([base, bits]) => address >>> (32 - bits) === base >>> (32 - bits));
    const dotted = (address: number) =>
      [24, 16, 8, 0].map((shift) => (address >>> shift) & 0xff).join(".");
    const verdict = (address: number) =>
      reasonOf(() => assertFetchableUrl(`https://${dotted(address)}/x`));
    // Both edges of every block, and the address just outside each edge.
    for (const [base, bits] of SPECIAL_PURPOSE_V4) {
      const last = (base | (2 ** (32 - bits) - 1)) >>> 0;
      for (const address of [base, last]) expect(verdict(address)).toBe("private_address");
      for (const address of [(base - 1) >>> 0, (last + 1) >>> 0]) {
        expect(verdict(address)).toBe(inBlock(address) ? "private_address" : undefined);
      }
    }
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 2 ** 32 - 1 }), (address) => {
        expect(verdict(address)).toBe(inBlock(address) ? "private_address" : undefined);
      }),
    );
  });

  it("refuses every address inside the special-purpose IPv6 blocks", () => {
    const literal = (address: bigint) =>
      Array.from({ length: 8 }, (_, group) =>
        ((address >> BigInt(112 - 16 * group)) & 0xffffn).toString(16),
      ).join(":");
    fc.assert(
      fc.property(
        fc.constantFrom(...SPECIAL_PURPOSE_V6),
        fc.bigInt({ min: 0n, max: 2n ** 128n - 1n }),
        ([prefix, bits], noise) => {
          const base = BigInt(`0x${prefix.padEnd(32, "0")}`);
          const address = base | (noise & (2n ** BigInt(128 - bits) - 1n));
          expect(reasonOf(() => assertFetchableUrl(`https://[${literal(address)}]/x`))).toBe(
            "private_address",
          );
        },
      ),
    );
    // Just outside each block read by prefix, and a group that only spells like one.
    for (const host of [
      "[2001:1::1]",
      "[2001:db9::1]",
      "[2003::1]",
      "[3fff:1000::1]",
      "[100:0:0:1::1]",
      "[ff::1]",
    ]) {
      expect(assertFetchableUrl(`https://${host}/x`)).toBeInstanceOf(URL);
    }
  });

  it("pins the private-use token list itself", () => {
    // The behaviour test below iterates the constant, so it can only catch a
    // token ADDED without support — removing one removes its own coverage too.
    // This literal is the half that fails when a token is dropped.
    expect([...PRIVATE_USE_HOSTNAMES]).toEqual([
      "localhost",
      "local",
      "internal",
      "home.arpa",
      "alt",
      "onion",
      "lan",
      "home",
      "corp",
      "intranet",
    ]);
  });

  it("refuses every private-use name, bare and as a suffix", () => {
    for (const token of PRIVATE_USE_HOSTNAMES) {
      expect(reasonOf(() => assertFetchableUrl(`https://${token}/x`))).toBe("private_address");
      expect(reasonOf(() => assertFetchableUrl(`https://host.${token}/x`))).toBe("private_address");
    }
  });

  it("matches a label sequence, not a substring", () => {
    // The first three final labels merely END WITH a token, so a degraded bare
    // `endsWith(token)` would refuse them.
    for (const url of [
      "https://shop.milan/x",
      "https://x.mylocal/x",
      "https://x.myhome/x",
      "https://notlocal.example.com/x",
    ]) {
      expect(assertFetchableUrl(url)).toBeInstanceOf(URL);
    }
  });

  it("refuses the trailing-dot form of every name rule", () => {
    for (const url of ["https://localhost./", "https://a.localhost./", "https://printer.local./"]) {
      expect(reasonOf(() => assertFetchableUrl(url))).toBe("private_address");
    }
    // A public name keeps its root dot and stays fetchable.
    expect(assertFetchableUrl("https://issuer.example.com./x")).toBeInstanceOf(URL);
  });

  it("refuses an empty label, including the ADDRESS side it would otherwise skip", () => {
    // `URL` drops at most one root dot, so `169.254.169.254..` stayed a
    // "domain": it missed the IPv4 branch and walked out the terminal allow.
    // Reachable raw, percent-encoded, and via the Unicode ideographic stop.
    for (const url of [
      "https://169.254.169.254../latest/meta-data/",
      "https://127.0.0.1../x",
      "https://localhost../hook",
      "https://printer.local../",
      "https://nas../cv.pdf",
      "https://localhost%2e%2e/x",
      "https://printer.local。。/x",
      "https://.example.com/x",
      "https://a..example.com/x",
      // Fail closed on a PUBLIC name too: an empty label is malformed, not a
      // synonym. Normalizing every trailing dot away would allow this one.
      "https://example.com../x",
    ]) {
      expect(reasonOf(() => assertFetchableUrl(url))).toBe("private_address");
    }
    // …while the single root dot stays the legitimate FQDN form.
    expect(assertFetchableUrl("https://example.com./x")).toBeInstanceOf(URL);
  });

  it("refuses dotless single-label hosts", () => {
    for (const host of ["printer", "nas", "intranet"]) {
      expect(reasonOf(() => assertFetchableUrl(`https://${host}/x`))).toBe("private_address");
    }
  });

  it("normalizes case and leaves punycode labels to the suffix rule", () => {
    expect(reasonOf(() => assertFetchableUrl("https://xn--fsq.local/x"))).toBe("private_address");
    expect(reasonOf(() => assertFetchableUrl("https://PRINTER.LOCAL/x"))).toBe("private_address");
  });

  it("still allows the public control set, RFC 2606 fixture hosts included", () => {
    for (const url of [
      "https://issuer.example.com/.well-known/did.json",
      "https://93.184.216.34/keys",
      "https://hooks.example.co.jp/matchwire",
      "https://push.example/subscribe",
      "https://evil.example/mcp",
      "https://matchwire.test/x",
    ]) {
      expect(assertFetchableUrl(url)).toBeInstanceOf(URL);
    }
  });

  it("keeps the refusal vocabulary at exactly four members", () => {
    // Name refusals reuse `private_address`, so the MCP `details.urlGuard`
    // passthrough and the four locales of `reason.invalid_url` need no change.
    // The `Record` annotation is what gates this — typecheck fails on a member
    // added (TS2741) and on one removed (TS2353).
    const reasons: Record<UrlGuardRefusalReason, true> = {
      malformed_url: true,
      not_https: true,
      private_address: true,
      origin_mismatch: true,
    };
    void reasons;
  });

  it("refuses localhost names and embedded credentials", () => {
    expect(reasonOf(() => assertFetchableUrl("https://localhost/keys"))).toBe("private_address");
    expect(reasonOf(() => assertFetchableUrl("https://a.localhost/keys"))).toBe("private_address");
    expect(reasonOf(() => assertFetchableUrl("https://user:pass@issuer.example.com/keys"))).toBe(
      "malformed_url",
    );
    expect(reasonOf(() => assertFetchableUrl("not a url"))).toBe("malformed_url");
  });

  it("pins to the allowed origin when given (jwks_uri may not point elsewhere)", () => {
    const options = { allowedOrigin: "https://issuer.example.com" };
    expect(assertFetchableUrl("https://issuer.example.com/jwks.json", options)).toBeInstanceOf(URL);
    expect(
      reasonOf(() => assertFetchableUrl("https://attacker.example.com/jwks.json", options)),
    ).toBe("origin_mismatch");
    expect(
      reasonOf(() => assertFetchableUrl("https://issuer.example.com:8443/jwks.json", options)),
    ).toBe("origin_mismatch");
  });
});
