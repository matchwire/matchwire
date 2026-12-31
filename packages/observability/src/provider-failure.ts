import { getOwnActiveSpan } from "./own-tracer";

/**
 * The provider's answer to a failed model call, on the span of the attempt
 * that failed: one word from a closed vocabulary, written where the call is
 * made. A call the provider refused for good is also reported, by that word
 * and the model's role, to the process's one listener — the error tracker.
 *
 * Consumer-safe by construction, the way `./lane-latency` is: this module
 * (the `@matchwire/observability/provider-failure` subpath) reaches ONLY
 * `@opentelemetry/api` — never the Node tracer SDK — so the package that
 * makes the model calls can depend on it and be run with no tracing at all.
 */

/** Span attribute: the word for what the provider answered to this attempt. */
export const PROVIDER_FAILURE_ATTRIBUTE = "mw.provider_failure";

/**
 * Every word the attribute can hold, as one pattern.
 *
 * - `provider_<status>` — the provider answered with that HTTP status.
 * - `provider_unreachable` — the call failed without an HTTP status.
 * - `degraded_response` — a success status whose body could not be read as
 *   the model's answer.
 */
export const PROVIDER_FAILURE_PATTERN =
  /^(?:provider_unreachable|degraded_response|provider_[1345]\d\d)$/;

/**
 * Write `word` on the span of this package's tracers that is active here —
 * the AI SDK's span for one attempt, when the call was given
 * `telemetrySettings()` — as {@link PROVIDER_FAILURE_ATTRIBUTE}.
 *
 * Only a word {@link PROVIDER_FAILURE_PATTERN} accepts is written: the value
 * is checked here, so nothing a provider wrote can reach the span through
 * this function, whatever the caller hands it. With no such span active —
 * tracing not running, or a call made without telemetry — nothing happens.
 * Total: it runs inside a `catch`, so it never throws.
 */
export function recordProviderFailure(word: string): void {
  try {
    if (typeof word !== "string" || !PROVIDER_FAILURE_PATTERN.test(word)) return;
    getOwnActiveSpan()?.setAttribute(PROVIDER_FAILURE_ATTRIBUTE, word);
  } catch {
    // The failure being named is the caller's to throw; this one is dropped.
  }
}

/** The text of the one event a refusal reaches the error tracker as: fixed, so nothing else can enter it. */
export const PROVIDER_REFUSAL_MESSAGE = "model call refused by the provider";

/** The model roles a refusal is reported under (ADR-0018's `fast`, `reasoning`), as one pattern. */
export const PROVIDER_REFUSAL_ROLE_PATTERN = /^(?:fast|reasoning)$/;

/** A word is reported at most once per this long, per process. */
export const PROVIDER_REFUSAL_INTERVAL_MS = 60 * 60 * 1000;

/** What a listener hears: the word, the role, and how many reports of the word were held back since the last one it heard. */
export interface ProviderRefusal {
  word: string;
  role: string;
  suppressed: number;
}

export type ProviderRefusalListener = (refusal: ProviderRefusal) => void;

interface RefusalSeat {
  listener: ProviderRefusalListener | undefined;
  now: () => number;
  /** Per word: when it was last handed to the listener, and how many were held back since. */
  windows: Map<string, { heardAt: number; suppressed: number }>;
}

/**
 * The seat lives on `globalThis` under a registered symbol, not in this
 * module: a process can load this file twice — the web server's instrument
 * file through `node_modules`, the app's bundle through its own copy — and a
 * listener registered by one copy has to hear a refusal reported by the
 * other, with one hour per word between them.
 */
const REFUSAL_SEAT = Symbol.for("@matchwire/observability/provider-refusal");

function refusalSeat(): RefusalSeat {
  const holder = globalThis as { [REFUSAL_SEAT]?: RefusalSeat };
  holder[REFUSAL_SEAT] ??= { listener: undefined, now: Date.now, windows: new Map() };
  return holder[REFUSAL_SEAT];
}

/**
 * Seat the process's one listener for refused model calls — the tier that
 * owns the error tracker registers it when it starts (ADR-0168). A second
 * registration replaces the first and starts every word's hour afresh.
 * `now` is the clock the hour is read from. Returns a function that removes
 * this listener, if it is still the seated one.
 */
export function onProviderRefusal(
  listener: ProviderRefusalListener,
  options: { now?: () => number } = {},
): () => void {
  const seat = refusalSeat();
  seat.listener = listener;
  seat.now = options.now ?? Date.now;
  seat.windows.clear();
  return () => {
    if (seat.listener !== listener) return;
    seat.listener = undefined;
    seat.windows.clear();
  };
}

/**
 * Report one model call the provider refused and no retry can help (ADR-0168).
 *
 * The listener hears the word and the role — nothing else, and only when the
 * word is one {@link PROVIDER_FAILURE_PATTERN} accepts and the role one
 * {@link PROVIDER_REFUSAL_ROLE_PATTERN} accepts, checked here whatever the
 * caller hands over. A word is heard at most once per
 * {@link PROVIDER_REFUSAL_INTERVAL_MS} in a process: a revoked key fails every
 * call of a night's scan, and one cause must not use up the tracker's quota.
 * The reports held back are counted onto the next one heard. With no listener
 * seated nothing happens. Total: it runs inside a `catch`, so it never throws.
 */
export function reportProviderRefusal(word: string, role: string): void {
  try {
    const seat = refusalSeat();
    const { listener } = seat;
    if (listener === undefined) return;
    if (typeof word !== "string" || !PROVIDER_FAILURE_PATTERN.test(word)) return;
    if (typeof role !== "string" || !PROVIDER_REFUSAL_ROLE_PATTERN.test(role)) return;
    const now = seat.now();
    const window = seat.windows.get(word);
    const elapsed = window === undefined ? undefined : now - window.heardAt;
    // A clock that went back counts as an hour gone by, never as a longer hold.
    if (
      window !== undefined &&
      elapsed !== undefined &&
      elapsed >= 0 &&
      elapsed < PROVIDER_REFUSAL_INTERVAL_MS
    ) {
      window.suppressed += 1;
      return;
    }
    seat.windows.set(word, { heardAt: now, suppressed: 0 });
    listener({ word, role, suppressed: window?.suppressed ?? 0 });
  } catch {
    // The refusal being reported is the caller's to throw; this one is dropped.
  }
}

/**
 * The capture context of a refusal's event, for an error tracker's
 * `captureMessage(PROVIDER_REFUSAL_MESSAGE, …)`: level `error`, the word and
 * the role as tags, the held-back count as a context. Nothing else.
 */
export function providerRefusalEvent({ word, role, suppressed }: ProviderRefusal) {
  return {
    level: "error" as const,
    tags: { provider_failure: word, model_role: role },
    contexts: { provider_refusal: { suppressed } },
  };
}
