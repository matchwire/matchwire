import type { CredentialRealm } from "@matchwire/db";
import { type EditionRegistry, editionMetadataSlot, mcpToolBundleSlot } from "@matchwire/edition";
import { loadInlineEdition, oneMcpTool } from "@matchwire/edition/testing";
import type { ViewerContext } from "@matchwire/schema";
import { Client, type ProtocolError } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ResolvedViewer } from "./auth";
import { editionTools } from "./edition-tools";
import { createMcpServer } from "./server";
import { CANDIDATE_ONLY_TOOL_NAMES } from "./testing/candidate-only-tools";
import { restoreCommunityEdition } from "./testing/paused-organizations";
import { toolServesRealm } from "./tool";
import { productTools } from "./tools";
import { resetToolsListCache } from "./tools-list-memo";
import { toolErrorEnvelopeOf } from "./tool-error";

/**
 * What the composition refuses, and that a bundle tool passes the same gates
 * as a core tool. `server-edition.test.ts` pins the two sides of "plugged in /
 * not plugged in"; this file pins the bundles the server will not serve and
 * the per-caller gates on the ones it does.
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
const METADATA = { name: "@matchwire/edition-tools-test", version: "0.0.1" };
const NEVER_EXISTED = "test-never-existed-tool";

async function bootWithBundle(bundle: readonly unknown[]): Promise<void> {
  await loadInlineEdition((registry: EditionRegistry) => {
    registry.register(editionMetadataSlot, METADATA);
    registry.register(mcpToolBundleSlot, bundle);
  });
  resetToolsListCache();
}

async function connectedClient(caller: Partial<ResolvedViewer> = {}) {
  const server = createMcpServer({ ...resolved, ...caller });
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

async function answerWithoutName(client: Client, name: string): Promise<string> {
  const answer = await client.callTool({ name, arguments: {} }).then(
    (result) => ({ result }),
    ({ code, message }: ProtocolError) => ({ code, message }),
  );
  return JSON.stringify(answer).replaceAll(name, "<name>");
}

/** Both readers refuse the booted bundle with a sentence matching every pattern. */
function expectRefused(...patterns: readonly RegExp[]): void {
  for (const realm of ["employer", "candidate"] satisfies CredentialRealm[]) {
    for (const pattern of [/MCP tool slot "mcp-tools"/, ...patterns]) {
      expect(() => editionTools()).toThrow(pattern);
      expect(() => createMcpServer({ ...resolved, realm })).toThrow(pattern);
    }
  }
}

afterEach(async () => {
  await restoreCommunityEdition();
  resetToolsListCache();
});

describe("a bundle entry that is not a named tool is refused", () => {
  function namedFunction() {}

  it.each([
    ["null", null],
    ["undefined", undefined],
    ["a string", "test-ee-tool"],
    ["a number", 42],
    ["a function, whose own name is a string", namedFunction],
    ["an array", ["test-ee-tool"]],
    ["an object with no name", { ...oneMcpTool(), name: undefined }],
    ["an object with an empty name", { ...oneMcpTool(), name: "" }],
    ["an object with a non-string name", { ...oneMcpTool(), name: 7 }],
  ])("%s", async (_label, entry) => {
    await bootWithBundle([oneMcpTool(), entry]);
    expectRefused(/malformed entry \(item 1\)/);
  });

  it("a hole in the array is an entry too", async () => {
    const sparse: unknown[] = new Array(3);
    sparse[0] = oneMcpTool();
    sparse[2] = { ...oneMcpTool(), name: "test-ee-tool-third" };
    await bootWithBundle(sparse);
    expectRefused(/malformed entry \(item 1\)/);
  });
});

