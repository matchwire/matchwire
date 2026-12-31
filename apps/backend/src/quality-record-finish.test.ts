import { expect, it } from "vitest";
import type { PartyWorld } from "./testing/quality-party-world";
import { newQualityRecord } from "./testing/quality-record";
import { recordingSession } from "./testing/quality-record-runtime";

const sha = "a".repeat(40);
const MARK = "postgres://owner:hunter2@db.internal:5432/world";

it("finishes a session whose queue cannot be read, and the record says so", async () => {
  // A delivery world reduced to what a session reads before its first operation and at
  // its end; the queue's database has gone away.
  const world = {
    owner: {
      refs: new Map<string, string>(),
      secrets: () => [],
      delivery: {},
      database: {
        url: MARK,
        pool: {
          query: () =>
            Promise.reject(Object.assign(new Error(`terminating ${MARK}`), { code: "57P01" })),
        },
      },
    },
  } as unknown as PartyWorld;
  const record = newQualityRecord({
    sourceSha: sha,
    executionSha: sha,
    fixture: {
      version: "party-world-3",
      variant: "delivery-open",
      seed: 17,
      clock: { kind: "relative", anchor: new Date().toISOString(), offsetMs: 0 },
    },
    run: { id: "trial", attempt: 1, job: "mcp" },
    runtime: { name: "test", model: null, usage: { kind: "unknown" } },
    purpose: "End a session after its world's database has gone away",
    untested: ["webhook-tls", "unprocessed-job:rag:reindex_person"],
  });
  const saved: string[] = [];
  const session = recordingSession(world, record, async (safe) => void saved.push(safe));
  const result = await session.finish();
  // The inherited queue name is dropped as before, and the unread queue takes its place.
  expect(result.untested).toEqual(["webhook-tls", "unprocessed-job:unread:57P01"]);
  expect(result).toMatchObject({ termination: "completed", verdict: "incomplete", checked: 0 });
  expect(saved).toHaveLength(1);
  expect(saved[0]).not.toContain("hunter2");
  expect(saved[0]).not.toContain("terminating");
});

/** A delivery world whose queue holds the given tasks, and a record that starts from `untested`. */
function queued(tasks: string[], untested: string[]) {
  const world = {
    owner: {
      refs: new Map<string, string>(),
      secrets: () => [],
      delivery: {},
      database: {
        url: MARK,
        pool: { query: () => Promise.resolve({ rows: tasks.map((task) => ({ task })) }) },
      },
    },
  } as unknown as PartyWorld;
  const record = newQualityRecord({
    sourceSha: sha,
    executionSha: sha,
    fixture: {
      version: "party-world-3",
      variant: "delivery-open",
      seed: 17,
      clock: { kind: "relative", anchor: new Date().toISOString(), offsetMs: 0 },
    },
    run: { id: "trial", attempt: 1, job: "mcp" },
    runtime: { name: "test", model: null, usage: { kind: "unknown" } },
    purpose: "End a session whose list of untested names is at its limit",
    untested,
  });
  return recordingSession(world, record, async () => {});
}

const names = (count: number) =>
  Array.from({ length: count }, (_, index) => `scene-${String(index).padStart(2, "0")}`);

it("keeps the first thirty-nine names and says more were left out once the list passes forty", async () => {
  const carried = names(38);
  // 38 carried + 3 queued tasks = 41: one over the limit.
  const over = await queued(["a", "b", "c"], carried).finish();
  expect(over.untested).toEqual([...carried, "unprocessed-job:a", "more-untested"]);
  // 38 carried + 2 queued tasks = 40: the list fits, and nothing is added.
  const exact = await queued(["a", "b"], carried).finish();
  expect(exact.untested).toEqual([...carried, "unprocessed-job:a", "unprocessed-job:b"]);
});

it("a replay does not carry the original's more-untested over", async () => {
  // The original's list was cut; this world's own list fits.
  const fits = await queued(["a"], ["webhook-tls", "more-untested"]).finish();
  expect(fits.untested).toEqual(["webhook-tls", "unprocessed-job:a"]);
  // When this world's list is cut too, the name appears once, at the end, for this world.
  const carried = names(38);
  const cut = await queued(["a", "b", "c"], ["more-untested", ...carried]).finish();
  expect(cut.untested).toEqual([...carried, "unprocessed-job:a", "more-untested"]);
});
