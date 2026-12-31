import type { CredentialRealm } from "@matchwire/db";
import { type EditionRegistry, editionMetadataSlot, mcpToolBundleSlot } from "@matchwire/edition";
import { loadInlineEdition, oneMcpTool, resetEditionState } from "@matchwire/edition/testing";
import type { ViewerContext } from "@matchwire/schema";
import { Client, type ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ResolvedViewer } from "./auth";
import { editionTools } from "./edition-tools";
import { createMcpServer, requiredScopeForToolName } from "./server";
import { restoreCommunityEdition } from "./testing/paused-organizations";
import {
  type AnyToolDefinition,
  requiredScopeForTool,
  type ToolContext,
  toolServesRealm,
} from "./tool";
import { productTools } from "./tools";
import { resetToolsListCache } from "./tools-list-memo";

/**
 * The edition-boot contract of `createMcpServer` (ADR-0131): the registered
 * tool set is a function of the process's decided edition, so construction
 * on an undecided state is the seam's hard error naming the boot step —
 * never a silent community fallback. Under a decided edition the surface is
 * the core registry minus the entries the realm gate skips, followed
 * by the tools the loaded EE module's bundle added; with no bundle, or an
 * empty one, a name the bundle would have carried is indistinguishable from
 * one that never existed.
 */

// The same DB-free module mocks as server.test.ts: the registry references
// these at module-evaluation time, and construction must be exercisable in
// the unit lane without any configured database.
vi.mock("@matchwire/rag", () => ({
  search: vi.fn(),
  matchJobsForPerson: vi.fn(),
  matchPersonsForJob: vi.fn(),
  matchDegradation: vi.fn(),
  searchJobsForViewer: vi.fn(),
  QueryEmbeddingUnavailableError: class extends Error {},
}));
vi.mock("@matchwire/db", () => ({
  getDb: vi.fn(() => ({}) as never),
  SAVED_SEARCH_LIMIT: 50,
  // Referenced at module-evaluation time by the report tools' jobIds input.
  JOB_POSTING_KEYED_FETCH_MAX_IDS: 500,
}));

const viewer: ViewerContext = {
  organizationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  viewerToken: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
};
const resolved: ResolvedViewer = { viewer, scopes: ["*"], personId: null, realm: "employer" };
const REALMS: readonly CredentialRealm[] = ["employer", "candidate"];
const METADATA = { name: "@matchwire/server-edition-test", version: "0.0.1" };
/** A name no registry and no bundle has ever carried. */
const NEVER_EXISTED = "test-never-existed-tool";

/** Boot as a fake EE that registers `bundle` for the MCP tool slot (or no bundle at all). */
async function bootWithBundle(bundle?: readonly unknown[]): Promise<void> {
  await loadInlineEdition((registry: EditionRegistry) => {
    registry.register(editionMetadataSlot, METADATA);
    if (bundle !== undefined) registry.register(mcpToolBundleSlot, bundle);
  });
  // The listing is memoized per realm for the process; the edition is that
  // process's constant, so a test that changes it drops the memo.
  resetToolsListCache();
}

async function connectedClient(realm: CredentialRealm) {
  const server = createMcpServer({ ...resolved, realm });
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

/** Every listed name, in listing order. */
async function listedNames(client: Client): Promise<string[]> {
  const names: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor === undefined ? undefined : { cursor });
    names.push(...page.tools.map((tool) => tool.name));
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return names;
}

/** The core names `realm` sees, in registry order. */
function coreNames(realm: CredentialRealm): string[] {
  return productTools.filter((tool) => toolServesRealm(tool, realm)).map((tool) => tool.name);
}

/** The whole answer to calling `name`, with the name itself blanked out. */
async function answerWithoutName(client: Client, name: string): Promise<string> {
  const answer = await client.callTool({ name, arguments: {} }).then(
    (result) => ({ result }),
    ({ code, message }: ProtocolError) => ({ code, message }),
  );
  return JSON.stringify(answer).replaceAll(name, "<name>");
}

afterEach(async () => {
  // Restore the lane's community pin for any later test in this file.
  await restoreCommunityEdition();
  resetToolsListCache();
});

describe("createMcpServer edition boot contract", () => {
  it("hard-errors on an undecided edition state, naming loadEdition (no silent community fallback)", () => {
    resetEditionState();
    expect(() => createMcpServer(resolved)).toThrow(/loadEdition\(\)/);
  });
});

