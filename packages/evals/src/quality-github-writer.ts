import {
  STRING_MEDIUM_MAX_LENGTH,
  STRING_SHORT_MAX_LENGTH,
  URL_MAX_LENGTH,
} from "@matchwire/schema";
import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import { hash } from "./quality-artifacts";
import { DOCUMENT_BYTES, boundedBytes } from "./quality-storage";
import {
  WriterFault,
  findingSchema,
  type Finding,
  type WriterPort,
} from "./quality-writer-contract";
import { TrackerQualityWriter } from "./quality-writer";
import {
  API,
  get,
  pages,
  nativeId,
  GitHubPending,
  type GitHubTransport,
} from "./quality-github-transport";
import {
  githubScopeSchema,
  githubConfigSchema,
  githubDestination,
  lifecycleBinding,
  issueSchema,
  relationSchema,
  relations,
  resolveScope,
  repoPath,
  ownerId,
  ownerRef,
  validateIssue,
  type GitHubScope,
  type GitHubConfig,
  type NativeIssue,
  type Relations,
} from "./quality-github-scope";
import { GitHubOriginals, type GitHubRetention } from "./quality-github-originals";
export type { GitHubConfig } from "./quality-github-scope";
export { githubConfigSchema } from "./quality-github-scope";
export type { GitHubRetention } from "./quality-github-originals";
export { assetSchema as githubAssetSchema } from "./quality-github-originals";
export { connectGitHub } from "./quality-github-transport";

const snapshotSchema = z.strictObject({
  title: issueSchema.shape.title,
  description: issueSchema.shape.body,
  state: issueSchema.shape.state,
  stateReason: issueSchema.shape.state_reason,
  labels: z.array(nativeId),
  assignees: z.array(nativeId),
  milestone: nativeId.nullable(),
  relations: relationSchema,
});
export type GitHubSnapshot = z.infer<typeof snapshotSchema>;
type Issue = {
  description: string | null;
  native: NativeIssue;
  relations: Relations;
  originals: { id: string; title: string }[];
};
const digest = z
    .string()
    .max(STRING_SHORT_MAX_LENGTH)
    .regex(/^sha256:[a-f0-9]{64}$/),
  step = z.enum(["unexecuted", "unknown", "acknowledged"]);
const owner = z
  .string()
  .max(STRING_SHORT_MAX_LENGTH)
  .regex(/^github:[1-9][0-9]*:[1-9][0-9]*:[1-9][0-9]*$/);
const originalRef = z
  .string()
  .max(STRING_SHORT_MAX_LENGTH)
  .regex(/^github-asset:[1-9][0-9]*:[1-9][0-9]*:[1-9][0-9]*$/);
export const githubProgressSchema = z.strictObject({
  version: z.literal(1),
  backend: z.literal("github"),
  operation: digest,
  finding: findingSchema,
  scope: githubScopeSchema,
  owner: owner.nullable(),
  observed: snapshotSchema.nullable(),
  create: step,
  comment: step,
  commentId: z
    .string()
    .max(STRING_SHORT_MAX_LENGTH)
    .regex(/^github-comment:[1-9][0-9]*:[1-9][0-9]*$/)
    .nullable(),
  prepare: step,
  preparedReference: z
    .string()
    .max(STRING_MEDIUM_MAX_LENGTH)
    .regex(
      /^github-upload:[1-9][0-9]*:[1-9][0-9]*:quality-[a-f0-9]+-[1-9][0-9]*-[a-f0-9]{64}\.json$/,
    )
    .nullable(),
  publish: step,
  originalReference: originalRef.nullable(),
  originalDigest: digest,
  bytes: z.number().int().positive().max(DOCUMENT_BYTES),
  final: z.boolean(),
  pending: z.string().max(80).nullable(),
});
export type GitHubProgress = z.infer<typeof githubProgressSchema>;
export const githubOperationFor = (
  scope: GitHubScope,
  finding: Pick<Finding, "occurrence" | "originalDigest">,
) =>
  hash(
    boundedBytes({
      backend: "github",
      scope: githubScopeSchema.parse(scope),
      occurrence: finding.occurrence,
      digest: finding.originalDigest,
    }),
  );
