import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ViewerContext } from "@matchwire/schema";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import type { ResolvedViewer } from "./auth";
import { createMcpServer } from "./server";

/**
 * Additive-only guard for the prompt surface, mirroring
 * `tool-surface.test.ts` byte-for-byte: the committed per-prompt snapshots
 * under `contracts/prompts/` must match the WIRE-level `client.listPrompts()`
 * response exactly — the `{ name, title, description, arguments }` a client
 * shows in its prompt menu — with a two-way index guard so a deleted prompt's
 * orphaned snapshot and a new prompt's missing snapshot both fail. Regenerate
 * with `pnpm --filter @matchwire/mcp exec vitest run -u`; a NEW prompt or a NEW OPTIONAL
 * argument is additive, but removing a prompt/argument or adding a REQUIRED one
 * is breaking within major 1 (see `../contracts/prompts/README.md`).
 */

// The same DB-free module mocks as tool-surface.test.ts.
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
// The menu is served on the candidate face only (ADR-0171), so that is the
// face every prompt sweep in this file connects on.
const resolved: ResolvedViewer = { viewer, scopes: ["*"], personId: null, realm: "candidate" };

async function connectedClient(as: ResolvedViewer = resolved) {
  const server = createMcpServer(as);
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

/** Aggregate every `prompts/list` page. */
async function listAllPrompts(client: Client) {
  const prompts: Awaited<ReturnType<Client["listPrompts"]>>["prompts"] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listPrompts(cursor === undefined ? undefined : { cursor });
    prompts.push(...page.prompts);
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return prompts;
}

/** One prompt's public surface, rendered exactly like the tool contracts. */
function renderPromptSurface(
  prompt: Awaited<ReturnType<Client["listPrompts"]>>["prompts"][number],
) {
  return `${JSON.stringify(
    {
      name: prompt.name,
      title: prompt.title,
      description: prompt.description,
      arguments: prompt.arguments,
    },
    null,
    2,
  )}\n`;
}

/** The two-way index diff between committed snapshot files and registered prompt names. */
function promptSurfaceIndexDiff(
  committedFiles: readonly string[],
  promptNames: readonly string[],
): { orphans: string[]; missing: string[] } {
  const expected = new Set(promptNames.map((name) => `${name}.v1.json`));
  const actual = new Set(committedFiles);
  return {
    orphans: [...actual].filter((file) => !expected.has(file)).sort(),
    missing: [...expected].filter((file) => !actual.has(file)).sort(),
  };
}

const SNAPSHOT_DIR = fileURLToPath(new URL("../contracts/prompts/", import.meta.url));

describe("prompt-surface snapshots", () => {
  it("EVERY prompt's wire surface matches its committed snapshot byte-for-byte", async () => {
    const { client, close } = await connectedClient();
    try {
      const prompts = await listAllPrompts(client);
      expect(prompts.length).toBeGreaterThan(0);
      for (const prompt of prompts) {
        expect(prompt.name, "every prompt has a name").toBeTruthy();
        await expect(renderPromptSurface(prompt)).toMatchFileSnapshot(
          `../contracts/prompts/${prompt.name}.v1.json`,
        );
      }
    } finally {
      await close();
    }
  });

  it("the snapshot directory and the registry agree in BOTH directions (no orphans, no missing)", async () => {
    const { client, close } = await connectedClient();
    try {
      const prompts = await listAllPrompts(client);
      const committed = readdirSync(SNAPSHOT_DIR).filter((file) => file.endsWith(".v1.json"));
      const names = prompts.map((prompt) => prompt.name);
      expect(promptSurfaceIndexDiff(committed, names)).toEqual({ orphans: [], missing: [] });
    } finally {
      await close();
    }
  });
});

describe("the employer face serves no prompt menu", () => {
  // The three prompts speak as the job-seeker and name candidate-realm tools.
  // Asserted on the capability and the refusal themselves: a sweep over an
  // empty list would pass just as quietly.
  it.each([
    ["an organization key bound to no person", null],
    ["a key bound to a person", "dddddddd-dddd-4ddd-8ddd-dddddddddddd"],
  ])(
    "%s gets no prompts capability, and prompts/list and prompts/get are method-not-found",
    async (_label, personId) => {
      const { client, close } = await connectedClient({ ...resolved, personId, realm: "employer" });
      try {
        expect(client.getServerCapabilities()).not.toHaveProperty("prompts");
        // The tools half of the same answer, so the absence is the menu's alone.
        expect(client.getServerCapabilities()).toHaveProperty("tools");
        // Raw requests: the client's `listPrompts()` answers an empty list by
        // itself when the server declares no prompts, and asks nothing.
        await expect(client.request({ method: "prompts/list" })).rejects.toMatchObject({
          code: ProtocolErrorCode.MethodNotFound,
        });
        await expect(
          client.request({ method: "prompts/get", params: { name: "getting-started" } }),
        ).rejects.toMatchObject({ code: ProtocolErrorCode.MethodNotFound });
      } finally {
        await close();
      }
    },
  );
});

/** Check both metadata and rendered messages. The snapshot covers only the former. */
const RETIRED_PROMPT_PHRASES = [
  "approv",
  "standing delegation",
  "standing permission",
  "ask first",
  "ask me before",
] as const;

describe("prompt guidance", () => {
  it("prompt metadata and messages respect the permissions of the connection", async () => {
    const { client, close } = await connectedClient();
    try {
      const prompts = await listAllPrompts(client);
      expect(prompts.length).toBeGreaterThan(0);
      const offenders: string[] = [];
      for (const prompt of prompts) {
        const rendered = await client.getPrompt({ name: prompt.name, arguments: {} });
        const texts = [
          prompt.description ?? "",
          ...rendered.messages.map((message) =>
            message.content.type === "text" ? message.content.text : "",
          ),
        ];
        for (const phrase of RETIRED_PROMPT_PHRASES) {
          if (texts.some((text) => text.toLowerCase().includes(phrase))) {
            offenders.push(`${prompt.name}: ${phrase}`);
          }
        }
      }
      expect(offenders).toEqual([]);
    } finally {
      await close();
    }
  });
});
