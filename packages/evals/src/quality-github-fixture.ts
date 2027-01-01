import { randomUUID } from "node:crypto";
import { hash } from "./quality-artifacts";
import type { Finding } from "./quality-writer-contract";
import type { NativeIssue } from "./quality-github-scope";
import type { GitHubAsset } from "./quality-github-originals";
import type { GitHubTransport, GitHubReply } from "./quality-github-transport";
import { config, nativeIssue, status } from "./quality-github-scope-fixture";
import { githubOperationFor, type GitHubCompletion } from "./quality-github-writer";
export { config, nativeIssue, status } from "./quality-github-scope-fixture";
/** The scope of an operation retained from before issue statuses. */
export const operationScope = { ...config, todo: { id: 34, name: "todo" as const } };
export const original = Buffer.from(
  JSON.stringify({
    operations: [{ tool: "example", arguments: { complete: true } }],
    fixture: { seed: 17 },
    sourceSha: "a".repeat(40),
    mainSha: "b".repeat(40),
  }),
);
export const finding = (): Finding => ({
  version: 1,
  occurrence: randomUUID(),
  repository: config.repository,
  originalDigest: hash(original),
  sourceSha: "a".repeat(40),
  mainSha: "b".repeat(40),
  expected: "saved",
  actual: "changed",
  cause: {
    identity: hash(Buffer.from("cause")),
    contract: "persist",
    path: "packages/schema/src/example.ts",
    rationale: "saved value differs",
  },
  frequency: { violations: 1, attempts: 1 },
});
/** What a finished write of `finding` returns; `n` tells apart the owners of one inventory. */
export function completion(
  finding: Pick<Finding, "repository" | "occurrence" | "originalDigest">,
  n = 0,
): GitHubCompletion {
  const scope = { ...config, repository: finding.repository };
  return {
    state: "complete",
    backend: "github",
    scope,
    owner: `github:11:${101 + n}:${1 + n}`,
    originalReference: `github-asset:11:22:${301 + n}`,
    digest: finding.originalDigest,
    operation: githubOperationFor(scope, finding),
  };
}
const statusNamed = (name: string | undefined) =>
  name === "Todo" ? status.todo : name === "In progress" ? status.started : status.backlog;
