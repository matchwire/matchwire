import { describe, expect, it, vi } from "vitest";
import { main } from "./queue-status";

const { llmSpendForDay, llmSpendByLaneForDay, countStaleEmbeddings, execute, scheduleRows } =
  vi.hoisted(() => ({
    execute: vi.fn(async (): Promise<{ rows: unknown[] }> => {
      throw new Error("no crontab table in this test");
    }),
    scheduleRows: vi.fn(async (): Promise<unknown[]> => []),
    llmSpendForDay: vi.fn(async () => 42),
    llmSpendByLaneForDay: vi.fn(async () => [
      { lane: "fit_judgement", count: 30 },
      { lane: "person_cycle", count: 12 },
      { lane: "import_structuring", count: 5 },
    ]),
    countStaleEmbeddings: vi.fn(async () => ({ occupations: 7, chunks: 3 })),
  }));
vi.mock("@matchwire/db", () => ({
  getDb: () => ({ execute }),
  closeDb: async () => {},
  llmSpendForDay,
  llmSpendByLaneForDay,
  countStaleEmbeddings,
  EMBEDDING_DIMENSIONS: 1536,
}));
vi.mock("@matchwire/rag", () => ({ EMBEDDING_MODEL: "embedder-x" }));
vi.mock("./queue-shared", () => ({
  queueSnapshot: async () => [],
  scheduleRows,
  formatJst: () => "09:00 JST",
}));

const BUNDLE_ROW = {
  identifier: "test-ee-task",
  expression: "0 0 * * *",
  group: "daily",
  jstMinute: 9 * 60,
};

describe("queue-status", () => {
  it("prints the day's attempts as a total and per lane, and never a remainder", async () => {
    const lines: string[] = [];
    await main({ log: (line) => lines.push(line) });
    const ledger = lines.slice(lines.findIndex((line) => line.startsWith("LLM spend day")));
    expect(ledger[0]).toBe("LLM spend day (07:00 JST boundary): 42 attempts");
    expect(ledger[1]).toMatch(/^ {2}fit_judgement +30$/);
    expect(ledger[2]).toMatch(/^ {2}person_cycle +12$/);
    // The imports' model calls are a line of their own beside the worker's other lanes.
    expect(ledger[3]).toMatch(/^ {2}import_structuring +5$/);
    expect(lines.join("\n")).not.toMatch(/left|budget/);
  });

  it("lists a row the edition's bundle schedules with the last fire the worker recorded for it", async () => {
    scheduleRows.mockResolvedValueOnce([BUNDLE_ROW]);
    execute.mockResolvedValueOnce({
      rows: [{ identifier: "test-ee-task", last_execution: new Date("2026-01-02T00:00:00.000Z") }],
    });
    const lines: string[] = [];
    await main({ log: (line) => lines.push(line) });
    expect(lines).toContain(
      `  ${"test-ee-task".padEnd(40)} ${"09:00 JST".padEnd(16)} last 2026-01-02T00:00:00.000Z`,
    );
    expect(lines.join("\n")).not.toMatch(/not in this edition's schedule/);
  });

  it("lists an identifier the worker recorded but this edition's schedule lacks on its own line, never when the state table is absent", async () => {
    scheduleRows.mockResolvedValueOnce([BUNDLE_ROW]);
    execute.mockResolvedValueOnce({
      rows: [
        { identifier: "test-ee-task", last_execution: null },
        { identifier: "test-stale-row", last_execution: new Date("2026-01-03T00:00:00.000Z") },
      ],
    });
    const lines: string[] = [];
    await main({ log: (line) => lines.push(line) });
    const crontab = lines.indexOf("crontab (last fire; schedule in JST for daily rows)");
    expect(lines[crontab + 1]).toMatch(/^ {2}test-ee-task .* last never$/);
    expect(lines[crontab + 2]).toBe(
      "  not in this edition's schedule: test-stale-row last 2026-01-03T00:00:00.000Z",
    );
    expect(lines.filter((line) => line.includes("not in this edition's schedule"))).toHaveLength(1);

    // No state table (execute throws): the schedule prints, nothing is stale.
    scheduleRows.mockResolvedValueOnce([BUNDLE_ROW]);
    const absent: string[] = [];
    await main({ log: (line) => absent.push(line) });
    expect(absent).toContain(
      "  no crontab state yet (the worker has not booted against this database)",
    );
    expect(absent.join("\n")).not.toMatch(/not in this edition's schedule/);
  });

  it("prints the stale embedding counts against the running embedder", async () => {
    const lines: string[] = [];
    await main({ log: (line) => lines.push(line) });
    expect(lines.at(-1)).toBe(
      "embeddings: model=embedder-x dims=1536 stale occupations=7 chunks=3",
    );
    expect(countStaleEmbeddings).toHaveBeenCalledWith(expect.anything(), {
      model: "embedder-x",
      dims: 1536,
    });
  });
});
