import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Database, getOrgMembership } from "@matchwire/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { seatRefusal, type ToolContext } from "./tool";

/**
 * The seat check's own arms (ADR-0105), with the roster read faked: who is
 * asked about, who is never asked about, and that nothing it cannot decide
 * becomes a pass. What a real roster answers for each seat, on every tool, is
 * `seat-walk.integration.test.ts`'s.
 */
vi.mock("@matchwire/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/db")>()),
  getOrgMembership: vi.fn(),
}));
const membership = vi.mocked(getOrgMembership);

const ORGANIZATION = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PERSON = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const db = {} as Database;

type Caller = Pick<ToolContext, "db" | "viewer" | "credential">;
const caller = (credential: Partial<Caller["credential"]> = {}, viewer?: Caller["viewer"]) => ({
  db,
  viewer: viewer ?? { organizationId: ORGANIZATION, viewerToken: crypto.randomUUID() },
  credential: { scopes: ["*"], personId: PERSON, realm: "employer" as const, ...credential },
});

beforeEach(() => {
  membership.mockReset();
});

describe("who the seat check reads", () => {
  it("a bound employer credential: its own person, in its own organization, once", async () => {
    membership.mockResolvedValue({ role: "member", onboardedAt: null });
    expect(await seatRefusal(caller(), false, "posting:read")).toBeNull();
    expect(membership.mock.calls).toEqual([
      [db, expect.objectContaining({ organizationId: ORGANIZATION }), { personId: PERSON }],
    ]);
  });

  it.each([
    ["a candidate-realm credential", { realm: "candidate" as const }],
    ["an unbound employer key", { personId: null }],
  ])("%s is not read and proceeds", async (_, credential) => {
    expect(await seatRefusal(caller(credential), false, "posting:read")).toBeNull();
    expect(membership).not.toHaveBeenCalled();
  });
});

describe("nothing the check cannot decide is a pass", () => {
  it("a role value the check was not taught is refused like the evaluator seat, open entrance or not", async () => {
    membership.mockResolvedValue({ role: "observer" as never, onboardedAt: null });
    for (const admitsEvaluator of [false, true]) {
      expect(await seatRefusal(caller(), admitsEvaluator, "posting:read")).toEqual({
        code: "forbidden",
        reason: "seat_restricted",
        details: { requiredScope: "posting:read" },
      });
    }
  });

  it("a roster read that fails is internal, with nothing of the failure in it", async () => {
    membership.mockRejectedValue(new Error("connection terminated: 10.0.0.7"));
    expect(await seatRefusal(caller(), true, "posting:read")).toEqual({ code: "internal" });
  });

  it("a bound employer credential with no organization is internal, and the roster is not read", async () => {
    const organizationLess = caller({}, { viewerToken: crypto.randomUUID() });
    expect(await seatRefusal(organizationLess, true, "posting:read")).toEqual({
      code: "internal",
    });
    expect(membership).not.toHaveBeenCalled();
  });
});

describe("one way onto the server", () => {
  /**
   * The names through which the SDK serves a tool call — its two registration
   * methods, the raw request-handler seats, the middleware around them and the
   * tables behind them — as bare words, so a bracket access, a bound copy or
   * explicit generics is the same hit. `use` is a common word, so it counts
   * only as a direct call with a tool method as its first argument, on one
   * line or over several: a bracket access, a bound copy, a comment before the
   * method or a method held in a constant is not seen. What a word list cannot
   * see either is a name that never appears: a destructured `tool`, or a name
   * assembled from pieces at run time.
   */
  const SDK_TOOL_SEAT =
    /\b(registerTool|setRequestHandler|removeRequestHandler|fallbackRequestHandler|_requestHandlers|_registeredTools)\b|\.tool\b|["'`]tool["'`]|\buse\(\s*["'`]tools\//;
  const sources = readdirSync(import.meta.dirname, { recursive: true, encoding: "utf8" }).filter(
    (file) =>
      /\.[cm]?[jt]sx?$/.test(file) &&
      !/\.test\.[cm]?[jt]sx?$/.test(file) &&
      !file.startsWith("testing/"),
  );

  it("only the wrapper hands a tool to the SDK, so a tool cannot be served without the checks", () => {
    const seats = sources.flatMap((file) =>
      readFileSync(join(import.meta.dirname, file), "utf8")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        // Read the method without consuming the next line. It may itself register a tool.
        .map((line, i, lines) =>
          /\b(?:use|setRequestHandler)\($/.test(line) ? line + (lines[i + 1] ?? "") : line,
        )
        .filter((line) => !line.startsWith("*") && !line.startsWith("//"))
        .filter((line) => SDK_TOOL_SEAT.test(line))
        .map((line) => `${file}: ${line}`),
    );
    expect(seats.sort()).toEqual([
      // These two event methods check scope and seat on each request. Neither serves tools.
      'notification-events.ts: ctx.setRequestHandler("events/list",',
      'notification-events.ts: ctx.setRequestHandler("events/poll", { params: pollParams }, async (params, request) => {',
      // The list of tools, never a call of one: it tells the host of a connection.
      'server.ts: server.server.use("tools/list", (request, ctx, next) =>',
      // A scratch server nobody connects, with a handler that is never called.
      "tool.ts: scratch.registerTool(tool.name, sdkToolConfig(tool), async () => ({ content: [] }));",
      "tool.ts: server.registerTool(",
      // The list of tools, never a call of one: the memo around its handler.
      'tools-list-memo.ts: server.server.use("tools/list", (request, ctx, next) => {',
    ]);
    expect(sources).toContain("server.ts");
  });
});
