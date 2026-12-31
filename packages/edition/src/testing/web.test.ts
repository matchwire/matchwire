import { afterEach, describe, expect, it } from "vitest";
import { getExtensionBundle, hasExtension } from "../registry";
import { editionMetadataSlot } from "../slots/metadata";
import { declareExtensionSlot, type ExtensionBundleSlot } from "../slots/slot";
import { findRouteIntent, type RouteIntent } from "../slots/web";
import { loadInlineEdition, oneRouteIntent, resetEditionState } from "../testing";

interface Args {
  readonly formField: string;
}
interface Result {
  readonly saved: boolean;
}
type Intent = RouteIntent<Args, Result>;

const METADATA = { name: "@matchwire/testing-web-test", version: "0.0.1" };
const CORE_INTENTS = ["core-intent"];

function declare(id: string): ExtensionBundleSlot<Intent> {
  return declareExtensionSlot(id);
}

afterEach(() => {
  resetEditionState();
});

describe("oneRouteIntent", () => {
  it("is named test-ee-intent", () => {
    expect(oneRouteIntent<Args, Result>({ saved: true }).intent).toBe("test-ee-intent");
  });

  it("plugged in: the slot has one item and the reader hands back that very entry", async () => {
    const slot = declare("test-fake-intent-plugged");
    const fake = oneRouteIntent<Args, Result>({ saved: true });
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, METADATA);
      registry.register(slot, [fake]);
    });
    expect(hasExtension(slot)).toBe(true);
    expect(getExtensionBundle(slot)).toHaveLength(1);
    expect(findRouteIntent(slot, "test-ee-intent", CORE_INTENTS)).toBe(fake);
    expect(findRouteIntent(slot, "some-other-intent", CORE_INTENTS)).toBeUndefined();
  });

  it("handle resolves to the given result itself and records its arguments in call order", async () => {
    const slot = declare("test-fake-intent-calls");
    const result: Result = { saved: true };
    const fake = oneRouteIntent<Args, Result>(result);
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, METADATA);
      registry.register(slot, [fake]);
    });
    const first: Args = { formField: "first" };
    const second: Args = { formField: "second" };
    expect(fake.calls).toEqual([]);
    expect(await findRouteIntent(slot, "test-ee-intent", CORE_INTENTS)?.handle(first)).toBe(result);
    expect(await findRouteIntent(slot, "test-ee-intent", CORE_INTENTS)?.handle(second)).toBe(
      result,
    );
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[0]).toBe(first);
    expect(fake.calls[1]).toBe(second);
  });

  it("two fakes do not share their call records", async () => {
    const one = oneRouteIntent<Args, Result>({ saved: true });
    const other = oneRouteIntent<Args, Result>({ saved: false });
    await one.handle({ formField: "only-one" });
    expect(one.calls).toHaveLength(1);
    expect(other.calls).toHaveLength(0);
  });

  describe("not plugged in: the reader finds nothing under the fake's name", () => {
    it("a fake EE that registers metadata only", async () => {
      const slot = declare("test-fake-intent-metadata-only");
      await loadInlineEdition((registry) => {
        registry.register(editionMetadataSlot, METADATA);
      });
      expect(hasExtension(slot)).toBe(false);
      expect(findRouteIntent(slot, "test-ee-intent", CORE_INTENTS)).toBeUndefined();
    });
  });
});