describe("a tool name belongs to exactly one definition", () => {
  it("the same name twice in the bundle is refused, naming the name and the second position", async () => {
    await bootWithBundle([
      oneMcpTool(),
      { ...oneMcpTool(), name: "test-ee-tool-other" },
      oneMcpTool(),
    ]);
    expectRefused(/registers "test-ee-tool" twice \(item 2\)/);
  });

  it("a core name this credential's realm sees is refused", async () => {
    const visible = productTools.find((tool) => toolServesRealm(tool, "employer"));
    expect(visible).toBeDefined();
    await bootWithBundle([{ ...oneMcpTool(), name: visible?.name }]);
    expectRefused(
      new RegExp(`registers "${visible?.name}" \\(item 0\\), a name the core registry`),
    );
  });

  it("a candidate-only core name is refused on the employer face too, where the core tool is not registered", async () => {
    const candidateOnly = CANDIDATE_ONLY_TOOL_NAMES[0];
    expect(candidateOnly).toBeDefined();
    await bootWithBundle([{ ...oneMcpTool(), name: candidateOnly }]);
    expectRefused(
      new RegExp(`registers "${candidateOnly}" \\(item 0\\), a name the core registry`),
    );
  });
});

describe("a bundle tool passes the same per-caller gates as a core tool", () => {
  it("realm: a candidate-only bundle tool is listed for a candidate and does not exist for an employer", async () => {
    const fake = oneMcpTool();
    await bootWithBundle([{ ...fake, realm: "candidate" }]);

    const candidate = await connectedClient({ realm: "candidate" });
    try {
      expect(await listedNames(candidate.client)).toContain("test-ee-tool");
      const answer = await candidate.client.callTool({ name: "test-ee-tool", arguments: {} });
      expect(answer.isError).not.toBe(true);
      expect(fake.calls).toHaveLength(1);
    } finally {
      await candidate.close();
    }

    const employer = await connectedClient({ realm: "employer" });
    try {
      expect(await listedNames(employer.client)).not.toContain("test-ee-tool");
      expect(await answerWithoutName(employer.client, "test-ee-tool")).toBe(
        await answerWithoutName(employer.client, NEVER_EXISTED),
      );
      expect(fake.calls).toHaveLength(1);
    } finally {
      await employer.close();
    }
  });

  it("realm: an employer-only bundle tool is the mirror image", async () => {
    await bootWithBundle([{ ...oneMcpTool(), realm: "employer" }]);
    const employer = await connectedClient({ realm: "employer" });
    const candidate = await connectedClient({ realm: "candidate" });
    try {
      expect(await listedNames(employer.client)).toContain("test-ee-tool");
      expect(await listedNames(candidate.client)).not.toContain("test-ee-tool");
    } finally {
      await employer.close();
      await candidate.close();
    }
  });

  it("scope: a credential without the tool's scope is refused insufficient_scope and the handler never runs", async () => {
    const fake = oneMcpTool();
    await bootWithBundle([fake]);
    const caller = { scopes: ["posting:read", "profile:write"] };
    const { client, close } = await connectedClient(caller);
    try {
      // Listed all the same: scope is enforced per call, never in the listing.
      // The same client then calls, the way a real host does.
      expect(await listedNames(client)).toContain("test-ee-tool");
      const answer = await client.callTool({ name: "test-ee-tool", arguments: {} });
      expect(answer.isError).toBe(true);
      expect(toolErrorEnvelopeOf(answer)).toEqual({
        error: {
          code: "forbidden",
          reason: "insufficient_scope",
          details: { requiredScope: "profile:read" },
        },
      });
      expect(fake.calls).toEqual([]);
    } finally {
      await close();
    }
  });

  it("scope: the same credential with profile:read reaches the handler", async () => {
    const fake = oneMcpTool();
    await bootWithBundle([fake]);
    const { client, close } = await connectedClient({ scopes: ["profile:read"] });
    try {
      const answer = await client.callTool({ name: "test-ee-tool", arguments: {} });
      expect(answer.isError).not.toBe(true);
      expect(fake.calls).toHaveLength(1);
    } finally {
      await close();
    }
  });
});

