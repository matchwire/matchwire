import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { ApiScopeContribution } from "@matchwire/edition";
import { resetEditionState } from "@matchwire/edition/testing";
import { createMcpServer, type ResolvedViewer } from "@matchwire/mcp";
import {
  type ApiScopeAddition,
  addedApiScopeConsentLabels,
  apiScopeListSchema,
  apiScopes,
  CORE_API_SCOPES,
  CORE_CANDIDATE_OAUTH_SCOPES,
  CORE_EMPLOYER_OAUTH_SCOPES,
  candidateOAuthScopes,
  employerOAuthScopes,
} from "@matchwire/schema";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, expectTypeOf, it, vi } from "vitest";

vi.mock("@sentry/node", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sentry/node")>()),
  captureException: vi.fn(() => "event-id"),
  captureMessage: vi.fn(() => "event-id"),
}));
// Credential resolution is faked at the seam the routes resolve through, as in
// app-edition-routes.test.ts.
vi.mock("@matchwire/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/db")>()),
  getDb: vi.fn(() => ({}) as never),
}));
const VIEWER = {
  organizationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  viewerToken: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
};
/** What each secret resolves to. */
const CALLERS: Record<string, ResolvedViewer> = {
  "unit-added": { viewer: VIEWER, scopes: ["test_ee:read"], personId: null, realm: "employer" },
  "unit-core": { viewer: VIEWER, scopes: ["search:read"], personId: null, realm: "employer" },
  "unit-other-added": {
    viewer: VIEWER,
    scopes: ["test_ee_staff:write"],
    personId: null,
    realm: "employer",
  },
  "unit-wildcard": { viewer: VIEWER, scopes: ["*"], personId: null, realm: "employer" },
};
vi.mock("@matchwire/mcp", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/mcp")>()),
  resolveViewerContext: vi.fn(async (_db: unknown, secret: string) => CALLERS[secret] ?? null),
}));

import { createApp } from "./app";
import { bootEdition } from "./edition-boot";
import { mcpProtectedResource, orgMcpProtectedResource } from "./oauth-discovery";

/**
 * A boot whose EE module adds API scopes: `bootEdition()` takes the bundle
 * in, and from then on the vocabulary, the two consent allowlists, the mint
 * validator, both protected-resource documents, a bundle route and a bundle
 * tool carry them. The additions are fixed from the first read on, so this
 * state has a file of its own; the boots that add nothing — and the bundle
 * the vocabulary refuses — are pinned in ./edition-boot.test.ts.
 */

const FIXTURE_URL = new URL("./testing/edition-api-scopes-fixture.mjs", import.meta.url).href;

const ORIGINS = {
  MW_PUBLIC_BACKEND_URL: "https://api.example",
  MW_PUBLIC_WEB_URL: "https://app.example",
};

let infoSpy: ReturnType<typeof vi.spyOn>;
let server: Server | undefined;

beforeAll(async () => {
  resetEditionState();
  vi.stubEnv("MW_EE_MODULE", FIXTURE_URL);
  infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
  await bootEdition();
});

afterAll(async () => {
  const listening = server;
  if (listening !== undefined) {
    await new Promise<void>((resolve) => listening.close(() => resolve()));
  }
  resetEditionState();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** The app assembled for the booted edition, served once for this file; its base URL. */
async function base(): Promise<string> {
  if (server === undefined) {
    server = createApp().listen(0, "127.0.0.1");
    const listening = server;
    await new Promise<void>((resolve) => listening.once("listening", resolve));
  }
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Call the fixture's tool as `caller`, over a linked in-memory transport. */
async function callBundleTool(caller: ResolvedViewer) {
  const mcp = createMcpServer(caller);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)]);
  try {
    return await client.callTool({ name: "test-ee-tool", arguments: {} });
  } finally {
    await client.close();
  }
}

