import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { getSelectionTool, listSelectionsTool, withdrawFromSelectionTool } from "./selection-tools";
import { registerProductTool, type ToolContext } from "./tool";

/** `tools/list` never touches the database, so the surface enumerates without one. */
const context: ToolContext = {
  db: {} as ToolContext["db"],
  viewer: {
    organizationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    viewerToken: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  },
  credential: { scopes: ["*"], personId: null, realm: "candidate" },
};

async function connectedClient() {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  for (const tool of [withdrawFromSelectionTool, listSelectionsTool, getSelectionTool]) {
    registerProductTool(server, tool, context);
  }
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

describe("the selection surface", () => {
  it("employer edges are structurally unreachable: no tool input accepts a target state", async () => {
    const { client, close } = await connectedClient();
    try {
      const { tools } = await client.listTools();
      const inputProperties = (name: string) => {
        const tool = tools.find((candidate) => candidate.name === name);
        expect(tool, name).toBeDefined();
        return Object.keys(
          (tool!.inputSchema as { properties?: Record<string, unknown> }).properties ?? {},
        ).sort();
      };
      // The reachable edge set is fixed by the input vocabulary: ids (plus
      // list-pagination inputs on the list read — no `to`, no
      // `state`, no `kind` anywhere on the selection surface.
      expect(inputProperties("withdraw_from_selection")).toEqual([
        "agreementId",
        "candidacyId",
        "personId",
      ]);
      expect(inputProperties("list_selections")).toEqual(["cursor", "limit", "personId"]);
      expect(inputProperties("get_selection")).toEqual(["candidacyId", "personId"]);
    } finally {
      await close();
    }
  });
});