describe("the tools a loaded EE module adds", () => {
  it("the fake is a tool definition as this package types one", () => {
    // The `satisfies` is the assertion: `oneMcpTool` is written without this
    // package's types, so a field the definition type gains or changes fails
    // typecheck here, pointing at the fake.
    oneMcpTool() satisfies AnyToolDefinition;
  });

  describe.each(REALMS)("plugged in, %s credential", (realm) => {
    it("the tool is listed after the core tools", async () => {
      await bootWithBundle([oneMcpTool()]);
      const { client, close } = await connectedClient(realm);
      try {
        expect(await listedNames(client)).toEqual([...coreNames(realm), "test-ee-tool"]);
      } finally {
        await close();
      }
    });

    it("a call runs its handler once, with the caller's own context", async () => {
      const fake = oneMcpTool();
      await bootWithBundle([fake]);
      const { client, close } = await connectedClient(realm);
      try {
        const answer = await client.callTool({ name: "test-ee-tool", arguments: {} });
        expect(answer.isError).not.toBe(true);
        expect(answer.structuredContent).toEqual({});
        expect(fake.calls).toHaveLength(1);
        const context = fake.calls[0]?.context as ToolContext;
        expect(fake.calls[0]?.input).toEqual({});
        expect(context.credential.realm).toBe(realm);
        expect(context.viewer).toBe(viewer);
      } finally {
        await close();
      }
    });
  });

  it("editionTools() hands back the module's own array, its items in its order", async () => {
    const first = oneMcpTool();
    const second = { ...oneMcpTool(), name: "test-ee-tool-second" };
    const bundle = [first, second];
    await bootWithBundle(bundle);
    // The module's own array, not a copy of it.
    expect(editionTools()).toBe(bundle);
  });

  describe.each([
    ["community", () => Promise.resolve()],
    ["a module that registers no bundle", () => bootWithBundle()],
    ["a module that registers the empty bundle", () => bootWithBundle([])],
  ] as const)("not plugged in — %s", (_label, boot) => {
    it.each(REALMS)(
      "%s credential: the listing is the core tools alone, in registry order",
      async (realm) => {
        await boot();
        expect(editionTools()).toEqual([]);
        const { client, close } = await connectedClient(realm);
        try {
          const names = await listedNames(client);
          expect(names).toEqual(coreNames(realm));
          expect(names).not.toContain("test-ee-tool");
        } finally {
          await close();
        }
      },
    );

    it.each(REALMS)(
      "%s credential: calling the fake's name answers like a name that never existed",
      async (realm) => {
        await boot();
        const { client, close } = await connectedClient(realm);
        try {
          const absent = await answerWithoutName(client, "test-ee-tool");
          expect(absent).toBe(await answerWithoutName(client, NEVER_EXISTED));
          // Not vacuous: the answer is the unknown-tool refusal, and it did name the tool.
          expect(absent).toContain("<name>");
          expect(JSON.parse(absent)).toMatchObject({ code: ProtocolErrorCode.InvalidParams });
        } finally {
          await close();
        }
      },
    );
  });

  it("before loadEdition() completes, the read itself is the hard error", () => {
    resetEditionState();
    expect(() => editionTools()).toThrow(/loadEdition\(\)/);
  });
});

describe("requiredScopeForToolName", () => {
  it("answers the registry's scope for a core tool on the realm that serves it, and undefined on the other", () => {
    for (const realm of REALMS) {
      for (const tool of productTools) {
        expect(requiredScopeForToolName(tool.name, realm)).toBe(
          toolServesRealm(tool, realm) ? requiredScopeForTool(tool) : undefined,
        );
      }
    }
    // Not vacuous: at least one tool is realm-split, so both arms ran.
    expect(productTools.some((tool) => !toolServesRealm(tool, "employer"))).toBe(true);
    expect(requiredScopeForToolName("search", "candidate")).toBe("search:read");
  });

  it("undefined for a name no registry carries", () => {
    for (const realm of REALMS)
      expect(requiredScopeForToolName(NEVER_EXISTED, realm)).toBeUndefined();
  });

  it("answers for an EE bundle tool after loadEdition, on each face the tool serves, and not before the module loaded", async () => {
    for (const realm of REALMS)
      expect(requiredScopeForToolName("test-ee-tool", realm)).toBeUndefined();
    await bootWithBundle([
      oneMcpTool(),
      { ...oneMcpTool(), name: "test-ee-employer-only", realm: "employer", scope: "posting" },
    ]);
    for (const realm of REALMS)
      expect(requiredScopeForToolName("test-ee-tool", realm)).toBe("profile:read");
    expect(requiredScopeForToolName("test-ee-employer-only", "employer")).toBe("posting:read");
    expect(requiredScopeForToolName("test-ee-employer-only", "candidate")).toBeUndefined();
  });

  it("reads the composition the server registers from: every listed name is known, every known name is listed", async () => {
    await bootWithBundle([oneMcpTool()]);
    for (const realm of REALMS) {
      const { client, close } = await connectedClient(realm);
      try {
        const listed = await listedNames(client);
        for (const name of listed) expect(requiredScopeForToolName(name, realm)).toBeDefined();
        const known = [...productTools, ...editionTools()]
          .map((tool) => tool.name)
          .filter((name) => requiredScopeForToolName(name, realm) !== undefined);
        expect(known).toEqual(listed);
      } finally {
        await close();
      }
    }
  });

  it("before loadEdition() completes, the lookup is the same hard error as the server", () => {
    resetEditionState();
    expect(() => requiredScopeForToolName("search", "candidate")).toThrow(/loadEdition\(\)/);
  });
});
