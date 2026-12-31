import { type ExportResult, ExportResultCode } from "@opentelemetry/core";

/**
 * Why an export failed, from a closed vocabulary: `http <status>` when the
 * error's `code` is an HTTP status, the `code` itself when it is a Node error
 * code (`ECONNREFUSED`), `unknown` otherwise — also when reading the `code`
 * throws. Nothing else of the error is read: its message, stack and other
 * properties carry the backend's address and whatever the backend answered.
 */
export function failureReason(error: unknown): string {
  try {
    const code = (error as { code?: unknown } | null | undefined)?.code;
    if (typeof code === "number" && Number.isInteger(code) && code >= 100 && code <= 599) {
      return `http ${code}`;
    }
    if (typeof code === "string" && /^E[A-Z0-9_]+$/.test(code)) return code;
  } catch {}
  return "unknown";
}

/**
 * Where one provider's exports stand: delivering, or failing since some
 * export, with the number of spans handed to the exports that failed since.
 */
export type NoticeState = { failing: false } | { failing: true; dropped: number };

export const DELIVERING: NoticeState = { failing: false };

/**
 * One export's result against the state: the state after it and the line to
 * write, when the result moves the state. A line is written only on the two
 * moves — a failure while delivering names the reason; a success while failing
 * counts the spans the failed exports were handed. Pure, so a property test
 * can run any sequence of results through it.
 */
export function noticeOf(
  state: NoticeState,
  result: ExportResult,
  spanCount: number,
): { state: NoticeState; line?: string } {
  if (result.code === ExportResultCode.SUCCESS) {
    if (!state.failing) return { state };
    return {
      state: DELIVERING,
      line: `[observability] span export recovered after dropping ${state.dropped} spans`,
    };
  }
  if (state.failing) return { state: { failing: true, dropped: state.dropped + spanCount } };
  return {
    state: { failing: true, dropped: spanCount },
    line: `[observability] span export is failing: ${failureReason(result.error)}`,
  };
}

/**
 * The notice of one provider: holds the state, writes each line through
 * `console.warn` (stderr, the exit of the shutdown line), and goes silent once
 * muted — `shutdownObservability()` mutes it at the call, so the shutdown's
 * flush and the late result of an export still running then write nothing
 * here. A console that throws is swallowed; the state has already moved.
 */
export class ExportNotice {
  private state: NoticeState = DELIVERING;
  private muted = false;

  observe(result: ExportResult, spanCount: number): void {
    if (this.muted) return;
    const next = noticeOf(this.state, result, spanCount);
    this.state = next.state;
    if (next.line === undefined) return;
    try {
      console.warn(next.line);
    } catch {}
  }

  mute(): void {
    this.muted = true;
  }
}

/**
 * What a span exporter is to the processor that drives it, named here so one
 * decorator fits the exporter of either branch (each branch's exporter types
 * its spans from its own copy of the tracing SDK).
 */
export interface ExporterLike<Span> {
  export(spans: Span[], resultCallback: (result: ExportResult) => void): void;
  shutdown(): Promise<void>;
  forceFlush?(): Promise<void>;
}

/**
 * `exporter` with `notice` watching every export's result: the result is
 * observed first, then handed to the processor's callback as it came. The
 * exporter's callback is the one place both a failure and the success that
 * ends it arrive, which is what a recovery line needs. `forceFlush` and
 * `shutdown` are delegated as they are.
 */
export function noticingExporter<Span>(
  exporter: ExporterLike<Span>,
  notice: ExportNotice,
): ExporterLike<Span> {
  return {
    export(spans, resultCallback) {
      exporter.export(spans, (result) => {
        try {
          notice.observe(result, spans.length);
        } catch {}
        resultCallback(result);
      });
    },
    shutdown: () => exporter.shutdown(),
    forceFlush: () => exporter.forceFlush?.() ?? Promise.resolve(),
  };
}
