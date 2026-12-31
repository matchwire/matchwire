import type { HostServices } from "../slots/host";

/** One recorded call on {@link recordingHostServices}: which method, and the arguments as given. */
export interface RecordedHostCall {
  readonly method: "captureException" | "captureMessage" | "logger.warn" | "logger.error";
  readonly args: readonly unknown[];
}

/**
 * Host services that only remember: every call on the four methods is pushed
 * to `calls` as `{ method, args }`, in call order, and nothing is written to
 * the console. Pass it as `loadInlineEdition(register, { host })` and read
 * `calls` to pin what a fake EE module reported.
 *
 * `args` holds exactly what the caller passed — an omitted context is absent,
 * not `undefined`, and a given one is the caller's own object, unnarrowed.
 */
export function recordingHostServices(): HostServices & {
  readonly calls: readonly RecordedHostCall[];
} {
  const calls: RecordedHostCall[] = [];
  const record =
    (method: RecordedHostCall["method"]) =>
    (...args: unknown[]): void => {
      calls.push({ method, args });
    };
  return {
    captureException: record("captureException"),
    captureMessage: record("captureMessage"),
    logger: {
      warn: record("logger.warn"),
      error: record("logger.error"),
    },
    calls,
  };
}
