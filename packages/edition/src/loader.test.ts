import { afterEach, describe, expect, it, vi } from "vitest";
import { type EditionRegister, loadEdition } from "./loader";
import { type EditionRegistry, getEdition, getExtension, hasExtension } from "./registry";
import { editionMetadataSlot } from "./slots";
import type { HostServices } from "./slots/host";
import { editionState } from "./state";
import { recordingHostServices, resetEditionState } from "./testing";

const FIXTURE_URL = new URL("./__fixtures__/register-fixture.mjs", import.meta.url).href;
const MISSING_URL = new URL("./__fixtures__/does-not-exist.mjs", import.meta.url).href;

const METADATA = { name: "@matchwire/loader-test", version: "0.0.1" };

type ConsoleMethod = {
  [K in keyof Console]: Console[K] extends (...args: never[]) => unknown ? K : never;
}[keyof Console];

/** A module whose `register` registers metadata and hands its second argument to `seen`. */
function moduleKeepingHost(seen: (host: HostServices) => void): () => Promise<unknown> {
  const register: EditionRegister = (registry, host) => {
    registry.register(editionMetadataSlot, METADATA);
    seen(host);
  };
  return async () => ({ register });
}

afterEach(() => {
  resetEditionState();
  vi.restoreAllMocks();
});

describe("uninitialized reads", () => {
  it("edition/extension reads before loadEdition() are hard errors naming the boot procedure", () => {
    expect(() => getEdition()).toThrow(/loadEdition\(\) once during server boot/);
    expect(() => hasExtension(editionMetadataSlot)).toThrow(/loadEdition\(\)/);
    expect(() => getExtension(editionMetadataSlot)).toThrow(/loadEdition\(\)/);
  });
});

describe("community default", () => {
  it("unset MW_EE_MODULE initializes community without attempting any import", async () => {
    const importSpy = vi.fn();
    await loadEdition({ env: {}, importModule: importSpy });
    expect(importSpy).not.toHaveBeenCalled();
    expect(getEdition()).toBe("community");
    expect(hasExtension(editionMetadataSlot)).toBe(false);
  });

  it("empty MW_EE_MODULE behaves as unset", async () => {
    const importSpy = vi.fn();
    await loadEdition({ env: { MW_EE_MODULE: "" }, importModule: importSpy });
    expect(importSpy).not.toHaveBeenCalled();
    expect(getEdition()).toBe("community");
  });
});

describe("EE load", () => {
  it("really imports the configured specifier, runs its one-parameter register, flips to ee", async () => {
    // The fixture declares `register(registry)` only: a module written before
    // the host services existed boots unchanged.
    await loadEdition({ env: { MW_EE_MODULE: FIXTURE_URL } });
    expect(getEdition()).toBe("ee");
    expect(getExtension(editionMetadataSlot)).toEqual({
      name: "@matchwire/register-fixture",
      version: "9.9.9",
    });
  });

  it("a second call is a no-op (idempotent under dev re-evaluation)", async () => {
    await loadEdition({ env: { MW_EE_MODULE: FIXTURE_URL } });
    const importSpy = vi.fn();
    // Nothing is imported again and no double registration occurs — the second
    // call's options are ignored in favor of the completed first load.
    await loadEdition({ env: { MW_EE_MODULE: FIXTURE_URL }, importModule: importSpy });
    expect(importSpy).not.toHaveBeenCalled();
    expect(getEdition()).toBe("ee");
  });
});

describe("fail-fast on a configured module", () => {
  it("an unresolvable specifier fails the boot naming MW_EE_MODULE and the specifier", async () => {
    await expect(loadEdition({ env: { MW_EE_MODULE: MISSING_URL } })).rejects.toThrow(
      /MW_EE_MODULE is set but its module could not be imported/,
    );
    // No silent community fallback: the state stays uninitialized.
    expect(() => getEdition()).toThrow(/loadEdition\(\) was called but has not completed/);
  });

  it("a module without a register export fails the boot naming the contract", async () => {
    await expect(
      loadEdition({
        env: { MW_EE_MODULE: "test:no-register" },
        importModule: async () => ({ somethingElse: true }),
      }),
    ).rejects.toThrow(/does not export a register\(registry, host\) function/);
    expect(() => getEdition()).toThrow(/loadEdition\(\) was called but has not completed/);
  });

  it("a throwing register fails the boot with the cause attached", async () => {
    const boom = new Error("EE init failed");
    await expect(
      loadEdition({
        env: { MW_EE_MODULE: "test:throwing" },
        importModule: async () => ({
          register: () => {
            throw boom;
          },
        }),
      }),
    ).rejects.toMatchObject({
      message: expect.stringMatching(/threw while registering/),
      cause: boom,
    });
    expect(() => getEdition()).toThrow(/loadEdition\(\) was called but has not completed/);
  });

  it("register completing without edition metadata fails the boot", async () => {
    await expect(
      loadEdition({
        env: { MW_EE_MODULE: "test:no-metadata" },
        importModule: async () => ({ register: () => {} }),
      }),
    ).rejects.toThrow(/without registering edition metadata/);
    expect(() => getEdition()).toThrow(/loadEdition\(\) was called but has not completed/);
  });

  it("malformed edition metadata (empty name/version) fails the boot", async () => {
    await expect(
      loadEdition({
        env: { MW_EE_MODULE: "test:malformed-metadata" },
        importModule: async () => ({
          register: (registry: { register: (s: unknown, impl: unknown) => void }) => {
            registry.register(editionMetadataSlot, { name: "", version: 1 });
          },
        }),
      }),
    ).rejects.toThrow(/registered malformed edition metadata/);
    expect(() => getEdition()).toThrow(/loadEdition\(\) was called but has not completed/);
  });
});

