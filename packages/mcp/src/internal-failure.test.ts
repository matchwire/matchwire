import { inspect } from "node:util";
import { type Database, errorLogLines, getOrgMembership, InvalidCursorError } from "@matchwire/db";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z, ZodError } from "zod";
import {
  type AnyToolDefinition,
  defineTool,
  NO_SUBJECT,
  registerProductTool,
  subjectMembershipRefusal,
  type ToolContext,
  ToolRefusedError,
} from "./tool";

/**
 * A tool call answered `internal` leaves one record — one stderr line, one
 * report to the tracker the process handed in — and the answer is the one the
 * caller got before any record existed. Every other answer leaves nothing.
 * The roster is the one database read on the way, so it is faked here.
 */
vi.mock("@matchwire/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/db")>()),
  getOrgMembership: vi.fn(),
}));
const membership = vi.mocked(getOrgMembership);

const ORGANIZATION = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PERSON = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OTHER_PERSON = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
/** A value shaped like something a caller sent, nowhere in any expectation but its own absence. */
const MARK = "probe-argument-mark-7be19c";

type Credential = ToolContext["credential"];
const UNBOUND: Credential = { scopes: ["*"], personId: null, realm: "employer" };
const BOUND: Credential = { scopes: ["*"], personId: PERSON, realm: "employer" };

const base = {
  kind: "read",
  scope: "search",
  realm: "employer",
  subject: NO_SUBJECT,
  name: "probe",
  title: "Probe",
  description: "Exists only to fail at one stage of the wrapper.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: { note: z.string().optional(), personId: z.string().optional() },
  outputSchema: { ok: z.boolean() },
  handler: async () => ({ ok: true }),
} as const;

const tool = (over: Record<string, unknown>) =>
  defineTool({ ...base, ...over } as unknown as typeof base) as AnyToolDefinition;

const stderr = vi.fn();
const quieter = { log: vi.fn(), info: vi.fn(), warn: vi.fn() };
const captureException = vi.fn();

