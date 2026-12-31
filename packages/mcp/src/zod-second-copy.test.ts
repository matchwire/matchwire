import { createRequire } from "node:module";
import type { Database } from "@matchwire/db";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  type AnyToolDefinition,
  defineTool,
  NO_SUBJECT,
  registerProductTool,
  registerToolForCheck,
  type ToolContext,
} from "./tool";
import { renderToolSurface } from "./tool-surface";

/**
 * What a SECOND copy of zod does at the seam. An EE module in its own
 * repository writes its tool definitions with zod schemas and hands them to
 * `defineTool`; when that workspace resolves a zod of its own, the schemas the
 * server receives were built by a different module instance than the one this
 * package imports. `package.json` declares zod as a peer so a workspace can
 * install ONE copy; this file measures what happens when it does not, at the
 * three places a schema crosses: registration on the SDK, the rendered
 * `tools/list` surface, and one call with its input and output validation.
 *
 * The second copy is the package's own CommonJS build, evaluated by Node's
 * loader beside the ESM build this file imports — the dual-package hazard,
 * which is the same shape as two installed copies: separate module instances,
 * separate classes.
 */

const require = createRequire(import.meta.url);
const { z: z2 } = require("zod") as { z: typeof z };

const ctx: ToolContext = {
  db: {} as Database,
  viewer: {
    organizationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    viewerToken: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  },
  credential: { scopes: ["*"], personId: null, realm: "employer" },
};

/** The same tool, written with whichever zod the caller holds. */
function toolWith(zod: typeof z): AnyToolDefinition {
  return defineTool({
    kind: "read",
    scope: "search",
    realm: "employer",
    subject: NO_SUBJECT,
    name: "second_copy_read",
    title: "Second copy read",
    description: "A read tool whose schemas come from a second copy of zod.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { note: zod.string().min(1) },
    outputSchema: { ok: zod.boolean(), length: zod.number().int() },
    handler: async ({ note }) => ({ ok: true, length: note.length }),
  });
}

async function connected(tool: AnyToolDefinition) {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  registerProductTool(server, tool, ctx);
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

describe("a second copy of zod", () => {
  it("is a second module instance with its own classes", () => {
    // Not vacuous: were the two the same instance, the three measurements below would measure nothing.
    expect(z2).not.toBe(z);
    expect(z2.ZodType).not.toBe(z.ZodType);
    expect(z2.ZodString).not.toBe(z.ZodString);
    expect(z2.string().constructor).not.toBe(z.string().constructor);
  });

  it("(a) a tool whose shapes are the second copy's registers on the SDK", () => {
    const scratch = new McpServer({ name: "scratch", version: "0.0.0" });
    expect(() => registerToolForCheck(scratch, toolWith(z2))).not.toThrow();
  });

  it("(b) its tools/list surface renders to the same bytes as the first copy's", async () => {
    const first = await connected(toolWith(z));
    const other = await connected(toolWith(z2));
    try {
      const [listedFirst] = (await first.client.listTools()).tools;
      const [listedOther] = (await other.client.listTools()).tools;
      expect(listedFirst?.name).toBe("second_copy_read");
      expect(listedOther).toBeDefined();
      const surface = renderToolSurface(listedOther as never);
      expect(surface).toBe(renderToolSurface(listedFirst as never));
      // The rendered schema is the real one, not an empty object a failed conversion left behind.
      expect(surface).toContain('"minLength": 1');
      expect(surface).toContain('"type": "integer"');
    } finally {
      await first.close();
      await other.close();
    }
  });

  it("(c) one call validates the input, runs the handler and validates the output through `z.object(tool.outputSchema).parse`", async () => {
    const other = await connected(toolWith(z2));
    try {
      const answer = await other.client.callTool({
        name: "second_copy_read",
        arguments: { note: "abc" },
      });
      expect(answer.isError).toBeFalsy();
      expect(answer.structuredContent).toEqual({ ok: true, length: 3 });
      // The second copy's `min(1)` is enforced by the SDK's input validation before the handler.
      const refused = await other.client.callTool({
        name: "second_copy_read",
        arguments: { note: "" },
      });
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused.content)).toMatch(/Input validation error/);
    } finally {
      await other.close();
    }
  });
});
