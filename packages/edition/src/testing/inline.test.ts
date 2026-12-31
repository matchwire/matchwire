import { afterEach, describe, expect, it, vi } from "vitest";
import { type EditionRegister, loadEdition } from "../loader";
import { getEdition, getExtension, hasExtension } from "../registry";
import { editionMetadataSlot } from "../slots/metadata";
import { declareExtensionSlot } from "../slots/slot";
import type { HostServices } from "../slots/host";
import { loadInlineEdition, recordingHostServices, resetEditionState } from "../testing";

const METADATA = { name: "@matchwire/inline-test", version: "0.0.1" };

afterEach(() => {
  resetEditionState();
});

describe("loadInlineEdition", () => {
  it("boots as ee and what register registered is readable", async () => {
    const slot = declareExtensionSlot<{ readonly label: string }>("test-inline-roundtrip");
    const implementation = { label: "from-inline" };
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, METADATA);
      registry.register(slot, implementation);
    });
    expect(getEdition()).toBe("ee");
    expect(getExtension(slot)).toBe(implementation);
    expect(getExtension(editionMetadataSlot)).toBe(METADATA);
  });

  it("waits for an asynchronous register before it resolves", async () => {
    const slot = declareExtensionSlot<string>("test-inline-async");
    await loadInlineEdition(async (registry) => {
      registry.register(editionMetadataSlot, METADATA);
      await new Promise((resolve) => setTimeout(resolve, 0));
      registry.register(slot, "registered-late");
    });
    expect(getEdition()).toBe("ee");
    expect(getExtension(slot)).toBe("registered-late");
  });

  it("replaces an already decided community edition without a reset in between", async () => {
    await loadEdition({ env: {} });
    expect(getEdition()).toBe("community");
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, METADATA);
    });
    expect(getEdition()).toBe("ee");
  });

  it("a second boot leaves nothing of the first", async () => {
    const onlyInFirst = declareExtensionSlot<string>("test-inline-first-only");
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, METADATA);
      registry.register(onlyInFirst, "first");
    });
    expect(hasExtension(onlyInFirst)).toBe(true);
    const second = { name: "@matchwire/inline-test-second", version: "0.0.2" };
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, second);
    });
    expect(getEdition()).toBe("ee");
    expect(hasExtension(onlyInFirst)).toBe(false);
    expect(getExtension(editionMetadataSlot)).toBe(second);
  });

  it("a register that registers no metadata rejects with the loader's sentence", async () => {
    await expect(loadInlineEdition(() => {})).rejects.toThrow(
      /without registering edition metadata/,
    );
    expect(() => getEdition()).toThrow(/has not completed/);
  });

  it("a register that throws rejects with the loader's sentence and keeps the cause", async () => {
    const cause = new Error("register failed");
    const boot = loadInlineEdition(() => {
      throw cause;
    });
    await expect(boot).rejects.toThrow(/threw while registering/);
    await expect(boot).rejects.toHaveProperty("cause", cause);
  });

  it("malformed metadata rejects with the loader's sentence", async () => {
    await expect(
      loadInlineEdition((registry) => {
        registry.register(editionMetadataSlot, { name: "", version: "0.0.1" });
      }),
    ).rejects.toThrow(/registered malformed edition metadata/);
  });

  it("hands options.host to register as the same object, and what register reports lands in it", async () => {
    const host = recordingHostServices();
    let received: HostServices | undefined;
    const error = new Error("reported from register");
    await loadInlineEdition(
      (registry, given) => {
        registry.register(editionMetadataSlot, METADATA);
        received = given;
        given.captureException(error, { tags: { source: "inline" } });
      },
      { host },
    );
    expect(received).toBe(host);
    expect(host.calls).toEqual([
      { method: "captureException", args: [error, { tags: { source: "inline" } }] },
    ]);
  });

  it("without options, register receives the loader's default host (standard error only)", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      const reported = new Error("to standard error");
      await loadInlineEdition((registry, host) => {
        registry.register(editionMetadataSlot, METADATA);
        host.captureException(reported);
        host.captureMessage("to standard error");
      });
      expect(error.mock.calls).toEqual([[reported]]);
      expect(warn.mock.calls).toEqual([["to standard error"]]);
      expect(info).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
      expect(stdout).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("a second boot's register receives the second host, not the first", async () => {
    const first = recordingHostServices();
    const second = recordingHostServices();
    const received: HostServices[] = [];
    const register: EditionRegister = (registry, host) => {
      registry.register(editionMetadataSlot, METADATA);
      received.push(host);
    };
    await loadInlineEdition(register, { host: first });
    await loadInlineEdition(register, { host: second });
    expect(received).toEqual([first, second]);
    expect(received[1]).toBe(second);
  });

  it("a failed boot does not carry into the next one", async () => {
    await expect(loadInlineEdition(() => {})).rejects.toThrow();
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, METADATA);
    });
    expect(getEdition()).toBe("ee");
  });
});