export type GitHubCompletion = {
  state: "complete";
  backend: "github";
  scope: GitHubScope;
  owner: string;
  originalReference: string;
  digest: string;
  operation: string;
};
export class GitHubWriterAdapter
  implements WriterPort<GitHubScope, GitHubSnapshot, Issue, GitHubCompletion>
{
  backend = "github";
  get repository() {
    return this.config.repository;
  }
  constructor(
    private transport: GitHubTransport,
    private config: GitHubConfig,
    private retention?: GitHubRetention,
    private now?: () => number,
  ) {
    this.config = githubConfigSchema.parse(config);
  }
  private originalsStore() {
    return new GitHubOriginals(this.transport, this.config, this.retention, this.now);
  }
  operationFor = githubOperationFor;
  decode(value: unknown): GitHubProgress {
    const p = githubProgressSchema.parse(value);
    if (
      !isDeepStrictEqual(githubDestination(p.scope), this.config) ||
      p.operation !== githubOperationFor(p.scope, p.finding)
    )
      throw new WriterFault("progress-scope-mismatch");
    if (p.owner) ownerRef(p.owner, p.scope);
    for (const ref of [p.originalReference, p.preparedReference])
      if (
        ref &&
        !ref.startsWith(
          `${ref.startsWith("github-asset:") ? "github-asset" : "github-upload"}:${p.scope.repositoryId}:${p.scope.releaseId}:`,
        )
      )
        throw new WriterFault("progress-scope-mismatch");
    if (p.commentId && !p.commentId.startsWith(`github-comment:${p.scope.repositoryId}:`))
      throw new WriterFault("progress-scope-mismatch");
    return p;
  }
  encode(value: unknown) {
    return this.decode(value);
  }
  async scope(intent?: { saved: GitHubScope } | { fresh: true }): Promise<GitHubScope> {
    const destination = await resolveScope(this.transport, this.config);
    if (intent && "saved" in intent) {
      const saved = githubScopeSchema.parse(intent.saved);
      if (!isDeepStrictEqual(githubDestination(saved), destination))
        throw new WriterFault("progress-scope-mismatch");
      return saved;
    }
    if (!intent) return destination;
    const todo = (await lifecycleBinding(this.transport, destination)).find(
      (l) => l.name === "todo",
    );
    return githubScopeSchema.parse({ ...destination, todo });
  }
  id(issue: Issue) {
    return ownerId({ ...this.config, id: issue.native.id, number: issue.native.number });
  }
  snapshot(issue: Issue): GitHubSnapshot {
    const i = issue.native;
    return {
      title: i.title,
      description: i.body,
      state: i.state,
      stateReason: i.state_reason,
      labels: i.labels.map((l) => l.id).sort((a, b) => a - b),
      assignees: i.assignees.map((a) => a.id).sort((a, b) => a - b),
      milestone: i.milestone?.id ?? null,
      relations: issue.relations,
    };
  }
  originals(issue: Issue) {
    return issue.originals;
  }
  async read(id: string, scope: GitHubScope): Promise<Issue> {
    if (!isDeepStrictEqual(scope, await this.scope({ saved: scope })))
      throw new WriterFault("scope-changed");
    const ref = ownerRef(id, scope),
      native = validateIssue(
        await get(this.transport, `${repoPath(scope)}/issues/${ref.number}`),
        ref,
      );
    const selection = scope.selection;
    if (
      selection.kind === "issue"
        ? native.id !== selection.id || native.number !== selection.number
        : !native.labels.some((l) => l.id === selection.id && l.name === selection.name)
    )
      throw new WriterFault("owner-scope-changed");
    if (
      scope.todo &&
      native.labels.some((l) => l.id === scope.todo?.id && l.name !== scope.todo.name)
    )
      throw new WriterFault("owner-intent-changed");
    const store = this.originalsStore();
    return {
      native,
      description: native.body,
      relations: await relations(this.transport, native, ref),
      originals: store.originals(id, await store.list()),
    };
  }
  async issues(scope: GitHubScope) {
    await this.originalsStore().list();
    const rows =
      scope.selection.kind === "issue"
        ? [{ id: scope.selection.id, number: scope.selection.number }]
        : (
            await pages(
              this.transport,
              `${repoPath(scope)}/issues?state=all&labels=${encodeURIComponent(scope.selection.name)}`,
              issueSchema,
              scope,
            )
          ).filter((i) => i.pull_request === undefined);
    const result: Issue[] = [];
    for (const row of rows) {
      const id = ownerId({ ...scope, id: row.id, number: row.number });
      const selection = scope.selection;
      if (selection.kind === "label") {
        const listed = validateIssue(row, ownerRef(id, scope));
        if (
          !listed.labels.some((label) => label.id === selection.id && label.name === selection.name)
        )
          throw new WriterFault("owner-scope-changed");
      }
      result.push(await this.read(id, scope));
    }
    return result;
  }
  async create(scope: GitHubScope, title: string, description: string) {
    if (
      !isDeepStrictEqual(scope, await this.scope(scope.todo ? { fresh: true } : undefined)) ||
      scope.selection.kind !== "label"
    )
      throw new WriterFault("create-outside-scope");
    const reply = await this.transport.json("POST", `${repoPath(scope)}/issues`, {
      title,
      body: description,
      labels: [scope.selection.name, ...(scope.todo ? [scope.todo.name] : [])],
    });
    if (reply.status !== 201) throw new WriterFault("create-unconfirmed");
    const native = issueSchema.parse(reply.data),
      id = ownerId({ ...scope, id: native.id, number: native.number });
    validateIssue(native, ownerRef(id, scope));
    return id;
  }
  createdMatches(issue: Issue, title: string, description: string, scope: GitHubScope) {
    const snapshot = this.snapshot(issue);
    return (
      snapshot.title === title &&
      snapshot.description === description &&
      snapshot.state === "open" &&
      snapshot.stateReason === null &&
      snapshot.assignees.length === 0 &&
      snapshot.milestone === null &&
      scope.selection.kind === "label" &&
      isDeepStrictEqual(
        issue.native.labels.map(({ id, name }) => ({ id, name })).sort((a, b) => a.id - b.id),
        [
          { id: scope.selection.id, name: scope.selection.name },
          ...(scope.todo ? [scope.todo] : []),
        ].sort((a, b) => a.id - b.id),
      ) &&
      isDeepStrictEqual(snapshot.relations, {
        parent: null,
        children: [],
        blocks: [],
        blockedBy: [],
      })
    );
  }
  private commentId(id: number) {
    return `github-comment:${this.config.repositoryId}:${id}`;
  }
  async comments(owner: string) {
    const ref = ownerRef(owner, this.config),
      issueUrl = `${API}${repoPath(this.config)}/issues/${ref.number}`;
    const rows = await pages(
      this.transport,
      `${repoPath(this.config)}/issues/${ref.number}/comments`,
      z.object({
        id: nativeId,
        body: z.string().max(65536),
        issue_url: z.literal(issueUrl),
        url: z.string().url().max(URL_MAX_LENGTH),
      }),
      this.config,
    );
    return rows.map((c) => {
      if (c.url !== `${API}${repoPath(this.config)}/issues/comments/${c.id}`)
        throw new WriterFault("comment-scope-mismatch");
      return { id: this.commentId(c.id), body: c.body };
    });
  }
  async comment(owner: string, body: string) {
    await this.read(owner, await this.scope());
    const ref = ownerRef(owner, this.config),
      path = `${repoPath(this.config)}/issues/${ref.number}/comments`;
    const reply = await this.transport.json("POST", path, { body });
    if (reply.status !== 201) throw new WriterFault("comment-unconfirmed");
    const c = z
      .object({
        id: nativeId,
        body: z.literal(body),
        issue_url: z.literal(`${API}${repoPath(this.config)}/issues/${ref.number}`),
      })
      .parse(reply.data);
    return this.commentId(c.id);
  }
  sameReport(stored: string | null | undefined, intended: string) {
    return stored === intended;
  }
  async prepareOriginal(owner: string, _occurrence: string, original: Buffer, title: string) {
    return this.originalsStore().prepare(owner, original, title);
  }
  async publishOriginal(owner: string, reference: string, title: string) {
    return this.originalsStore().publish(owner, reference, title);
  }
  async verifyOriginal(reference: string, title: string, bytes: number, digest: string) {
    await this.originalsStore().verify(reference, title, bytes, digest);
  }
  async originalMetadata(progress: GitHubProgress) {
    const p = this.decode(progress);
    if (!p.originalReference) throw new WriterFault("original-unconfirmed");
    return this.originalsStore().verify(
      p.originalReference,
      `quality-original:${p.originalDigest}`,
      p.bytes,
      p.originalDigest,
    );
  }
  async verifyRelations(_issue: Issue, owner: string, observed: GitHubSnapshot) {
    const expected = ownerRef(owner, this.config);
    const checks = [
      ...(observed.relations.parent
        ? [{ ref: observed.relations.parent, reverse: "children" as const }]
        : []),
      ...observed.relations.children.map((ref) => ({ ref, reverse: "parent" as const })),
      ...observed.relations.blocks.map((ref) => ({ ref, reverse: "blockedBy" as const })),
      ...observed.relations.blockedBy.map((ref) => ({ ref, reverse: "blocks" as const })),
    ];
    for (const { ref, reverse } of checks) {
      z.object({ id: z.literal(ref.repositoryId) }).parse(
        await get(this.transport, `/repos/${ref.repository}`),
      );
      const native = validateIssue(
        await get(this.transport, `/repos/${ref.repository}/issues/${ref.number}`),
        ref,
      );
      const other = (await relations(this.transport, native, ref))[reverse];
      if (
        !(Array.isArray(other) ? other : other ? [other] : []).some((r) =>
          isDeepStrictEqual(r, expected),
        )
      )
        throw new WriterFault("relation-readback-incomplete");
    }
  }
  originalReport(reference: string | null) {
    return `Verified original release asset: ${reference}`;
  }
  complete(
    owner: string,
    originalReference: string,
    digest: string,
    operation: string,
    scope: GitHubScope,
  ): GitHubCompletion {
    return {
      state: "complete",
      backend: "github",
      scope,
      owner,
      originalReference,
      digest,
      operation,
    };
  }
  reason(error: unknown) {
    return error instanceof GitHubPending ? `github-${error.code}` : undefined;
  }
}
/** The shared driver owns all retries and checkpoints; this binding only speaks GitHub. */
export class GitHubQualityWriter extends TrackerQualityWriter<
  GitHubScope,
  GitHubSnapshot,
  Issue,
  GitHubCompletion
> {
  constructor(
    transport: GitHubTransport,
    config: GitHubConfig,
    directory: string,
    options: {
      retention?: GitHubRetention;
      now?: () => number;
      checkpoint?: (progress: GitHubProgress) => void;
    } = {},
  ) {
    super(
      new GitHubWriterAdapter(transport, config, options.retention, options.now),
      directory,
      options.checkpoint ? (p) => options.checkpoint?.(githubProgressSchema.parse(p)) : undefined,
    );
  }
}

export { GitHubPublicIntake, publicReportSchema } from "./quality-public-report";
