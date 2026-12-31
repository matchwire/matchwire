import type { IncomingMessage, Server, ServerResponse } from "node:http";
import {
  bearerKeyExtensionSlot,
  type EditionRegistry,
  editionMetadataSlot,
  loadEdition,
} from "@matchwire/edition";
import {
  loadInlineEdition,
  oneBearerKeyExtension,
  resetEditionState,
} from "@matchwire/edition/testing";
import { toolErrorEnvelopeOf } from "@matchwire/mcp";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app";
import { listenForTests } from "./testing/listen-for-tests";

/**
 * Which methods the MCP entrances take, on the real app over a real
 * `node:http` listener on 127.0.0.1: POST and nothing else. A GET
 * opens no stream — it is answered and over — and an MCP SDK client connects,
 * lists and calls as it always has, leaving the server no response to hold.
 * The server is listened through `listenForTests`, because the SDK client
 * reuses its connections across work of its own (ADR-0178).
 *
 * The credentials are the edition's Bearer key slot, answered by a fake, so
 * nothing here reaches a database; a key that does not pass is app.test.ts's,
 * where the whole resolution is a fake.
 */

vi.mock("@matchwire/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/db")>()),
  getDb: vi.fn(() => ({}) as never),
}));

const KEY = "unit-key";
const PERSON = "11111111-1111-4111-8111-111111111111";
const ENTRANCES = ["/mcp", "/mcp/org"] as const;
const REFUSAL = {
  error: { code: "refused", reason: "method_not_allowed", details: { allow: "POST" } },
  message: "This address takes only POST requests. Send MCP messages with POST.",
};

const INITIALIZE = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-entrance-methods-test", version: "0" },
  },
});

interface Served {
  base: string;
  /** The responses the server has begun and not yet finished or lost, as `METHOD path`. */
  open(): string[];
}

const servers: Server[] = [];

async function serve(): Promise<Served> {
  const { server, base } = await listenForTests(createApp());
  servers.push(server);
  const open = new Set<{ line: string }>();
  // Ahead of the app's own listener: every request is counted from its
  // arrival to the close of its response, whichever way that comes.
  server.prependListener("request", (req: IncomingMessage, res: ServerResponse) => {
    const entry = { line: `${req.method} ${req.url}` };
    open.add(entry);
    res.once("close", () => open.delete(entry));
  });
  return {
    base,
    open: () => [...open].map((entry) => entry.line),
  };
}

const bearer = (key: string) => ({ Authorization: `Bearer ${key}` });

beforeEach(async () => {
  const keys = oneBearerKeyExtension(({ secret }) =>
    secret === KEY
      ? {
          organizationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          subjectToken: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
          scopes: ["search:read"],
          personId: PERSON,
          credentialId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        }
      : null,
  );
  await loadInlineEdition((registry: EditionRegistry) => {
    registry.register(editionMetadataSlot, {
      name: "@matchwire/mcp-entrance-methods-test",
      version: "0.0.1",
    });
    registry.register(bearerKeyExtensionSlot, keys);
  });
});

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  }
  // Restore the lane's community pin for any later test in this file.
  resetEditionState();
  await loadEdition({ env: {} });
});

describe.each(ENTRANCES)("the MCP entrance %s", (path) => {
  it("refuses a GET for the stream with 405, naming the method it takes, and the response ends", async () => {
    const server = await serve();
    const response = await fetch(`${server.base}${path}`, {
      headers: { Accept: "text/event-stream", ...bearer(KEY) },
    });
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST");
    // Read to its end: a stream left open would never resolve this.
    expect(await response.json()).toEqual(REFUSAL);
    expect(server.open()).toEqual([]);
  });

  it("refuses a GET that asks for no stream the same way, before reading what it accepts", async () => {
    const server = await serve();
    const response = await fetch(`${server.base}${path}`, { headers: bearer(KEY) });
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST");
    expect(await response.json()).toEqual(REFUSAL);
  });

  it.each(["DELETE", "PUT", "PATCH", "HEAD", "OPTIONS"])(
    "refuses %s with 405 and the same method",
    async (method) => {
      const server = await serve();
      const response = await fetch(`${server.base}${path}`, { method, headers: bearer(KEY) });
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST");
      if (method !== "HEAD") expect(await response.json()).toEqual(REFUSAL);
    },
  );

  it("answers a POST as it always has", async () => {
    const server = await serve();
    const posted = await fetch(`${server.base}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...bearer(KEY),
      },
      body: INITIALIZE,
    });
    expect(posted.status).toBe(200);
    expect(await posted.text()).toContain('"protocolVersion":"2025-06-18"');
  });

  it("lets an MCP SDK client connect, list and call, and holds no response open afterwards", async () => {
    const server = await serve();
    const answers: string[] = [];
    const transport = new StreamableHTTPClientTransport(new URL(`${server.base}${path}`), {
      requestInit: { headers: bearer(KEY) },
      fetch: async (url, init) => {
        const response = await fetch(url, init);
        answers.push(`${init?.method ?? "GET"} ${response.status}`);
        return response;
      },
    });
    const errors: string[] = [];
    transport.onerror = (error) => errors.push(error.message);
    const client = new Client({ name: "mcp-entrance-methods-test", version: "0" });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toContain("match");
      // In the key's scope, bound to PERSON, naming someone else: the
      // registry's own refusal, which needs no database to reach.
      const called = await client.callTool({
        name: "match",
        arguments: { personId: "22222222-2222-4222-8222-222222222222" },
      });
      expect(toolErrorEnvelopeOf(called)).toMatchObject({
        error: { code: "forbidden", reason: "persona_mismatch" },
      });

      // The client asks for the stream by itself once connected, and takes
      // the refusal as "this server offers none". Long enough for a stream,
      // had one opened, to be seen still open.
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(answers).toContain("GET 405");
      expect(answers).not.toContain("GET 200");
      expect(server.open()).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await client.close();
    }
  });
});
