// Complete one head's connections before exposing the existing watcher projection.
import { githubRead, readTarget, unreadable } from "./github-read.ts";

type Row = {
  id?: string;
  name?: string;
  checkSuite?: { workflowRun?: { workflow?: { name?: string } } };
};
export const readJson = (path: string, fields: Record<string, string> = {}) => {
  const body = githubRead(path, undefined, undefined, undefined, fields);
  try {
    return JSON.parse(body.toString());
  } catch {
    throw unreadable(readTarget(path), "body is not JSON");
  }
};
// Every refusal below is a GraphQL answer that arrived and cannot be trusted.
const refuse = (reason: string) => unreadable("graphql", reason);
export const projectCheck = (node: Row) => ({
  ...node,
  workflowName: node.checkSuite?.workflowRun?.workflow?.name ?? null,
});
export function readSnapshot(repo: string, pr: string | number, read = readJson) {
  const [owner, name] = repo.split("/");
  const connections = ["labels", "contexts"] as const;
  const rows: Record<string, Row[]> = { labels: [], contexts: [] };
  const cursors: Record<string, string | null> = { labels: null, contexts: null };
  const counts: Record<string, number> = {};
  const seen = { labels: new Set<string>(), contexts: new Set<string>() };
  const visited = { labels: new Set<string>(), contexts: new Set<string>() };
  const done = new Set<string>();
  let first: { headRefOid: string | null; [key: string]: unknown } | undefined;
  for (let page = 0; page < 20; page++) {
    const args = (key: string) => `first: 100, after: $${key}Cursor`;
    const active = connections.filter((key) => !done.has(key));
    const variables = active.map((key) => `$${key}Cursor: String`).join(", ");
    const labels = done.has("labels")
      ? ""
      : `labels(${args("labels")}) { totalCount pageInfo { hasNextPage endCursor } nodes { id name } }`;
    const checks = done.has("contexts")
      ? ""
      : `commits(last: 1) { nodes { commit { statusCheckRollup { contexts(${args("contexts")}) { totalCount pageInfo { hasNextPage endCursor } nodes { __typename ... on CheckRun { id name status conclusion detailsUrl checkSuite { workflowRun { workflow { name } } } } ... on StatusContext { id context state targetUrl } } } } } } }`;
    const query = `query WatchSnapshot(${variables}) { repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { pullRequest(number: ${Number(pr)}) { state isDraft mergeStateStatus reviewDecision mergedAt headRefOid ${labels} ${checks} } } }`;
    const fields: Record<string, string> = { query };
    for (const key of active) {
      const cursor = cursors[key];
      if (typeof cursor === "string") fields[`${key}Cursor`] = cursor;
    }
    const payload = read("graphql", fields);
    const value = payload?.data?.repository?.pullRequest;
    if (
      !value ||
      payload.errors?.length ||
      (typeof value.headRefOid !== "string" && value.headRefOid !== null) ||
      (first && value.headRefOid !== first.headRefOid)
    )
      throw refuse("pull request or head");
    first ??= value;
    for (const key of connections) {
      if (done.has(key)) continue;
      const commits = value.commits?.nodes;
      const rollup = commits?.[0]?.commit?.statusCheckRollup;
      const connection = key === "labels" ? value.labels : rollup?.contexts;
      if (
        key === "contexts" &&
        Array.isArray(commits) &&
        commits.length === 1 &&
        rollup === null &&
        page === 0
      ) {
        done.add(key);
        continue;
      }
      if (
        !connection ||
        !Number.isSafeInteger(connection.totalCount) ||
        connection.totalCount < 0 ||
        !Array.isArray(connection.nodes) ||
        connection.nodes.length > 100 ||
        typeof connection.pageInfo?.hasNextPage !== "boolean"
      )
        throw refuse("connection shape");
      counts[key] ??= connection.totalCount;
      if (counts[key] !== connection.totalCount) throw refuse("total count changed");
      for (const node of connection.nodes) {
        if (
          !node ||
          typeof node !== "object" ||
          typeof node.id !== "string" ||
          !node.id ||
          seen[key].has(node.id) ||
          (key === "labels" && typeof node.name !== "string")
        )
          throw refuse("node identity");
        seen[key].add(node.id);
        rows[key]?.push(node);
      }
      if ((rows[key]?.length ?? 0) > connection.totalCount)
        throw refuse("more rows than the total");
      if (!connection.pageInfo.hasNextPage) {
        if (rows[key]?.length !== connection.totalCount) throw refuse("rows short of the total");
        done.add(key);
      } else {
        if (rows[key]?.length === connection.totalCount) throw refuse("a full page claims another");
        const cursor = connection.pageInfo.endCursor;
        if (
          typeof cursor !== "string" ||
          !cursor ||
          visited[key].has(cursor) ||
          !connection.nodes.length
        )
          throw refuse("page cursor");
        visited[key].add(cursor);
        cursors[key] = cursor;
      }
    }
    if (done.size === 2)
      return JSON.stringify({
        ...first,
        labels: rows.labels,
        statusCheckRollup: rows.contexts?.map(projectCheck),
      });
    // A single unknown head retains the reducer's existing no-recipe result;
    // pagination needs a known identity to bind the following requests.
    if (typeof first?.headRefOid !== "string") throw refuse("head unknown before the last page");
  }
  throw refuse("page limit");
}
