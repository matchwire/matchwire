import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { runSchema, type Get } from "./quality-snapshot";

/** Read workflow runs in inclusive second intervals with completeness checks. */
export function readRunRange(
  get: Get,
  source: { repo: string; branch: string; workflow: string; event: string },
  from: number,
  to: number,
) {
  const runs = new Map<number, z.infer<typeof runSchema>>();
  const observed = new Map<number, z.infer<typeof runSchema>>();
  const ranges: { workflow: string; from: string; to: string; complete: boolean }[] = [];
  const scan = (start: number, end: number): number | undefined => {
    const range = {
      workflow: source.workflow,
      from: new Date(start * 1000).toISOString(),
      to: new Date(end * 1000).toISOString(),
      complete: false,
    };
    let split = false;
    try {
      let total: number | undefined;
      const found = new Set<number>();
      for (let page = 1; ; page++) {
        const endpoint = `repos/${source.repo}/actions/workflows/${source.workflow}/runs?branch=${encodeURIComponent(source.branch)}&event=${source.event}&created=${encodeURIComponent(`${range.from}..${range.to}`)}&per_page=100&page=${page}`;
        const result = z
          .object({
            total_count: z.number().int().nonnegative().safe(),
            workflow_runs: z
              .array(
                runSchema.extend({
                  repository: z.object({ full_name: z.literal(source.repo) }).optional(),
                }),
              )
              .max(100),
          })
          .parse(get(endpoint));
        if (total !== undefined && total !== result.total_count) throw new Error("changed");
        total = result.total_count;
        if (total > 0 && !result.workflow_runs.length) throw new Error("incomplete");
        if (new Set(result.workflow_runs.map((r) => r.id)).size !== result.workflow_runs.length)
          throw new Error("duplicate");
        for (const run of result.workflow_runs) {
          const created = Math.floor(Date.parse(run.created_at) / 1000),
            prior = observed.get(run.id);
          if (
            run.head_branch !== source.branch ||
            run.path !== `.github/workflows/${source.workflow}` ||
            run.event !== source.event ||
            created < start ||
            created > end ||
            (prior && !isDeepStrictEqual(prior, runSchema.parse(run)))
          )
            throw new Error("source-range");
          observed.set(run.id, runSchema.parse(run));
        }
        if (total >= 1000) {
          if (start === end) throw new Error("unsplittable");
          split = true;
          const mid = Math.floor((start + end) / 2);
          const left = scan(start, mid),
            right = scan(mid + 1, end);
          if (
            left === undefined ||
            right === undefined ||
            left + right !== total ||
            !result.workflow_runs.every((run) => runs.has(run.id))
          )
            throw new Error("split-count-changed");
          range.complete = true;
          return total;
        }
        for (const run of result.workflow_runs) {
          if (found.has(run.id) || runs.has(run.id)) throw new Error("duplicate");
          found.add(run.id);
          runs.set(run.id, runSchema.parse(run));
        }
        if (found.size === total) break;
        if (found.size > total || !result.workflow_runs.length || page >= 10)
          throw new Error("incomplete");
      }
      range.complete = true;
      return found.size;
    } catch {
      return undefined;
    } finally {
      if (!split || !range.complete) ranges.push(range);
    }
  };
  const complete = scan(from, to) !== undefined;
  return {
    runs: [...runs.values()],
    ranges,
    complete,
    reason: complete ? undefined : ("scan-incomplete" as const),
  };
}
