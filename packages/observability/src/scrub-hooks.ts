/**
 * The fail-closed hooks a Sentry init wires: the scrubber (`./scrub.js`) behind
 * a guard that never lets an event leave unscrubbed.
 *
 * Why a guard at all: when a `beforeSend` / `beforeSendTransaction` hook
 * throws, the SDK (`@sentry/core`, `_processEvent`) drops the original event
 * and captures the thrown value as a NEW event marked internal — and that event
 * skips `beforeSend` and every event processor, while still carrying the
 * scope's breadcrumbs and `extra`, the very data the scrub failed on. When a
 * `beforeEnvelope` hook throws, the rejected `sendEnvelope` is picked up by the
 * SDK's unhandled-rejection integration and sent again, throwing again, until
 * the process dies. Neither failure can be caught from inside the scrubber's
 * pure contract, so the catch lives here, between the init and the scrubber.
 *
 * The same substitute is what the SDK sends when its own processing of an
 * event throws outside these hooks — an event processor or a
 * `postprocessEvent` listener: the catch in `_processEvent` captures the thrown
 * value as an event marked `{ type: "internal", handled: false }`, which skips
 * `beforeSend` while carrying the scope's breadcrumbs and `extra`. Its envelope
 * still passes `beforeEnvelope`, so that hook finds it by the mark — the only
 * place the SDK writes `internal` — and gives it `scrubSentryEvent`, the
 * scrub every other event gets in `beforeSend`, before it leaves. The event
 * itself, scrubbed, is what tells the operator the SDK failed: it keeps the
 * thrown value's type and stack. Mistaking an ordinary event for one only
 * scrubs it twice, which changes nothing.
 *
 * What happens on a throw: the event is dropped (`null`, which the SDK counts
 * under `before_send`) or the envelope is emptied (the transport sends nothing
 * for an envelope without items), and ONE report goes out through
 * `client.sendEvent` — the one path that skips scope merging, event processors
 * and these hooks, so the same failure cannot recur on the report. The report
 * holds constants only: no string of the failed event, no message or stack of
 * what was thrown. Everything it carries is listed in {@link ScrubFailureReport}.
 *
 * Browser-safe like the scrubber: this module imports `./scrub.js` and nothing
 * else — no SDK package, no Node builtin. The build keeps that import external
 * (`tsup.config.ts`) so `dist/scrub-hooks.js` loads `dist/scrub.js` by name,
 * which is what lets a test swap the scrubber alone (`testing/throwing-scrub.ts`).
 */
import {
  type EnvelopeTraceOwn,
  type ScrubbableEvent,
  type ScrubEnvelopeOptions,
  type ScrubEventOptions,
  scrubSentryEnvelope,
  scrubSentryEvent,
} from "./scrub.js";

/** The report's fixed message: the only free text it carries. */
export const SCRUB_FAILED_MESSAGE = "Sentry scrub failed; the event was dropped";

/** `tags.scrub_error` when the thrown value is not an `Error`. */
export const NON_ERROR = "non-error";

/** Which hook the scrub failed in. */
export type ScrubHookName = "beforeSend" | "beforeSendTransaction" | "beforeEnvelope";

/**
 * The one event a scrub failure sends. Constants and the init's own release
 * and environment — nothing from the failed event, the scope or the thrown
 * value beyond its class name.
 */
export interface ScrubFailureReport {
  event_id: string;
  /** Seconds since the epoch, the SDK's unit. */
  timestamp: number;
  level: "error";
  message: typeof SCRUB_FAILED_MESSAGE;
  tags: { scrub_hook: ScrubHookName; scrub_error: string };
  release: string | undefined;
  environment: string | undefined;
}

/**
 * The part of a Sentry client the hooks read: a send that bypasses event
 * processing, the options the init was given, and the DSN it sends to, parsed
 * — the report carries the release and environment, and an envelope header's
 * own trace record those two and the DSN's public key.
 */
export interface ScrubReportClient {
  sendEvent(event: ScrubFailureReport): void;
  getOptions(): { release?: string; environment?: string };
  getDsn(): { publicKey?: string } | undefined;
}

export interface ScrubHooksOptions {
  /**
   * The client to report through, read at failure time: when `Sentry.init`'s
   * options are built there is no client yet, so `() => Sentry.getClient()`.
   */
  client: () => ScrubReportClient | undefined;
  /** Passed through to the scrubber (`ScrubEventOptions`). */
  dropRequest?: ScrubEventOptions["dropRequest"];
  /**
   * Rebuild every envelope header's trace record from the client's own
   * release, environment and public key plus the received record's
   * closed-shape keys (`ScrubEnvelopeOptions.own`), read from the client as
   * the hook runs. For a server init, whose record the SDK copies from the
   * request's `baggage` header; a browser's record is its own.
   */
  ownEnvelopeTrace?: boolean;
}

