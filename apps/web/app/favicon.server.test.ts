import { KeyObject } from "node:crypto";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import { createGuardedFetch } from "@matchwire/vc";
import { SubjectAlternativeNameExtension, X509CertificateGenerator } from "@peculiar/x509";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FAVICON_MAX_BYTES,
  type FaviconFetch,
  fetchFavicon,
  parseFaviconDomain,
} from "./favicon.server";

/**
 * Injected fetch tests cover SSRF protection, content type, size limits, and
 * redirect revalidation. The last block runs the redirect loop over the real
 * guarded fetch against a loopback TLS server (nothing leaves the machine).
 * The authenticated route wiring is covered by the integration test.
 */

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

function imageResponse(
  bytes: Uint8Array = PNG_BYTES,
  contentType = "image/png",
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(bytes.slice(), {
    status: 200,
    headers: { "content-type": contentType, ...extraHeaders },
  });
}

describe("parseFaviconDomain accepts bare hostnames only", () => {
  it("lowercases valid hostnames", () => {
    expect(parseFaviconDomain("Example.COM")).toBe("example.com");
    expect(parseFaviconDomain("blog.example.co.jp")).toBe("blog.example.co.jp");
  });

  it.each([
    ["embedded scheme", "https://example.com"],
    ["embedded path", "example.com/favicon.ico"],
    ["embedded credentials", "user@example.com"],
    ["whitespace", "example .com"],
    ["port", "example.com:8080"],
    ["IPv6 brackets", "[::1]"],
    ["empty string", ""],
    ["label beginning with a hyphen", "-bad.example.com"],
  ])("returns null for %s (%j)", (_label, raw) => {
    expect(parseFaviconDomain(raw)).toBeNull();
  });

  it("returns null above 253 characters", () => {
    const long = `${"a".repeat(252)}.com`;
    expect(parseFaviconDomain(long)).toBeNull();
  });
});

describe("fetchFavicon request policy", () => {
  it("skips fetching domains resolving to private addresses", async () => {
    let called = 0;
    const fetchImpl: FaviconFetch = async () => {
      called += 1;
      return imageResponse();
    };
    expect(await fetchFavicon("127.0.0.1", fetchImpl)).toBeNull();
    expect(await fetchFavicon("localhost", fetchImpl)).toBeNull();
    expect(await fetchFavicon("192.168.1.10", fetchImpl)).toBeNull();
    expect(called).toBe(0);
  });

  it("rechecks every redirect and blocks private addresses", async () => {
    const seen: string[] = [];
    const fetchImpl: FaviconFetch = async (url) => {
      seen.push(url);
      return new Response(null, {
        status: 302,
        headers: { location: "https://127.0.0.1/favicon.ico" },
      });
    };
    expect(await fetchFavicon("example.com", fetchImpl)).toBeNull();
    // Fetch only the initial URL; do not follow the redirect target.
    expect(seen).toEqual(["https://example.com/favicon.ico"]);
  });

  it("blocks redirects to plain HTTP", async () => {
    const fetchImpl: FaviconFetch = async () =>
      new Response(null, { status: 301, headers: { location: "http://example.com/favicon.ico" } });
    expect(await fetchFavicon("example.com", fetchImpl)).toBeNull();
  });

  it("follows up to three permitted redirects", async () => {
    const seen: string[] = [];
    const fetchImpl: FaviconFetch = async (url) => {
      seen.push(url);
      if (seen.length <= 3) {
        return new Response(null, {
          status: 302,
          headers: { location: `https://cdn${seen.length}.example.com/favicon.ico` },
        });
      }
      return imageResponse();
    };
    const result = await fetchFavicon("example.com", fetchImpl);
    expect(result?.contentType).toBe("image/png");
    expect(seen).toHaveLength(4);
  });

  it("stops at the fourth redirect", async () => {
    let count = 0;
    const fetchImpl: FaviconFetch = async () => {
      count += 1;
      return new Response(null, {
        status: 302,
        headers: { location: `https://cdn${count}.example.com/favicon.ico` },
      });
    };
    expect(await fetchFavicon("example.com", fetchImpl)).toBeNull();
    expect(count).toBe(4); // Initial request + three redirect hops, then stop.
  });
});

