import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { envelopeSchema, sourceSchema } from "@matchwire/evals/quality-artifacts";
import {
  githubConfigSchema,
  lifecycle,
  lifecycleBinding,
  ownerId,
  ownerRef,
  readScopeReadiness,
} from "@matchwire/evals/quality-github-scope";
import { nativeId, type GitHubTransport } from "@matchwire/evals/quality-github-transport";
import { GitHubWriterAdapter, githubProgressSchema } from "@matchwire/evals/quality-github-writer";
import { STORE_BYTES } from "@matchwire/evals/quality-storage";
import {
  producerSchema,
  readEvidence,
  summarizeReplay,
  unreplayableReason,
  type ReplaySummary,
} from "./quality-admission";
import { MAX_RECORD_BYTES, type QualityRecord } from "./quality-record";
import { runQualityReplay } from "./quality-record-owner";

const progress = githubProgressSchema.shape;
const repairSchema = z.strictObject({
  destination: githubConfigSchema,
  owner: progress.owner.unwrap(),
  merge: z.strictObject({
    owner: progress.owner.unwrap(),
    repositoryId: nativeId,
    pull: nativeId,
    sha: sourceSchema.shape.sha,
  }),
  originals: z
    .array(
      z.strictObject({
        reference: progress.originalReference.unwrap(),
        digest: progress.originalDigest,
        bytes: progress.bytes,
        occurrence: z.uuid(),
      }),
    )
    .nonempty(),
});
type Repair = z.infer<typeof repairSchema>;

function discovery(bytes: Buffer, repository: string, occurrence: string) {
  const value: unknown = JSON.parse(bytes.toString());
  const envelope =
    typeof value === "object" && value && "kind" in value ? envelopeSchema.parse(value) : null;
  const producer = envelope && producerSchema.parse(envelope.payload);
  if (!producer && bytes.length > MAX_RECORD_BYTES) throw new Error("record-size");
  const record = readEvidence(producer ? producer.record : value);
  if (
    record.schemaVersion !== 2 ||
    record.sourceSha !== record.executionSha ||
    record.artifactId !== occurrence ||
    unreplayableReason(record)
  )
    throw new Error("not-discovery-evidence");
  if (envelope && producer) {
    const { source } = envelope;
    if (
      envelope.kind !== "quality-evidence" ||
      source.repo !== repository ||
      source.sha !== record.sourceSha ||
      source.attempt !== record.run.attempt ||
      source.runId !== producer.run.id ||
      source.jobId !== producer.job.id ||
      producer.run.name !== record.run.id ||
      producer.job.name !== record.run.job ||
      (producer.trialId && producer.trialId !== occurrence)
    )
      throw new Error("producer-binding-mismatch");
  }
  return record;
}

async function loadOriginals(
  transport: GitHubTransport,
  repair: Repair,
  listed: { id: string; title: string }[],
  stopped: () => boolean,
) {
  const { originals, destination } = repair;
  const remaining = new Map(listed.map(({ id, title }) => [id, title]));
  if (
    remaining.size !== listed.length ||
    listed.length !== originals.length ||
    new Set(originals.map((o) => o.occurrence)).size !== originals.length ||
    originals.reduce((n, o) => n + o.bytes, 0) > STORE_BYTES
  )
    throw new Error("original-inventory");
  for (const { reference, digest } of originals) {
    if (remaining.get(reference) !== `quality-original:${digest}`)
      throw new Error("original-mismatch");
    remaining.delete(reference);
  }

  // Keep precisely the bytes the writer verifies. A second download could differ.
  const records: QualityRecord[] = [];
  for (const { reference, digest, bytes, occurrence } of originals) {
    if (stopped()) throw new Error("budget-stop");
    let body: Buffer | undefined;
    const reader = new GitHubWriterAdapter(
      {
        ...transport,
        async download(path, maximum) {
          body = Buffer.from(await transport.download(path, maximum));
          return body;
        },
      },
      destination,
    );
    await reader.verifyOriginal(reference, `quality-original:${digest}`, bytes, digest);
    if (!body) throw new Error("missing-original");
    records.push(discovery(body, destination.repository, occurrence));
  }
  return records;
}

