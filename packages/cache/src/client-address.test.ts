import { describe, expect, it } from "vitest";
import { clientAddress, type ClientAddressEnv, clientAddressRule } from "./client-address";

/**
 * Which address a request is counted under, for each value of
 * `MW_TRUST_PROXY`. A request is the two things the rule reads: its headers,
 * as Node joins them, and the address of its connection.
 */

const CLIENT = "198.51.100.7";
const EDGE = "192.0.2.200";
const WRITTEN = "203.0.113.66";
const CONNECTION = "10.0.0.9";

function addressOf(
  env: ClientAddressEnv,
  headers: Record<string, string>,
  remoteAddress: string | undefined = CONNECTION,
): string | null {
  const req = { headers, socket: { remoteAddress } } as Parameters<typeof clientAddress>[0];
  return clientAddress(req, clientAddressRule(env));
}

/** The four shapes a proxy chain can give `X-Forwarded-For`, with the header the edge writes. */
const SHAPES = {
  "the client alone": CLIENT,
  "the client, then the edge": `${CLIENT}, ${EDGE}`,
  "what the sender wrote, then the client": `${WRITTEN}, ${CLIENT}`,
  "what the sender wrote, the client, then the edge": `${WRITTEN}, ${CLIENT}, ${EDGE}`,
};

describe("x-real-ip", () => {
  it.each(Object.entries(SHAPES))(
    "reads X-Real-IP when X-Forwarded-For holds %s",
    (_shape, xff) => {
      const headers = { "x-real-ip": CLIENT, "x-forwarded-for": xff };
      expect(addressOf({ MW_TRUST_PROXY: "x-real-ip" }, headers)).toBe(CLIENT);
    },
  );

  it("is the default on Railway, and only there", () => {
    const headers = { "x-real-ip": CLIENT, "x-forwarded-for": `${WRITTEN}, ${EDGE}` };
    expect(addressOf({ RAILWAY_ENVIRONMENT_NAME: "production" }, headers)).toBe(CLIENT);
    expect(addressOf({ RAILWAY_ENVIRONMENT_NAME: "pr-12", MW_TRUST_PROXY: " " }, headers)).toBe(
      CLIENT,
    );
    // Without the variable, and with an empty one, the default is one proxy.
    expect(addressOf({}, headers)).toBe(EDGE);
    expect(addressOf({ RAILWAY_ENVIRONMENT_NAME: "" }, headers)).toBe(EDGE);
    // A setting wins over the default.
    expect(
      addressOf({ RAILWAY_ENVIRONMENT_NAME: "production", MW_TRUST_PROXY: "1" }, headers),
    ).toBe(EDGE);
  });

  it("falls back to nothing: no header is no address, whatever else the request carries", () => {
    expect(addressOf({ MW_TRUST_PROXY: "x-real-ip" }, { "x-forwarded-for": WRITTEN })).toBeNull();
  });
});

describe("what Express takes for `trust proxy`", () => {
  const CHAIN = { "x-real-ip": WRITTEN, "x-forwarded-for": `${WRITTEN}, ${CLIENT}, ${EDGE}` };

  it.each([
    [undefined, EDGE],
    ["", EDGE],
    ["0", CONNECTION],
    ["false", CONNECTION],
    ["1", EDGE],
    [" 2 ", CLIENT],
    ["3", WRITTEN],
    ["true", WRITTEN],
    // The connection is not in the list, so nothing it says is believed.
    ["loopback, 172.16.0.0/12", CONNECTION],
    ["loopback, 10.0.0.0/8", EDGE],
    [`uniquelocal, ${EDGE}`, CLIENT],
  ])("MW_TRUST_PROXY=%s → %s", (raw, expected) => {
    expect(addressOf({ MW_TRUST_PROXY: raw }, CHAIN)).toBe(expected);
  });

  it("without the header, every value reads the connection", () => {
    for (const raw of [undefined, "0", "1", "2", "true", "false", "loopback"]) {
      expect(addressOf({ MW_TRUST_PROXY: raw }, {}), String(raw)).toBe(CONNECTION);
    }
  });
});

describe("a value that is not exactly one address", () => {
  it.each([
    ["nothing", ""],
    ["two headers, joined by Node", `${WRITTEN}, ${CLIENT}`],
    ["the same address twice", `${CLIENT},${CLIENT}`],
    ["a name", "unknown"],
    ["an address with a port", `${CLIENT}:4711`],
    ["an IPv6 address with a port", "[2001:db8::1]:4711"],
    ["a subnet", "198.51.100.0/24"],
    ["an octet over 255", "198.51.100.256"],
    ["an address with too few parts", "198.51.100"],
    ["a bare number", "3325256711"],
    ["an octet with a leading zero", "198.51.100.07"],
    ["an IPv6 address with a zone", "fe80::1%eth0"],
    ["a counted credential's key", "cred:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"],
  ])("%s is no address", (_label, value) => {
    expect(addressOf({ MW_TRUST_PROXY: "x-real-ip" }, { "x-real-ip": value })).toBeNull();
  });

  it("holds for X-Forwarded-For and for a connection that is already gone", () => {
    expect(addressOf({ MW_TRUST_PROXY: "1" }, { "x-forwarded-for": "unknown" })).toBeNull();
    const gone = { headers: {}, socket: { remoteAddress: undefined } } as never;
    for (const raw of ["0", "1", "loopback"]) {
      expect(clientAddress(gone, clientAddressRule({ MW_TRUST_PROXY: raw })), raw).toBeNull();
    }
  });
});

describe("the spelling an address is counted under", () => {
  it.each([
    ["an IPv4-mapped address, as plain IPv4", "::ffff:192.0.2.1", "192.0.2.1"],
    ["the same, written in hexadecimal", "::FFFF:c000:0201", "192.0.2.1"],
    ["an IPv6 address, in its short form", "2001:0DB8:0:0:0:0:0:1", "2001:db8::1"],
    ["an address between spaces", ` ${CLIENT} `, CLIENT],
  ])("%s", (_label, value, expected) => {
    expect(addressOf({ MW_TRUST_PROXY: "x-real-ip" }, { "x-real-ip": value })).toBe(expected);
    expect(addressOf({ MW_TRUST_PROXY: "0" }, {}, value.trim())).toBe(expected);
  });
});

describe("a setting that cannot be read", () => {
  it.each(["yes", "TRUE", "-1", "x-forwarded-for", "10.0.0.0/99", "loopback,", "x-real-ip, 1"])(
    "MW_TRUST_PROXY=%s throws and names the setting",
    (raw) => {
      expect(() => clientAddressRule({ MW_TRUST_PROXY: raw })).toThrow(
        /^MW_TRUST_PROXY must be .*got "/,
      );
    },
  );
});
