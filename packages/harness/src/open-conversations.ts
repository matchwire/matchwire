// The open review conversations of a stack's layers, and whether the branch
// requires them to be resolved (docs/decisions/0007). The caller hands in the
// reads. An answer that cannot be trusted throws: it is never "none" or "no".
import { z } from "zod";
import { unreadable } from "./github-read.ts";

export type OpenConversations = { number: number; open: number };

const ThreadsAnswer = z.object({
  data: z.object({
    repository: z.record(
      z.string(),
      z.object({
        reviewThreads: z.object({
          nodes: z.array(z.object({ isResolved: z.boolean() })),
          pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
        }),
      }),
    ),
  }),
});
const Rules = z.array(z.object({ type: z.string(), parameters: z.unknown().optional() }));
const PullRequestRule = z.object({ required_review_thread_resolution: z.boolean() });

function shaped<T>(schema: z.ZodType<T>, value: unknown, target: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw unreadable(target, "unexpected shape");
  return parsed.data;
}

const threadsOf = (number: number, cursor: string | null) =>
  `pr${number}: pullRequest(number: ${number}) { ` +
  `reviewThreads(first: 100${cursor === null ? "" : `, after: ${JSON.stringify(cursor)}`}) { ` +
  "nodes { isResolved } pageInfo { hasNextPage endCursor } } }";

/**
 * The pull requests among `numbers` that have an unresolved review thread, in
 * that order, with how many. One request reads them all; only those with
 * another page are asked again.
 */
export function openConversations(
  repo: string,
  numbers: readonly number[],
  read: (fields: Record<string, string>) => unknown,
): OpenConversations[] {
  const [owner = "", name = ""] = repo.split("/");
  const open = new Map(numbers.map((number) => [number, 0]));
  const seen = new Set<string>();
  let cursors = new Map<number, string | null>(numbers.map((number) => [number, null]));
  while (cursors.size > 0) {
    const layers = [...cursors].map(([number, cursor]) => threadsOf(number, cursor)).join(" ");
    const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${layers} } }`;
    const answer = shaped(ThreadsAnswer, read({ query, owner, name }), "graphql");
    const next = new Map<number, string>();
    for (const number of cursors.keys()) {
      const threads = answer.data.repository[`pr${number}`]?.reviewThreads;
      if (threads === undefined) throw unreadable("graphql", `#${number} is missing`);
      const unresolved = threads.nodes.filter((thread) => !thread.isResolved).length;
      open.set(number, (open.get(number) ?? 0) + unresolved);
      if (!threads.pageInfo.hasNextPage) continue;
      const cursor = threads.pageInfo.endCursor;
      if (!cursor || seen.has(`${number} ${cursor}`))
        throw unreadable("graphql", `no new page cursor for #${number}`);
      seen.add(`${number} ${cursor}`);
      next.set(number, cursor);
    }
    cursors = next;
  }
  return [...open]
    .filter(([, count]) => count > 0)
    .map(([number, count]) => ({ number, open: count }));
}

/** Whether a rule of `branch` requires review conversations to be resolved. */
export function requiresResolution(
  repo: string,
  branch: string | undefined,
  read: (path: string) => unknown,
): boolean {
  const path = `repos/${repo}/rules/branches/${encodeURIComponent(branch ?? "")}`;
  if (!branch) throw unreadable(path, "no base branch");
  return shaped(Rules, read(`${path}?per_page=100`), path)
    .filter((rule) => rule.type === "pull_request")
    .map((rule) => shaped(PullRequestRule, rule.parameters, path))
    .some((rule) => rule.required_review_thread_resolution);
}
