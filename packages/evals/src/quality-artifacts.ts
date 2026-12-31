import { STRING_SHORT_MAX_LENGTH, STRING_MEDIUM_MAX_LENGTH } from "@matchwire/schema";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  CapacityError,
  DOCUMENT_BYTES,
  limitsSchema,
  readBytes,
  reserveStore,
  type StorageLimits,
} from "./quality-storage";
import { jobSchema, runSchema, type Get } from "./quality-snapshot";

const id = z.number().int().positive().safe();
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export const sourceSchema = z.strictObject({
  repo: z
    .string()
    .max(STRING_SHORT_MAX_LENGTH)
    .regex(/^[\w.-]+\/[\w.-]+$/),
  branch: z.string().min(1).max(STRING_MEDIUM_MAX_LENGTH),
  workflow: z
    .string()
    .max(STRING_SHORT_MAX_LENGTH)
    .regex(/^[\w-]+\.yml$/),
  runId: id,
  attempt: id,
  jobId: id,
  sha,
});
export const envelopeSchema = z.strictObject({
  version: z.literal(1),
  kind: z.enum(["quality-evidence", "quality-checkpoint"]),
  source: sourceSchema,
  payload: z.json(),
});
export type Source = z.infer<typeof sourceSchema>;
export type Envelope = z.infer<typeof envelopeSchema>;
export type ArtifactReceipt = {
  id: number;
  digest: string;
  source: Source;
  kind: Envelope["kind"];
};
export const artifactSchema = z.object({
  id,
  name: z.string().max(STRING_MEDIUM_MAX_LENGTH),
  size_in_bytes: id,
  expired: z.boolean(),
  expires_at: z.iso.datetime(),
  digest: digest.nullable(),
  workflow_run: z.object({
    id,
    head_sha: sha,
    head_branch: z.string().max(STRING_MEDIUM_MAX_LENGTH),
    repository_id: id,
    head_repository_id: id,
  }),
});
export type Artifact = z.infer<typeof artifactSchema>;
/** A completed read proves a contradiction; acquisition failures never use this type. */
export class EvidenceMismatch extends Error {}
export const MAX_ARTIFACT_BYTES = DOCUMENT_BYTES;
export const artifactName = (kind: Envelope["kind"], source: Source) =>
  `${kind}-${source.runId}-${source.attempt}-${source.jobId}.json`;
export const hash = (body: Buffer) => `sha256:${createHash("sha256").update(body).digest("hex")}`;
export type Download = ((endpoint: string, timeout?: number) => Buffer) & {
  release?: (body: Buffer) => void;
};

/** A numeric REST artifact ID, never a name-selected gh run download. No ZIP is extracted. */
export const ghDownload = (endpoint: string, timeout = 30_000): Buffer =>
  execFileSync("gh", ["api", "--method", "GET", endpoint], {
    maxBuffer: MAX_ARTIFACT_BYTES,
    timeout,
    stdio: ["ignore", "pipe", "pipe"],
  });
export function listArtifacts(get: Get, repo: string, runId: number): Artifact[] {
  sourceSchema.shape.repo.parse(repo);
  id.parse(runId);
  const artifacts: Artifact[] = [];
  const seen = new Set<number>();
  let total: number | undefined;
  for (let page = 1; ; page++) {
    const result = z
      .object({
        total_count: z.number().int().nonnegative(),
        artifacts: z.array(artifactSchema).max(100),
      })
      .parse(get(`repos/${repo}/actions/runs/${runId}/artifacts?per_page=100&page=${page}`));
    if (total !== undefined && total !== result.total_count) {
      throw new Error("artifact-list-changed");
    }
    total = result.total_count;
    for (const row of result.artifacts) {
      if (seen.has(row.id) || row.workflow_run.id !== runId) {
        throw new Error("artifact-list-mismatch");
      }
      seen.add(row.id);
      artifacts.push(row);
    }
    if (artifacts.length === total) return artifacts;
    const isListIncomplete = artifacts.length > total || !result.artifacts.length || page >= 100;
    if (isListIncomplete) throw new Error("artifact-list-incomplete");
  }
}

