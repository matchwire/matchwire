import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The barrel's module graph is loaded here, in the collect phase, so the test
// body below does not pay its first load (ADR-0178).
await import("./index");

describe("the names a tool defined outside this repository is written against", () => {
  it("the barrel publishes each of them as a value", async () => {
    const barrel: Record<string, unknown> = await import("./index");
    const tool = await import("./tool");
    const surface = await import("./tool-surface");
    const server = await import("./server");
    // Containment only: the exact set of public names is pinned where the
    // package's peer contract is.
    expect(barrel.defineTool).toBe(tool.defineTool);
    expect(barrel.NO_SUBJECT).toBe(tool.NO_SUBJECT);
    expect(barrel.ToolRefusedError).toBe(tool.ToolRefusedError);
    expect(barrel.renderToolSurface).toBe(surface.renderToolSurface);
    expect(barrel.createMcpServer).toBe(server.createMcpServer);
  });
});

describe("the handshake version is readable from the barrel", () => {
  it("is the same value version.ts holds", async () => {
    const barrel = await import("./index");
    const version = await import("./version");
    // Not a tool-definer's name: the publish smoke compares this with the
    // installed manifest's version without opening a session.
    expect(barrel.MCP_SERVER_VERSION).toBe(version.MCP_SERVER_VERSION);
    expect(typeof barrel.MCP_SERVER_VERSION).toBe("string");
  });
});

describe("zod is one copy across the seam", () => {
  it("the manifest declares zod as a peer dependency and keeps it as a dependency, at the same range", () => {
    const manifest = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { dependencies: Record<string, string>; peerDependencies: Record<string, string> };
    // The peer declaration lets an edition share the same Zod instance.
    expect(manifest.peerDependencies.zod).toBeDefined();
    expect(manifest.dependencies.zod).toBeDefined();
    expect(manifest.peerDependencies.zod).toBe(manifest.dependencies.zod);
  });
});
