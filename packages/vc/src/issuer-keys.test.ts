import { describe, expect, it } from "vitest";
import type { FetchLike } from "./fetch";
import { isRecord } from "./guards";
import {
  didWebToUrl,
  ISSUER_DOCUMENT_MAX_BYTES,
  ISSUER_KEY_RESOLUTION_MESSAGES,
  IssuerKeyResolutionError,
  type IssuerKeyResolutionReason,
  resolveIssuerJwks,
} from "./issuer-keys";
import { unendingBody } from "./testing/fixtures";
import { UrlGuardError } from "./url-guard";

/**
 * The `/.well-known/jwks.json` fallback is reachable only
 * when the metadata endpoint is absent (fetch failure / non-JSON-object
 * response); every failure past a successfully fetched metadata document
 * propagates, discriminated by typed `reason` — never by message text. The
 * fake fetch records every URL it is asked for, so "no fallback fetch
 * happened" is proven by the recording, not inferred.
 */

const ISSUER = "https://issuer.example.com";
const METADATA_URL = `${ISSUER}/.well-known/jwt-vc-issuer`;
const JWKS_URI = `${ISSUER}/keys/jwks.json`;
const FALLBACK_URL = `${ISSUER}/.well-known/jwks.json`;

const KEY = { kty: "EC", crv: "P-256", x: "x", y: "y" };

type Route = { body: string | ReadableStream<Uint8Array> };

/** In-memory issuer: unrouted URLs 404; every fetched URL is recorded. */
function fakeFetch(routes: Record<string, Route>): { fetch: FetchLike; fetched: string[] } {
  const fetched: string[] = [];
  const fetch: FetchLike = (url) => {
    fetched.push(url);
    const route = routes[url];
    return Promise.resolve(
      route === undefined ? new Response("not found", { status: 404 }) : new Response(route.body),
    );
  };
  return { fetch, fetched };
}

function metadataRoute(overrides: Record<string, unknown>): Route {
  return { body: JSON.stringify({ issuer: ISSUER, ...overrides }) };
}

async function reasonOf(promise: Promise<unknown>): Promise<IssuerKeyResolutionReason> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof IssuerKeyResolutionError) return error.reason;
    throw error;
  }
  throw new Error("expected the promise to reject with IssuerKeyResolutionError");
}

describe("resolveIssuerJwks — metadata jwks guard (audit finding 2)", () => {
  it("rejects an ARRAY jwks with metadata_jwks_malformed and never fetches the fallback", async () => {
    const { fetch, fetched } = fakeFetch({ [METADATA_URL]: metadataRoute({ jwks: [KEY] }) });
    expect(await reasonOf(resolveIssuerJwks(ISSUER, fetch))).toBe("metadata_jwks_malformed");
    expect(fetched).toEqual([METADATA_URL]);
  });

  it("rejects a null jwks with metadata_jwks_malformed (no slide into jwks_uri)", async () => {
    const { fetch, fetched } = fakeFetch({
      [METADATA_URL]: metadataRoute({ jwks: null, jwks_uri: JWKS_URI }),
      [JWKS_URI]: { body: JSON.stringify({ keys: [KEY] }) },
    });
    expect(await reasonOf(resolveIssuerJwks(ISSUER, fetch))).toBe("metadata_jwks_malformed");
    expect(fetched).toEqual([METADATA_URL]);
  });

  it("rejects an inline jwks without a keys array with jwks_malformed (no fallback)", async () => {
    const { fetch, fetched } = fakeFetch({ [METADATA_URL]: metadataRoute({ jwks: {} }) });
    expect(await reasonOf(resolveIssuerJwks(ISSUER, fetch))).toBe("jwks_malformed");
    expect(fetched).toEqual([METADATA_URL]);
  });
});

describe("resolveIssuerJwks — lying metadata (typed, not wording-matched)", () => {
  it("rejects a non-echoing issuer with metadata_issuer_mismatch and never fetches the fallback", async () => {
    const { fetch, fetched } = fakeFetch({
      [METADATA_URL]: {
        body: JSON.stringify({ issuer: "https://liar.example.com", jwks: { keys: [KEY] } }),
      },
    });
    // Discriminate on reason ONLY — the message text is not an API.
    expect(await reasonOf(resolveIssuerJwks(ISSUER, fetch))).toBe("metadata_issuer_mismatch");
    expect(fetched).toEqual([METADATA_URL]);
  });
});

