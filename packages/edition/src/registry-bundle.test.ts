import { afterEach, describe, expect, it } from "vitest";
import { loadEdition } from "./loader";
import { type EditionRegistry, getExtension, getExtensionBundle, hasExtension } from "./registry";
import { declareExtensionSlot, type ExtensionBundleSlot, editionMetadataSlot } from "./slots";
import { loadInlineEdition, resetEditionState } from "./testing";

interface Contribution {
  readonly name: string;
}

const METADATA = { name: "@matchwire/bundle-test", version: "0.0.1" };

afterEach(() => {
  resetEditionState();
});

describe("bundle slots (a slot whose value is one readonly array)", () => {
  it("one registration → has is true, and both reads return the registered array itself", async () => {
    const slot: ExtensionBundleSlot<Contribution> = declareExtensionSlot("test-bundle-roundtrip");
    const bundle: readonly Contribution[] = [{ name: "first" }, { name: "second" }];
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, METADATA);
      registry.register(slot, bundle);
    });
    expect(hasExtension(slot)).toBe(true);
    expect(getExtension(slot)).toBe(bundle);
    expect(getExtensionBundle(slot)).toBe(bundle);
    // Returned as registered: neither copied nor frozen on the way out.
    expect(Object.isFrozen(getExtensionBundle(slot))).toBe(false);
  });

  it("a second array for the same slot throws the registry's own sentence; the first stays", async () => {
    const slot: ExtensionBundleSlot<Contribution> = declareExtensionSlot("test-bundle-double");
    const first: readonly Contribution[] = [{ name: "first" }];
    let captured: EditionRegistry | undefined;
    await loadInlineEdition((registry) => {
      captured = registry;
      registry.register(editionMetadataSlot, METADATA);
      registry.register(slot, first);
    });
    expect(captured).toBeDefined();
    expect(() => captured?.register(slot, [{ name: "second" }])).toThrow(
      /Extension slot "test-bundle-double" is already registered/,
    );
    expect(getExtensionBundle(slot)).toBe(first);
    expect(getExtensionBundle(slot)).toHaveLength(1);
  });

  it("an unregistered slot reads as a frozen empty bundle, and has reports false", async () => {
    const slot: ExtensionBundleSlot<Contribution> = declareExtensionSlot("test-bundle-absent");
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, METADATA);
    });
    expect(hasExtension(slot)).toBe(false);
    const bundle = getExtensionBundle(slot);
    expect(Array.isArray(bundle)).toBe(true);
    expect(bundle).toHaveLength(0);
    expect(Object.isFrozen(bundle)).toBe(true);
  });

  it("community (no module configured) reads every bundle slot as empty", async () => {
    const slot: ExtensionBundleSlot<Contribution> = declareExtensionSlot("test-bundle-community");
    await loadEdition({ env: {} });
    expect(hasExtension(slot)).toBe(false);
    expect(getExtensionBundle(slot)).toHaveLength(0);
    expect(Object.isFrozen(getExtensionBundle(slot))).toBe(true);
  });

  it("a registered EMPTY array is a registration: has is true, the bundle has no items", async () => {
    const slot: ExtensionBundleSlot<Contribution> = declareExtensionSlot("test-bundle-empty");
    const bundle: readonly Contribution[] = [];
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, METADATA);
      registry.register(slot, bundle);
    });
    expect(hasExtension(slot)).toBe(true);
    expect(getExtensionBundle(slot)).toBe(bundle);
    expect(getExtensionBundle(slot)).toHaveLength(0);
  });

  it("a non-array registered value throws at the read, naming the slot", async () => {
    const slot: ExtensionBundleSlot<Contribution> = declareExtensionSlot("test-bundle-not-array");
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, METADATA);
      // A separately built module is a runtime boundary: its types are not ours.
      registry.register(slot, { name: "not-a-bundle" } as unknown as readonly Contribution[]);
    });
    expect(hasExtension(slot)).toBe(true);
    expect(() => getExtensionBundle(slot)).toThrow(
      /Extension slot "test-bundle-not-array" is read as a bundle but the registered value is not an array/,
    );
  });

  it("a read before loadEdition() is the same hard error as every other read", () => {
    const slot: ExtensionBundleSlot<Contribution> = declareExtensionSlot("test-bundle-unloaded");
    expect(() => getExtensionBundle(slot)).toThrow(/has not been initialized/);
  });
});