export interface ScrubHooks {
  /** For `Sentry.init({ beforeSend })`: the scrubbed event, or `null` when the scrub threw. */
  beforeSend<E extends ScrubbableEvent>(event: E): E | null;
  /** For `Sentry.init({ beforeSendTransaction })`: likewise. */
  beforeSendTransaction<E extends ScrubbableEvent>(event: E): E | null;
  /**
   * For `client.on("beforeEnvelope", …)`: rewrites the envelope in place,
   * giving the SDK's substitute event, which skipped `beforeSend`, that
   * hook's scrub (module comment), and empties its items when the scrub
   * threw — or when the client's own values could not be read, with
   * `ownEnvelopeTrace`.
   */
  beforeEnvelope(envelope: unknown): void;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/**
 * Whether an envelope item's payload is the event the SDK captures when its
 * own processing of another event threw: an exception value whose mechanism
 * is `{ type: "internal", handled: false }`. The SDK's `__sentry__` mark rides
 * on the hint only and never reaches the wire, so the shape is all there is.
 */
function isSubstituteEvent(payload: unknown): payload is ScrubbableEvent {
  if (!isRecord(payload) || !isRecord(payload.exception)) return false;
  const { values } = payload.exception;
  if (!Array.isArray(values)) return false;
  return values.some(
    (value) =>
      isRecord(value) &&
      isRecord(value.mechanism) &&
      value.mechanism.type === "internal" &&
      value.mechanism.handled === false,
  );
}

/**
 * A random id in Sentry's spelling: 32 hex characters, no dashes. A browser
 * page outside a secure context has no `crypto.randomUUID` but does have
 * `crypto.getRandomValues`, as does every runtime this module loads in; with
 * neither the id is zeros rather than an exception out of a hook.
 */
function eventId(): string {
  const { crypto } = globalThis;
  if (typeof crypto?.randomUUID === "function") return crypto.randomUUID().replaceAll("-", "");
  const bytes = new Uint8Array(16);
  if (typeof crypto?.getRandomValues === "function") crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * The three hooks for one init. Every hook is synchronous, returns no promise
 * and lets no exception out — a rejected promise the SDK would drop silently,
 * and an exception it would send unscrubbed (module comment). A failure while
 * the report itself is being sent (its envelope passes `beforeEnvelope` too)
 * empties that envelope and sends no second report.
 */
export function scrubHooks(options: ScrubHooksOptions): ScrubHooks {
  let reporting = false;

  // Read as the hook runs, not when the hooks are made: at `Sentry.init`
  // there is no client yet. Without a client there are no own values, and the
  // rebuilt record holds the closed-shape keys alone.
  const envelopeOptions = (): ScrubEnvelopeOptions => {
    if (!options.ownEnvelopeTrace) return {};
    const client = options.client();
    if (client === undefined) return { own: {} };
    const { release, environment } = client.getOptions();
    const own: EnvelopeTraceOwn = { release, environment, public_key: client.getDsn()?.publicKey };
    return { own };
  };

  const report = (hook: ScrubHookName, thrown: unknown): void => {
    const client = options.client();
    if (client === undefined) return;
    const { release, environment } = client.getOptions();
    client.sendEvent({
      event_id: eventId(),
      timestamp: Date.now() / 1000,
      level: "error",
      message: SCRUB_FAILED_MESSAGE,
      tags: {
        scrub_hook: hook,
        scrub_error: thrown instanceof Error ? thrown.name : NON_ERROR,
      },
      release,
      environment,
    });
  };

  const failed = (hook: ScrubHookName, thrown: unknown): void => {
    if (reporting) return;
    reporting = true;
    try {
      report(hook, thrown);
    } catch {
      // The report is best effort: the event is already dropped, and a report
      // that cannot be sent must not become an exception the SDK would send.
    } finally {
      reporting = false;
    }
  };

  const eventHook =
    (hook: "beforeSend" | "beforeSendTransaction") =>
    <E extends ScrubbableEvent>(event: E): E | null => {
      try {
        return scrubSentryEvent(event, { dropRequest: options.dropRequest });
      } catch (thrown) {
        failed(hook, thrown);
        return null;
      }
    };

  // The SDK's substitute event skipped `beforeSend` (module comment): its
  // payload is replaced by what that hook would have returned. Every other
  // item is left to `scrubSentryEnvelope` and its own hook, by reference.
  const rescrubSubstitutes = (envelope: unknown): void => {
    if (!Array.isArray(envelope)) return;
    const items: unknown = envelope[1];
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (!Array.isArray(item)) continue;
      const [itemHeader, payload] = item as unknown[];
      if (isRecord(itemHeader) && itemHeader.type === "event" && isSubstituteEvent(payload)) {
        item[1] = scrubSentryEvent(payload, { dropRequest: options.dropRequest });
      }
    }
  };

  return {
    beforeSend: eventHook("beforeSend"),
    beforeSendTransaction: eventHook("beforeSendTransaction"),
    beforeEnvelope(envelope) {
      try {
        scrubSentryEnvelope(envelope, envelopeOptions());
        rescrubSubstitutes(envelope);
      } catch (thrown) {
        // An envelope is `[headers, items]`; without items the transport sends
        // nothing. The hook cannot return a verdict, so the emptying is it.
        if (Array.isArray(envelope)) envelope[1] = [];
        failed("beforeEnvelope", thrown);
      }
    },
  };
}
