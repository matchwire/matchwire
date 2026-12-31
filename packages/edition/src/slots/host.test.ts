import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostServices, type HostReportContext, type HostTracker } from "./host";

const TAGS = { source: "unit", attempt: 2, retried: false } as const;
const CONTEXTS = { run: { count: 3, ref: "ref-1" } } as const;

/** A tracker that records, answering with an event id the way an SDK does. */
function recordingTracker() {
  return {
    captureException: vi.fn((_error: unknown, _context?: HostReportContext) => "event-1"),
    captureMessage: vi.fn((_message: string, _context?: HostReportContext) => "event-2"),
  };
}

type ConsoleMethod = {
  [K in keyof Console]: Console[K] extends (...args: never[]) => unknown ? K : never;
}[keyof Console];

/**
 * Every console method except the two that write to standard error, spied and
 * silenced, plus the stream itself. The list is read off the console object,
 * not spelled: a write through `console.dir` or `console.table` is caught the
 * same way as one through `console.log`.
 */
function spyOnOutputs() {
  const others = (Object.keys(console) as ConsoleMethod[]).filter(
    (name) => typeof console[name] === "function" && name !== "error" && name !== "warn",
  );
  // Not vacuous: the enumeration really holds the standard-output writers.
  expect(others).toEqual(expect.arrayContaining(["log", "info", "debug", "dir", "table"]));
  const silent = others.map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
  return {
    error: vi.spyOn(console, "error").mockImplementation(() => {}),
    warn: vi.spyOn(console, "warn").mockImplementation(() => {}),
    stdout: vi.spyOn(process.stdout, "write").mockImplementation(() => true),
    /** How many calls reached any console method other than `error` and `warn`. */
    otherConsoleCalls: () => silent.reduce((count, spy) => count + spy.mock.calls.length, 0),
  };
}

/** Node reports an unhandled rejection only after the microtask queue drains. */
function drain(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createHostServices(tracker) — reports reach the tracker", () => {
  it("captureException hands over the same error and a copy holding the three keys", () => {
    const tracker = recordingTracker();
    const error = new Error("boom");
    const context: HostReportContext = { tags: TAGS, contexts: CONTEXTS, level: "warning" };
    createHostServices(tracker).captureException(error, context);
    expect(tracker.captureException).toHaveBeenCalledTimes(1);
    const [sentError, sentContext] = tracker.captureException.mock.calls[0] ?? [];
    expect(sentError).toBe(error);
    expect(sentContext).toEqual({ tags: TAGS, contexts: CONTEXTS, level: "warning" });
    expect(Object.keys(sentContext ?? {}).sort()).toEqual(["contexts", "level", "tags"]);
    // A copy: the module's own object never reaches the tracker.
    expect(sentContext).not.toBe(context);
    expect(sentContext?.tags).toBe(TAGS);
    expect(sentContext?.contexts).toBe(CONTEXTS);
    expect(tracker.captureMessage).not.toHaveBeenCalled();
  });

  it("captureMessage hands over the same message and a copy holding the three keys", () => {
    const tracker = recordingTracker();
    createHostServices(tracker).captureMessage("something is off", {
      tags: TAGS,
      contexts: CONTEXTS,
      level: "error",
    });
    expect(tracker.captureMessage).toHaveBeenCalledTimes(1);
    const [sentMessage, sentContext] = tracker.captureMessage.mock.calls[0] ?? [];
    expect(sentMessage).toBe("something is off");
    expect(sentContext).toEqual({ tags: TAGS, contexts: CONTEXTS, level: "error" });
    expect(Object.keys(sentContext ?? {}).sort()).toEqual(["contexts", "level", "tags"]);
    expect(tracker.captureException).not.toHaveBeenCalled();
  });

  it("an omitted context reaches the tracker as undefined", () => {
    const tracker = recordingTracker();
    const host = createHostServices(tracker);
    const error = new Error("bare");
    host.captureException(error);
    host.captureMessage("bare");
    expect(tracker.captureException.mock.calls).toEqual([[error, undefined]]);
    expect(tracker.captureMessage.mock.calls).toEqual([["bare", undefined]]);
  });

  it("only the keys that were given are copied", () => {
    const tracker = recordingTracker();
    const host = createHostServices(tracker);
    host.captureException(new Error("tags only"), { tags: TAGS });
    host.captureMessage("empty", {});
    expect(tracker.captureException.mock.calls[0]?.[1]).toEqual({ tags: TAGS });
    expect(Object.keys(tracker.captureException.mock.calls[0]?.[1] ?? {})).toEqual(["tags"]);
    expect(tracker.captureMessage.mock.calls[0]?.[1]).toEqual({});
  });

  it("keys outside the contract never reach the tracker", () => {
    const tracker = recordingTracker();
    const host = createHostServices(tracker);
    const leaning = {
      tags: TAGS,
      user: { id: "person-1" },
      extra: { body: "free text" },
      fingerprint: ["group-by-this"],
    } as HostReportContext;
    host.captureException(new Error("leaning on one SDK"), leaning);
    host.captureMessage("leaning on one SDK", leaning);
    for (const sent of [
      tracker.captureException.mock.calls[0]?.[1],
      tracker.captureMessage.mock.calls[0]?.[1],
    ]) {
      expect(sent).toEqual({ tags: TAGS });
      expect(sent).not.toHaveProperty("user");
      expect(sent).not.toHaveProperty("extra");
      expect(sent).not.toHaveProperty("fingerprint");
    }
  });

  it("a context that is not an object is dropped instead of thrown on", () => {
    const tracker = recordingTracker();
    const host = createHostServices(tracker);
    // A separately built module is a runtime boundary: its types are not ours.
    host.captureException(new Error("null context"), null as unknown as HostReportContext);
    host.captureMessage("level shorthand", "error" as unknown as HostReportContext);
    expect(tracker.captureException.mock.calls[0]?.[1]).toBeUndefined();
    expect(tracker.captureMessage.mock.calls[0]?.[1]).toBeUndefined();
  });

  it("the tracker's own methods are called on the tracker, so an SDK namespace or an instance both work", () => {
    const seen: unknown[] = [];
    const tracker: HostTracker = {
      captureException() {
        seen.push(this);
      },
      captureMessage() {
        seen.push(this);
      },
    };
    const host = createHostServices(tracker);
    host.captureException(new Error("this"));
    host.captureMessage("this");
    expect(seen).toEqual([tracker, tracker]);
    expect(seen[0]).toBe(tracker);
  });
});