describe("bootEdition with a module that adds API scopes", () => {
  it("boots as usual and the vocabulary carries the scopes after the core ones", () => {
    expect(infoSpy.mock.calls[0]).toEqual([
      "edition: ee — @matchwire/backend-api-scopes-fixture v1.2.3",
    ]);
    expect(apiScopes()).toEqual([
      ...CORE_API_SCOPES,
      "test_ee:read",
      "test_ee_staff:write",
      "test_ee_key:write",
    ]);
  });

  it("each consent allowlist gains the scopes that carry its side's line, and no other", () => {
    expect(candidateOAuthScopes()).toEqual([...CORE_CANDIDATE_OAUTH_SCOPES, "test_ee:read"]);
    expect(employerOAuthScopes()).toEqual([
      ...CORE_EMPLOYER_OAUTH_SCOPES,
      "test_ee:read",
      "test_ee_staff:write",
    ]);
    expect(addedApiScopeConsentLabels("candidate", "ja")).toEqual({
      "test_ee:read": "test-ee scope, candidate (ja)",
    });
    expect(addedApiScopeConsentLabels("employer", "ja")).toEqual({
      "test_ee:read": "test-ee scope, employer (ja)",
      "test_ee_staff:write": "test-ee staff scope, employer (ja)",
    });
  });

  // An EE module's mint parses its scopes with this validator. That it refuses a
  // scope nobody added is pinned in ./edition-boot.test.ts.
  it("the mint validator takes every added scope, the key-only one included", () => {
    expect(
      apiScopeListSchema.safeParse(["test_ee:read", "test_ee_staff:write", "test_ee_key:write"])
        .success,
    ).toBe(true);
    expect(apiScopeListSchema.safeParse(["test_ee:write"]).success).toBe(false);
  });

  it("each protected-resource document lists the scopes its side's consent can grant", () => {
    expect(mcpProtectedResource(ORIGINS)?.metadata.scopes_supported).toEqual([
      ...CORE_CANDIDATE_OAUTH_SCOPES,
      "test_ee:read",
      "offline_access",
    ]);
    expect(orgMcpProtectedResource(ORIGINS)?.metadata.scopes_supported).toEqual([
      ...CORE_EMPLOYER_OAUTH_SCOPES,
      "test_ee:read",
      "test_ee_staff:write",
      "offline_access",
    ]);
  });

  it("the served documents say the same, and neither lists the key-only scope", async () => {
    vi.stubEnv("MW_PUBLIC_BACKEND_URL", ORIGINS.MW_PUBLIC_BACKEND_URL);
    vi.stubEnv("MW_PUBLIC_WEB_URL", ORIGINS.MW_PUBLIC_WEB_URL);
    const url = await base();
    const candidate = await fetch(`${url}/.well-known/oauth-protected-resource`);
    const employer = await fetch(`${url}/.well-known/oauth-protected-resource/mcp/org`);
    expect(candidate.status).toBe(200);
    expect(employer.status).toBe(200);
    const candidateScopes = ((await candidate.json()) as { scopes_supported: string[] })
      .scopes_supported;
    const employerScopes = ((await employer.json()) as { scopes_supported: string[] })
      .scopes_supported;
    expect(candidateScopes).toContain("test_ee:read");
    expect(candidateScopes).not.toContain("test_ee_staff:write");
    expect(employerScopes).toContain("test_ee:read");
    expect(employerScopes).toContain("test_ee_staff:write");
    for (const scopes of [candidateScopes, employerScopes]) {
      expect(scopes).not.toContain("test_ee_key:write");
    }
  });

  it("a bundle route that requires an added scope opens to a credential that holds it, and to no other but the wildcard", async () => {
    const url = await base();
    const ask = (secret: string) =>
      fetch(`${url}/v1/test-ee-route`, {
        method: "POST",
        headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
        body: "{}",
      });
    expect((await ask("unit-added")).status).toBe(200);
    expect((await ask("unit-wildcard")).status).toBe(200);
    for (const secret of ["unit-core", "unit-other-added"]) {
      const refused = await ask(secret);
      expect(refused.status, secret).toBe(403);
      expect(await refused.json(), secret).toMatchObject({ error: { code: "forbidden" } });
    }
  });

  it("a bundle tool whose category is an added one opens to a credential that holds its scope, and is forbidden to another", async () => {
    const allowed = await callBundleTool(CALLERS["unit-added"] as ResolvedViewer);
    expect(allowed.isError ?? false).toBe(false);
    for (const secret of ["unit-core", "unit-other-added"]) {
      const refused = await callBundleTool(CALLERS[secret] as ResolvedViewer);
      expect(refused.isError, secret).toBe(true);
      expect(JSON.stringify(refused), secret).toContain("insufficient_scope");
      expect(JSON.stringify(refused), secret).toContain("test_ee:read");
    }
  });

  it("a second boot of the same module changes nothing", async () => {
    await expect(bootEdition()).resolves.toBeUndefined();
    expect(apiScopes()).toHaveLength(CORE_API_SCOPES.length + 3);
  });
});

describe("the slot's entry type and the vocabulary's", () => {
  it("are the same fields: every entry the vocabulary accepts is a slot entry", () => {
    // Type-level only: the backend's typecheck fails here when the two drift apart.
    expectTypeOf<keyof ApiScopeContribution>().toEqualTypeOf<keyof ApiScopeAddition>();
    expectTypeOf<keyof ApiScopeContribution["consent"]>().toEqualTypeOf<
      keyof ApiScopeAddition["consent"]
    >();
    expectTypeOf<ApiScopeAddition>().toExtend<ApiScopeContribution>();
  });
});
