/**
 * Deny-by-default URL guard: every network fetch the engine
 * makes goes through {@link assertFetchableUrl} BEFORE any request. https
 * only, never private/link-local/loopback address literals, never a
 * private-use or dotless hostname, optionally
 * pinned to one origin (key material is fetched only from the origin of the
 * registered issuerRef). Combined with the registry gate — matchwire only
 * ever talks to issuers a organization admin registered — this collapses the SSRF
 * surface and the trust policy into one rule.
 *
 * This file judges how a target is WRITTEN. What a name resolves to is judged
 * by `guarded-fetch.ts`, which puts every resolved address through these same
 * rules and connects to the address it checked.
 */

export type UrlGuardRefusalReason =
  /** Not a parseable URL, or credentials embedded in it. */
  | "malformed_url"
  /** Any scheme but https. */
  | "not_https"
  /**
   * Loopback / private / link-local / unspecified address, or a hostname that
   * can never be a public https target (private-use suffix, or dotless).
   */
  | "private_address"
  /** The URL's origin differs from the required origin. */
  | "origin_mismatch";

/** Thrown BEFORE any request leaves the process. */
export class UrlGuardError extends Error {
  override name = "UrlGuardError";
  constructor(
    readonly reason: UrlGuardRefusalReason,
    readonly url: string,
  ) {
    super(`fetch target refused (${reason})`);
  }
}

/**
 * Names that can never denote a publicly-resolvable, publicly CA-certifiable
 * https target. Matched as whole label sequences — the host itself, or a
 * suffix after a dot — never a bare `endsWith`, so `shop.milan` is
 * unaffected. Exported so tests iterate the same list the guard reads: a
 * guard's coverage is exactly its token list.
 *
 * RFC 2606's `.test` / `.example` / `.invalid` are deliberately absent — they
 * are unreachable on a LAN, so refusing them would buy no containment.
 */
export const PRIVATE_USE_HOSTNAMES = [
  "localhost", // RFC 6761 §6.3
  "local", // RFC 6762 (mDNS)
  "internal", // ICANN 2024 private-use reservation
  "home.arpa", // RFC 8375
  "alt", // RFC 9476
  "onion", // RFC 7686 — no public CA may certify one
  "lan", // de-facto router/LAN suffix
  "home", // ditto; ICANN permanently withdrew it as high-collision
  "corp", // ditto
  "intranet", // ditto
] as const;

const IPV4_PATTERN = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/**
 * `URL` lowercases a domain but keeps the root label's trailing dot, and
 * `localhost.` resolves exactly like `localhost` — so that one dot must go
 * before any comparison, or every rule below is bypassable by one character.
 * Exactly one: a second dot leaves an empty label, which is malformed rather
 * than equivalent, and {@link isPrivateHostname} refuses it outright.
 */
function normalizeHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/\.$/, "");
}

function isCgnatAddress(a: number, b: number) {
  return a === 100 && b >= 64 && b <= 127;
}

function isPrivate172Address(a: number, b: number) {
  return a === 172 && b >= 16 && b <= 31;
}

function isBenchmarkingAddress(a: number, b: number) {
  return a === 198 && (b === 18 || b === 19);
}

function isDocumentationIpv4(a: number, b: number, c: number) {
  return (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113);
}

function isBlockedIpv4(hostname: string): boolean {
  const octets = hostname.split(".").map(Number);
  if (octets.length !== 4 || octets.some((o) => Number.isNaN(o) || o > 255)) return true;
  const [a, b, c] = octets as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true; // unspecified / private / loopback
  if (isCgnatAddress(a, b)) return true; // CGNAT 100.64/10
  if (a === 169 && b === 254) return true; // link-local
  if (isPrivate172Address(a, b)) return true; // private 172.16/12
  if (a === 192 && b === 168) return true; // private 192.168/16
  // 192.0.0/24 protocol assignments and 192.0.2/24 documentation — the rest of
  // 192.0/16 is ordinary public space.
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99/24 deprecated relay anycast
  if (isBenchmarkingAddress(a, b)) return true; // benchmarking 198.18/15
  if (isDocumentationIpv4(a, b, c)) return true; // 198.51.100/24, 203.0.113/24
  if (a >= 224) return true; // multicast 224/4, reserved 240/4, broadcast
  return false;
}

/**
 * The eight 16-bit groups of an IPv6 literal as `URL` serializes it (lower
 * case, no dotted tail, at most one `::`), or `null` for anything else.
 */