beforeEach(() => {
  membership.mockReset();
  membership.mockResolvedValue({ role: "member", onboardedAt: null });
  stderr.mockReset();
  captureException.mockReset();
  vi.spyOn(console, "error").mockImplementation(stderr);
  for (const [level, spy] of Object.entries(quieter)) {
    spy.mockReset();
    vi.spyOn(console, level as "log").mockImplementation(spy);
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** One server, one tool, one call; what the caller got back. */
async function call(
  definition: AnyToolDefinition,
  credential: Credential = UNBOUND,
  args: Record<string, unknown> = {},
  capture: ToolContext["captureException"] | null = captureException,
) {
  const ctx: ToolContext = {
    db: {} as Database,
    viewer: { organizationId: ORGANIZATION, viewerToken: crypto.randomUUID() },
    credential,
    ...(capture === null ? {} : { captureException: capture }),
  };
  const server = new McpServer({ name: "test", version: "0.0.0" });
  registerProductTool(server, definition, ctx);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    return await client.callTool({ name: definition.name, arguments: args });
  } finally {
    await client.close();
    await server.close();
  }
}

/** The answer `internal` has always been, byte for byte. */
const INTERNAL_ANSWER = {
  content: [
    { type: "text", text: "probe failed" },
    { type: "text", text: '{"error":{"code":"internal"}}' },
  ],
  isError: true,
};

const thrown = new Error("the thing that actually went wrong");
const refusedInternal = new ToolRefusedError("a state that should not occur", {
  code: "internal",
});

interface RecordedRow {
  stage: string;
  definition: AnyToolDefinition;
  credential?: Credential;
  args?: Record<string, unknown>;
  arrange?: () => void;
  /** The error the record carries, when the test holds it by identity. */
  error?: unknown;
}

const memberSubject = { binding: "ifBoundElseMember", field: "personId" };

const RECORDED: Record<string, RecordedRow> = {
  "refineInput throws something that is not a ZodError": {
    stage: "input",
    definition: tool({
      refineInput: () => {
        throw thrown;
      },
    }),
    error: thrown,
  },
  "the tool carries no subject declaration": {
    stage: "subject",
    definition: tool({ subject: undefined }),
  },
  "the seat of a bound staff member cannot be read": {
    stage: "seat",
    definition: tool({}),
    credential: BOUND,
    arrange: () => membership.mockRejectedValue(thrown),
    error: thrown,
  },
  "the roster cannot be read for the person an unbound key names": {
    stage: "membership",
    definition: tool({ subject: memberSubject }),
    args: { personId: OTHER_PERSON },
    arrange: () => membership.mockRejectedValue(thrown),
    error: thrown,
  },
  "a handler asks the roster itself and throws its answer on": {
    stage: "membership",
    definition: tool({
      handler: async (_input: unknown, ctx: ToolContext) => {
        const refusal = await subjectMembershipRefusal(ctx, OTHER_PERSON, "search:read");
        if (refusal !== null) throw new ToolRefusedError("not a member", refusal);
        return { ok: true };
      },
    }),
    arrange: () => membership.mockRejectedValue(thrown),
    error: thrown,
  },
  "the handler throws": {
    stage: "handler",
    definition: tool({
      handler: async () => {
        throw thrown;
      },
    }),
    args: { note: MARK },
    error: thrown,
  },
  "the published-job resolver throws": {
    stage: "handler",
    definition: tool({
      kind: "write",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      publishedJob: () => {
        throw thrown;
      },
    }),
    error: thrown,
  },
  "the handler refuses with an internal payload": {
    stage: "handler",
    definition: tool({
      handler: async () => {
        throw refusedInternal;
      },
    }),
    error: refusedInternal,
  },
  "the result does not pass the output schema": {
    stage: "output",
    definition: tool({ handler: async () => ({ ok: "not a boolean" }) }),
  },
};

describe("an answer of internal is recorded once, and is the answer it always was", () => {
  it.each(Object.entries(RECORDED))("%s", async (_label, row) => {
    row.arrange?.();
    const result = await call(row.definition, row.credential, row.args);

    expect(result).toEqual(INTERNAL_ANSWER);

    expect(captureException).toHaveBeenCalledOnce();
    const [reported, context] = captureException.mock.calls[0] ?? [];
    if (row.error !== undefined) expect(reported).toBe(row.error);
    expect(context).toEqual({ tags: { mcp_stage: row.stage, mcp_tool: "probe" } });

    expect(stderr).toHaveBeenCalledOnce();
    expect(stderr.mock.calls[0]).toEqual([
      [`mcp internal failure: ${row.stage} tool=probe`, ...errorLogLines(reported)].join("\n"),
    ]);
    for (const spy of Object.values(quieter)) expect(spy).not.toHaveBeenCalled();
  });

  it("the stages recorded are the six a tool call can fail at", () => {
    expect([...new Set(Object.values(RECORDED).map((row) => row.stage))].sort()).toEqual([
      "handler",
      "input",
      "membership",
      "output",
      "seat",
      "subject",
    ]);
  });

  it("without a tracker handed in — the stdio process — the stderr line is still written", async () => {
    const result = await call(
      RECORDED["the handler throws"]?.definition as never,
      UNBOUND,
      {},
      null,
    );
    expect(result).toEqual(INTERNAL_ANSWER);
    expect(stderr).toHaveBeenCalledOnce();
    expect(stderr.mock.calls[0]?.[0]).toMatch(/^mcp internal failure: handler tool=probe\nError: /);
    expect(captureException).not.toHaveBeenCalled();
  });
});

describe("what a record never carries", () => {
  it("a tool argument", async () => {
    await call(RECORDED["the handler throws"]?.definition as never, UNBOUND, { note: MARK });
    expect(stderr).toHaveBeenCalledOnce();
    expect(inspect([stderr.mock.calls, captureException.mock.calls], { depth: 8 })).not.toContain(
      MARK,
    );
  });

  // Zod quotes what it was given: an unknown key by name, a record's key in
  // the path. The record names the declared field and the kind of failure.
  it.each([
    ["of the wrong type", { ok: z.boolean() }, { ok: MARK }, "invalid_type at ok"],
    [
      "under a key the schema does not know",
      { ok: z.strictObject({}) },
      { ok: { [MARK]: true } },
      "unrecognized_keys at ok",
    ],
    [
      "under a record's key, in a list",
      { ok: z.array(z.record(z.string(), z.boolean())) },
      { ok: [{}, { [MARK]: "no" }] },
      "invalid_type at ok[1].*",
    ],
  ])("an output value %s", async (_label, outputSchema, output, named) => {
    const result = await call(tool({ outputSchema, handler: async () => output }));
    expect(result).toEqual(INTERNAL_ANSWER);
    expect(stderr).toHaveBeenCalledOnce();
    const [record] = stderr.mock.calls[0] ?? [];
    expect((record as string).split("\n").slice(0, 2)).toEqual([
      "mcp internal failure: output tool=probe",
      `Error: the result does not pass the output schema: ${named}`,
    ]);
    expect(inspect([stderr.mock.calls, captureException.mock.calls], { depth: 8 })).not.toContain(
      MARK,
    );
  });

  it("a key of a result that passes its schema and cannot be written as JSON", async () => {
    const circular: Record<string, unknown> = {};
    circular[MARK] = circular;
    const definition = tool({
      outputSchema: { ok: z.unknown() },
      handler: async () => ({ ok: circular }),
    });
    expect(await call(definition)).toEqual(INTERNAL_ANSWER);
    expect(stderr).toHaveBeenCalledOnce();
    expect(captureException).toHaveBeenCalledOnce();
    expect(stderr.mock.calls[0]?.[0]).toMatch(
      /^mcp internal failure: output tool=probe\nError: the result cannot be written as JSON\n/,
    );
    expect(inspect([stderr.mock.calls, captureException.mock.calls], { depth: 8 })).not.toContain(
      MARK,
    );
  });

  it("a refinement that throws while the output is parsed is recorded as the error it threw", async () => {
    const outputSchema = {
      ok: z.string().superRefine(() => {
        throw thrown;
      }),
    };
    await call(tool({ outputSchema, handler: async () => ({ ok: "x" }) }));
    expect(captureException.mock.calls[0]?.[0]).toBe(thrown);
  });
});

describe("every other answer is recorded nowhere", () => {
  const UNRECORDED: Record<string, Omit<RecordedRow, "stage"> & { answer: unknown }> = {
    "a caller's ZodError from refineInput": {
      definition: tool({
        refineInput: () => {
          throw new ZodError([]);
        },
      }),
      answer: expect.objectContaining({ isError: true }),
    },
    "an invalid cursor": {
      definition: tool({
        handler: async () => {
          throw new InvalidCursorError();
        },
      }),
      answer: { code: "refused", reason: "invalid_cursor" },
    },
    "a refusal the handler wrote": {
      definition: tool({
        handler: async () => {
          throw new ToolRefusedError("no", { code: "refused" });
        },
      }),
      answer: { code: "refused" },
    },
    "a credential short of the scope": {
      definition: tool({}),
      credential: { scopes: ["jobs:read"], personId: null, realm: "employer" },
      answer: { code: "forbidden", reason: "insufficient_scope" },
    },
    "a bound credential naming somebody else": {
      definition: tool({ subject: { binding: "ifBound", field: "personId" } }),
      credential: BOUND,
      args: { personId: OTHER_PERSON },
      answer: { code: "forbidden", reason: "persona_mismatch" },
    },
    "a seat the entrance does not open to": {
      definition: tool({}),
      credential: BOUND,
      arrange: () => membership.mockResolvedValue({ role: "evaluator", onboardedAt: null }),
      answer: { code: "forbidden", reason: "seat_restricted" },
    },
    "a named person who is not on the roster": {
      definition: tool({ subject: memberSubject }),
      args: { personId: OTHER_PERSON },
      arrange: () => membership.mockResolvedValue(null),
      answer: { code: "forbidden", reason: "subject_not_member" },
    },
    success: { definition: tool({}), answer: undefined },
  };

  it.each(Object.entries(UNRECORDED))("%s", async (_label, row) => {
    row.arrange?.();
    const result = await call(row.definition, row.credential, row.args);
    if (row.answer === undefined) expect(result.structuredContent).toEqual({ ok: true });
    else if (typeof (row.answer as { code?: unknown }).code === "string") {
      const envelope = JSON.parse((result.content as Array<{ text: string }>).at(-1)?.text ?? "");
      expect(envelope.error).toMatchObject(row.answer as object);
    } else expect(result).toEqual(row.answer);
    expect(stderr).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });
});

describe("a record that fails changes nothing", () => {
  const crashing = RECORDED["the handler throws"]?.definition as AnyToolDefinition;
  const unhandled = vi.fn();

  beforeEach(() => {
    unhandled.mockReset();
    process.on("unhandledRejection", unhandled);
  });
  afterEach(() => {
    process.off("unhandledRejection", unhandled);
  });

  /** Long enough for a rejection nobody holds to be reported. */
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  it("a console that throws: the answer stands and the tracker is still told", async () => {
    stderr.mockImplementation(() => {
      throw new Error("stderr is closed");
    });
    expect(await call(crashing)).toEqual(INTERNAL_ANSWER);
    expect(captureException).toHaveBeenCalledOnce();
  });

  it.each([
    [
      "throws",
      () => {
        throw new Error("tracker down");
      },
    ],
    ["answers a promise that rejects", () => Promise.reject(new Error("tracker down"))],
  ])("a tracker that %s: the answer stands and nothing is left unhandled", async (_label, fail) => {
    expect(await call(crashing, UNBOUND, {}, fail)).toEqual(INTERNAL_ANSWER);
    await settle();
    expect(stderr).toHaveBeenCalledOnce();
    expect(unhandled).not.toHaveBeenCalled();
  });
});
