import { STRING_SHORT_MAX_LENGTH, URL_MAX_LENGTH } from "@matchwire/schema";
import { join } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { z } from "zod";
import { hash, sourceSchema } from "./quality-artifacts";
import {
  issueSchema,
  lifecycle,
  lifecycleBinding,
  ownerId,
  repoPath,
  resolveReadScope,
  validateIssue,
  type GitHubReadScope,
  type IssueRef,
} from "./quality-github-scope";
import { API, get, nativeId, pages, type GitHubTransport } from "./quality-github-transport";
import { loadJson, saveJson } from "./quality-storage";
import { findingSchema, WriterFault } from "./quality-writer-contract";

// Only identifiers from the reviewed synthetic case belong here. Never copy a
// diagnosis, browser trace or a contributor's text into the public evidence.
const token = z
  .string()
  .max(100)
  .regex(/^[A-Za-z][A-Za-z0-9_-]*$/);
const descriptor = z
  .string()
  .max(160)
  .regex(/^[A-Za-z0-9][A-Za-z0-9 _-]*$/);
const safe = (value: string) =>
  !/cookie|bearer|password|secret|api[_ -]?key|token|authorization/i.test(value);
const step = token.refine(safe);
const causeSchema = z.strictObject({
  identity: findingSchema.shape.cause.shape.identity,
  contract: step,
  path: findingSchema.shape.cause.shape.path.refine(safe),
});
export const publicReportSchema = z.strictObject({
  occurrence: findingSchema.shape.occurrence,
  cause: causeSchema,
  source: z.enum(["daily-mcp", "daily-ui", "daily-api"]),
  queue: z.enum(["quality-bug", "quality-harness"]),
  repository: sourceSchema.shape.repo,
  runId: nativeId,
  attempt: nativeId,
  trial: nativeId,
  sha: sourceSchema.shape.sha,
  fixture: step,
  operation: step,
  expected: descriptor.refine(safe),
  actual: descriptor.refine(safe),
  reached: z.array(step).min(1).max(100),
  unchecked: z.array(step).max(100),
  usage: z.union([z.literal("unknown"), z.number().int().nonnegative().safe()]),
});
type Report = z.infer<typeof publicReportSchema>;
type Decision = "same" | "distinct" | "uncertain";
type Binding = {
  scope: GitHubReadScope;
  writerId: number;
  // The maintainer keys this decision by native identity and the whole
  // cause. Never derive it from an author's title, labels or pasted marker.
  classify: (ref: IssueRef, cause: Report["cause"]) => Promise<Decision>;
};
const author = z.object({ id: nativeId });
const issue = issueSchema.extend({ user: author.nullable() });
type Row = z.infer<typeof issue>;
const comment = z.object({
  id: nativeId,
  issue_url: z.string().url().max(URL_MAX_LENGTH),
  url: z.string().url().max(URL_MAX_LENGTH),
  body: z.string().max(65536),
  user: author.nullable(),
});
const marker = "Public quality reproduction\n\n```json\n";
const render = (r: Report) => `${marker}${JSON.stringify(r, null, 2)}\n\`\`\``;
function requireRead(ok: unknown): asserts ok {
  if (!ok) throw new WriterFault("public-intake-unconfirmed");
}

/** One serialized writer per repository, with a durable directory across restarts.
 * The trusted reviewer supplies the digest separately from the submitted data.
 */
export class GitHubPublicIntake {
  private serial: Promise<unknown> = Promise.resolve();
  constructor(
    private transport: GitHubTransport,
    private binding: Binding,
    private directory: string,
  ) {}

  submit(raw: unknown, approvedDigest: string, attachment?: Buffer) {
    const parsed = publicReportSchema.safeParse(raw);
    if (!parsed.success) return Promise.resolve({ state: "private" as const });
    const bytes = Buffer.from(JSON.stringify(parsed.data));
    if (hash(bytes) !== approvedDigest || (attachment !== undefined && !bytes.equals(attachment)))
      return Promise.resolve({ state: "private" as const });
    const next = this.serial
      .then(() => this.write(parsed.data))
      .catch(() => ({ state: "pending" as const }));
    this.serial = next;
    return next;
  }

