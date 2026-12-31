import { lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { hash, retrieveArtifact, type Download } from "@matchwire/evals/quality-artifacts";
import { collectAndSave } from "@matchwire/evals/quality-collection";
import { manifestReceipt, manifestSchema, type Inventory } from "@matchwire/evals/quality-outcomes";
import { boundedBytes, reserveStore, STORE_BYTES } from "@matchwire/evals/quality-storage";
import {
  githubProgressSchema,
  type GitHubWriterAdapter,
  type GitHubRetention,
} from "@matchwire/evals/quality-github-writer";
import { inventoryDigest } from "./quality-diagnosis-checkpoint";
import { diagnosisSchema } from "./quality-diagnosis";
import { prProgressSchema } from "./quality-pr-evidence";
import type { ScopeCheckpoint } from "./quality-write-scope";

type Entry = ScopeCheckpoint["inventories"][number];
export const referenceDigest = (entry: Entry) =>
  hash(
    boundedBytes({
      inventory: entry.inventory,
      selected: entry.selected,
      files: Object.entries(entry.files).sort(([a], [b]) => a.localeCompare(b)),
    }),
  );
const progress = (entry: Entry) =>
  [...Object.entries(entry.files), ...entry.unmaterialized]
    .filter(([name]) => name.startsWith("writer-"))
    .map(([, content]) => githubProgressSchema.parse(JSON.parse(content)));
const terminal = (entry: Entry) =>
  !entry.unmaterialized.length &&
  Object.entries(entry.files).every(([name, content]) => {
    const value: unknown = JSON.parse(content);
    if (name.startsWith("writer-")) {
      const p = githubProgressSchema.parse(value);
      return (
        p.final &&
        !p.pending &&
        [p.create, p.comment, p.prepare, p.publish].every((step) => step !== "unknown")
      );
    }
    if (name.startsWith("pr-")) return prProgressSchema.parse(value).sent === "acknowledged";
    const d = diagnosisSchema.parse(value);
    return d.pending === "none" && d.classification !== "pending" && !d.cleanupParent;
  });
const assetId = (reference: string | null) => (reference ? Number(reference.split(":").at(-1)) : 0);
/** Budget the collector's owned subtree against every byte already retained by its parent. */
export function proofCapacity(directory: string) {
  reserveStore(directory, "", 0, STORE_BYTES);
  const size = (path: string): number =>
    readdirSync(path).reduce((sum, name) => {
      const file = join(path, name),
        stat = lstatSync(file);
      return sum + (stat.isDirectory() ? size(file) : stat.size);
    }, 0);
  return STORE_BYTES - size(directory);
}
/** Newly verified retirement remains protected until a later authenticated publication. */
export async function retireReferences(
  scope: ScopeCheckpoint,
  selected: Inventory,
  directory: string,
  get: (path: string) => unknown,
  download: Download,
  adapter: GitHubWriterAdapter,
) {
  if (!scope.history?.complete) return;
  for (const entry of scope.inventories) {
    const inventory = inventoryDigest(entry.inventory),
      content = referenceDigest(entry);
    if (
      inventory === inventoryDigest(selected) ||
      !terminal(entry) ||
      scope.retired.some((r) => r.inventory === inventory && r.content === content)
    )
      continue;
    const association = scope.manifests.find((m) => m.inventory === inventory);
    if (!association) continue;
    let temporary: string | undefined;
    try {
      const remaining = proofCapacity(directory);
      if (!remaining) throw new Error("proof-capacity");
      temporary = mkdtempSync(join(directory, ".quality-retirement-"));
      const limits = { maxStoreBytes: remaining };
      const receipt = manifestReceipt(
        get,
        download,
        association.artifact,
        entry.inventory,
        temporary,
        undefined,
        limits,
      );
      const collected = collectAndSave(get, download, {
        repo: scope.config.repository,
        branch: entry.inventory.source.branch,
        runId: entry.inventory.source.runId,
        directory: temporary,
        output: join(temporary, "collection.json"),
        evidence: entry.inventory.evidence,
        receipts: [receipt],
        limits,
      }).output.checkpoint.entries[receipt.key];
      if (!collected || collected.pending.length || !isDeepStrictEqual(collected.receipt, receipt))
        throw new Error("retirement-not-accepted");
      const downloaded = retrieveArtifact(
        get,
        download,
        association.artifact,
        temporary,
        undefined,
        limits,
      );
      const manifest = manifestSchema.parse(
        (downloaded.envelope.payload as { outcomeManifest?: unknown }).outcomeManifest,
      );
      const operations = progress(entry),
        assets: ScopeCheckpoint["owned"][number]["asset"][] = [];
      for (const outcome of manifest.outcomes.filter((o) => o.classification === "bug")) {
        const owner = outcome.owner;
        if (!owner || !("backend" in owner)) throw new Error("retirement-owner");
        const p = operations.find((p) => p.operation === owner.operation);
        if (
          !p ||
          p.originalReference !== owner.originalReference ||
          p.owner !== owner.issueId ||
          p.originalDigest !== owner.originalDigest ||
          !isDeepStrictEqual(p.scope, owner.scope)
        )
          throw new Error("retirement-operation");
        if (
          scope.inventories.some(
            (other) =>
              other !== entry &&
              progress(other).some((p) => p.originalReference === owner.originalReference),
          )
        )
          throw new Error("retirement-shared-reference");
        assets.push(await adapter.originalMetadata(p));
      }
      if (operations.some((p) => !assets.some((a) => a.id === assetId(p.originalReference))))
        throw new Error("retirement-unbound-operation");
      scope.retired.push({ inventory, content, artifact: association.artifact, assets });
    } catch {
      // Missing first acceptance or native bytes preserves protection, including expired evidence.
    } finally {
      if (temporary) rmSync(temporary, { recursive: true, force: true });
    }
  }
}

/** The caller supplies a fresh native-history read on every authorization boundary. */
export function scopeRetention(
  scope: ScopeCheckpoint,
  selected: Inventory,
  refresh: () => ScopeCheckpoint,
  persist: () => void,
): GitHubRetention {
  const view = async () => {
    const published = refresh(),
      protectedIds: number[] = [],
      pendingNames: string[] = [];
    for (const entry of scope.inventories) {
      const inventory = inventoryDigest(entry.inventory);
      const retired = published.retired.find(
        (r) => r.inventory === inventory && r.content === referenceDigest(entry),
      );
      const released = inventory !== inventoryDigest(selected) && terminal(entry) && !!retired;
      for (const p of progress(entry)) {
        if (!released && p.originalReference) protectedIds.push(assetId(p.originalReference));
        if (!released && p.preparedReference)
          pendingNames.push(p.preparedReference.split(":").at(-1) ?? "");
      }
    }
    // Remote-only or changed entries are protection, never silently omitted from the local view.
    for (const entry of published.inventories) {
      if (scope.inventories.some((e) => isDeepStrictEqual(e, entry))) continue;
      for (const p of progress(entry)) {
        if (p.originalReference) protectedIds.push(assetId(p.originalReference));
        if (p.preparedReference) pendingNames.push(p.preparedReference.split(":").at(-1) ?? "");
      }
    }
    return {
      complete:
        !!scope.history?.complete &&
        !!published.history?.complete &&
        !scope.inventories.some((e) => e.unmaterialized.length),
      owned: scope.owned
        .filter((o) => !scope.deletes.some((d) => d.confirmed && d.asset.id === o.asset.id))
        .map((o) => o.asset),
      protectedIds,
      pendingNames,
      unknownDeletes: scope.deletes.filter((d) => !d.confirmed).map((d) => d.asset.id),
    };
  };
  return {
    view,
    async intent(asset) {
      const current = await view();
      if (
        !current.complete ||
        current.protectedIds.includes(asset.id) ||
        current.pendingNames.includes(asset.name)
      )
        throw new Error("cleanup-protection-changed");
      scope.deletes.push({ asset, confirmed: false });
      persist();
    },
    async confirmed(id) {
      const entry = scope.deletes.find((d) => d.asset.id === id);
      if (!entry) throw new Error("cleanup-intent-missing");
      entry.confirmed = true;
      try {
        persist();
      } catch (error) {
        entry.confirmed = false;
        throw error;
      }
    },
  };
}