describe("fetchFavicon image validation", () => {
  it("allows listed raster image types even with charset parameters", async () => {
    const result = await fetchFavicon("example.com", async () =>
      imageResponse(PNG_BYTES, "image/x-icon; charset=binary"),
    );
    expect(result).toEqual({ bytes: PNG_BYTES, contentType: "image/x-icon" });
  });

  it("rejects image/svg+xml", async () => {
    expect(
      await fetchFavicon("example.com", async () =>
        imageResponse(new Uint8Array([0x3c]), "image/svg+xml"),
      ),
    ).toBeNull();
  });

  it("rejects non-image types such as text/html", async () => {
    expect(
      await fetchFavicon("example.com", async () => imageResponse(PNG_BYTES, "text/html")),
    ).toBeNull();
    expect(
      await fetchFavicon(
        "example.com",
        async () => new Response(PNG_BYTES.slice(), { status: 200 }),
      ),
    ).toBeNull();
  });

  it("rejects excessive content-length before reading the body", async () => {
    expect(
      await fetchFavicon("example.com", async () =>
        imageResponse(PNG_BYTES, "image/png", {
          "content-length": String(FAVICON_MAX_BYTES + 1),
        }),
      ),
    ).toBeNull();
  });

  it("stops reading oversized bodies even when content-length understates the size", async () => {
    const big = new Uint8Array(FAVICON_MAX_BYTES + 1);
    expect(
      await fetchFavicon("example.com", async () =>
        imageResponse(big, "image/png", { "content-length": "10" }),
      ),
    ).toBeNull();
  });

  it("accepts a body exactly at the limit", async () => {
    const exact = new Uint8Array(FAVICON_MAX_BYTES);
    const result = await fetchFavicon("example.com", async () => imageResponse(exact));
    expect(result?.bytes.byteLength).toBe(FAVICON_MAX_BYTES);
  });

  it("returns null for non-2xx responses such as 404", async () => {
    expect(
      await fetchFavicon("example.com", async () => new Response(null, { status: 404 })),
    ).toBeNull();
  });

  it("returns null on network errors", async () => {
    expect(
      await fetchFavicon("example.com", async () => {
        throw new Error("boom");
      }),
    ).toBeNull();
  });
});

describe("fetchFavicon address checks on every redirect", () => {
  // Labelled public addresses; the spy below carries a connection aimed at one
  // to the loopback server, and refuses any other, so none is ever dialled.
  const FIRST = "93.184.216.34";
  const SECOND = "93.184.216.35";
  const dialled: string[] = [];
  const lookups: string[] = [];
  const seen: Array<string | undefined> = [];
  const answers = new Map<string, string>();
  let server: https.Server;
  let fetchImpl: FaviconFetch;

  beforeAll(async () => {
    const algorithm = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
    const keys = await crypto.subtle.generateKey(algorithm, true, ["sign", "verify"]);
    const names = ["first.example.test", "second.example.test"];
    const certificate = await X509CertificateGenerator.createSelfSigned({
      name: "CN=favicon test",
      notBefore: new Date(Date.now() - 3_600_000),
      notAfter: new Date(Date.now() + 3_600_000),
      signingAlgorithm: algorithm,
      keys,
      extensions: [
        new SubjectAlternativeNameExtension(
          names.map((value) => ({ type: "dns" as const, value })),
        ),
      ],
    });
    const cert = certificate.toString("pem");
    const key = KeyObject.from(keys.privateKey).export({ type: "pkcs8", format: "pem" });
    server = https.createServer({ cert, key }, (request, response) => {
      seen.push(request.headers.host);
      if (request.headers.host === "first.example.test") {
        response.writeHead(302, { location: "https://second.example.test:8443/favicon.ico" }).end();
      } else {
        response.writeHead(200, { "content-type": "image/png" }).end(Buffer.from(PNG_BYTES));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    fetchImpl = createGuardedFetch({
      ca: cert,
      lookup: async (hostname) => {
        lookups.push(hostname);
        return [{ address: answers.get(hostname) ?? "", family: 4 }];
      },
    });
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
  beforeEach(() => {
    for (const list of [dialled, lookups, seen]) list.length = 0;
    answers.clear();
    const connect = net.Socket.prototype.connect as (...args: unknown[]) => net.Socket;
    vi.spyOn(net.Socket.prototype, "connect").mockImplementation(function (
      this: net.Socket,
      ...args: unknown[]
    ) {
      const holder = Array.isArray(args[0]) ? (args[0] as unknown[]) : args;
      const target = holder[0] as { host?: string; port?: number; path?: unknown } | null;
      if (target === null || typeof target !== "object" || typeof target.path === "string") {
        return connect.apply(this, args);
      }
      dialled.push(`${String(target.host)}:${String(target.port)}`);
      if (target.host !== FIRST && target.host !== SECOND) {
        process.nextTick(() => this.destroy(new Error("refused by the test")));
        return this;
      }
      const { port } = server.address() as AddressInfo;
      holder[0] = { ...target, host: "127.0.0.1", port };
      return connect.apply(this, args);
    } as never);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("resolves each destination once and connects to its validated address", async () => {
    answers.set("first.example.test", FIRST).set("second.example.test", SECOND);
    const result = await fetchFavicon("first.example.test", fetchImpl);
    expect(result).toEqual({ bytes: PNG_BYTES, contentType: "image/png" });
    expect(lookups).toEqual(["first.example.test", "second.example.test"]);
    expect(dialled).toEqual([`${FIRST}:443`, `${SECOND}:8443`]);
    expect(seen).toEqual(["first.example.test", "second.example.test:8443"]);
  });

  it("skips the second connection if the redirect address fails validation", async () => {
    answers.set("first.example.test", FIRST).set("second.example.test", "10.0.0.5");
    expect(await fetchFavicon("first.example.test", fetchImpl)).toBeNull();
    expect(lookups).toEqual(["first.example.test", "second.example.test"]);
    expect(dialled).toEqual([`${FIRST}:443`]);
    expect(seen).toEqual(["first.example.test"]);
  });
});
