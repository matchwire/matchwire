import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  DOCUMENT_BYTES,
  readBytes,
  reserveStore,
  saveBytes,
  STORE_BYTES,
} from "@matchwire/evals/quality-storage";
import { GitHubWriterAdapter, type GitHubConfig } from "@matchwire/evals/quality-github-writer";
import type { Inventory } from "@matchwire/evals/quality-outcomes";
import { diagnosisSchema } from "./quality-diagnosis";
import { prOperation, prProgressSchema } from "./quality-pr-evidence";

export const checkpointFilesSchema = z.record(
  z.string().regex(/^(?:writer|diagnosis|pr)-[\w-]+\.json$/),
  z.string().max(DOCUMENT_BYTES),
);
/** Codec reads are offline: no checkpoint can confer native connection authority. */
export function checkpointBinding(name: string, content: string, selected: GitHubConfig | string) {
  const parsed: unknown = JSON.parse(content),
    repo = typeof selected === "string" ? selected : selected.repository;
  if (name.startsWith("writer-")) {
    if (typeof selected === "string") throw new Error("writer-config-required");
    const refuse = async () => {
      throw new Error("offline-codec");
    };
    const p = new GitHubWriterAdapter(
      { json: refuse, upload: refuse, download: refuse },
      selected,
    ).encode(parsed);
    if (
      name !== `writer-${p.operation.slice(7)}.json` ||
      p.finding.repository !== repo ||
      p.finding.originalDigest !== p.originalDigest
    )
      throw new Error("restore-scope");
    return { occurrence: p.finding.occurrence, digest: p.originalDigest, sha: p.finding.sourceSha };
  }
  if (name.startsWith("pr-")) {
    const p = prProgressSchema.parse(parsed);
    if (
      p.repository !== repo ||
      p.operation !== prOperation(repo, p.owner, p.occurrence, p.originalDigest) ||
      name !== `pr-${p.operation.slice(7)}.json`
    )
      throw new Error("restore-pr-scope");
    return { occurrence: p.occurrence, digest: p.originalDigest };
  }
  const d = diagnosisSchema.parse(parsed);
  if (
    name !== `diagnosis-${d.occurrence}-${d.mainSha ?? d.sourceSha}.json` ||
    d.origin.kind !== "github" ||
    d.origin.source.repo !== repo ||
    d.origin.digest !== d.original.digest
  )
    throw new Error("restore-diagnosis");
  return {
    occurrence: d.occurrence,
    digest: d.original.digest,
    sha: d.sourceSha,
    origin: d.origin,
  };
}
export function validateCheckpointFiles(
  files: Record<string, string>,
  inventory: Inventory,
  selected: GitHubConfig | string,
) {
  for (const [name, content] of Object.entries(checkpointFilesSchema.parse(files))) {
    if (Buffer.byteLength(content) > DOCUMENT_BYTES) throw new Error("restore-document-capacity");
    const binding = checkpointBinding(name, content, selected);
    const trial = inventory.trials.find(
      (t) => t.occurrence === binding.occurrence && t.digest === binding.digest,
    );
    const evidence = inventory.evidence.find((e) => e.id === trial?.artifactId);
    if (
      !trial ||
      ("sha" in binding && binding.sha !== inventory.source.sha) ||
      (binding.origin &&
        (!evidence ||
          binding.origin.artifactId !== evidence.id ||
          !isDeepStrictEqual(binding.origin.source, evidence.source)))
    )
      throw new Error("restore-inventory-binding");
  }
}
/** Validate the whole checkpoint before materializing any embedded document. */
export function restoreCheckpointFiles(
  files: Record<string, string>,
  inventory: Inventory,
  selected: GitHubConfig,
  directory: string,
) {
  validateCheckpointFiles(files, inventory, selected);
  for (const [name, content] of Object.entries(files)) {
    const path = join(directory, name);
    if (existsSync(path) && !readBytes(path).equals(Buffer.from(content)))
      throw new Error("restore-existing-progress-differs");
  }
  for (const [name, content] of Object.entries(files)) {
    const path = join(directory, name),
      bytes = Buffer.from(content);
    reserveStore(directory, path, bytes.length, STORE_BYTES);
    saveBytes(path, bytes);
  }
}
export function collectCheckpointFiles(
  directory: string,
  inventory: Inventory,
  selected: GitHubConfig,
) {
  const files: Record<string, string> = {};
  for (const name of readdirSync(directory).filter((n) =>
    /^(?:writer|diagnosis|pr)-[\w-]+\.json$/.test(n),
  )) {
    const content = readBytes(join(directory, name)).toString();
    const binding = checkpointBinding(name, content, selected);
    if (inventory.trials.some((t) => t.occurrence === binding.occurrence)) files[name] = content;
  }
  validateCheckpointFiles(files, inventory, selected);
  return files;
}

export function checkpointPages<T>(
  get: (path: string) => unknown,
  path: string,
  key: string,
  schema: z.ZodType<T>,
): T[] {
  const rows: T[] = [];
  let total: number | undefined;
  for (let page = 1; page <= 100; page++) {
    const result = z
      .object({ total_count: z.number().int().nonnegative().max(10000) })
      .catchall(z.unknown())
      .parse(get(`${path}?per_page=100&page=${page}`));
    const next = z.array(schema).max(100).parse(result[key]);
    if (total !== undefined && total !== result.total_count)
      throw new Error("history-pages-changed");
    total = result.total_count;
    rows.push(...next);
    if (rows.length === total) return rows;
    if (!next.length || rows.length > total) break;
  }
  throw new Error("history-pages-incomplete");
}

export function publicationJobs(get: (path: string) => unknown, base: string) {
  return checkpointPages(
    get,
    `${base}/jobs`,
    "jobs",
    z.object({ id: z.number().int().positive().safe(), name: z.string() }),
  );
}
