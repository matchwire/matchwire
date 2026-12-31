import { expect, test } from "vitest";
import { readRunRange } from "./quality-run-reader";

const source = {
  repo: "matchwire/matchwire",
  branch: "main",
  workflow: "harness-tests.yml",
  event: "schedule",
};
const row = (id: number, second: number, event = source.event) => ({
  id,
  run_attempt: 2,
  path: `.github/workflows/${source.workflow}`,
  event,
  head_branch: "main",
  head_sha: "a".repeat(40),
  status: "completed",
  conclusion: "success",
  created_at: new Date(second * 1000).toISOString(),
  updated_at: new Date(second * 1000).toISOString(),
});
test.each(
  ["schedule", "workflow_dispatch"].flatMap((event) =>
    [999, 1000, 1001].map((n) => ({ event, n })),
  ),
)("A1: all $n IDs for $event across inclusive seconds", ({ event, n }) => {
  const population = Array.from({ length: n }, (_, i) => row(i + 1, i, event));
  const paths: string[] = [];
  const result = readRunRange(
    (path) => {
      paths.push(path);
      const query = new URL(`https://example.test/${path}`).searchParams;
      const [from, to] = query.get("created")!.split("..").map(Date.parse);
      const matches = population.filter(
        (r) => Date.parse(r.created_at) >= from! && Date.parse(r.created_at) <= to!,
      );
      const page = Number(query.get("page"));
      return {
        total_count: matches.length,
        workflow_runs: matches.slice((page - 1) * 100, page * 100),
      };
    },
    { ...source, event },
    0,
    1000,
  );
  expect(result.complete).toBe(true);
  expect(result.runs.map((r) => r.id).sort((a, b) => a - b)).toEqual(population.map((r) => r.id));
  expect(paths.length).toBe(n === 999 ? 10 : 12);
  expect(paths.every((p) => p.includes(`event=${event}`) && p.includes("per_page=100"))).toBe(true);
});
test.each([
  "dense",
  "failed",
  "total",
  "duplicate",
  "missing",
  "outside",
  "source",
  "contradiction",
  "split-count",
  "parent-missing",
])("A2: incomplete %s retains only observed IDs", (fault) => {
  const result = readRunRange(
    (path) => {
      const query = new URL(`https://example.test/${path}`).searchParams;
      const page = Number(query.get("page"));
      if (fault === "dense") return { total_count: 1000, workflow_runs: [row(1, 0)] };
      if (fault === "parent-missing") {
        const [from, to] = query.get("created")!.split("..").map(Date.parse);
        if (from !== to) return { total_count: 1000, workflow_runs: [row(9999, 0)] };
        const second = from! / 1000;
        return {
          total_count: 500,
          workflow_runs: Array.from({ length: 100 }, (_, i) =>
            row(second * 500 + (page - 1) * 100 + i + 1, second),
          ),
        };
      }
      if (fault === "contradiction" || fault === "split-count") {
        const whole =
          query.get("created") === `${new Date(0).toISOString()}..${new Date(1000).toISOString()}`;
        const second = query.get("created")!.startsWith(new Date(1000).toISOString()) ? 1 : 0;
        return {
          total_count: whole ? 1000 : 1,
          workflow_runs: [
            { ...row(second + 1, second), run_attempt: fault === "contradiction" && whole ? 1 : 2 },
          ],
        };
      }
      if (page === 1) return { total_count: 2, workflow_runs: [row(1, 0)] };
      if (fault === "failed") throw new Error("private response");
      return {
        total_count: fault === "total" ? 3 : 2,
        workflow_runs:
          fault === "missing"
            ? []
            : [
                row(
                  fault === "duplicate" ? 1 : 2,
                  fault === "outside" ? 2 : 1,
                  fault === "source" ? "push" : source.event,
                ),
              ],
      };
    },
    source,
    0,
    fault === "dense" ? 0 : 1,
  );
  expect(result).toMatchObject({ complete: false, reason: "scan-incomplete" });
  expect(result.ranges.some((r) => !r.complete)).toBe(true);
  if (fault === "split-count") expect(result.runs.map((r) => r.id)).toEqual([1, 2]);
  if (fault === "parent-missing") expect(result.runs).toHaveLength(1000);
  if (!["dense", "contradiction", "split-count", "parent-missing"].includes(fault))
    expect(result.runs.map((r) => r.id)).toEqual([1]);
  expect(JSON.stringify(result)).not.toContain("private response");
});