describe("a bundle tool whose scope the process does not have is refused", () => {
  /**
   * The scope a tool bills is category × `kind`. This file
   * boots no module that adds a scope, so `apiScopes()` — fixed from its first
   * read on — is the core vocabulary here, and `test_missing` is a category
   * no scope of it spells. A test that needs an added scope boots it before
   * the first `editionTools()`, as `edition-boot-api-scopes.test.ts` does.
   */
  const writeAnnotations = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };

  it("a category no scope spells: refused on both compositions, naming the entry, the scope and the face", async () => {
    await bootWithBundle([
      { ...oneMcpTool(), name: "test-ee-first" },
      { ...oneMcpTool(), scope: "test_missing" },
    ]);
    expectRefused(
      /requires a scope this process does not have \(item 1, "test-ee-tool"\): "test_missing:read" on the employer face/,
      /The bundle is refused whole/,
    );
  });

  it("a core category with a verb the core lacks (analytics:write) is the same refusal, not a rule of its own", async () => {
    await bootWithBundle([
      { ...oneMcpTool(), kind: "write", scope: "analytics", annotations: writeAnnotations },
    ]);
    expectRefused(
      /requires a scope this process does not have \(item 0, "test-ee-tool"\): "analytics:write" on the employer face/,
    );
  });

  it("a candidate-only tool is held on the employer face's composition too, where it would not be registered", async () => {
    await bootWithBundle([{ ...oneMcpTool(), realm: "candidate", scope: "test_missing" }]);
    // `expectRefused` asks `createMcpServer` for an employer and for a
    // candidate; the sentence names the face the tool serves, not the caller's.
    expectRefused(
      /requires a scope this process does not have \(item 0, "test-ee-tool"\): "test_missing:read" on the candidate face/,
    );
  });

  it("a scope the process has passes", async () => {
    await bootWithBundle([
      oneMcpTool(),
      { ...oneMcpTool(), name: "test-ee-write", kind: "write", annotations: writeAnnotations },
    ]);
    expect(editionTools()).toHaveLength(2);
    for (const realm of ["employer", "candidate"] satisfies CredentialRealm[]) {
      expect(() => createMcpServer({ ...resolved, realm })).not.toThrow();
    }
  });
});

