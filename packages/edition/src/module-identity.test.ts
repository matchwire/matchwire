import { afterEach, describe, expect, it, vi } from "vitest";
import { loadEdition } from "./loader";
import { type EditionRegistry, getEdition, getExtensionBundle } from "./registry";
import { editionMetadataSlot } from "./slots";
import type { HostServices } from "./slots/host";
import { loadInlineEdition, recordingHostServices, resetEditionState } from "./testing";

const FIXTURE_URL = new URL("./__fixtures__/register-fixture.mjs", import.meta.url).href;

afterEach(() => {
  resetEditionState();
  vi.resetModules();
});

describe("module identity under duplicate evaluation", () => {
  it("a re-evaluated module copy sees the same registration state (globalThis symbol backing)", async () => {
    await loadEdition({ env: { MW_EE_MODULE: FIXTURE_URL } });
    expect(getEdition()).toBe("ee");

    // Second, fresh evaluation of the package (vi.resetModules drops the module
    // cache) — the same duplication apps/web produces with a bundled copy plus
    // a `--import` preloaded copy in one process.
    vi.resetModules();
    const fresh = await import("./index");
    // Guard against a vacuous pass: this must be a genuinely distinct module
    // instance, or the shared-state assertion below proves nothing.
    expect(fresh.loadEdition).not.toBe(loadEdition);
    expect(fresh.getEdition()).toBe("ee");
    expect(fresh.hasExtension(fresh.editionMetadataSlot)).toBe(true);
    expect(fresh.getExtension(fresh.editionMetadataSlot)).toEqual({
      name: "@matchwire/register-fixture",
      version: "9.9.9",
    });
    // The fresh copy's loader call is the idempotent no-op, not a double load.
    await fresh.loadEdition({ env: { MW_EE_MODULE: FIXTURE_URL } });
    expect(fresh.getEdition()).toBe("ee");
  });

  it("a re-evaluated module copy's loader call hands its host to no one: the module keeps the first", async () => {
    const first = recordingHostServices();
    const second = recordingHostServices();
    const kept: HostServices[] = [];
    const importModule = async () => ({
      register: (registry: EditionRegistry, host: HostServices) => {
        registry.register(editionMetadataSlot, { name: "@matchwire/identity", version: "1.0.0" });
        kept.push(host);
      },
    });
    await loadEdition({ env: { MW_EE_MODULE: "test:host-identity" }, importModule, host: first });

    vi.resetModules();
    const fresh = await import("./index");
    expect(fresh.loadEdition).not.toBe(loadEdition);
    await fresh.loadEdition({
      env: { MW_EE_MODULE: "test:host-identity" },
      importModule,
      host: second,
    });
    // register ran once, in the first copy; the second copy's host was dropped.
    expect(kept).toHaveLength(1);
    expect(kept[0]).toBe(first);
    const error = new Error("reported from a task");
    kept[0]?.captureException(error);
    expect(first.calls).toEqual([{ method: "captureException", args: [error] }]);
    expect(second.calls).toEqual([]);
    expect(fresh.getEdition()).toBe("ee");
  });

  it("a re-evaluated module copy reads the same bundle array for the same slot id", async () => {
    const { declareExtensionSlot } = await import("./slots/slot");
    const slot = declareExtensionSlot<readonly { readonly name: string }[]>("test-bundle-identity");
    const bundle = [{ name: "contributed-once" }];
    await loadInlineEdition((registry: EditionRegistry) => {
      registry.register(editionMetadataSlot, { name: "@matchwire/identity", version: "1.0.0" });
      registry.register(slot, bundle);
    });
    expect(getExtensionBundle(slot)).toBe(bundle);

    vi.resetModules();
    const fresh = await import("./index");
    const freshSlots = await import("./slots/slot");
    expect(fresh.getExtensionBundle).not.toBe(getExtensionBundle);
    // The fresh copy derives its own descriptor object; only the key is shared.
    const freshSlot =
      freshSlots.declareExtensionSlot<readonly { readonly name: string }[]>("test-bundle-identity");
    expect(freshSlot).not.toBe(slot);
    expect(freshSlot.key).toBe(slot.key);
    expect(fresh.getExtensionBundle(freshSlot)).toBe(bundle);
    // An unregistered bundle slot is empty from the fresh copy too.
    expect(
      fresh.getExtensionBundle(freshSlots.declareExtensionSlot<readonly string[]>("test-absent")),
    ).toHaveLength(0);
  });
});
