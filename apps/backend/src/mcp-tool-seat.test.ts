import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

/**
 * The host builds the product MCP server with `createMcpServer` and holds the
 * instance, so it is the other place a tool could be served from without the
 * registration wrapper's checks (ADR-0105). Nothing the host ships names an
 * SDK seat a tool call is served through; the quality instruments under
 * `testing/` run their own relay servers and are not the product's.
 */
const SDK_TOOL_SEAT =
  /\b(registerTool|setRequestHandler|removeRequestHandler|fallbackRequestHandler|_requestHandlers|_registeredTools)\b|\.tool\b|["'`]tool["'`]|\buse\(\s*["'`]tools\//;

it("the host serves no tool of its own: every tool call goes through the server the MCP package composed", () => {
  const sources = readdirSync(import.meta.dirname, { recursive: true, encoding: "utf8" }).filter(
    (file) =>
      /\.[cm]?[jt]sx?$/.test(file) &&
      !/\.test\.[cm]?[jt]sx?$/.test(file) &&
      !file.startsWith("testing/"),
  );
  expect(sources).toContain("app.ts");
  const seats = sources.flatMap((file) =>
    readFileSync(join(import.meta.dirname, file), "utf8")
      // A long call puts its method on the next line.
      .replaceAll(/\buse\(\s+/g, "use(")
      .split("\n")
      .filter((line) => SDK_TOOL_SEAT.test(line))
      .map((line) => `${file}: ${line.trim()}`),
  );
  expect(seats).toEqual([]);
});
