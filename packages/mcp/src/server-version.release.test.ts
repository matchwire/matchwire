import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ViewerContext } from "@matchwire/schema";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import type { ResolvedViewer } from "./auth";
import { createMcpServer } from "./server";

// The same DB-free module mocks as tool-surface.test.ts: the tool registry
// references these at module-evaluation time, and a server must be
// constructible in this lane without any configured database.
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
  // Referenced at module-evaluation time by the tool registry.
  SAVED_SEARCH_LIMIT: 50,
  // Referenced at module-evaluation time by the report tools' jobIds input.
  JOB_POSTING_KEYED_FETCH_MAX_IDS: 500,
}));

const viewer: ViewerContext = {
  organizationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  viewerToken: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
};
const resolved: ResolvedViewer = { viewer, scopes: ["*"], personId: null, realm: "employer" };

describe("server version", () => {
  it("reports the release-please root version in the initialize handshake", async () => {
    const rootVersion = (
      JSON.parse(
        readFileSync(fileURLToPath(new URL("../../../package.json", import.meta.url)), "utf8"),
      ) as { version: string }
    ).version;
    const server = createMcpServer(resolved);
    const client = new Client({ name: "test-client", version: "0.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const serverInfo = client.getServerVersion();
      expect(serverInfo?.name).toBe("matchwire");
      expect(serverInfo?.version).toBe(rootVersion);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
