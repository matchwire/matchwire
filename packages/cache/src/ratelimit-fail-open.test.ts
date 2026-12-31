import { afterEach, expect, it, vi } from "vitest";
import { createRateLimitFailOpenRecorder } from "./ratelimit-fail-open";

/**
 * A tracker that fails cannot change what the request gets: the recorder
 * neither throws nor leaves a rejection behind. The rest of the recorder —
 * what it writes, how often, with which count — is asked of the real backend
 * app and the real SDK in its app-ratelimit-fail-open-recorded.test.ts; a
 * tracker that throws is the one thing the real SDK does not do on request.
 */

afterEach(() => {
  vi.restoreAllMocks();
});

it.each([
  [
    "throws",
    () => {
      throw new Error("tracker broke");
    },
  ],
  ["answers a promise that rejects", () => Promise.reject(new Error("tracker broke"))],
])(
  "a tracker that %s is held inside, and the stderr record is still written",
  async (_label, capture) => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    try {
      // A plain function: a spy would itself take hold of the promise it is handed.
      let captures = 0;
      const recorder = createRateLimitFailOpenRecorder(
        (error) => [String(error)],
        () => {
          captures += 1;
          return capture();
        },
      );
      expect(() => recorder.storeFailed(new Error("redis unreachable"))).not.toThrow();
      expect(() => recorder.storeTimedOut()).not.toThrow();
      // Past the microtasks and one turn of the loop, where an unheld rejection is reported.
      await new Promise((resolve) => setImmediate(resolve));
      expect(rejections).toEqual([]);
      expect(captures).toBe(1);
      expect(stderr).toHaveBeenCalledOnce();
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  },
);
