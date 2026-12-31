import { afterEach, describe, expect, it, vi } from "vitest";
import { loadJobWeekNumbers, loadWeekConsidered } from "./employer-report.server";

type Read = { jobIds: string[]; timeZone: string; window?: string };

const db = vi.hoisted(() => ({
  timeZone: null as string | null,
  reads: [] as { jobIds: string[]; timeZone: string; window?: string }[],
  /** The points of each successive trend read. */
  trends: [] as { count: number }[][],
}));
vi.mock("@matchwire/db", async (original) => ({
  ...(await original<typeof import("@matchwire/db")>()),
  getDb: () => ({}),
  getPersonTimeZone: async () => db.timeZone,
  weekNumbersForJobs: async (_db: unknown, _context: unknown, _viewer: unknown, input: Read) => {
    db.reads.push(input);
    return input.jobIds.map((jobId) => ({ jobId, considered: 1, interested: 2, replied: 3 }));
  },
  trendForJobs: async (_db: unknown, _context: unknown, _viewer: unknown, input: Read) => {
    db.reads.push(input);
    return { points: db.trends.shift() ?? [] };
  },
}));

const context = { organizationId: "00000000-0000-4000-8000-000000000001" };
const personId = "00000000-0000-4000-8000-000000000002";
const ids = (count: number) => Array.from({ length: count }, (_, index) => `job-${index}`);

afterEach(() => {
  db.timeZone = null;
  db.reads = [];
  db.trends = [];
});

describe("this week's numbers", () => {
  it("run on the saved time zone, and on UTC when none is saved", async () => {
    for (const [saved, used] of [
      ["Asia/Tokyo", "Asia/Tokyo"],
      [null, "UTC"],
    ] as const) {
      db.timeZone = saved;
      db.reads = [];
      await loadJobWeekNumbers(context, personId, ids(1));
      await loadWeekConsidered(context, personId, ids(1));
      expect(db.reads.map(({ timeZone }) => timeZone)).toEqual([used, used]);
    }
  });

  it("read more than 500 jobs in parts and lose none", async () => {
    const byJob = await loadJobWeekNumbers(context, personId, ids(501));
    expect([...byJob.keys()]).toEqual(ids(501));
    db.trends = [[{ count: 9 }, { count: 4 }], [{ count: 3 }]];
    expect(await loadWeekConsidered(context, personId, ids(501))).toBe(7);
    expect(db.reads.map(({ jobIds }) => jobIds.length)).toEqual([500, 1, 500, 1]);
  });

  it("tell a week without a match from jobs that never had one", async () => {
    db.trends = [[], [{ count: 0 }]];
    expect(await loadWeekConsidered(context, personId, ids(501))).toBe(0);
    expect(await loadWeekConsidered(context, personId, ids(2))).toBeNull();
  });
});
