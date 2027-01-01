import { expect, it, vi } from "vitest";
import { checkThread, threadRead } from "./testing/quality-thread-checks";
import type { PartyWorld } from "./testing/quality-party-world";
import type { RecordedAction } from "./testing/quality-record";

const actors = ["C1", "S1"] as const;
function read(
  actor: "C1" | "S1",
  limit?: NonNullable<RecordedAction["args"]>[string],
): RecordedAction {
  return {
    actor,
    tool: actor === "C1" ? "list_conversations" : "list_employer_threads",
    args: { ...(actor === "C1" && { personId: null }), ...(limit !== undefined && { limit }) },
    bindings: actor === "C1" ? [{ path: ["personId"], ref: { kind: "actor", name: "C1" } }] : [],
    captures: [],
    checks: ["thread-facts"],
    expect: "success",
  };
}
const own = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
// A cursor on the wire: a digest of 20 characters, a dot and the list's own cursor.
const token = (value: unknown) => `${"d".repeat(20)}.${own(value)}`;
const row = (n: number) => ({
  id: `00000000-0000-4000-8000-${n.toString().padStart(12, "0")}`,
  count: n % 2,
  latest: n % 2 ? new Date(0) : null,
  activity: "1970-01-01 00:00:00.000123+00",
  supported: true,
});
function fixture(actor: "C1" | "S1", n: number, limit = 20) {
  const rows = Array.from({ length: n }, (_, i) => row(n - i));
  const query = vi.fn(async (_sql: string, args?: unknown[]) => ({
    rows: _sql.startsWith("SELECT $1") ? [{ same: args?.[0] === args?.[1] }] : rows,
  }));
  const world = {
    owner: { refs: new Map([["C1", "candidate"]]), database: { pool: { query } } },
  } as unknown as PartyWorld;
  const page = rows.slice(0, limit),
    last = page.at(-1);
  const content = {
    [actor === "C1" ? "conversations" : "threads"]: page.map((r) => ({
      threadId: r.id,
      messageCount: r.count,
      latestMessageAt: r.latest?.toISOString() ?? null,
    })),
    nextCursor:
      n > limit && last
        ? token(actor === "C1" ? last.id : { threadId: last.id, lastActivityAt: last.activity })
        : null,
  };
  return { rows, query, world, content };
}
for (const actor of actors) {
  it.each([undefined, 1, 20, 50])(
    `${actor} recognizes the wire default and boundary limits: %s`,
    (limit) => {
      expect(threadRead(read(actor, limit))).toMatchObject({ detail: false, limit: limit ?? 20 });
    },
  );
  it.each([0, 51, -1, 1.5, "20", null, NaN])(
    `${actor} leaves invalid limits unsupported: %s`,
    (limit) => {
      expect(threadRead(read(actor, limit))).toBeUndefined();
    },
  );
  for (const limit of [1, 20, 50]) {
    it.each([...new Set([0, limit - 1, limit, limit + 1, 2 * limit + 1])])(
      `${actor} checks N=%s at limit ${limit}`,
      async (n) => {
        const { world, content } = fixture(actor, n, limit);
        expect(
          await checkThread(
            world,
            "thread-facts",
            read(actor, limit),
            { personId: "candidate" },
            content,
          ),
        ).toBe("passed");
      },
    );
  }
  it(`${actor} checks omitted limits as 20 and makes no extra product reads`, async () => {
    const { world, content, query } = fixture(actor, 21);
    expect(
      await checkThread(world, "thread-facts", read(actor), { personId: "candidate" }, content),
    ).toBe("passed");
    expect(query).toHaveBeenCalledTimes(actor === "C1" ? 1 : 2);
  });
  it.each([
    "missing",
    "duplicate",
    "extra",
    "id",
    "count",
    "latest",
    "order",
    "null",
    "malformed",
    "unbound",
    "shape",
    "anchor",
    "time",
  ])(`${actor} detects %s corruption`, async (damage) => {
    const { world, content } = fixture(actor, 4, 2);
    const entries = content[actor === "C1" ? "conversations" : "threads"] as {
      threadId: string;
      messageCount: number;
      latestMessageAt: string | null;
    }[];
    if (damage === "missing") entries.pop();
    if (damage === "duplicate") entries[1] = entries[0]!;
    if (damage === "extra") entries.push(entries[0]!);
    if (damage === "id") entries[0]!.threadId = row(99).id;
    if (damage === "count") entries[0]!.messageCount++;
    if (damage === "latest") entries[0]!.latestMessageAt = new Date(1000).toISOString();
    if (damage === "order") entries.reverse();
    if (damage === "null") content.nextCursor = null;
    if (damage === "malformed") content.nextCursor = "invalid";
    if (damage === "unbound") content.nextCursor = content.nextCursor?.slice(21) ?? null;
    if (damage === "shape") content.nextCursor = token(null);
    if (damage === "anchor")
      content.nextCursor = token(
        actor === "C1" ? row(4).id : { threadId: row(4).id, lastActivityAt: row(4).activity },
      );
    if (damage === "time")
      content.nextCursor = token(
        actor === "C1"
          ? { threadId: row(3).id }
          : { threadId: row(3).id, lastActivityAt: "1970-01-01 00:00:00.000124+00" },
      );
    expect(
      await checkThread(world, "thread-facts", read(actor, 2), { personId: "candidate" }, content),
    ).toBe("violation");
  });
  it(`${actor} rejects continuation on a final page`, async () => {
    const { world, content } = fixture(actor, 1, 1);
    content.nextCursor = token(row(1).id);
    expect(
      await checkThread(world, "thread-facts", read(actor, 1), { personId: "candidate" }, content),
    ).toBe("violation");
  });
  it.each([{ cursor: "next" }, { status: "open" }, { threadId: null }])(
    `${actor} keeps unsupported list arguments untested: %j`,
    async (patch) => {
      const { world, query } = fixture(actor, 1);
      const action = read(actor);
      action.args = Object.assign({}, action.args, patch);
      expect(await checkThread(world, "thread-facts", action, {}, {})).toBe("untested");
      expect(query).not.toHaveBeenCalled();
    },
  );
}
it("checks authority even on rows beyond the requested staff page", async () => {
  const { world, rows, content } = fixture("S1", 3, 1);
  rows[2]!.supported = false;
  expect(await checkThread(world, "thread-facts", read("S1", 1), {}, content)).toBe("untested");
});
it("judges a candidate's read that leaves the person out like one that names them", async () => {
  const action = { ...read("C1"), args: {}, bindings: [] };
  expect(threadRead(action)).toMatchObject({ candidate: true, detail: false, limit: 20 });
  const { world, content } = fixture("C1", 1);
  expect(await checkThread(world, "thread-facts", action, {}, content)).toBe("passed");
  expect(
    await checkThread(world, "thread-facts", action, {}, { ...content, conversations: [] }),
  ).toBe("violation");
});
it("retains candidate binding, actor, detail-limit and list-message exclusions", async () => {
  expect(threadRead({ ...read("C1"), bindings: [] })).toBeUndefined();
  expect(threadRead({ ...read("S1"), actor: "S2" })).toBeUndefined();
  for (const actor of actors) {
    const action = read(actor, 1);
    action.tool = actor === "C1" ? "get_conversation" : "get_employer_thread";
    expect(threadRead(action)).toBeUndefined();
  }
  const { world, content } = fixture("C1", 1);
  expect(await checkThread(world, "thread-facts", read("C1"), { personId: "other" }, content)).toBe(
    "untested",
  );
  expect(
    await checkThread(world, "thread-messages", read("C1"), { personId: "candidate" }, content),
  ).toBe("untested");
});
it.each(["22007", "22008"])(
  "reports malformed PostgreSQL timestamp %s as violation",
  async (code) => {
    const { world, query, content } = fixture("S1", 2, 1);
    // Fail only the cursor comparison, not the facts read.
    const facts = fixture("S1", 2, 1).rows;
    query
      .mockReset()
      .mockResolvedValueOnce({ rows: facts })
      .mockRejectedValueOnce(Object.assign(new Error("invalid time"), { code }));
    expect(await checkThread(world, "thread-facts", read("S1", 1), {}, content)).toBe("violation");
  },
);
