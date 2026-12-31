import { type ExportResult, ExportResultCode } from "@opentelemetry/core";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import {
  DELIVERING,
  ExportNotice,
  type ExporterLike,
  type NoticeState,
  noticeOf,
  noticingExporter,
} from "./export-notice";

/**
 * The two lines a running provider writes about its exports — when they start
 * failing and when they deliver again — read off a fake exporter whose
 * results the test hands in, and off the pure transition under a property.
 */

const failing = (reason: string) => `[observability] span export is failing: ${reason}`;
const recovered = (n: number) => `[observability] span export recovered after dropping ${n} spans`;

const SECRET = "connect ECONNREFUSED 10.1.2.3:4318 https://backend.example/v1/traces?token=secret";
/** An exporter's error as it arrives: the address and the answer on it, beside the `code` under test. */
const exportError = (code?: unknown) =>
  Object.assign(
    new Error(SECRET),
    { data: SECRET, address: "10.1.2.3", port: 4318 },
    code === undefined ? {} : { code },
  );

const SUCCESS: ExportResult = { code: ExportResultCode.SUCCESS };
const failed = (code?: unknown): ExportResult => ({
  code: ExportResultCode.FAILED,
  error: exportError(code),
});

type Span = { name: string };
const spans = (count: number): Span[] =>
  Array.from({ length: count }, (_, i) => ({ name: `s${i}` }));

/** An exporter that keeps every export's callback for the test to answer, and counts the two other calls. */
class FakeExporter implements ExporterLike<Span> {
  readonly pending: Array<{ spans: Span[]; callback: (result: ExportResult) => void }> = [];
  flushed = 0;
  shutdowns = 0;
  export(batch: Span[], callback: (result: ExportResult) => void): void {
    this.pending.push({ spans: batch, callback });
  }
  forceFlush(): Promise<void> {
    this.flushed += 1;
    return Promise.resolve();
  }
  shutdown(): Promise<void> {
    this.shutdowns += 1;
    return Promise.resolve();
  }
}

let warn: MockInstance<typeof console.warn>;
let fake: FakeExporter;
let notice: ExportNotice;
let wrapped: ExporterLike<Span>;
/** What the processor's callback received, in order. */
let delivered: ExportResult[];

