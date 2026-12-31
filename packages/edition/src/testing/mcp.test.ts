import { afterEach, describe, expect, it } from "vitest";
import { getExtensionBundle, hasExtension } from "../registry";
import { mcpToolBundleSlot } from "../slots/mcp";
import { editionMetadataSlot } from "../slots/metadata";
import { loadInlineEdition, oneMcpTool, resetEditionState } from "../testing";

const METADATA = { name: "@matchwire/testing-mcp-test", version: "0.0.1" };

afterEach(() => {
  resetEditionState();
});

describe("oneMcpTool", () => {
  it("is named test-ee-tool: a read tool on both faces, billed to profile, with no subject", () => {
    const { handler, calls, ...declared } = oneMcpTool();
    expect(declared).toEqual({
      name: "test-ee-tool",
      title: "Test EE tool",
      description: "A test-only tool that records each call and returns an empty result.",
      kind: "read",
      realm: "both",
      scope: "profile",
      subject: { binding: "none" },
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: {},
      outputSchema: {},
    });
    expect(typeof handler).toBe("function");
    expect(calls).toEqual([]);
  });

  it("is a plain object, so a spread varies one declaration", () => {
    const fake = oneMcpTool();
    expect(Object.getPrototypeOf(fake)).toBe(Object.prototype);
    const candidateOnly = { ...fake, realm: "candidate" as const };
    expect(candidateOnly.realm).toBe("candidate");
    expect(candidateOnly.name).toBe("test-ee-tool");
    expect(candidateOnly.calls).toBe(fake.calls);
  });

  it("handler returns the empty object and records { input, context } in call order", async () => {
    const fake = oneMcpTool();
    const firstInput = { n: 1 };
    const firstContext = { caller: "first" };
    const secondInput = { n: 2 };
    const secondContext = { caller: "second" };
    expect(await fake.handler(firstInput, firstContext)).toEqual({});
    expect(await fake.handler(secondInput, secondContext)).toEqual({});
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[0]?.input).toBe(firstInput);
    expect(fake.calls[0]?.context).toBe(firstContext);
    expect(fake.calls[1]?.input).toBe(secondInput);
    expect(fake.calls[1]?.context).toBe(secondContext);
  });

  it("each call returns a different object with its own call record", async () => {
    const one = oneMcpTool();
    const other = oneMcpTool();
    expect(one).not.toBe(other);
    expect(one.calls).not.toBe(other.calls);
    await one.handler({}, {});
    expect(one.calls).toHaveLength(1);
    expect(other.calls).toHaveLength(0);
  });

  it("plugged in: the MCP tool slot holds that very item", async () => {
    const fake = oneMcpTool();
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, METADATA);
      registry.register(mcpToolBundleSlot, [fake]);
    });
    expect(hasExtension(mcpToolBundleSlot)).toBe(true);
    expect(getExtensionBundle(mcpToolBundleSlot)).toHaveLength(1);
    expect(getExtensionBundle(mcpToolBundleSlot)[0]).toBe(fake);
  });
});
