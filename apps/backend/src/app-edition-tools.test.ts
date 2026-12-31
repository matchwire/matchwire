import {
  type EditionRegistry,
  editionMetadataSlot,
  loadEdition,
  mcpToolBundleSlot,
} from "@matchwire/edition";
import { loadInlineEdition, oneMcpTool, resetEditionState } from "@matchwire/edition/testing";
import { createMcpServer } from "@matchwire/mcp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app";

/**
 * The HTTP host checks an EE module's MCP tool bundle while it is assembled:
 * the per-request `createMcpServer` sits inside a `catch` that answers 500, so
 * a bundle refused only there would take every MCP request down while the
 * process stays up. `createApp()` throwing stops the process before `listen`.
 */

// Spread the real module — `app.ts` composes the Resend webhook receiver's
// pure verifier/classifier from `@matchwire/db` — and fake only `getDb`.
vi.mock("@matchwire/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/db")>()),
  getDb: vi.fn(() => ({}) as never),
}));

const METADATA = { name: "@matchwire/app-edition-tools-test", version: "0.0.1" };
const CALLER = {
  viewer: {
    organizationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    viewerToken: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  },
  scopes: ["*"],
  personId: null,
  realm: "employer",
} as const;

async function bootWithBundle(bundle: readonly unknown[]): Promise<void> {
  await loadInlineEdition((registry: EditionRegistry) => {
    registry.register(editionMetadataSlot, METADATA);
    registry.register(mcpToolBundleSlot, bundle);
  });
}

/** What `createApp()` threw, or `undefined` when it returned an app. */
function createAppError(): unknown {
  try {
    createApp();
    return undefined;
  } catch (error) {
    return error;
  }
}

/** What the per-request composition throws for the same booted bundle. */
function createMcpServerError(): unknown {
  try {
    createMcpServer({ ...CALLER, scopes: [...CALLER.scopes] });
    return undefined;
  } catch (error) {
    return error;
  }
}

afterEach(async () => {
  // Restore the lane's community pin for any later test in this file.
  resetEditionState();
  await loadEdition({ env: {} });
});

describe("createApp() refuses to assemble over a tool bundle the MCP server would refuse", () => {
  it.each([
    ["an entry that is not a tool", () => [oneMcpTool(), null], /malformed entry \(item 1\)/],
    [
      "the same name twice",
      () => [oneMcpTool(), oneMcpTool()],
      /registers "test-ee-tool" twice \(item 1\)/,
    ],
    [
      "a tool with an incomplete declaration",
      () => [{ ...oneMcpTool(), handler: undefined }],
      /incomplete declaration \(item 0, "test-ee-tool"\): `handler`/,
    ],
    [
      "a tool whose scope the process does not have",
      () => [{ ...oneMcpTool(), scope: "test_missing" }],
      /requires a scope this process does not have \(item 0, "test-ee-tool"\): "test_missing:read" on the employer face/,
    ],
    [
      "a tool whose schema the SDK does not register",
      () => [{ ...oneMcpTool(), outputSchema: { field: "not a zod value" } }],
      /a tool the MCP SDK does not register \(item 0, "test-ee-tool"\)/,
    ],
  ])("%s: it throws what createMcpServer throws", async (_label, bundle, sentence) => {
    await bootWithBundle(bundle());
    const error = createAppError();
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/MCP tool slot "mcp-tools"/);
    expect((error as Error).message).toMatch(sentence);
    expect((error as Error).message).toBe((createMcpServerError() as Error).message);
  });

  it("a well-formed bundle assembles", async () => {
    await bootWithBundle([oneMcpTool()]);
    expect(createAppError()).toBeUndefined();
    expect(createMcpServerError()).toBeUndefined();
  });

  it("the empty bundle assembles", async () => {
    await bootWithBundle([]);
    expect(createAppError()).toBeUndefined();
  });

  it("community assembles", () => {
    expect(createAppError()).toBeUndefined();
  });

  it("before the edition is decided it is the seam's own hard error, as on every MCP request", () => {
    resetEditionState();
    expect((createAppError() as Error).message).toMatch(/loadEdition\(\)/);
  });
});
