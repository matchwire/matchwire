import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { config, nativeFixture } from "@matchwire/evals/quality-github-fixture";
import { GitHubWriterAdapter } from "@matchwire/evals/quality-github-writer";
import { STORE_BYTES } from "@matchwire/evals/quality-storage";
import {
  emptyScope,
  collectScope,
  observeScope,
  mergeScope,
  scopeSchema,
} from "./testing/quality-write-scope";
import { inventoryDigest } from "./testing/quality-diagnosis-checkpoint";
import {
  retireReferences,
  referenceDigest,
  scopeRetention,
  proofCapacity,
} from "./testing/quality-write-retention";
import {
  retentionFixture,
  retentionSource,
  retentionCaller,
} from "./testing/quality-retention-fixture";

test.each([
  "accepted",
  "selected",
  "pending",
  "unknown-operation",
  "corrupt",
  "missing",
  "partial",
  "expired",
  "shared",
  "capacity",
])("retirement requires entire collector/native evidence: %s", async (mode) => {
  const root = mkdtempSync(join(tmpdir(), "retire-proof-"));
  try {
    const nativeService = nativeFixture();
    const f = { ...retentionFixture(root, nativeService), native: nativeService };
    f.run(1);
    f.run(2);
    f.run(3);
    const t = f.trial(1),
      selected = f.trial(2),
      store = join(root, "store");
    const seeded = await f.seed(t, store),
      scope = emptyScope(config),
      adapter = new GitHubWriterAdapter(f.native.transport(), config);
    collectScope(scope, store, t.inventory, config);
    await observeScope(scope, adapter);
    scope.history = { caller: retentionCaller, complete: true, runs: [] };
    const manifest = structuredClone(seeded.manifest);
    if (mode === "partial") manifest.outcomes = [];
    const receipt = f.publish(90, {
      version: 1,
      kind: "quality-checkpoint",
      source: retentionSource(3),
      payload: { outcomeManifest: manifest },
    });
    scope.manifests.push({ inventory: inventoryDigest(t.inventory), artifact: receipt });
    if (mode === "pending" || mode === "unknown-operation") {
      const entry = scope.inventories[0]!;
      const name = Object.keys(entry.files)[0]!;
      entry.files[name] = JSON.stringify({
        ...seeded.progress,
        ...(mode === "pending" ? { pending: "unknown" } : { prepare: "unknown" }),
      });
    }
    if (mode === "corrupt") f.native.contents.set(301, Buffer.from("corrupt"));
    if (mode === "missing") f.native.assets.length = 0;
    if (mode === "expired") Object.assign(f.state.artifacts[3]![0]!, { expired: true });
    if (mode === "shared")
      scope.inventories.push({
        ...structuredClone(scope.inventories[0]!),
        inventory: {
          ...t.inventory,
          evidence: t.inventory.evidence.map((e) => ({ ...e, source: { ...e.source, runId: 2 } })),
          source: { ...t.inventory.source, runId: 2 },
        },
      });
    if (mode === "capacity") writeFileSync(join(store, "unknown"), Buffer.alloc(STORE_BYTES - 1));
    const before = readFileSync(join(store, `writer-${seeded.result.operation.slice(7)}.json`));
    await retireReferences(
      scope,
      mode === "selected" ? t.inventory : selected.inventory,
      store,
      f.get,
      f.download,
      adapter,
    );
    expect(scope.retired).toHaveLength(mode === "accepted" ? 1 : 0);
    expect(readFileSync(join(store, `writer-${seeded.result.operation.slice(7)}.json`))).toEqual(
      before,
    );
    if (mode === "accepted") {
      expect(scope.retired[0]?.assets).toEqual(f.native.assets);
      expect(scope.retired[0]?.content).toBe(referenceDigest(scope.inventories[0]!));
      const published = structuredClone(scope);
      scope.retired = [];
      expect(
        (
          await scopeRetention(
            scope,
            selected.inventory,
            () => published,
            () => {},
          ).view()
        ).protectedIds,
      ).toEqual([]);
      scope.inventories[0]!.selected = retentionSource(4);
      expect(
        (
          await scopeRetention(
            scope,
            selected.inventory,
            () => published,
            () => {},
          ).view()
        ).protectedIds,
      ).toContain(301);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("lifecycle merge preserves newer deletes, and the parent-store budget counts all bytes", async () => {
  const root = mkdtempSync(join(tmpdir(), "retire-state-"));
  try {
    const nativeService = nativeFixture();
    const f = { ...retentionFixture(root, nativeService), native: nativeService };
    f.run(1);
    const t = f.trial(1),
      store = join(root, "store");
    await f.seed(t, store);
    const scope = emptyScope(config);
    collectScope(scope, store, t.inventory, config);
    await observeScope(scope, new GitHubWriterAdapter(f.native.transport(), config));
    const asset = scope.owned[0]!.asset,
      old = structuredClone(scope);
    scope.deletes.push({ asset, confirmed: false });
    scope.deletes[0]!.confirmed = true;
    mergeScope(scope, old);
    expect(scope.deletes[0]!.confirmed).toBe(true);
    expect(
      scopeSchema.parse({ ...scope, deletes: undefined, retired: undefined, manifests: undefined })
        .deletes,
    ).toEqual([]);
    const empty = join(root, "capacity");
    mkdirSync(empty);
    mkdirSync(join(empty, ".quality-save-abandoned"));
    writeFileSync(join(empty, ".quality-save-abandoned", "stage"), Buffer.alloc(STORE_BYTES - 1));
    expect(proofCapacity(empty)).toBe(1);
    writeFileSync(join(empty, "unknown"), Buffer.alloc(1));
    expect(proofCapacity(empty)).toBe(0);
    writeFileSync(join(empty, "unknown"), Buffer.alloc(2));
    expect(() => proofCapacity(empty)).toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("mixed saved generations remain protected by the same retention view", async () => {
  const root = mkdtempSync(join(tmpdir(), "mixed-retention-"));
  try {
    const native = nativeFixture(),
      f = retentionFixture(root, native),
      scope = emptyScope(config);
    const store = join(root, "store"),
      trials = [f.trial(1), f.trial(2)];
    for (const [i, t] of trials.entries()) {
      const seeded = await f.seed(t, store, i === 0);
      expect(seeded.result.scope.todo !== undefined).toBe(i === 0);
      collectScope(scope, store, t.inventory, config);
    }
    await observeScope(scope, new GitHubWriterAdapter(native.transport(), config));
    const view = await scopeRetention(
      scope,
      trials[1]!.inventory,
      () => scope,
      () => {},
    ).view();
    expect(view.complete).toBe(false);
    expect(view.protectedIds.sort()).toEqual(native.assets.map((a) => a.id).sort());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