function ipv6Groups(host: string): number[] | null {
  const [head = "", tail, ...extra] = host.split("::");
  if (extra.length > 0) return null;
  const left = head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const missing = tail === undefined ? 0 : 8 - left.length - right.length;
  if (tail !== undefined && missing < 1) return null;
  const groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (groups.length !== 8 || groups.some((group) => !/^[\da-f]{1,4}$/.test(group))) return null;
  return groups.map((group) => Number.parseInt(group, 16));
}

/** The IANA special-purpose IPv6 blocks read by prefix rather than by spelling. */
function isSpecialPurposeIpv6(host: string): boolean {
  const groups = ipv6Groups(host);
  if (groups === null) return true; // not a literal this guard can read
  const [a, b, c, d] = groups as [number, number, number, number];
  if (a >> 8 === 0xff) return true; // multicast ff00::/8
  if (a === 0x2002) return true; // 6to4 2002::/16
  if (a === 0x2001 && b === 0) return true; // Teredo 2001::/32
  if (a === 0x2001 && b === 0xdb8) return true; // documentation 2001:db8::/32
  if (a === 0x3fff && b < 0x1000) return true; // documentation 3fff::/20
  if (a === 0x100 && b === 0 && c === 0 && d === 0) return true; // discard-only 100::/64
  return false;
}

function isBlockedIpv6(hostname: string): boolean {
  // URL.hostname KEEPS the brackets on an IPv6 literal; strip them here.
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "::" || host === "::1") return true; // unspecified / loopback
  if (host.startsWith("fc") || host.startsWith("fd")) return true; // ULA fc00::/7
  if (/^fe[89ab]/.test(host)) return true; // link-local fe80::/10
  if (/^fe[cdef]/.test(host)) return true; // deprecated site-local fec0::/10 (RFC 3879)
  // NAT64: the well-known 64:ff9b::/96 (RFC 6052) and the local-use
  // 64:ff9b:1::/48 (RFC 8215). Both translate to an arbitrary v4 address,
  // 127.0.0.1 included, and all of 64:ff9b::/32 is allocated for translation.
  if (host.startsWith("64:ff9b:")) return true;
  if (host.includes("::ffff:")) return true; // IPv4-mapped — bypasses the v4 checks
  // IPv4-compatible ::/96 (RFC 4291 §2.5.5.1) embeds a v4 address the same way,
  // and `::7f00:1` is 127.0.0.1. Two groups at most, else the leading six are
  // not all zero.
  if (/^::(?:[\da-f]{1,4}:)?[\da-f]{1,4}$/.test(host)) return true;
  return isSpecialPurposeIpv6(host);
}

function isPrivateUseName(host: string): boolean {
  return PRIVATE_USE_HOSTNAMES.some((token) => host === token || host.endsWith(`.${token}`));
}

function isIpv6Literal(host: string) {
  return host.includes(":") || (host.startsWith("[") && host.endsWith("]"));
}

function isPrivateHostname(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  // An empty label names nothing resolvable, and this function's terminal
  // verdict is ALLOW — so a host `URL` left holding one (it strips at most one
  // root dot itself) would miss the address branch below and walk out the
  // bottom: `169.254.169.254..` reached IMDS that way. Fail closed instead.
  if (host.split(".").includes("")) return true;
  if (IPV4_PATTERN.test(host)) return isBlockedIpv4(host);
  if (isIpv6Literal(host)) {
    return isBlockedIpv6(host);
  }
  if (isPrivateUseName(host)) return true;
  // A dotless name resolves only through the resolver's own search suffix, and
  // no public CA may certify one (CA/B Forum Baseline Requirements).
  return !host.includes(".");
}

function hasEmbeddedCredentials(url: URL) {
  return url.username !== "" || url.password !== "";
}

/**
 * Parse + guard one fetch target. Returns the parsed URL, or throws
 * {@link UrlGuardError} — the caller maps the refusal to its typed outcome
 * (`invalid_proof` for key material, `status_unavailable` for status lists).
 *
 * `allowedOrigin` pins the target to one origin (key/metadata fetches must
 * stay on the registered issuer's origin — a `jwks_uri` pointing elsewhere
 * is refused).
 */
export function assertFetchableUrl(raw: string, options: { allowedOrigin?: string } = {}): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UrlGuardError("malformed_url", raw);
  }
  if (hasEmbeddedCredentials(url)) throw new UrlGuardError("malformed_url", raw);
  if (url.protocol !== "https:") throw new UrlGuardError("not_https", raw);
  if (isPrivateHostname(url.hostname)) throw new UrlGuardError("private_address", raw);
  const isOriginMismatch =
    options.allowedOrigin !== undefined && url.origin !== options.allowedOrigin;
  if (isOriginMismatch) {
    throw new UrlGuardError("origin_mismatch", raw);
  }
  return url;
}
