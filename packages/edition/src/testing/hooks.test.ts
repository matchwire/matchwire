import { afterEach, describe, expect, it, vi } from "vitest";
import { getExtensionBundle, hasExtension } from "../registry";
import {
  type AfterCommitHook,
  type BeforeWriteHook,
  runAfterCommitHooks,
  runBeforeWriteHooks,
} from "../slots/hooks";
import { editionMetadataSlot } from "../slots/metadata";
import { declareExtensionSlot, type ExtensionBundleSlot } from "../slots/slot";
import {
  loadInlineEdition,
  oneAfterCommitHook,
  oneBeforeWriteHook,
  resetEditionState,
} from "../testing";

interface Input {
  readonly subjectId: string;
}
type Code = "refused-by-policy";

const METADATA = { name: "@matchwire/testing-hooks-test", version: "0.0.1" };
const FIRST: Input = { subjectId: "subject-1" };
const SECOND: Input = { subjectId: "subject-2" };

function declareBefore(id: string): ExtensionBundleSlot<BeforeWriteHook<Input, Code>> {
  return declareExtensionSlot(id);
}

function declareAfter(id: string): ExtensionBundleSlot<AfterCommitHook<Input>> {
  return declareExtensionSlot(id);
}

afterEach(() => {
  resetEditionState();
});

describe("oneBeforeWriteHook", () => {
  it("is named test-ee-before-write", () => {
    expect(oneBeforeWriteHook<Input>().id).toBe("test-ee-before-write");
  });

  it("plugged in: the slot has one item, the reader asks it and it records each input in order", async () => {
    const slot = declareBefore("test-fake-before-plugged");
    const fake = oneBeforeWriteHook<Input, Code>();
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, METADATA);
      registry.register(slot, [fake]);
    });
    expect(hasExtension(slot)).toBe(true);
    expect(getExtensionBundle(slot)).toHaveLength(1);
    expect(fake.calls).toEqual([]);
    expect(await runBeforeWriteHooks(slot, FIRST)).toEqual({ ok: true });
    expect(await runBeforeWriteHooks(slot, SECOND)).toEqual({ ok: true });
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[0]).toBe(FIRST);
    expect(fake.calls[1]).toBe(SECOND);
  });

  it("given a refusal, the reader returns that refusal", async () => {
    const slot = declareBefore("test-fake-before-refusal");
    const refusal = { ok: false, code: "refused-by-policy" } as const;
    const fake = oneBeforeWriteHook<Input, Code>(refusal);
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, METADATA);
      registry.register(slot, [fake]);
    });
    expect(await runBeforeWriteHooks(slot, FIRST)).toBe(refusal);
    expect(fake.calls).toEqual([FIRST]);
  });

  describe("not plugged in: the write is allowed", () => {
    it("a fake EE that registers metadata only", async () => {
      const slot = declareBefore("test-fake-before-metadata-only");
      await loadInlineEdition((registry) => {
        registry.register(editionMetadataSlot, METADATA);
      });
      expect(hasExtension(slot)).toBe(false);
      expect(await runBeforeWriteHooks(slot, FIRST)).toEqual({ ok: true });
    });
  });
});

describe("oneAfterCommitHook", () => {
  it("is named test-ee-after-commit", () => {
    expect(oneAfterCommitHook<Input>().id).toBe("test-ee-after-commit");
  });

  it("plugged in: the slot has one item, the reader runs it and it records each input in order", async () => {
    const slot = declareAfter("test-fake-after-plugged");
    const fake = oneAfterCommitHook<Input>();
    const onFailure = vi.fn();
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, METADATA);
      registry.register(slot, [fake]);
    });
    expect(hasExtension(slot)).toBe(true);
    expect(getExtensionBundle(slot)).toHaveLength(1);
    expect(fake.calls).toEqual([]);
    await runAfterCommitHooks(slot, FIRST, onFailure);
    await runAfterCommitHooks(slot, SECOND, onFailure);
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[0]).toBe(FIRST);
    expect(fake.calls[1]).toBe(SECOND);
    expect(onFailure).not.toHaveBeenCalled();
  });

  describe("not plugged in: nothing runs and nothing is reported", () => {
    it("a fake EE that registers metadata only", async () => {
      const slot = declareAfter("test-fake-after-metadata-only");
      const onFailure = vi.fn();
      await loadInlineEdition((registry) => {
        registry.register(editionMetadataSlot, METADATA);
      });
      expect(hasExtension(slot)).toBe(false);
      await expect(runAfterCommitHooks(slot, FIRST, onFailure)).resolves.toBeUndefined();
      expect(onFailure).not.toHaveBeenCalled();
    });
  });
});