describe("resolveIssuerJwks — fallback eligibility (metadata endpoint absent)", () => {
  it("falls back to jwks.json when the metadata endpoint returns non-OK", async () => {
    const { fetch, fetched } = fakeFetch({
      [FALLBACK_URL]: { body: JSON.stringify({ keys: [KEY] }) },
    });
    expect(await resolveIssuerJwks(ISSUER, fetch)).toEqual([KEY]);
    expect(fetched).toEqual([METADATA_URL, FALLBACK_URL]);
  });

  it("falls back to jwks.json when the metadata response is not JSON (catch-all server)", async () => {
    const { fetch, fetched } = fakeFetch({
      [METADATA_URL]: { body: "<html>not json</html>" },
      [FALLBACK_URL]: { body: JSON.stringify({ keys: [KEY] }) },
    });
    expect(await resolveIssuerJwks(ISSUER, fetch)).toEqual([KEY]);
    expect(fetched).toEqual([METADATA_URL, FALLBACK_URL]);
  });

  it("falls back to jwks.json when the metadata response is JSON but not an object", async () => {
    const { fetch, fetched } = fakeFetch({
      [METADATA_URL]: { body: "[]" },
      [FALLBACK_URL]: { body: JSON.stringify({ keys: [KEY] }) },
    });
    expect(await resolveIssuerJwks(ISSUER, fetch)).toEqual([KEY]);
    expect(fetched).toEqual([METADATA_URL, FALLBACK_URL]);
  });

  it("propagates a failure of the fallback jwks.json itself", async () => {
    const { fetch, fetched } = fakeFetch({});
    expect(await reasonOf(resolveIssuerJwks(ISSUER, fetch))).toBe("fetch_failed");
    expect(fetched).toEqual([METADATA_URL, FALLBACK_URL]);
  });

  it("propagates any other resolution error raised by the metadata fetch, no fallback fetch", async () => {
    const fetched: string[] = [];
    const fetch: FetchLike = (url) => {
      fetched.push(url);
      return Promise.reject(new IssuerKeyResolutionError("jwks_malformed", url));
    };
    expect(await reasonOf(resolveIssuerJwks(ISSUER, fetch))).toBe("jwks_malformed");
    expect(fetched).toEqual([METADATA_URL]);
  });
});

describe("resolveIssuerJwks — post-metadata failures all propagate", () => {
  it("propagates UrlGuardError(origin_mismatch) for a cross-origin jwks_uri, no fallback fetch", async () => {
    const { fetch, fetched } = fakeFetch({
      [METADATA_URL]: metadataRoute({ jwks_uri: "https://attacker.example.com/jwks.json" }),
    });
    const error = await resolveIssuerJwks(ISSUER, fetch).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(UrlGuardError);
    expect((error as UrlGuardError).reason).toBe("origin_mismatch");
    expect(fetched).toEqual([METADATA_URL]);
  });

  it("propagates fetch_failed when the jwks_uri fetch fails, no fallback fetch", async () => {
    const { fetch, fetched } = fakeFetch({ [METADATA_URL]: metadataRoute({ jwks_uri: JWKS_URI }) });
    expect(await reasonOf(resolveIssuerJwks(ISSUER, fetch))).toBe("fetch_failed");
    expect(fetched).toEqual([METADATA_URL, JWKS_URI]);
  });

  it("propagates metadata_incomplete when metadata has neither jwks nor jwks_uri", async () => {
    const { fetch, fetched } = fakeFetch({ [METADATA_URL]: metadataRoute({}) });
    expect(await reasonOf(resolveIssuerJwks(ISSUER, fetch))).toBe("metadata_incomplete");
    expect(fetched).toEqual([METADATA_URL]);
  });
});

describe("resolveIssuerJwks — documents over the size cap", () => {
  const DID_URL = `${ISSUER}/.well-known/did.json`;

  it.each<{
    document: string;
    issuerRef: string;
    before: Record<string, Route>;
    url: string;
  }>([
    {
      document: "a DID document",
      issuerRef: "did:web:issuer.example.com",
      before: {},
      url: DID_URL,
    },
    // Not fallback-eligible: what was not read may be the authoritative metadata.
    { document: "issuer metadata", issuerRef: ISSUER, before: {}, url: METADATA_URL },
    {
      document: "the JWKS that metadata names",
      issuerRef: ISSUER,
      before: { [METADATA_URL]: metadataRoute({ jwks_uri: JWKS_URI }) },
      url: JWKS_URI,
    },
    {
      document: "the fallback JWKS",
      issuerRef: ISSUER,
      before: { [METADATA_URL]: { body: "<html>not json</html>" } },
      url: FALLBACK_URL,
    },
  ])("stops reading $document and propagates document_too_large", async (row) => {
    const { body, isCancelled } = unendingBody();
    const { fetch, fetched } = fakeFetch({
      ...row.before,
      [FALLBACK_URL]: { body: JSON.stringify({ keys: [KEY] }) },
      [row.url]: { body },
    });
    expect(await reasonOf(resolveIssuerJwks(row.issuerRef, fetch))).toBe("document_too_large");
    expect(isCancelled()).toBe(true);
    expect(fetched).toEqual([...Object.keys(row.before), row.url]);
  });

  it("reads a document of exactly the cap", async () => {
    const metadata = metadataRoute({ jwks: { keys: [KEY] } }).body as string;
    const { fetch } = fakeFetch({
      [METADATA_URL]: { body: metadata.padEnd(ISSUER_DOCUMENT_MAX_BYTES, " ") },
    });
    expect(await resolveIssuerJwks(ISSUER, fetch)).toEqual([KEY]);
  });
});

