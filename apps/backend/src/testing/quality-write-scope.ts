import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { sourceSchema } from "@matchwire/evals/quality-artifacts";
import {
  inventorySchema,
  artifactReceiptSchema,
  type Inventory,
} from "@matchwire/evals/quality-outcomes";
import {
  githubConfigSchema,
  githubProgressSchema,
  type GitHubConfig,
  type GitHubWriterAdapter,
  githubAssetSchema,
} from "@matchwire/evals/quality-github-writer";
import {
  loadJson,
  readBytes,
  reserveStore,
  saveBytes,
  STORE_BYTES,
} from "@matchwire/evals/quality-storage";
import { inventoryDigest } from "./quality-diagnosis-checkpoint";
import {
  checkpointFilesSchema,
  collectCheckpointFiles,
  validateCheckpointFiles,
} from "./quality-write-checkpoint";

const id = z.number().int().positive().safe();
export const callerSchema = z.strictObject({
  workflowId: id,
  workflow: sourceSchema.shape.workflow,
  branch: sourceSchema.shape.branch,
  jobs: z.array(z.string().min(1).max(255)).min(1).max(8),
  producerShas: z.array(sourceSchema.shape.sha).min(1).max(100),
});
export type ScopeCaller = z.infer<typeof callerSchema>;
const retainedSchema = z.array(
  z.tuple([checkpointFilesSchema.keyType, checkpointFilesSchema.valueType]),
);
export const scopeSchema = z.strictObject({
  version: z.literal(1),
  config: githubConfigSchema,
  inventories: z.array(
    z.strictObject({
      inventory: inventorySchema,
      selected: sourceSchema.optional(),
      files: checkpointFilesSchema,
      unmaterialized: retainedSchema,
    }),
  ),
  owned: z.array(z.strictObject({ operation: z.string(), asset: githubAssetSchema })),
  manifests: z
    .array(
      z.strictObject({
        inventory: githubProgressSchema.shape.operation,
        artifact: artifactReceiptSchema,
      }),
    )
    .default([]),
  retired: z
    .array(
      z.strictObject({
        inventory: githubProgressSchema.shape.operation,
        content: githubProgressSchema.shape.operation,
        artifact: artifactReceiptSchema,
        assets: z.array(githubAssetSchema),
      }),
    )
    .default([]),
  deletes: z
    .array(z.strictObject({ asset: githubAssetSchema, confirmed: z.boolean() }))
    .default([]),
  history: z
    .strictObject({
      caller: callerSchema,
      complete: z.boolean(),
      runs: z.array(
        z.strictObject({
          id,
          number: id,
          attempt: id,
          publications: z.array(
            z.strictObject({ source: sourceSchema, receipt: artifactReceiptSchema.nullable() }),
          ),
        }),
      ),
    })
    .nullable(),
});
export type ScopeCheckpoint = z.infer<typeof scopeSchema>;
export function emptyScope(config: ScopeCheckpoint["config"]): ScopeCheckpoint {
  return {
    version: 1,
    config,
    inventories: [],
    owned: [],
    manifests: [],
    retired: [],
    deletes: [],
    history: null,
  };
}
export function validateScope(value: unknown, selected: GitHubConfig) {
  const scope = scopeSchema.parse(value);
  if (!isDeepStrictEqual(scope.config, selected)) throw new Error("restore-scope");
  const keys = new Set<string>();
  for (const entry of scope.inventories) {
    const key = inventoryDigest(entry.inventory);
    if (keys.has(key)) throw new Error("duplicate-scope-inventory");
    keys.add(key);
    validateCheckpointFiles(entry.files, entry.inventory, selected);
    for (const [name, content] of entry.unmaterialized)
      validateCheckpointFiles({ [name]: content }, entry.inventory, selected);
  }
  const progress = scope.inventories
    .flatMap((e) => [...Object.entries(e.files), ...e.unmaterialized])
    .filter(([name]) => name.startsWith("writer-"))
    .map(([, content]) => githubProgressSchema.parse(JSON.parse(content)));
  for (const owned of scope.owned) {
    if (
      !progress.some(
        (p) =>
          p.operation === owned.operation &&
          p.originalReference ===
            `github-asset:${scope.config.repositoryId}:${scope.config.releaseId}:${owned.asset.id}` &&
          p.bytes === owned.asset.size,
      )
    )
      throw new Error("scope-ownership-binding");
    if (
      owned.asset.url !==
      `https://api.github.com/repos/${scope.config.repository}/releases/assets/${owned.asset.id}`
    )
      throw new Error("scope-asset-binding");
  }
  for (const reference of [...scope.manifests, ...scope.retired])
    if (
      !keys.has(reference.inventory) ||
      reference.artifact.kind !== "quality-checkpoint" ||
      reference.artifact.source.repo !== scope.config.repository
    )
      throw new Error("scope-manifest-binding");
  for (const asset of [
    ...scope.retired.flatMap((r) => r.assets),
    ...scope.deletes.map((d) => d.asset),
  ])
    if (!scope.owned.some((o) => isDeepStrictEqual(o.asset, asset)))
      throw new Error("scope-lifecycle-ownership");
  return scope;
}
/** Retain conflicts until the caller can reconcile them; neither age nor selection retires entries. */
export function mergeScope(
  scope: ScopeCheckpoint,
  incoming: ScopeCheckpoint,
  retainConflicts = true,
) {
  if (!isDeepStrictEqual(scope.config, incoming.config)) throw new Error("scope-mismatch");
  for (const entry of incoming.inventories) {
    const existing = scope.inventories.find(
      (e) => inventoryDigest(e.inventory) === inventoryDigest(entry.inventory),
    );
    if (!existing) scope.inventories.push(structuredClone(entry));
    else {
      for (const [name, content] of Object.entries(entry.files)) {
        if (existing.files[name] === undefined) existing.files[name] = content;
        else if (retainConflicts && existing.files[name] !== content)
          existing.unmaterialized.push([name, content]);
      }
      existing.unmaterialized.push(...entry.unmaterialized);
    }
  }
  for (const owned of incoming.owned)
    if (!scope.owned.some((o) => isDeepStrictEqual(o, owned))) scope.owned.push(owned);
  for (const entry of incoming.manifests)
    if (!scope.manifests.some((e) => isDeepStrictEqual(e, entry)))
      scope.manifests.push(structuredClone(entry));
  for (const entry of incoming.retired)
    if (!scope.retired.some((e) => isDeepStrictEqual(e, entry)))
      scope.retired.push(structuredClone(entry));
  for (const entry of incoming.deletes) {
    const existing = scope.deletes.find((e) => e.asset.id === entry.asset.id);
    if (!existing) scope.deletes.push(structuredClone(entry));
    else if (!isDeepStrictEqual(existing.asset, entry.asset))
      throw new Error("delete-identity-conflict");
    else existing.confirmed ||= entry.confirmed;
  }
}
export function localScope(directory: string, selected: GitHubConfig) {
  const scope = emptyScope(selected);
  for (const name of readdirSync(directory)
    .filter((n) => /^quality-checkpoint-\d+-\d+-\d+\.json$/.test(n))
    .sort((a, b) => statSync(join(directory, b)).mtimeMs - statSync(join(directory, a)).mtimeMs)) {
    const saved = z
      .object({ payload: z.object({ qualityWrite: z.object({ scope: z.unknown().optional() }) }) })
      .parse(loadJson(join(directory, name)));
    if (saved.payload.qualityWrite.scope)
      mergeScope(scope, validateScope(saved.payload.qualityWrite.scope, selected), false);
  }
  return scope;
}
export function collectScope(
  scope: ScopeCheckpoint,
  directory: string,
  inventory: Inventory,
  selected: GitHubConfig,
) {
  if (!scope.inventories.some((e) => inventoryDigest(e.inventory) === inventoryDigest(inventory)))
    scope.inventories.push({ inventory, files: {}, unmaterialized: [] });
  for (const entry of scope.inventories) {
    const local = collectCheckpointFiles(directory, entry.inventory, selected);
    entry.files = { ...entry.files, ...local };
    entry.unmaterialized = entry.unmaterialized.filter(
      ([n, c], i, all) =>
        entry.files[n] !== c &&
        all.findIndex(([name, content]) => name === n && content === c) === i,
    );
  }
  if (scope.history && scope.inventories.some((e) => e.unmaterialized.length))
    scope.history.complete = false;
  return validateScope(scope, selected);
}
export function restoreScope(scope: ScopeCheckpoint, directory: string, selected: GitHubConfig) {
  validateScope(scope, selected);
  const files = new Map<string, string>();
  for (const entry of scope.inventories)
    for (const [name, content] of [...Object.entries(entry.files), ...entry.unmaterialized]) {
      if (
        (files.has(name) && files.get(name) !== content) ||
        (existsSync(join(directory, name)) &&
          readBytes(join(directory, name)).toString() !== content)
      ) {
        entry.unmaterialized.push([name, content]);
        throw new Error("restore-existing-progress-differs");
      }
      files.set(name, content);
    }
  for (const [name, content] of files) {
    const path = join(directory, name),
      bytes = Buffer.from(content);
    reserveStore(directory, path, bytes.length, STORE_BYTES);
    saveBytes(path, bytes);
  }
}
/** Only native list/GET/full-byte verification adds ownership; progress alone is protection. */
export async function observeScope(scope: ScopeCheckpoint, adapter: GitHubWriterAdapter) {
  for (const entry of scope.inventories)
    for (const [name, content] of Object.entries(entry.files)) {
      if (!name.startsWith("writer-")) continue;
      const p = githubProgressSchema.parse(JSON.parse(content));
      if (
        !p.originalReference ||
        scope.deletes.some((d) => d.confirmed && p.originalReference?.endsWith(`:${d.asset.id}`)) ||
        scope.owned.some(
          (o) => o.operation === p.operation && p.originalReference?.endsWith(`:${o.asset.id}`),
        )
      )
        continue;
      scope.owned.push({ operation: p.operation, asset: await adapter.originalMetadata(p) });
    }
}