/** Receipts come from trusted producer outputs, independently of the downloaded manifest. */
function authenticateArtifact(
  get: Get,
  receipt: ArtifactReceipt,
  now = Date.now(),
  storage?: StorageLimits,
) {
  const limits = limitsSchema.parse(storage);
  const source = sourceSchema.parse(receipt.source);
  id.parse(receipt.id);
  digest.parse(receipt.digest);
  const base = `repos/${source.repo}`;
  const repository = z.object({ id }).parse(get(base));
  const run = runSchema.parse(
    get(`${base}/actions/runs/${source.runId}/attempts/${source.attempt}`),
  );
  const isSourceMismatch =
    run.id !== source.runId ||
    run.run_attempt !== source.attempt ||
    run.head_sha !== source.sha ||
    run.head_branch !== source.branch ||
    run.path !== `.github/workflows/${source.workflow}` ||
    !["schedule", "workflow_dispatch"].includes(run.event);
  if (isSourceMismatch) throw new EvidenceMismatch("artifact-source-mismatch");
  const jobs = new Set<number>();
  let total: number | undefined;
  for (let page = 1; ; page++) {
    const result = z
      .object({ total_count: z.number().int().nonnegative(), jobs: z.array(jobSchema).max(100) })
      .parse(
        get(
          `${base}/actions/runs/${source.runId}/attempts/${source.attempt}/jobs?per_page=100&page=${page}`,
        ),
      );
    if (total !== undefined && total !== result.total_count) {
      throw new Error("artifact-jobs-changed");
    }
    total = result.total_count;
    for (const job of result.jobs) {
      if (job.run_id !== source.runId || job.run_attempt !== source.attempt || jobs.has(job.id)) {
        throw new Error("artifact-job-mismatch");
      }
      jobs.add(job.id);
    }
    if (jobs.size === total) break;
    if (!result.jobs.length || jobs.size > total || page >= 100)
      throw new Error("artifact-jobs-incomplete");
  }
  if (!jobs.has(source.jobId)) throw new EvidenceMismatch("artifact-job-missing");
  const artifacts = listArtifacts(get, source.repo, source.runId);
  const matching = artifacts.filter((a) => a.name === artifactName(receipt.kind, source));
  const artifact = matching[0];
  if (!matching.length) throw new EvidenceMismatch("artifact-not-found");
  if (
    matching.length !== 1 ||
    !artifact ||
    artifact.id !== receipt.id ||
    artifact.digest !== receipt.digest ||
    artifact.workflow_run.head_sha !== source.sha ||
    artifact.workflow_run.head_branch !== source.branch ||
    artifact.workflow_run.repository_id !== repository.id ||
    artifact.workflow_run.head_repository_id !== repository.id
  )
    throw new EvidenceMismatch("artifact-missing-or-mismatch");
  if (artifact.expired || Date.parse(artifact.expires_at) <= now)
    throw new EvidenceMismatch("artifact-expired");
  if (artifact.size_in_bytes > limits.maxDocumentBytes) throw new CapacityError();
  return { artifact, limits, source };
}

export function retrieveArtifact(
  get: Get,
  download: Download,
  receipt: ArtifactReceipt,
  directory: string,
  now = Date.now(),
  storage?: StorageLimits,
) {
  const { artifact, limits, source } = authenticateArtifact(get, receipt, now, storage);
  const base = `repos/${source.repo}`;
  mkdirSync(directory, { recursive: true });
  const path = join(directory, `${artifact.id}.json`);
  try {
    if (hash(readBytes(path, limits.maxDocumentBytes)) !== receipt.digest)
      throw new Error("foreign-copy");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  reserveStore(directory, path, artifact.size_in_bytes, limits.maxStoreBytes);
  const temporary = mkdtempSync(join(directory, ".partial-"));
  let body: Buffer | undefined;
  try {
    body = download(`${base}/actions/artifacts/${artifact.id}/zip`);
    if (body.length > limits.maxDocumentBytes) throw new CapacityError();
    if (body.length !== artifact.size_in_bytes) throw new Error("artifact-content-incomplete");
    if (hash(body) !== receipt.digest) throw new EvidenceMismatch("artifact-content-mismatch");
    // archive:false gives a raw single JSON file. ZIP/path/symlink payloads are rejected, never extracted.
    let envelope: Envelope;
    try {
      envelope = envelopeSchema.parse(JSON.parse(body.toString("utf8")));
    } catch {
      throw new EvidenceMismatch("artifact-envelope-mismatch");
    }
    if (
      envelope.kind !== receipt.kind ||
      JSON.stringify(envelope.source) !== JSON.stringify(source)
    )
      throw new EvidenceMismatch("artifact-manifest-mismatch");
    const staging = join(temporary, "verified.json");
    writeFileSync(staging, body, { mode: 0o600 });
    renameSync(staging, path);
    return { envelope, artifact, path };
  } finally {
    if (body) download.release?.(body);
    rmSync(temporary, { recursive: true, force: true });
  }
}