beforeEach(() => {
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  fake = new FakeExporter();
  notice = new ExportNotice();
  wrapped = noticingExporter(fake, notice);
  delivered = [];
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** One export of `count` spans through the wrapper, answered by the fake with `result`. */
function exportAnswered(count: number, result: ExportResult): void {
  wrapped.export(spans(count), (received) => delivered.push(received));
  fake.pending.shift()?.callback(result);
}

const lines = () => warn.mock.calls.map(([line]) => line);

describe("noticingExporter — what it writes", () => {
  it("writes one line on the first failure, naming the reason, and nothing on the failures after it", () => {
    exportAnswered(3, failed("ECONNREFUSED"));
    expect(lines()).toEqual([failing("ECONNREFUSED")]);
    exportAnswered(4, failed("ECONNREFUSED"));
    exportAnswered(5, failed(503));
    exportAnswered(6, failed());
    expect(lines()).toEqual([failing("ECONNREFUSED")]);
  });

  it("writes the recovery line with the spans every failed export was handed, the first included", () => {
    exportAnswered(3, failed(401));
    exportAnswered(4, failed(401));
    exportAnswered(5, SUCCESS);
    expect(lines()).toEqual([failing("http 401"), recovered(7)]);
  });

  it("writes nothing while delivering, and starts the count over after a recovery", () => {
    exportAnswered(1, SUCCESS);
    exportAnswered(2, SUCCESS);
    expect(lines()).toEqual([]);
    exportAnswered(3, failed("ECONNRESET"));
    exportAnswered(4, SUCCESS);
    exportAnswered(5, failed("ECONNRESET"));
    exportAnswered(6, SUCCESS);
    expect(lines()).toEqual([
      failing("ECONNRESET"),
      recovered(3),
      failing("ECONNRESET"),
      recovered(5),
    ]);
  });

  it("names a failure without an error, and one whose code throws when read, as unknown", () => {
    exportAnswered(1, { code: ExportResultCode.FAILED });
    exportAnswered(1, SUCCESS);
    const throwing = Object.defineProperty(new Error(SECRET), "code", {
      get: () => {
        throw new Error(SECRET);
      },
    });
    exportAnswered(1, { code: ExportResultCode.FAILED, error: throwing });
    expect(lines()).toEqual([failing("unknown"), recovered(1), failing("unknown")]);
  });

  it("writes nothing of the error but its code", () => {
    exportAnswered(1, failed(401));
    exportAnswered(1, SUCCESS);
    for (const line of lines()) {
      expect(line).not.toContain("10.1.2.3");
      expect(line).not.toContain("4318");
      expect(line).not.toContain("backend.example");
      expect(line).not.toContain("secret");
    }
  });

  it("writes nothing once muted, whatever comes", () => {
    exportAnswered(1, failed(401));
    notice.mute();
    exportAnswered(2, SUCCESS);
    exportAnswered(3, failed("ECONNREFUSED"));
    exportAnswered(4, SUCCESS);
    expect(lines()).toEqual([failing("http 401")]);
  });

  it("writes nothing for the late result of an export that was running when the mute came", () => {
    wrapped.export(spans(2), (received) => delivered.push(received));
    notice.mute();
    const late = failed("ECONNREFUSED");
    fake.pending.shift()?.callback(late);
    expect(lines()).toEqual([]);
    expect(delivered).toEqual([late]);
  });

  it("hands every result to the processor's callback as it came, also when the console throws", () => {
    warn.mockImplementation(() => {
      throw new Error("the console is gone");
    });
    const first = failed(401);
    exportAnswered(1, first);
    exportAnswered(1, SUCCESS);
    expect(delivered).toEqual([first, SUCCESS]);
    expect(delivered[0]).toBe(first);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("hands the spans to the exporter as they are, and delegates forceFlush and shutdown once each", async () => {
    const batch = spans(2);
    wrapped.export(batch, () => {});
    expect(fake.pending[0]?.spans).toBe(batch);
    await wrapped.forceFlush?.();
    await wrapped.shutdown();
    expect(fake.flushed).toBe(1);
    expect(fake.shutdowns).toBe(1);
  });

  it("flushes an exporter that has no forceFlush as a no-op", async () => {
    const bare: ExporterLike<Span> = { export: () => {}, shutdown: () => Promise.resolve() };
    await expect(noticingExporter(bare, notice).forceFlush?.()).resolves.toBeUndefined();
  });
});

describe("noticeOf — over any sequence of results", () => {
  const arbitraryResult = fc.record({
    ok: fc.boolean(),
    count: fc.nat({ max: 600 }),
  });

  it("writes as many lines as the state switched, and each recovery counts the spans failed since the switch into failing", () => {
    fc.assert(
      fc.property(fc.array(arbitraryResult, { maxLength: 60 }), (results) => {
        let state: NoticeState = DELIVERING;
        const written: string[] = [];
        // The oracle: the state as a boolean, the spans failed since it last went false → true.
        let oracleFailing = false;
        let oracleDropped = 0;
        let switches = 0;
        const expectedRecoveries: number[] = [];
        for (const { ok, count } of results) {
          const next = noticeOf(state, ok ? SUCCESS : failed("ECONNREFUSED"), count);
          state = next.state;
          if (next.line !== undefined) written.push(next.line);

          if (ok && oracleFailing) {
            switches += 1;
            expectedRecoveries.push(oracleDropped);
            oracleFailing = false;
            oracleDropped = 0;
          } else if (!ok) {
            oracleDropped += count;
            if (!oracleFailing) {
              switches += 1;
              oracleFailing = true;
            }
          }
        }
        expect(written).toHaveLength(switches);
        expect(
          written
            .filter((line) => line.startsWith("[observability] span export recovered"))
            .map((line) => Number(/dropping (\d+) spans$/.exec(line)?.[1])),
        ).toEqual(expectedRecoveries);
        expect(state.failing).toBe(oracleFailing);
      }),
    );
  });
});