describe("createHostServices(tracker) — the methods return nothing and never throw", () => {
  it("the tracker's event id is not returned", () => {
    const host = createHostServices(recordingTracker());
    expect(host.captureException(new Error("id"))).toBeUndefined();
    expect(host.captureMessage("id")).toBeUndefined();
  });

  it("a tracker that throws costs one console.error line and nothing else", () => {
    const outputs = spyOnOutputs();
    const failure = new Error("tracker is down");
    const host = createHostServices({
      captureException: () => {
        throw failure;
      },
      captureMessage: () => {
        throw failure;
      },
    });
    expect(host.captureException(new Error("lost"))).toBeUndefined();
    expect(outputs.error).toHaveBeenCalledTimes(1);
    expect(outputs.error.mock.calls[0]).toContain(failure);
    expect(host.captureMessage("lost")).toBeUndefined();
    expect(outputs.error).toHaveBeenCalledTimes(2);
    expect(outputs.stdout).not.toHaveBeenCalled();
  });

  it("a tracker that answers with a rejecting promise costs one console.error line and leaves no unhandled rejection", async () => {
    const outputs = spyOnOutputs();
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const failure = new Error("tracker rejected");
      // Plain functions, not vi.fn(): a spy would attach its own handlers to
      // the returned promise and hide exactly the rejection under test.
      let sent = 0;
      const host = createHostServices({
        captureException: async () => {
          sent += 1;
          throw failure;
        },
        captureMessage: async () => {
          sent += 1;
          throw failure;
        },
      });
      expect(host.captureException(new Error("lost"))).toBeUndefined();
      await drain();
      expect(outputs.error).toHaveBeenCalledTimes(1);
      expect(outputs.error.mock.calls[0]).toContain(failure);
      expect(host.captureMessage("lost")).toBeUndefined();
      await drain();
      expect(sent).toBe(2);
      expect(outputs.error).toHaveBeenCalledTimes(2);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("a context whose key cannot be read is that report's failure, not a throw", () => {
    const outputs = spyOnOutputs();
    const tracker = recordingTracker();
    const host = createHostServices(tracker);
    const failure = new Error("accessor");
    const hostile = {
      get tags(): never {
        throw failure;
      },
    } as HostReportContext;
    expect(host.captureException(new Error("lost"), hostile)).toBeUndefined();
    expect(tracker.captureException).not.toHaveBeenCalled();
    expect(outputs.error).toHaveBeenCalledTimes(1);
    expect(outputs.error.mock.calls[0]).toContain(failure);
  });

  it("does not wait for the tracker: the method has returned before a slow send settles", async () => {
    let settle: (() => void) | undefined;
    let settled = false;
    const host = createHostServices({
      captureException: () =>
        new Promise<void>((resolve) => {
          settle = () => {
            settled = true;
            resolve();
          };
        }),
      captureMessage: () => undefined,
    });
    expect(host.captureException(new Error("slow"))).toBeUndefined();
    expect(settled).toBe(false);
    settle?.();
    await drain();
    expect(settled).toBe(true);
  });
});

describe("createHostServices() — without a tracker, standard error only", () => {
  it("captureException writes the error to console.error, with the narrowed context when one is given", () => {
    const outputs = spyOnOutputs();
    const host = createHostServices();
    const error = new Error("to stderr");
    host.captureException(error);
    host.captureException(error, { tags: TAGS, extra: { body: "x" } } as HostReportContext);
    expect(outputs.error.mock.calls).toEqual([[error], [error, { tags: TAGS }]]);
    expect(outputs.warn).not.toHaveBeenCalled();
  });

  it("captureMessage writes to console.error at level error and to console.warn otherwise", () => {
    const outputs = spyOnOutputs();
    const host = createHostServices();
    host.captureMessage("as error", { level: "error" });
    host.captureMessage("as warning", { level: "warning" });
    host.captureMessage("as info", { level: "info" });
    host.captureMessage("no level", { tags: TAGS });
    host.captureMessage("no context");
    expect(outputs.error.mock.calls).toEqual([["as error", { level: "error" }]]);
    expect(outputs.warn.mock.calls).toEqual([
      ["as warning", { level: "warning" }],
      ["as info", { level: "info" }],
      ["no level", { tags: TAGS }],
      ["no context"],
    ]);
  });

  it("no method, at any level, writes to standard output", () => {
    const outputs = spyOnOutputs();
    const host = createHostServices();
    host.captureException(new Error("x"));
    host.captureException(new Error("x"), { tags: TAGS, contexts: CONTEXTS });
    for (const level of ["info", "warning", "error"] as const) {
      host.captureException(new Error("x"), { level });
      host.captureMessage("x", { level });
    }
    host.captureMessage("x");
    host.logger.warn("x", { detail: 1 });
    host.logger.error("x", { detail: 1 });
    // Not vacuous: the calls above did write somewhere.
    expect(outputs.error.mock.calls.length + outputs.warn.mock.calls.length).toBe(11);
    expect(outputs.otherConsoleCalls()).toBe(0);
    expect(outputs.stdout).not.toHaveBeenCalled();
  });

  it("a console that throws does not make a report throw", () => {
    const failure = new Error("console is broken");
    vi.spyOn(console, "error").mockImplementation(() => {
      throw failure;
    });
    vi.spyOn(console, "warn").mockImplementation(() => {
      throw failure;
    });
    const host = createHostServices();
    expect(host.captureException(new Error("x"))).toBeUndefined();
    expect(host.captureMessage("x")).toBeUndefined();
    expect(host.captureMessage("x", { level: "error" })).toBeUndefined();
  });

  it("returns nothing, like the connected services", () => {
    spyOnOutputs();
    const host = createHostServices();
    expect(host.captureException(new Error("x"))).toBeUndefined();
    expect(host.captureMessage("x")).toBeUndefined();
  });
});

describe("logger — the console, with or without a tracker", () => {
  it.each([
    ["with a tracker", () => createHostServices(recordingTracker())],
    ["without a tracker", () => createHostServices()],
  ])(
    "%s: warn and error reach console.warn and console.error with the same arguments",
    (_name, build) => {
      const outputs = spyOnOutputs();
      const host = build();
      const detail = { count: 2 };
      const cause = new Error("cause");
      host.logger.warn("careful", detail, 7);
      host.logger.error("failed", cause);
      expect(outputs.warn.mock.calls).toEqual([["careful", detail, 7]]);
      expect(outputs.warn.mock.calls[0]?.[1]).toBe(detail);
      expect(outputs.error.mock.calls).toEqual([["failed", cause]]);
      expect(outputs.error.mock.calls[0]?.[1]).toBe(cause);
      expect(outputs.otherConsoleCalls()).toBe(0);
      expect(outputs.stdout).not.toHaveBeenCalled();
    },
  );

  it("the logger never goes through the tracker", () => {
    spyOnOutputs();
    const tracker = recordingTracker();
    const host = createHostServices(tracker);
    host.logger.warn("careful");
    host.logger.error("failed");
    expect(tracker.captureException).not.toHaveBeenCalled();
    expect(tracker.captureMessage).not.toHaveBeenCalled();
  });

  it("a console that throws does not make the logger throw", () => {
    const failure = new Error("console is broken");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {
      throw failure;
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {
      throw failure;
    });
    const host = createHostServices(recordingTracker());
    expect(host.logger.warn("careful")).toBeUndefined();
    expect(host.logger.error("failed")).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("the console methods are looked up per call, so a spy installed after the host was built still sees them", () => {
    const host = createHostServices();
    const outputs = spyOnOutputs();
    host.logger.warn("late spy");
    host.captureMessage("late spy");
    expect(outputs.warn).toHaveBeenCalledTimes(2);
  });
});