/** The caller has already confirmed the merge and owns this checkout and the repair. */
export async function replayGitHubRepair(
  input: Repair,
  options: {
    transport: GitHubTransport;
    checkout: string;
    databaseUrl: string;
    budgetMs: number;
    signal?: AbortSignal;
    held?: ReadonlySet<string>;
  },
) {
  const { checkout, databaseUrl, budgetMs, signal, held } = options;
  const deadline = performance.now() + budgetMs;
  const remaining = () => Math.floor(deadline - performance.now());
  const stopped = () => !!signal?.aborted || remaining() <= 0;
  // Stop before another page or download, including during scope and dependency reads.
  const transport: GitHubTransport = {
    async json(...args) {
      if (stopped()) throw new Error("budget-stop");
      return options.transport.json(...args);
    },
    async download(...args) {
      if (stopped()) throw new Error("budget-stop");
      return options.transport.download(...args);
    },
    async upload() {
      throw new Error("read-only");
    },
  };
  const results: ReplaySummary[] = [];
  const parsed = repairSchema.safeParse(input);
  if (!parsed.success) return { state: "pending", reason: "invalid-repair" } as const;
  const repair = parsed.data;
  const { destination, owner, merge } = repair;
  const pending = (reason: string) => ({
    state: "pending" as const,
    repair,
    results,
    reason: stopped() ? "budget-stop" : reason,
  });
  let stage = "scope";
  try {
    const ref = ownerRef(owner, destination);
    if (
      ownerId(ref) !== owner ||
      merge.owner !== owner ||
      merge.repositoryId !== destination.repositoryId
    )
      return pending("owner-mismatch");
    if (!Number.isSafeInteger(budgetMs) || budgetMs > 1800000 || stopped())
      return pending("budget-stop");
    const reader = new GitHubWriterAdapter(transport, destination);
    const issue = await reader.read(owner, destination);
    const status = lifecycle(issue.native, await lifecycleBinding(transport, destination));
    if (
      status?.state === "verified" &&
      issue.native.state === "closed" &&
      issue.native.state_reason === "completed"
    )
      return { state: "already-verified", owner } as const;
    if (
      status?.state !== "verification-pending" ||
      status.held ||
      status.needsHuman ||
      issue.native.state !== "open" ||
      (issue.native.state_reason !== null && issue.native.state_reason !== "reopened")
    )
      return pending("not-ready");
    const { candidates } = await readScopeReadiness(
      transport,
      {
        repository: ref.repository,
        repositoryId: ref.repositoryId,
        selection: { kind: "issue", id: ref.id, number: ref.number },
      },
      held,
    );
    const [row] = candidates;
    if (
      row?.key !== owner ||
      row.nativeState !== issue.native.state ||
      row.stateReason !== issue.native.state_reason ||
      row.state !== status.state ||
      row.held ||
      row.needsHuman ||
      row.invocationHeld ||
      !row.dependenciesComplete ||
      !isDeepStrictEqual(row.blockedBy, issue.relations.blockedBy)
    )
      return pending("not-ready");

    stage = "originals";
    const records = await loadOriginals(transport, repair, issue.originals, stopped);
    const current = await reader.read(owner, destination);
    if (
      !isDeepStrictEqual(issue.originals, current.originals) ||
      !isDeepStrictEqual(issue.native.labels, current.native.labels) ||
      issue.native.state !== current.native.state ||
      issue.native.state_reason !== current.native.state_reason ||
      !isDeepStrictEqual(issue.relations.blockedBy, current.relations.blockedBy)
    )
      return pending("read-changed");

    for (const record of records) {
      stage = "checkout";
      if (stopped()) return pending("budget-stop");
      if (
        !isAbsolute(checkout) ||
        execFileSync("git", ["rev-parse", "--show-prefix", "HEAD"], {
          cwd: checkout,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          timeout: Math.max(1, Math.min(5000, remaining())),
        }).trim() !== merge.sha
      )
        return pending("checkout");
      stage = "replay";
      if (stopped()) return pending("budget-stop");
      const raw = await runQualityReplay(record, merge.sha, {
        checkout,
        databaseUrl,
        signal,
        budgetMs: remaining(),
      });
      const summary = summarizeReplay(record, raw, merge.sha);
      results.push(summary);
      if (stopped()) return pending("budget-stop");
      if (!["passed", "expected_refusal", "expected_decline"].includes(summary.status))
        return pending(summary.status);
      if (!summary.completedChecks || summary.violations.length) return pending("incomplete");
    }
    return { state: "passed", repair, results } as const;
  } catch {
    return pending(stage);
  }
}
