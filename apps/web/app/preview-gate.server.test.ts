import { afterEach, describe, expect, it, vi } from "vitest";
import { previewGate } from "./preview-gate.server";
import { coreRoutes } from "./routes";
import { loader as candidateMetadataLoader } from "./routes/well-known-oauth-authorization-server";
import { loader as staffMetadataLoader } from "./routes/well-known-oauth-authorization-server-org";

/**
 * The deployment gate is inert without `MW_BASIC_AUTH`. When enabled, it
 * requires matching Basic credentials, advertises the challenge, and marks both
 * success and refusal responses as non-indexable. The machine-called MCP OAuth
 * endpoints of both realms answer to `MW_BASIC_AUTH_MCP` alone; which endpoints
 * those are is read from each realm's own discovery document.
 */

const CRED = "preview:s3cret";

function request(authorization?: string): { request: Request } {
  return {
    request: new Request("https://example.test/jobs", {
      headers: authorization === undefined ? {} : { Authorization: authorization },
    }),
  };
}

function basic(credentials: string): string {
  return `Basic ${Buffer.from(credentials, "utf8").toString("base64")}`;
}

const passThrough = () => Promise.resolve(new Response("ok", { status: 200 }));

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("previewGate", () => {
  it("is inert when MW_BASIC_AUTH is unset or empty", async () => {
    vi.stubEnv("MW_BASIC_AUTH", undefined);
    const next = vi.fn(passThrough);
    // undefined = yield to the chain (react-router auto-runs next), no headers.
    expect(await previewGate(request(), next)).toBeUndefined();
    expect(next).not.toHaveBeenCalled();

    vi.stubEnv("MW_BASIC_AUTH", "");
    expect(await previewGate(request(basic(CRED)), next)).toBeUndefined();
    expect(next).not.toHaveBeenCalled();
  });

  it.each([
    ["missing Authorization header", undefined],
    ["non-Basic scheme", "Bearer mw_sk_something"],
    ["malformed payload (extra token)", "Basic abc def"],
    ["undecodable base64", "Basic %%%%"],
    ["wrong credentials", basic("preview:wrong")],
    ["same-length near miss", basic("preview:s3creT")],
  ])("answers 401 without running handlers: %s", async (_name, authorization) => {
    vi.stubEnv("MW_BASIC_AUTH", CRED);
    const next = vi.fn(passThrough);
    const response = await previewGate(request(authorization), next);
    expect(response?.status).toBe(401);
    expect(response?.headers.get("WWW-Authenticate")).toBe(
      'Basic realm="matchwire preview", charset="UTF-8"',
    );
    expect(response?.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    expect(next).not.toHaveBeenCalled();
  });

  it("lets the Railway healthchecker reach /api/health without credentials", async () => {
    vi.stubEnv("MW_BASIC_AUTH", CRED);
    const next = vi.fn(passThrough);
    const args = {
      // The checker cannot send headers; it arrives with its documented Host.
      request: new Request("https://healthcheck.railway.app/api/health"),
    };
    // undefined = yield to the chain — the gate does not answer 401 here.
    expect(await previewGate(args, next)).toBeUndefined();
    expect(next).not.toHaveBeenCalled();
  });

  it.each([
    ["public-host /api/health stays gated", "https://example.test/api/health"],
    ["healthcheck host cannot open other paths", "https://healthcheck.railway.app/jobs"],
  ])("keeps the 401 wall otherwise: %s", async (_name, url) => {
    vi.stubEnv("MW_BASIC_AUTH", CRED);
    const next = vi.fn(passThrough);
    const response = await previewGate({ request: new Request(url) }, next);
    expect(response?.status).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });

  it.each([
    "/robots.txt",
    "/sitemap-jobs.xml",
    "/sitemap-jobs/00000000-0000-4000-8000-000000000000.xml",
    "/indexnow-key-for-tests-0001.txt",
  ])(
    "walls the crawler resources like every other path — 401 and noindex, nofollow: %s",
    async (path) => {
      vi.stubEnv("MW_BASIC_AUTH", CRED);
      const next = vi.fn(passThrough);
      const response = await previewGate(
        { request: new Request(`https://example.test${path}`) },
        next,
      );
      expect(response?.status).toBe(401);
      expect(response?.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
      expect(next).not.toHaveBeenCalled();
    },
  );

  it("passes matching credentials through and stamps noindex", async () => {
    vi.stubEnv("MW_BASIC_AUTH", CRED);
    const next = vi.fn(passThrough);
    const response = await previewGate(request(basic(CRED)), next);
    expect(next).toHaveBeenCalledOnce();
    expect(response?.status).toBe(200);
    expect(await response?.text()).toBe("ok");
    expect(response?.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
  });

  it("accepts a password containing ':' (whole-string comparison, never split)", async () => {
    vi.stubEnv("MW_BASIC_AUTH", "preview:pa:ss");
    const next = vi.fn(passThrough);
    const response = await previewGate(request(basic("preview:pa:ss")), next);
    expect(next).toHaveBeenCalledOnce();
    expect(response?.status).toBe(200);
  });

  function mcpRequest(path: string, authorization?: string): { request: Request } {
    return {
      request: new Request(`https://example.test${path}`, {
        headers: authorization === undefined ? {} : { Authorization: authorization },
      }),
    };
  }

  // What the gate answers, per endpoint a discovery document names, to a
  // request that carries no credentials while only MW_BASIC_AUTH is set. A
  // document that gains an endpoint fails the key-set comparison below until
  // the endpoint is given a row here.
  const DISCOVERED_ENDPOINT_VERDICTS = {
    registration_endpoint: "open",
    token_endpoint: "open",
    authorization_endpoint: 401,
    revocation_endpoint: 401,
    introspection_endpoint: 401,
  } as const;

  type MetadataLoader = (args: {
    request: Request;
    context: unknown;
    params: Record<string, string>;
  }) => Response;

  async function ungatedVerdict(path: string): Promise<"open" | number | undefined> {
    const next = vi.fn(passThrough);
    const response = await previewGate(mcpRequest(path), next);
    expect(next).not.toHaveBeenCalled();
    // undefined = yield to the chain — MCP clients cannot answer Basic.
    return response === undefined ? "open" : response.status;
  }

  it.each([
    [
      "candidate",
      candidateMetadataLoader as MetadataLoader,
      "/.well-known/oauth-authorization-server/api/auth",
    ],
    [
      "staff",
      staffMetadataLoader as MetadataLoader,
      "/.well-known/oauth-authorization-server/api/org-auth",
    ],
  ])(
    "opens the %s realm's discovery, registration and token endpoints under the main gate alone, and nothing else its discovery document names",
    async (_realm, metadataLoader, registeredPath) => {
      vi.stubEnv("MW_BASIC_AUTH", CRED);
      expect(coreRoutes.map((entry) => `/${entry.path}`)).toContain(registeredPath);
      const metadata = (await metadataLoader({
        request: new Request(`https://example.test${registeredPath}`),
        context: {},
        params: {},
      }).json()) as Record<string, string>;

      // RFC 8414 §3.1: the well-known segment goes before the issuer's path.
      const issuer = new URL(metadata.issuer ?? "");
      const discoveryPath = `/.well-known/oauth-authorization-server${issuer.pathname.replace(/\/$/, "")}`;
      expect(discoveryPath).toBe(registeredPath);
      expect(await ungatedVerdict(discoveryPath)).toBe("open");

      const named = Object.keys(metadata).filter((key) => key.endsWith("_endpoint"));
      expect(named.sort()).toEqual(Object.keys(DISCOVERED_ENDPOINT_VERDICTS).sort());
      const verdicts: Record<string, unknown> = {};
      for (const key of named) {
        verdicts[key] = await ungatedVerdict(new URL(metadata[key] ?? "").pathname);
      }
      expect(verdicts).toEqual(DISCOVERED_ENDPOINT_VERDICTS);
    },
  );

  it("gates the MCP OAuth surface by MW_BASIC_AUTH_MCP alone — the main credential does not open it", async () => {
    vi.stubEnv("MW_BASIC_AUTH", CRED);
    vi.stubEnv("MW_BASIC_AUTH_MCP", "mcp:0ther");
    const next = vi.fn(passThrough);

    const refused = await previewGate(mcpRequest("/api/auth/oauth2/token", basic(CRED)), next);
    expect(refused?.status).toBe(401);
    expect(refused?.headers.get("WWW-Authenticate")).toBe(
      'Basic realm="matchwire preview", charset="UTF-8"',
    );
    expect(next).not.toHaveBeenCalled();

    const passed = await previewGate(
      mcpRequest("/api/auth/oauth2/token", basic("mcp:0ther")),
      next,
    );
    expect(next).toHaveBeenCalledOnce();
    expect(passed?.status).toBe(200);
    expect(passed?.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
  });

  it("keeps every other path under the main gate — the browser-navigated authorize leg included", async () => {
    vi.stubEnv("MW_BASIC_AUTH", CRED);
    const next = vi.fn(passThrough);
    const response = await previewGate(mcpRequest("/api/auth/oauth2/authorize"), next);
    expect(response?.status).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("stays inert on ordinary routes when only MW_BASIC_AUTH_MCP is set", async () => {
    vi.stubEnv("MW_BASIC_AUTH_MCP", "mcp:0ther");
    const next = vi.fn(passThrough);
    expect(await previewGate(request(), next)).toBeUndefined();
    expect(next).not.toHaveBeenCalled();
  });
});
