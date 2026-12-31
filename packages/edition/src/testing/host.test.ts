import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostServices } from "../slots/host";
import { recordingHostServices } from "../testing";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("recordingHostServices", () => {
  it("records every call on the four methods as { method, args }, in call order", () => {
    const host = recordingHostServices();
    const error = new Error("reported");
    const context = { tags: { source: "unit" }, level: "error" } as const;
    const detail = { count: 1 };
    host.captureException(error, context);
    host.logger.warn("careful", detail);
    host.captureMessage("something is off", context);
    host.logger.error("failed", error, 7);
    expect(host.calls).toEqual([
      { method: "captureException", args: [error, context] },
      { method: "logger.warn", args: ["careful", detail] },
      { method: "captureMessage", args: ["something is off", context] },
      { method: "logger.error", args: ["failed", error, 7] },
    ]);
    // The arguments are the caller's own objects, not copies.
    expect(host.calls[0]?.args[0]).toBe(error);
    expect(host.calls[0]?.args[1]).toBe(context);
    expect(host.calls[1]?.args[1]).toBe(detail);
  });

  it("an omitted context is absent from args, not recorded as undefined", () => {
    const host = recordingHostServices();
    const error = new Error("bare");
    host.captureException(error);
    host.captureMessage("bare");
    expect(host.calls.map((call) => call.args)).toEqual([[error], ["bare"]]);
    expect(host.calls.map((call) => call.args.length)).toEqual([1, 1]);
  });

  it("writes nothing to the console or to standard output", () => {
    const spies = (["error", "warn", "log", "info", "debug"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {}),
    );
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const host = recordingHostServices();
    host.captureException(new Error("quiet"), { level: "error" });
    host.captureMessage("quiet", { level: "error" });
    host.logger.warn("quiet");
    host.logger.error("quiet");
    expect(host.calls).toHaveLength(4);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(stdout).not.toHaveBeenCalled();
  });

  it("every method returns nothing", () => {
    const host = recordingHostServices();
    expect(host.captureException(new Error("x"))).toBeUndefined();
    expect(host.captureMessage("x")).toBeUndefined();
    expect(host.logger.warn("x")).toBeUndefined();
    expect(host.logger.error("x")).toBeUndefined();
  });

  it("each call builds its own record: two hosts do not share calls", () => {
    const first = recordingHostServices();
    const second = recordingHostServices();
    first.captureMessage("only in first");
    expect(first.calls).toHaveLength(1);
    expect(second.calls).toHaveLength(0);
  });

  it("is a HostServices: it can be passed wherever the real services go", () => {
    const host: HostServices = recordingHostServices();
    expect(Object.keys(host).sort()).toEqual([
      "calls",
      "captureException",
      "captureMessage",
      "logger",
    ]);
    expect(Object.keys(host.logger).sort()).toEqual(["error", "warn"]);
  });
});
