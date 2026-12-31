import type { IncomingMessage } from "node:http";
import ipaddr from "ipaddr.js";
import proxyaddr from "proxy-addr";

/**
 * The address a request came from, found by one rule in the web app and in the
 * backend (`docs/decisions/0280`). Every limit that counts by address counts by
 * this one.
 *
 * An entry of its own (`@matchwire/cache/client-address`), and the build of it
 * loads neither `node:http` nor `node:net`: the web server imports it before
 * its Sentry SDK has instrumented those modules (`apps/web/server.ts`).
 */

/** Where the address is read. Made once per process by {@link clientAddressRule}. */
export type ClientAddressRule =
  | { readonly from: "x-real-ip" }
  | {
      readonly from: "x-forwarded-for";
      /** Whether the machine `hop` steps away, 0 being the connection's, is a proxy of ours. */
      readonly trusts: (address: string, hop: number) => boolean;
    };

export interface ClientAddressEnv {
  MW_TRUST_PROXY?: string | undefined;
  RAILWAY_ENVIRONMENT_NAME?: string | undefined;
}

const REAL_IP: ClientAddressRule = { from: "x-real-ip" };

function trustedHops(count: number): ClientAddressRule {
  return { from: "x-forwarded-for", trusts: (_address, hop) => hop < count };
}

/**
 * The rule `MW_TRUST_PROXY` names: `x-real-ip` for a proxy that writes the
 * client's address there itself, or what Express takes for `trust proxy` — a
 * number of proxies, `true`, `false`, or a comma-separated list of addresses
 * and subnets. Unset, it is `x-real-ip` on Railway and one proxy elsewhere. A
 * value that is none of these throws, so a process that calls this as it
 * starts does not start on a setting nobody can read.
 */
export function clientAddressRule(env: ClientAddressEnv = process.env): ClientAddressRule {
  const raw = env.MW_TRUST_PROXY?.trim() ?? "";
  if (raw === "") return env.RAILWAY_ENVIRONMENT_NAME ? REAL_IP : trustedHops(1);
  if (raw === "x-real-ip") return REAL_IP;
  if (raw === "true") return { from: "x-forwarded-for", trusts: () => true };
  if (raw === "false") return trustedHops(0);
  const hops = Number(raw);
  if (Number.isInteger(hops) && hops >= 0) return trustedHops(hops);
  try {
    const list = raw.split(",").map((entry) => entry.trim());
    return { from: "x-forwarded-for", trusts: proxyaddr.compile(list) };
  } catch (cause) {
    throw new Error(
      `MW_TRUST_PROXY must be x-real-ip, a number of proxies, true, false, or a list of addresses and subnets, got ${JSON.stringify(raw)}`,
      { cause },
    );
  }
}

/**
 * The one address of the client that sent `req`, or null when the rule finds
 * no text that is exactly one IP address. Two `X-Real-IP` headers arrive
 * joined by a comma, so they are no address either.
 */
export function clientAddress(
  req: Pick<IncomingMessage, "headers" | "socket">,
  rule: ClientAddressRule,
): string | null {
  if (rule.from === "x-real-ip") return oneAddress(req.headers["x-real-ip"]);
  return oneAddress(proxyaddr(req as IncomingMessage, rule.trusts));
}

/** `found` in the one spelling its address is counted under, or null when it is no address. */
function oneAddress(found: unknown): string | null {
  if (typeof found !== "string") return null;
  const text = found.trim();
  if (ipaddr.IPv4.isValidFourPartDecimal(text)) return text;
  // A zone (`fe80::1%eth0`) names an interface of one machine, not an address.
  if (text.includes("%") || !ipaddr.IPv6.isValid(text)) return null;
  const address = ipaddr.IPv6.parse(text);
  return (address.isIPv4MappedAddress() ? address.toIPv4Address() : address).toString();
}