const base = "https://api.github.com/repos/test/repo";
export function nativeAsset(id = 301, name = "foreign.json", size = 10): GitHubAsset {
  return {
    id,
    name,
    size,
    state: "uploaded",
    created_at: new Date(0).toISOString(),
    url: `${base}/releases/assets/${id}`,
  };
}
/** Synthetic native service state survives fresh transport/adapter instances. */
export function nativeFixture() {
  const issues: NativeIssue[] = [],
    comments: { id: number; body: string; issue_url: string; url: string }[] = [],
    assets: GitHubAsset[] = [];
  const labels = [
    { id: 33, name: "quality-bug" },
    { id: 34, name: "todo" },
    { id: 36, name: "verification-pending" },
    { id: 39, name: "needs-human" },
  ];
  const contents = new Map<number, Buffer>(),
    calls: string[] = [],
    lose = new Set<string>();
  const parents = new Map<number, number>(),
    blocks = new Map<number, number[]>();
  let override:
    | ((method: string, path: string, body: unknown) => GitHubReply | undefined)
    | undefined;
  const reply = (data: unknown, status = 200): GitHubReply => ({
    status,
    data: structuredClone(data),
    link: null,
  });
  function lost(name: string) {
    if (lose.delete(name)) throw new Error("lost native reply");
  }
  const transport = (): GitHubTransport => ({
    async json(method, path, raw) {
      calls.push(`${method} ${path}`);
      const patched = override?.(method, path, raw);
      if (patched) return patched;
      const p = new URL(path, "https://api.github.com"),
        body = raw as Record<string, string>;
      if (p.pathname === "/graphql") {
        const args = raw as { variables: { id: string } };
        const i = issues.find((i) => i.node_id === args.variables.id),
          parentId = i ? parents.get(i.id) : undefined,
          parent = issues.find((i) => i.id === parentId);
        return reply({
          data: {
            node: {
              id: i?.node_id,
              parent: parent
                ? {
                    id: parent.node_id,
                    number: parent.number,
                    repository: { nameWithOwner: "test/repo" },
                  }
                : null,
            },
          },
        });
      }
      if (p.pathname === "/repos/test/repo")
        return reply({ id: 11, full_name: "test/repo", archived: false, has_issues: true });
      if (p.pathname === "/repos/test/repo/labels") return reply(labels);
      if (p.pathname === "/repos/test/repo/labels/quality-bug")
        return reply({ id: 33, name: "quality-bug" });
      if (p.pathname === "/repos/test/repo/releases/22")
        return reply({
          id: 22,
          url: `${base}/releases/22`,
          upload_url: "https://uploads.github.com/repos/test/repo/releases/22/assets{?name,label}",
        });
      if (p.pathname === "/repos/test/repo/releases/22/assets") {
        lost("assets");
        return reply(assets);
      }
      const assetId = Number(p.pathname.split("/").at(-1));
      if (p.pathname.startsWith("/repos/test/repo/releases/assets/")) {
        const a = assets.find((a) => a.id === assetId);
        if (method === "DELETE") {
          assets.splice(
            assets.findIndex((a) => a.id === assetId),
            1,
          );
          contents.delete(assetId);
          lost("delete");
          return reply(null, 204);
        }
        return a ? reply(a) : reply({}, 404);
      }
      const issueNumber = Number(p.pathname.split("/")[5]),
        i = issues.find((i) => i.number === issueNumber);
      if (p.pathname === "/repos/test/repo/issues") {
        if (method === "POST") {
          const created = {
            ...nativeIssue(101 + issues.length, 1 + issues.length),
            labels: (raw as { labels: string[] }).labels.map((name) => {
              const label = labels.find((l) => l.name === name);
              if (!label) throw new Error("unknown-label");
              return { ...label };
            }),
            status: statusNamed(body.status),
            type: body.type ? { name: body.type } : null,
            title: body.title ?? "",
            body: body.body ?? "",
          };
          issues.push(created);
          lost("create");
          return reply(created, 201);
        }
        return reply(issues);
      }
      if (p.pathname.endsWith("/comments")) {
        if (method === "POST") {
          const c = {
            id: 201 + comments.length,
            body: body.body ?? "",
            issue_url: `${base}/issues/${issueNumber}`,
            url: `${base}/issues/comments/${201 + comments.length}`,
          };
          comments.push(c);
          lost("comment");
          return reply(c, 201);
        }
        return reply(comments.filter((c) => c.issue_url === `${base}/issues/${issueNumber}`));
      }
      if (p.pathname.endsWith("/sub_issues"))
        return reply(issues.filter((other) => parents.get(other.id) === i?.id));
      if (p.pathname.endsWith("/dependencies/blocking"))
        return reply(issues.filter((other) => blocks.get(i?.id ?? 0)?.includes(other.id)));
      if (p.pathname.endsWith("/dependencies/blocked_by"))
        return reply(issues.filter((other) => blocks.get(other.id)?.includes(i?.id ?? 0)));
      if (i && p.pathname.includes("/labels")) {
        if (method === "POST") {
          for (const name of (raw as { labels: string[] }).labels) {
            const label = labels.find((row) => row.name === name);
            if (!label) throw Error("unknown-label");
            if (!i.labels.some((row) => row.id === label.id)) i.labels.push({ ...label });
          }
          lost("label-add");
        } else if (method === "DELETE") {
          const name = decodeURIComponent(p.pathname.split("/").at(-1) ?? "");
          i.labels = i.labels.filter((row) => row.name !== name);
          lost("label-remove");
        }
        return reply(i.labels);
      }
      if (i && method === "PATCH") {
        i.status = statusNamed(body.status);
        lost("status");
      }
      if (i) return reply(i);
      throw new Error(`unhandled native read ${method} ${path}`);
    },
    async upload(url, bytes) {
      calls.push("upload");
      const name = new URL(url).searchParams.get("name") ?? "";
      const asset = nativeAsset(301 + assets.length, name, bytes.length);
      assets.push(asset);
      contents.set(asset.id, Buffer.from(bytes));
      lost("upload");
      return structuredClone(asset);
    },
    async download(path) {
      calls.push("download");
      lost("download");
      return Buffer.from(contents.get(Number(path.split("/").at(-1))) ?? "");
    },
  });
  return {
    issues,
    labels,
    comments,
    assets,
    contents,
    calls,
    lose,
    parents,
    blocks,
    transport,
    override: (fn: typeof override) => {
      override = fn;
    },
  };
}
