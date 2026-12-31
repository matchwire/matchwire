import { STRING_SHORT_MAX_LENGTH, URL_MAX_LENGTH } from "@matchwire/schema";
import { z } from "zod";
import { sourceSchema } from "./quality-artifacts";
import { githubOwnerId, matchesGitHubIssue, parseGitHubOwnerId } from "./quality-github-identity";
import { API, get, nativeId, pages, type GitHubTransport } from "./quality-github-transport";
import { WriterFault } from "./quality-writer-contract";

const labelSchema = z.strictObject({ id: nativeId, name: z.string().min(1).max(100) });
const selection = z.union([
  z.strictObject({ kind: z.literal("label"), ...labelSchema.shape }),
  z.strictObject({ kind: z.literal("issue"), id: nativeId, number: nativeId }),
]);
export const githubConfigSchema = z.strictObject({
  repository: sourceSchema.shape.repo,
  repositoryId: nativeId,
  releaseId: nativeId,
  selection,
});
export const githubScopeSchema = githubConfigSchema.extend({
  todo: z.strictObject({ id: nativeId, name: z.literal("todo") }).optional(),
});
export function githubDestination(scope: GitHubScope): GitHubConfig {
  const { todo: _, ...destination } = githubScopeSchema.parse(scope);
  return githubConfigSchema.parse(destination);
}
export const githubReadScopeSchema = githubConfigSchema.omit({ releaseId: true });
export type GitHubReadScope = z.infer<typeof githubReadScopeSchema>;
export type GitHubScope = z.infer<typeof githubScopeSchema>;
export type GitHubConfig = z.infer<typeof githubConfigSchema>;
export const repoPath = (scope: GitHubReadScope) => `/repos/${scope.repository}`;
export const issueRefSchema = z.strictObject({
  repository: sourceSchema.shape.repo,
  repositoryId: nativeId,
  id: nativeId,
  number: nativeId,
});
export type IssueRef = z.infer<typeof issueRefSchema>;
export const ownerId = (ref: IssueRef) => githubOwnerId(ref);
export function ownerRef(value: string, scope: GitHubScope): IssueRef {
  const ref = parseGitHubOwnerId(value);
  if (!ref || ref.repositoryId !== scope.repositoryId)
    throw new WriterFault("owner-identity-mismatch");
  return issueRefSchema.parse({ repository: scope.repository, ...ref });
}
export const issueSchema = z.object({
  id: nativeId,
  node_id: z.string().min(1).max(STRING_SHORT_MAX_LENGTH),
  number: nativeId,
  url: z.string().url().max(URL_MAX_LENGTH),
  repository_url: z.string().url().max(URL_MAX_LENGTH),
  title: z.string().max(2048),
  body: z.string().max(65536).nullable(),
  state: z.enum(["open", "closed"]),
  state_reason: z.string().max(STRING_SHORT_MAX_LENGTH).nullable(),
  labels: z.array(z.object(labelSchema.shape)),
  assignees: z.array(z.object({ id: nativeId })),
  milestone: z.object({ id: nativeId }).nullable(),
  pull_request: z.unknown().optional(),
});
export type NativeIssue = z.infer<typeof issueSchema>;
export function validateIssue(value: unknown, ref: IssueRef) {
  const issue = issueSchema.parse(value);
  if (!matchesGitHubIssue(issue, ref)) throw new WriterFault("owner-identity-mismatch");
  return issue;
}
export async function resolveReadScope(transport: GitHubTransport, input: GitHubReadScope) {
  const scope = githubReadScopeSchema.parse(input),
    path = repoPath(scope);
  z.object({
    id: z.literal(scope.repositoryId),
    full_name: z.literal(scope.repository),
    archived: z.literal(false),
    has_issues: z.literal(true),
  }).parse(await get(transport, path));
  if (scope.selection.kind === "label") {
    const label = scope.selection;
    z.object({ id: z.literal(label.id), name: z.literal(label.name) }).parse(
      await get(transport, `${path}/labels/${encodeURIComponent(label.name)}`),
    );
  } else
    validateIssue(await get(transport, `${path}/issues/${scope.selection.number}`), {
      ...scope,
      ...scope.selection,
    });
  return scope;
}
export async function resolveScope(transport: GitHubTransport, input: GitHubConfig) {
  const scope = githubConfigSchema.parse(input),
    path = repoPath(scope);
  if (scope.selection.kind === "label" && scope.selection.name !== "quality-bug")
    throw new WriterFault("scope-not-bug-only");
  const { releaseId: _, ...readScope } = scope;
  await resolveReadScope(transport, readScope);
  const upload = `https://uploads.github.com${path}/releases/${scope.releaseId}/assets`;
  z.object({
    id: z.literal(scope.releaseId),
    url: z.literal(`${API}${path}/releases/${scope.releaseId}`),
    upload_url: z.literal(`${upload}{?name,label}`),
  }).parse(await get(transport, `${path}/releases/${scope.releaseId}`));
  return scope;
}

