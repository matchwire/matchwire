import { describe, expect, it } from "vitest";
import { z } from "zod";
import { productTools } from "./tools";

/**
 * The registry-wide vocabulary sweep. Everything an MCP client
 * receives from `tools/list` — name, title, description, and the JSON Schema
 * serialization of the declared input/output shapes (which carries every
 * `.describe()` string from `@matchwire/schema`) — must be free of internal
 * internal ticket numbers. The error-text side of the same rule is pinned by
 * exact-match refusal-message tests.
 */
const TICKET_TOKEN = /MW-\d+/;

describe("registry vocabulary excludes internal ticket numbers", () => {
  it.each(productTools.map((tool) => [tool.name, tool] as const))(
    "%s: name, title, description, and both schema serializations carry no internal ticket token",
    (_name, tool) => {
      expect(tool.name).not.toMatch(TICKET_TOKEN);
      expect(tool.title).not.toMatch(TICKET_TOKEN);
      expect(tool.description).not.toMatch(TICKET_TOKEN);
      const inputJson = JSON.stringify(
        z.toJSONSchema(z.object(tool.inputSchema), { unrepresentable: "any" }),
      );
      const outputJson = JSON.stringify(
        z.toJSONSchema(z.object(tool.outputSchema), { unrepresentable: "any" }),
      );
      expect(inputJson).not.toMatch(TICKET_TOKEN);
      expect(outputJson).not.toMatch(TICKET_TOKEN);
    },
  );
});