describe("host services — the second argument of register", () => {
  it("register receives the very host the boot site passed", async () => {
    const host = recordingHostServices();
    let received: HostServices | undefined;
    await loadEdition({
      env: { MW_EE_MODULE: "test:host" },
      importModule: moduleKeepingHost((given) => {
        received = given;
      }),
      host,
    });
    expect(getEdition()).toBe("ee");
    expect(received).toBe(host);
    // Handing it over is all the loader does with it.
    expect(host.calls).toEqual([]);
  });

  it("an asynchronous register receives it too", async () => {
    const host = recordingHostServices();
    let received: HostServices | undefined;
    await loadEdition({
      env: { MW_EE_MODULE: "test:host-async" },
      importModule: async () => ({
        register: async (registry: EditionRegistry, given: HostServices) => {
          await new Promise((resolve) => setTimeout(resolve, 0));
          registry.register(editionMetadataSlot, METADATA);
          received = given;
        },
      }),
      host,
    });
    expect(received).toBe(host);
  });

  it("without a host, register receives services that write to standard error only", async () => {
    let received: HostServices | undefined;
    await loadEdition({
      env: { MW_EE_MODULE: "test:default-host" },
      importModule: moduleKeepingHost((given) => {
        received = given;
      }),
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // Every other console method, read off the object rather than spelled, so
    // a write through `console.dir` is caught like one through `console.log`.
    const others = (Object.keys(console) as ConsoleMethod[]).filter(
      (name) => typeof console[name] === "function" && name !== "error" && name !== "warn",
    );
    expect(others).toEqual(expect.arrayContaining(["log", "info", "debug", "dir", "table"]));
    const silent = others.map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    if (received === undefined) throw new Error("register did not receive a host");
    for (const level of ["info", "warning", "error"] as const) {
      received.captureException(new Error("x"), { level });
      received.captureMessage("x", { level });
    }
    received.captureException(new Error("x"));
    received.captureMessage("x");
    received.logger.warn("x");
    received.logger.error("x");
    expect(error.mock.calls.length + warn.mock.calls.length).toBe(10);
    for (const spy of silent) expect(spy).not.toHaveBeenCalled();
    expect(stdout).not.toHaveBeenCalled();
  });

  it("a community boot hands the host to no one and never calls it", async () => {
    const host = recordingHostServices();
    const importSpy = vi.fn();
    await loadEdition({ env: {}, importModule: importSpy, host });
    expect(importSpy).not.toHaveBeenCalled();
    expect(getEdition()).toBe("community");
    expect(host.calls).toEqual([]);
  });

  it("a later call's host reaches no one: register is not run again and reports stay with the first host", async () => {
    const first = recordingHostServices();
    const second = recordingHostServices();
    const kept: HostServices[] = [];
    const importModule = moduleKeepingHost((given) => {
      kept.push(given);
    });
    await loadEdition({ env: { MW_EE_MODULE: "test:first-wins" }, importModule, host: first });
    await loadEdition({ env: { MW_EE_MODULE: "test:first-wins" }, importModule, host: second });
    expect(kept).toHaveLength(1);
    expect(kept[0]).toBe(first);
    const error = new Error("reported after boot");
    kept[0]?.captureException(error);
    expect(first.calls).toEqual([{ method: "captureException", args: [error] }]);
    expect(second.calls).toEqual([]);
  });

  it("the host is not kept in the edition state", async () => {
    await loadEdition({
      env: { MW_EE_MODULE: "test:state" },
      importModule: moduleKeepingHost(() => {}),
      host: recordingHostServices(),
    });
    // Own keys of every kind — a symbol key or a non-enumerable one counts too.
    expect(Reflect.ownKeys(editionState())).toEqual(["edition", "loadPromise", "extensions"]);
    // Nor among the registrations, as an entry or hung on the map: metadata is all there is.
    expect([...editionState().extensions.keys()]).toEqual([editionMetadataSlot.key]);
    expect(Reflect.ownKeys(editionState().extensions)).toEqual([]);
  });
});