/** General selection has no release destination and does not admit PR URLs. */
export async function scopeFromUrl(transport: GitHubTransport, value: string) {
  const match =
    /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/(labels|issues)\/([^/?#]+)$/.exec(
      value,
    );
  if (!match || match[0] !== value) throw new WriterFault("scope-url-invalid");
  const repository = sourceSchema.shape.repo.parse(match[1]),
    path = `/repos/${repository}`;
  const repo = z
    .object({ id: nativeId, full_name: z.literal(repository) })
    .parse(await get(transport, path));
  let chosen: GitHubReadScope["selection"];
  if (match[2] === "labels") {
    const name = labelSchema.shape.name.parse(decodeURIComponent(match[3] ?? ""));
    const label = z
      .object(labelSchema.shape)
      .parse(await get(transport, `${path}/labels/${encodeURIComponent(name)}`));
    if (label.name !== name) throw new WriterFault("scope-label-mismatch");
    chosen = { kind: "label", ...label };
  } else {
    if (!/^[1-9][0-9]*$/.test(match[3] ?? "")) throw new WriterFault("scope-url-invalid");
    const number = nativeId.parse(Number(match[3]));
    const issue = issueSchema.parse(await get(transport, `${path}/issues/${number}`));
    chosen = { kind: "issue", id: issue.id, number };
  }
  return resolveReadScope(transport, { repository, repositoryId: repo.id, selection: chosen });
}

export const githubLifecycleLabels = {
  lifecycle: ["todo", "in-progress", "verification-pending", "verified"],
  order: ["foundation", "stage1", "mcp", "stage2", "stage3"],
  priority: ["priority:urgent", "priority:high", "priority:medium", "priority:low"],
  disposition: ["held", "needs-human"],
} as const;
type Label = z.infer<typeof labelSchema>;
export async function lifecycleBinding(transport: GitHubTransport, scope: GitHubReadScope) {
  const labels = await pages(
    transport,
    `${repoPath(scope)}/labels`,
    z.object(labelSchema.shape),
    scope,
  );
  if (
    new Set(labels.map((label) => label.name)).size !== labels.length ||
    new Set(labels.map((label) => label.id)).size !== labels.length ||
    githubLifecycleLabels.lifecycle.some((name) => !labels.some((label) => label.name === name))
  )
    throw new WriterFault("lifecycle-binding-unknown");
  return labels;
}
export function lifecycle(issue: NativeIssue, binding: Label[]) {
  const names = issue.labels.map((label) => label.name);
  if (
    new Set(names).size !== names.length ||
    new Set(issue.labels.map((label) => label.id)).size !== names.length ||
    issue.labels.some(
      (label) => !binding.some((native) => native.id === label.id && native.name === label.name),
    )
  )
    return null;
  const one = (group: readonly string[]) => names.filter((name) => group.includes(name));
  const state = one(githubLifecycleLabels.lifecycle),
    order = one(githubLifecycleLabels.order),
    priority = one(githubLifecycleLabels.priority);
  if (state.length !== 1 || order.length > 1 || priority.length > 1) return null;
  const rank = (group: readonly string[], selected: string | undefined) =>
    selected === undefined ? group.length : group.indexOf(selected);
  return {
    state: state[0],
    held: names.includes("held"),
    needsHuman: names.includes("needs-human"),
    buildOrder: rank(githubLifecycleLabels.order, order[0]),
    priority: rank(githubLifecycleLabels.priority, priority[0]),
  };
}

/** Native status is the driver's record of verification, not a prose evidence protocol. */
export async function readScopeReadiness(
  transport: GitHubTransport,
  input: GitHubReadScope,
  held: ReadonlySet<string> = new Set(),
) {
  const scope = await resolveReadScope(transport, input),
    path = repoPath(scope);
  const bindings = new Map<string, Label[]>([
    [scope.repository, await lifecycleBinding(transport, scope)],
  ]);
  const selected = scope.selection;
  const rows =
    selected.kind === "issue"
      ? [
          validateIssue(await get(transport, `${path}/issues/${selected.number}`), {
            ...scope,
            ...selected,
          }),
        ]
      : await pages(
          transport,
          `${path}/issues?state=all&labels=${encodeURIComponent(selected.name)}`,
          issueSchema,
          scope,
        );
  const candidates = [];
  for (const row of rows) {
    if (selected.kind === "label" && row.pull_request !== undefined) continue;
    const ref = {
      repository: scope.repository,
      repositoryId: scope.repositoryId,
      id: row.id,
      number: row.number,
    };
    const issue = validateIssue(row, ref),
      key = ownerId(ref),
      issueUrl = `https://github.com/${scope.repository}/issues/${row.number}`;
    if (
      selected.kind === "label" &&
      !issue.labels.some((label) => label.id === selected.id && label.name === selected.name)
    )
      throw new WriterFault("scope-label-mismatch");
    const state = lifecycle(issue, bindings.get(scope.repository) ?? []);
    const blockedBy = (await relations(transport, issue, ref)).blockedBy;
    let dependenciesComplete = true;
    for (const dependency of blockedBy) {
      if (!bindings.has(dependency.repository)) {
        const otherScope = {
          repository: dependency.repository,
          repositoryId: dependency.repositoryId,
          selection: { kind: "issue" as const, id: dependency.id, number: dependency.number },
        };
        await resolveReadScope(transport, otherScope);
        bindings.set(dependency.repository, await lifecycleBinding(transport, otherScope));
      }
      const native = validateIssue(
        await get(transport, `/repos/${dependency.repository}/issues/${dependency.number}`),
        dependency,
      );
      const status = lifecycle(native, bindings.get(dependency.repository) ?? []);
      if (
        native.state !== "closed" ||
        native.state_reason !== "completed" ||
        status?.state !== "verified" ||
        status.held
      )
        dependenciesComplete = false;
    }
    const reason: string | null = !state
      ? "lifecycle-unknown"
      : issue.state !== "open" ||
          state.state !== "todo" ||
          (issue.state_reason !== null && issue.state_reason !== "reopened")
        ? "not-todo"
        : state.held || held.has(key)
          ? "held"
          : !dependenciesComplete
            ? "dependencies-pending"
            : null;
    candidates.push({
      ref,
      key,
      issueUrl,
      title: issue.title,
      nativeState: issue.state,
      stateReason: issue.state_reason,
      dependenciesComplete,
      invocationHeld: held.has(key),
      ...state,
      blockedBy,
      eligible: reason === null,
      reason,
    });
  }
  candidates.sort(
    (a, b) =>
      Number(a.needsHuman ?? true) - Number(b.needsHuman ?? true) ||
      (a.buildOrder ?? 5) - (b.buildOrder ?? 5) ||
      (a.priority ?? 4) - (b.priority ?? 4) ||
      a.key.localeCompare(b.key),
  );
  return { scope, candidates };
}
export async function readScopeCandidates(
  transport: GitHubTransport,
  url: string,
  activity: (key: string, issueUrl: string) => Promise<string>,
  held: ReadonlySet<string> = new Set(),
) {
  const result = await readScopeReadiness(transport, await scopeFromUrl(transport, url), held);
  for (const candidate of result.candidates) {
    if (!candidate.eligible) continue;
    const verdict = await activity(candidate.key, candidate.issueUrl);
    if (verdict !== "absent" && verdict !== "stale") {
      candidate.eligible = false;
      candidate.reason = "activity-withheld";
    }
  }
  return { ...result, selected: result.candidates.find((row) => row.eligible) ?? null };
}

type WorkflowLabel =
  | (typeof githubLifecycleLabels.lifecycle)[number]
  | (typeof githubLifecycleLabels.disposition)[number];
const workflowNames: readonly string[] = [
  ...githubLifecycleLabels.lifecycle,
  ...githubLifecycleLabels.disposition,
];
const workflow = (labels: Label[]) => labels.filter((label) => workflowNames.includes(label.name));
const sameLabels = (a: Label[], b: Label[]) =>
  a.length === b.length &&
  a.every((label) => b.some((other) => label.id === other.id && label.name === other.name));
export type GitHubLifecycleIntent = {
  scope: GitHubReadScope;
  ref: IssueRef;
  before: Label[];
  steps: {
    method: "POST" | "DELETE";
    label: Label;
    status: "unexecuted" | "unknown" | "acknowledged";
  }[];
};
/** The driver confirms reservation ownership and retains this intent before advancing it. */
export async function prepareGitHubLifecycle(
  transport: GitHubTransport,
  ref: IssueRef,
  add: WorkflowLabel[],
  remove: WorkflowLabel[],
): Promise<GitHubLifecycleIntent> {
  const scope = await resolveReadScope(transport, {
    repository: ref.repository,
    repositoryId: ref.repositoryId,
    selection: { kind: "issue", id: ref.id, number: ref.number },
  });
  const binding = await lifecycleBinding(transport, scope);
  const issue = validateIssue(await get(transport, `${repoPath(scope)}/issues/${ref.number}`), ref);
  if (
    issue.state !== "open" ||
    !lifecycle(issue, binding) ||
    new Set([...add, ...remove]).size !== add.length + remove.length
  )
    throw new WriterFault("lifecycle-intent-invalid");
  const steps = [
    ...add.map((name) => ({ method: "POST" as const, name })),
    ...remove.map((name) => ({ method: "DELETE" as const, name })),
  ].map(({ method, name }) => {
    const label = binding.find((label) => label.name === name);
    if (
      !workflowNames.includes(name) ||
      !label ||
      issue.labels.some((row) => row.id === label.id) !== (method === "DELETE")
    )
      throw new WriterFault("lifecycle-intent-invalid");
    return { method, label, status: "unexecuted" as const };
  });
  const after = [
    ...issue.labels.filter((label) => !remove.includes(label.name as WorkflowLabel)),
    ...steps.filter((step) => step.method === "POST").map((step) => step.label),
  ];
  if (!lifecycle({ ...issue, labels: after }, binding))
    throw new WriterFault("lifecycle-intent-invalid");
  return { scope, ref, before: workflow(issue.labels), steps };
}
/** At most one native patch; unknown responses are read before any further write. */
export async function advanceGitHubLifecycle(
  transport: GitHubTransport,
  intent: GitHubLifecycleIntent,
) {
  await resolveReadScope(transport, intent.scope);
  const binding = await lifecycleBinding(transport, intent.scope);
  if (
    ![...intent.before, ...intent.steps.map((step) => step.label)].every((label) =>
      binding.some((row) => row.id === label.id && row.name === label.name),
    )
  )
    throw new WriterFault("lifecycle-binding-unknown");
  const path = `${repoPath(intent.scope)}/issues/${intent.ref.number}`;
  const read = async () => {
    const issue = validateIssue(await get(transport, path), intent.ref);
    if (issue.state !== "open") throw new WriterFault("lifecycle-native-state-changed");
    return workflow(issue.labels);
  };
  const changed = (labels: Label[], step: GitHubLifecycleIntent["steps"][number]) =>
    step.method === "POST"
      ? [...labels, step.label]
      : labels.filter((row) => row.id !== step.label.id);
  let expected = intent.before;
  for (const step of intent.steps) {
    const after = changed(expected, step);
    if (step.status === "acknowledged") {
      expected = after;
      continue;
    }
    const observed = await read();
    if (step.status === "unknown") {
      if (!sameLabels(observed, after)) throw new WriterFault("lifecycle-response-pending");
      step.status = "acknowledged";
    } else {
      if (!sameLabels(observed, expected)) throw new WriterFault("lifecycle-foreign-change");
      step.status = "unknown";
      const reply = await transport.json(
        step.method,
        `${path}/labels${step.method === "DELETE" ? `/${encodeURIComponent(step.label.name)}` : ""}`,
        step.method === "POST" ? { labels: [step.label.name] } : undefined,
      );
      if (reply.status !== 200 || !sameLabels(await read(), after))
        throw new WriterFault("lifecycle-response-pending");
      step.status = "acknowledged";
    }
    return { complete: intent.steps.every((step) => step.status === "acknowledged") };
  }
  if (!sameLabels(await read(), expected)) throw new WriterFault("lifecycle-foreign-change");
  return { complete: true };
}
export const relationSchema = z.strictObject({
  parent: issueRefSchema.nullable(),
  children: z.array(issueRefSchema),
  blocks: z.array(issueRefSchema),
  blockedBy: z.array(issueRefSchema),
});
export type Relations = z.infer<typeof relationSchema>;
export async function relations(
  transport: GitHubTransport,
  issue: NativeIssue,
  ref: IssueRef,
): Promise<Relations> {
  // GraphQL's explicit null distinguishes no parent from a REST 404/permission failure.
  const result = await transport.json("POST", "/graphql", {
    query:
      "query($id:ID!){node(id:$id){... on Issue{id parent{id number repository{nameWithOwner}}}}}",
    variables: { id: issue.node_id },
  });
  if (result.status !== 200) throw new WriterFault("relation-readback-incomplete");
  const parent = z
    .object({
      data: z.object({
        node: z.object({
          id: z.literal(issue.node_id),
          parent: z
            .object({
              id: z.string().min(1).max(STRING_SHORT_MAX_LENGTH),
              number: nativeId,
              repository: z.object({
                nameWithOwner: sourceSchema.shape.repo,
              }),
            })
            .nullable(),
        }),
      }),
      errors: z.never().optional(),
    })
    .parse(result.data).data.node.parent;
  const read = async (suffix: string) => {
    const rows = await pages(
      transport,
      `/repos/${ref.repository}/issues/${ref.number}/${suffix}`,
      issueSchema,
      ref,
    );
    const refs: IssueRef[] = [];
    for (const row of rows) {
      const url = new URL(row.repository_url);
      if (url.origin !== API || !url.pathname.startsWith("/repos/") || url.search || url.hash)
        throw new WriterFault("relation-readback-incomplete");
      const repository = sourceSchema.shape.repo.parse(url.pathname.slice(7));
      const repo = z
        .object({ id: nativeId, full_name: z.literal(repository) })
        .parse(await get(transport, `/repos/${repository}`));
      const other = { repository, repositoryId: repo.id, id: row.id, number: row.number };
      validateIssue(row, other);
      refs.push(other);
    }
    return refs.sort((a, b) => ownerId(a).localeCompare(ownerId(b)));
  };
  let parentRef: IssueRef | null = null;
  if (parent) {
    const repository = parent.repository.nameWithOwner;
    const repo = z
      .object({ id: nativeId, full_name: z.literal(repository) })
      .parse(await get(transport, `/repos/${repository}`));
    const native = issueSchema.parse(
      await get(transport, `/repos/${repository}/issues/${parent.number}`),
    );
    if (native.node_id !== parent.id) throw new WriterFault("relation-readback-incomplete");
    parentRef = { repository, repositoryId: repo.id, id: native.id, number: parent.number };
    validateIssue(native, parentRef);
  }
  return {
    parent: parentRef,
    children: await read("sub_issues"),
    blocks: await read("dependencies/blocking"),
    blockedBy: await read("dependencies/blocked_by"),
  };
}