describe("resolveIssuerJwks — happy paths", () => {
  it("resolves keys from an inline jwks", async () => {
    const { fetch, fetched } = fakeFetch({
      [METADATA_URL]: metadataRoute({ jwks: { keys: [KEY] } }),
    });
    expect(await resolveIssuerJwks(ISSUER, fetch)).toEqual([KEY]);
    expect(fetched).toEqual([METADATA_URL]);
  });

  it("resolves keys from a same-origin jwks_uri", async () => {
    const { fetch, fetched } = fakeFetch({
      [METADATA_URL]: metadataRoute({ jwks_uri: JWKS_URI }),
      [JWKS_URI]: { body: JSON.stringify({ keys: [KEY] }) },
    });
    expect(await resolveIssuerJwks(ISSUER, fetch)).toEqual([KEY]);
    expect(fetched).toEqual([METADATA_URL, JWKS_URI]);
  });
});

describe("resolveIssuerJwks — did:web and scheme vocabulary", () => {
  it("rejects a malformed did:web with did_web_malformed", () => {
    for (const did of ["did:key:z6Mk", "did:web:"]) {
      try {
        didWebToUrl(did);
        expect.unreachable("expected didWebToUrl to throw");
      } catch (error) {
        expect(error).toBeInstanceOf(IssuerKeyResolutionError);
        expect((error as IssuerKeyResolutionError).reason).toBe("did_web_malformed");
      }
    }
  });

  it("rejects a DID document without publicKeyJwk with did_document_no_keys", async () => {
    const { fetch } = fakeFetch({
      "https://issuer.example.com/.well-known/did.json": {
        body: JSON.stringify({ verificationMethod: [] }),
      },
    });
    expect(await reasonOf(resolveIssuerJwks("did:web:issuer.example.com", fetch))).toBe(
      "did_document_no_keys",
    );
  });

  it("rejects a non-did:web non-https issuerRef with unsupported_scheme", async () => {
    const { fetch, fetched } = fakeFetch({});
    expect(await reasonOf(resolveIssuerJwks("urn:example:issuer", fetch))).toBe(
      "unsupported_scheme",
    );
    expect(fetched).toEqual([]);
  });
});

describe("IssuerKeyResolutionError — vocabulary completeness", () => {
  const REASONS: IssuerKeyResolutionReason[] = [
    "unsupported_scheme",
    "did_web_malformed",
    "fetch_failed",
    "document_too_large",
    "document_malformed",
    "metadata_issuer_mismatch",
    "metadata_jwks_malformed",
    "metadata_incomplete",
    "jwks_malformed",
    "did_document_no_keys",
  ];

  it("every reason yields the fixed message with no ticket token and no runtime interpolation", () => {
    const runtimeUrl = "https://runtime-value.example.com/secret-path";
    for (const reason of REASONS) {
      const error = new IssuerKeyResolutionError(reason, runtimeUrl);
      expect(error.name).toBe("IssuerKeyResolutionError");
      expect(error.reason).toBe(reason);
      expect(error.message).toBe(ISSUER_KEY_RESOLUTION_MESSAGES[reason]);
      expect(error.message).not.toMatch(/MW-\d+/);
      expect(error.message).not.toContain(runtimeUrl);
      expect(error.url).toBe(runtimeUrl);
    }
  });
});

describe("isRecord", () => {
  it("passes plain objects and excludes arrays, null, and primitives", () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord({ keys: [] })).toBe(true);
    expect(isRecord([])).toBe(false);
    expect(isRecord(null)).toBe(false);
    expect(isRecord(undefined)).toBe(false);
    expect(isRecord("jwks")).toBe(false);
    expect(isRecord(42)).toBe(false);
    expect(isRecord(true)).toBe(false);
  });
});