  private async write(report: Report) {
    const { transport, binding } = this;
    const scope = await resolveReadScope(transport, binding.scope);
    const selection = scope.selection;
    requireRead(
      scope.repository === report.repository &&
        selection.kind === "label" &&
        selection.name === report.queue,
    );
    const writer = nativeId.parse(binding.writerId);
    const root = repoPath(scope);
    const labels = await lifecycleBinding(transport, scope);
    const selected = labels.find((l) => l.name === selection.name);
    requireRead(selected?.id === selection.id);
    const ref = (row: Row): IssueRef => ({
      repository: scope.repository,
      repositoryId: scope.repositoryId,
      id: row.id,
      number: row.number,
    });
    const read = async (row: Row) => {
      const current = issue.parse(await get(transport, `${root}/issues/${row.number}`));
      validateIssue(current, ref(row));
      return current;
    };
    const has = (row: Row, name: string) => row.labels.some((l) => l.name === name);
    const isBug = (row: Row) => row.type?.name === "Bug";
    const rows = new Map<number, Row>();
    const inQueue = (row: Row) => row.labels.some((l) => equal(selected, l));
    for (const [filter, matches] of [
      [`labels=${encodeURIComponent(selected.name)}`, inQueue],
      ["type=Bug", isBug],
    ] as const) {
      const listed = await pages(transport, `${root}/issues?state=all&${filter}`, issue, scope);
      for (const row of listed) {
        if (row.pull_request !== undefined) continue;
        validateIssue(row, ref(row));
        requireRead(matches(row) && (!rows.has(row.id) || equal(rows.get(row.id), row)));
        rows.set(row.id, row);
      }
    }
    const body = render(report);
    const owners: Row[] = [],
      community: Row[] = [];
    const comments = new Map<number, z.infer<typeof comment>[]>();
    for (const row of rows.values()) {
      requireRead(equal(await read(row), row));
      const queue = has(row, selection.name);
      const other = has(row, report.queue === "quality-bug" ? "quality-harness" : "quality-bug");
      if (!queue && (other || report.queue === "quality-harness")) continue;
      if (queue) requireRead(!other && lifecycle(row, labels));
      const replies = await pages(
        transport,
        `${root}/issues/${row.number}/comments`,
        comment,
        scope,
      );
      for (const reply of replies)
        requireRead(
          reply.issue_url === row.url && reply.url === `${API}${root}/issues/comments/${reply.id}`,
        );
      comments.set(row.id, replies);
      let confirmed = false;
      for (const entry of [row, ...replies]) {
        if (entry.user?.id !== writer || !entry.body?.startsWith(marker)) continue;
        const saved = publicReportSchema.parse(JSON.parse(entry.body.slice(marker.length, -4)));
        requireRead(render(saved) === entry.body && saved.repository === report.repository);
        if (saved.occurrence === report.occurrence) requireRead(entry.body === body);
        if (saved.cause.identity === report.cause.identity) {
          requireRead(equal(saved.cause, report.cause) && saved.queue === report.queue);
          confirmed = true;
        }
      }
      if (!confirmed) {
        const decision = await binding.classify(ref(row), structuredClone(report.cause));
        requireRead(decision === "same" || decision === "distinct");
        confirmed = decision === "same";
      }
      if (confirmed) (queue ? owners : community).push(row);
    }
    requireRead(owners.length <= 1 && community.length <= 1);
    const existing = owners[0] ?? community[0];
    const path = join(
      this.directory,
      "intake-" +
        hash(
          Buffer.from(JSON.stringify([scope.repositoryId, selection.id, report.cause.identity])),
        ).slice(7) +
        ".json",
    );
    let pending: unknown = null;
    let bound = existing ? ownerId(ref(existing)) : null;
    try {
      const saved = z
        .strictObject({
          writer: nativeId,
          owner: z.string().max(STRING_SHORT_MAX_LENGTH).nullable(),
          pending: z.unknown(),
        })
        .parse(loadJson(path));
      requireRead(saved.writer === writer && (saved.owner === null || saved.owner === bound));
      pending = saved.pending;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const send = async (method: "POST" | "PATCH", url: string, data: unknown, expected: number) => {
      requireRead(pending === null);
      await resolveReadScope(transport, scope);
      requireRead(equal(labels, await lifecycleBinding(transport, scope)));
      const intent = { url, data };
      saveJson(path, { writer, owner: bound, pending: intent });
      const result = await transport.json(method, url, data);
      requireRead(result.status === expected);
      return result.data;
    };
    const accept = (url: string, data: unknown) => {
      if (equal(pending, { url, data })) pending = null;
      if (pending === null) saveJson(path, { writer, owner: bound, pending });
    };
    const title = `Quality: ${report.cause.contract}`;
    const type = report.queue === "quality-bug" ? "Bug" : "Task";
    const create = { title, body, type, labels: [selection.name], status: "Todo" };
    if (!existing) {
      const url = `${root}/issues`;
      const created = issue.parse(await send("POST", url, create, 201));
      const saved = await read(created);
      requireRead(
        equal(created, saved) &&
          saved.user?.id === writer &&
          saved.title === title &&
          saved.body === body &&
          saved.state === "open" &&
          has(saved, selection.name) &&
          lifecycle(saved, labels)?.state === "todo",
      );
      bound = ownerId(ref(saved));
      accept(url, create);
      return { state: "complete" as const, owner: ownerId(ref(saved)) };
    }
    let owner = existing;
    const ownerUrl = `${root}/issues/${owner.number}`;
    if (owner.user?.id === writer && owner.body === body && owner.title === title)
      accept(`${root}/issues`, create);
    // Triage takes two writes. The status goes first: with the label on, the issue is an owner
    // and a later submission would leave an unfinished status alone.
    const todo = { status: "Todo" };
    const label = { labels: [selection.name] };
    const reconcile = () => {
      const state = lifecycle(owner, labels)?.state;
      if (state && state !== "backlog") accept(ownerUrl, todo);
      if (has(owner, selection.name)) accept(`${ownerUrl}/labels`, label);
    };
    if (isBug(owner)) reconcile();
    if (!owners.length) {
      const before = owner;
      const state = lifecycle(owner, labels)?.state;
      requireRead(owner.state === "open" && state);
      requireRead(equal(owner, await read(owner)));
      if (state === "backlog") {
        await send("PATCH", ownerUrl, todo, 200);
        owner = await read(owner);
        requireRead(lifecycle(owner, labels)?.state === "todo");
        reconcile();
      }
      await send("POST", `${ownerUrl}/labels`, label, 200);
      owner = await read(owner);
      requireRead(
        equal({ ...owner, labels: before.labels, status: before.status }, before) &&
          before.labels.every((l) => owner.labels.some((a) => equal(a, l))) &&
          has(owner, selection.name) &&
          lifecycle(owner, labels)?.state === (state === "backlog" ? "todo" : state),
      );
      reconcile();
    }
    const append = async (row: Row, text: string) => {
      const url = `${root}/issues/${row.number}/comments`;
      const data = { body: text };
      const matches = (list: z.infer<typeof comment>[]) =>
        list.filter((c) => c.user?.id === writer && c.body === text);
      const prior = matches(comments.get(row.id) ?? []);
      requireRead(prior.length <= 1);
      if (!prior.length) {
        requireRead(equal(row, await read(row)));
        const reply = comment.parse(await send("POST", url, data, 201));
        const found = matches(await pages(transport, url, comment, scope));
        requireRead(
          found.length === 1 &&
            equal(found[0], reply) &&
            reply.issue_url === row.url &&
            reply.url === `${API}${root}/issues/comments/${reply.id}`,
        );
      }
      accept(url, data);
    };
    if (owner.user?.id !== writer || owner.body !== body) await append(owner, body);
    if (owners.length && community[0])
      await append(community[0], `Tracking the confirmed cause in #${owner.number}.`);
    requireRead(pending === null && equal(owner, await read(owner)));
    return { state: "complete" as const, owner: ownerId(ref(owner)) };
  }
}