describe("a bundle tool with an incomplete declaration is refused", () => {
  /** A write tool that is otherwise well declared, for the write-only rows. */
  function oneWriteTool() {
    return {
      ...oneMcpTool(),
      kind: "write",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    };
  }
  const boundSubject = { binding: "required", field: "personId" };
  const personInput = { personId: z.uuid() };

  it("the two well-declared shapes the rows below break are themselves accepted", async () => {
    // Not vacuous: each row changes ONE field of a tool this accepts.
    await bootWithBundle([
      oneMcpTool(),
      { ...oneWriteTool(), name: "test-ee-write" },
      { ...oneMcpTool(), name: "test-ee-bound", subject: boundSubject, inputSchema: personInput },
      {
        ...oneMcpTool(),
        name: "test-ee-two-armed",
        subject: { ...boundSubject, fillWhen: () => true },
        inputSchema: personInput,
      },
      {
        ...oneWriteTool(),
        name: "test-ee-hooks",
        refineInput: (i: unknown) => i,
        publishedJob: () => null,
      },
    ]);
    expect(editionTools()).toHaveLength(5);
    expect(() => createMcpServer(resolved)).not.toThrow();
  });

  it.each([
    ["kind", { kind: undefined }],
    ["kind", { kind: "delete" }],
    ["title", { title: undefined }],
    ["title", { title: 7 }],
    ["description", { description: undefined }],
    ["scope", { scope: undefined }],
    ["scope", { scope: { candidate: "profile" } }],
    ["scope", { scope: { candidate: "profile", employer: 7 } }],
    ["scope", { scope: { candidate: "profile", employer: "posting" } }],
    ["scope", { scope: ["profile"] }],
    ["realm", { realm: undefined }],
    ["realm", { realm: "staff" }],
    ["subject", { subject: undefined }],
    ["subject", { subject: "none" }],
    ["subject.binding", { subject: {} }],
    ["subject.binding", { subject: { binding: "ifbound", field: "personId" } }],
    ["subject.field", { subject: { binding: "required" }, inputSchema: personInput }],
    ["subject.field", { subject: { binding: "ifBound", field: () => "personId" } }],
    ["subject.field", { subject: { binding: "ifBoundElseMember", field: "" } }],
    // Well formed, and naming a field the input does not have.
    ["subject.field", { subject: boundSubject }],
    ["subject.field", { subject: boundSubject, inputSchema: { personId: z.number() } }],
    ["subject.field", { subject: boundSubject, inputSchema: { personId: z.object({}) } }],
    [
      "subject.field",
      {
        subject: boundSubject,
        inputSchema: {
          personId: z.uuid().refine(() => {
            throw new Error("thrown by a module's refinement");
          }),
        },
      },
    ],
    ["subject.fillWhen", { subject: { ...boundSubject, fillWhen: "always" } }],
    ["annotations", { annotations: undefined }],
    ["annotations", { annotations: [] }],
    ["annotations.readOnlyHint", { annotations: { openWorldHint: false } }],
    ["annotations.openWorldHint", { annotations: { readOnlyHint: true } }],
    ["annotations.openWorldHint", { annotations: { readOnlyHint: true, openWorldHint: "no" } }],
    ["inputSchema", { inputSchema: undefined }],
    ["inputSchema", { inputSchema: [] }],
    ["inputSchema", { inputSchema: null }],
    ["outputSchema", { outputSchema: undefined }],
    ["outputSchema", { outputSchema: [] }],
    ["handler", { handler: undefined }],
    ["handler", { handler: "handler" }],
    [
      "annotations.destructiveHint",
      { annotations: { ...oneMcpTool().annotations, destructiveHint: true } },
    ],
    [
      "annotations.idempotentHint",
      { annotations: { ...oneMcpTool().annotations, idempotentHint: false } },
    ],
    ["refineInput", { refineInput: "refine" }],
    ["publishedJob", { publishedJob: "jobId" }],
  ])("a read tool whose `%s` is %j", async (field, change) => {
    await bootWithBundle([
      { ...oneMcpTool(), name: "test-ee-first" },
      { ...oneMcpTool(), ...change },
    ]);
    expectRefused(
      /incomplete declaration \(item 1, "test-ee-tool"\)/,
      new RegExp(`: \`${field.replace(".", "\\.")}\`[ ,]`),
    );
  });

  it.each([
    [
      "annotations.destructiveHint",
      { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
    ],
    [
      "annotations.idempotentHint",
      { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    ],
    [
      "annotations.openWorldHint",
      { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    ],
  ])("a write tool without `%s`", async (field, annotations) => {
    await bootWithBundle([{ ...oneWriteTool(), annotations }]);
    expectRefused(
      /incomplete declaration \(item 0, "test-ee-tool"\)/,
      new RegExp(`: \`${field.replace(".", "\\.")}\` `),
    );
  });

  it.each([
    [
      "a read tool that says it is not read-only",
      oneMcpTool(),
      { readOnlyHint: false, openWorldHint: false },
    ],
    [
      "a write tool that says it is read-only",
      oneWriteTool(),
      { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    ],
  ])("%s: readOnlyHint has to agree with kind", async (_label, tool, annotations) => {
    await bootWithBundle([{ ...tool, annotations }]);
    expectRefused(/item 0, "test-ee-tool"\): `annotations\.readOnlyHint` /);
  });

  describe("a schema the SDK does not register is refused, named, before any server is composed", () => {
    it.each([
      ["inputSchema", { inputSchema: { field: "not a zod value" } }],
      ["outputSchema", { outputSchema: { field: "not a zod value" } }],
    ])("a value in `%s` that is not zod", async (_field, change) => {
      await bootWithBundle([
        { ...oneMcpTool(), name: "test-ee-first" },
        { ...oneMcpTool(), ...change },
      ]);
      expectRefused(
        /a tool the MCP SDK does not register \(item 1, "test-ee-tool"\)/,
        // The SDK's own reason is carried, not replaced. (It names every
        // schema option at once, so the field is not matched.)
        /must be a Standard Schema .* or a raw Zod shape .*\. The bundle is refused whole/,
      );
    });

    it("on a realm-gated tool too: the face that would never register it still refuses the bundle", async () => {
      await bootWithBundle([
        { ...oneMcpTool(), realm: "candidate", inputSchema: { field: "not a zod value" } },
      ]);
      // Without the check, only a candidate credential's composition would throw.
      expect(() => createMcpServer({ ...resolved, realm: "employer" })).toThrow(
        /a tool the MCP SDK does not register \(item 0, "test-ee-tool"\)/,
      );
    });
  });
});
