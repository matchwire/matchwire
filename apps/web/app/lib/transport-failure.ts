import type { TFunction } from "i18next";
import { data, isRouteErrorResponse } from "react-router";
import { isTimedRereadRunning } from "./timed-reread-mark";

/**
 * A route `clientAction`'s answer when a write never reached the server's
 * verdict: the POST was cut off, the server answered 5xx, or the body could
 * not be decoded. The router would otherwise carry the thrown failure to
 * the route's `ErrorBoundary`, which unmounts the face — and with it every
 * draft held in component state. A typed answer keeps the face mounted so
 * it can say so in its own Banner and offer the same send again (design
 * README §8: the boundary is for a failed load when moving to a page and
 * the server's verdicts).
 *
 * `tooLarge` marks the one refusal that travels the same road: the body
 * passed a ceiling and was answered 413 before any action read it. The face
 * and what was typed stay exactly as for a cut-off send, but the sentence is
 * another one and no hand offers the same send again — the same body would
 * be refused again ({@link sendFailedText}, {@link isSendTooLarge}).
 */
export type TransportFailed = { transportFailed: true; tooLarge?: true };

/** The status of a body refused for its size, whoever on the way refused it. */
const TOO_LARGE_STATUS = 413;

/**
 * The status the answer rides on. A 2xx action result makes the router
 * revalidate every loader by default, and in a real outage those GETs fail
 * too — landing in the shell's boundary and replacing the whole face the
 * answer meant to keep. A 5xx status turns the default revalidation off
 * (the server's state did not change: no verdict was reached), and a route
 * that forces revalidation on submissions reads the answer's shape itself.
 */
export const TRANSPORT_FAILED_STATUS = 503;

export function isTransportFailed(value: unknown): value is TransportFailed {
  return (
    typeof value === "object" &&
    value !== null &&
    "transportFailed" in value &&
    value.transportFailed === true
  );
}

/** Whether `value` is the answer to a send refused for its size (413). */
export function isSendTooLarge(value: unknown): boolean {
  return isTransportFailed(value) && value.tooLarge === true;
}

/**
 * The sentence a seat says for `failed`, a {@link TransportFailed} answer —
 * the one place the two sentences are chosen, so a Banner, a toast and an
 * inline seat never disagree on which send they are speaking of. `t` may be
 * bound to any namespace; the keys carry theirs, and the `defaultValue`s
 * stand in for an empty catalog (ADR-0099).
 */
export function sendFailedText(t: TFunction, failed: unknown): string {
  return isSendTooLarge(failed)
    ? t("common:error.sendTooLarge", {
        defaultValue: "What you sent was too large to accept. Reduce it and try again.",
      })
    : t("common:error.sendFailed", {
        defaultValue: "Could not send. Check your connection and try again.",
      });
}

/**
 * Runs `serverAction` and turns a transport failure into {@link TransportFailed}.
 * The server's settled answers pass through untouched: resolved data (the
 * action's `{ ok }` / `{ error }`), a thrown redirect (a `Response` the
 * router follows) and a thrown 4xx route response (the server's verdict —
 * the boundary's business). Everything else — the fetch's `TypeError`, a
 * 5xx route response, an undecodable body, a sanitized server `Error` — is
 * a failure to reach a verdict, answered as a fresh object each time so a
 * repeated failure is a new response to the fetcher's readers, on
 * {@link TRANSPORT_FAILED_STATUS} so no loader re-runs behind it.
 *
 * One 4xx is not the boundary's: a thrown 413 route response. The body was
 * refused for its size before any action judged it, and the boundary would
 * take away the very thing the person has to make smaller. It is answered
 * like a failure, marked `tooLarge`, by its status alone — the server's own
 * ceiling, a proxy in front of it and an action that threw it all read the
 * same.
 */
export async function guardTransport<T>(
  serverAction: () => Promise<T>,
): Promise<T | ReturnType<typeof data<TransportFailed>>> {
  try {
    const settled = await serverAction();
    noteSend(null);
    return settled;
  } catch (error) {
    const tooLarge = isRouteErrorResponse(error) && error.status === TOO_LARGE_STATUS;
    if (
      error instanceof Response ||
      (isRouteErrorResponse(error) && error.status < 500 && !tooLarge)
    ) {
      noteSend(null);
      throw error;
    }
    const failed: TransportFailed = tooLarge
      ? { transportFailed: true, tooLarge: true }
      : { transportFailed: true };
    noteSend(failed);
    return data(failed, { status: TRANSPORT_FAILED_STATUS });
  }
}

/**
 * A route `clientLoader`'s answer when a read a part of a page started never
 * reached the server's answer: the GET was cut off, the server answered 5xx,
 * or the body could not be decoded. The router gives a fetcher's failed read
 * to the boundary of the page the part is drawn in — there is no seat for it
 * in the part — so the page, and everything typed into it, would be replaced
 * by the error screen. A typed answer reaches the part as its data instead:
 * the page stays, and the part says what it could not read where it would
 * have shown it (design README §8: the boundary is for a failed load when
 * moving to a page, and for the server's verdicts).
 *
 * `timed` is the one thing the guard knows of why the read was made: it
 * failed while a pass a clock started was running over the page
 * ({@link isTimedReadFailed}). Nobody pressed anything for that read, so a
 * part with content on show says nothing of it and keeps the content
 * (`heardReadFailure`, `timed-read-failure.ts`).
 */
export type ReadFailed = { readFailed: true; timed?: true };

export function isReadFailed(value: unknown): value is ReadFailed {
  return (
    typeof value === "object" &&
    value !== null &&
    "readFailed" in value &&
    value.readFailed === true
  );
}

/** Whether `value` is a read that failed while a clock-started pass was running. */
export function isTimedReadFailed(value: unknown): value is ReadFailed {
  return isReadFailed(value) && value.timed === true;
}

/**
 * Whether what a read threw is the server's own settled answer — a redirect
 * (a `Response` the router follows) or a 4xx route response (a missing
 * session, a refused query) — and so the boundary's or the router's
 * business. Everything else — the fetch's `TypeError`, a 5xx route response,
 * an undecodable body — is a read that never reached an answer. The one line
 * every read's guard draws, the timed re-read's among them
 * (`timed-reread.ts`).
 */
export function isSettledByServer(error: unknown): boolean {
  return error instanceof Response || (isRouteErrorResponse(error) && error.status < 500);
}

/**
 * Runs `serverLoader` and turns a failure to reach its answer into
 * {@link ReadFailed}. What the server settled passes through untouched, as in
 * {@link guardTransport}: resolved data, a thrown redirect and a thrown 4xx
 * route response (a missing session, a refused query — the boundary's
 * business). A read is not a send: the page's last cut-off send
 * ({@link readLastSend}) is neither set nor cleared here, so no
 * "could not send" Banner speaks for a list that did not arrive, and a read
 * that did arrive does not withdraw one.
 *
 * The router re-reads the parts' fetchers in the pass a page's clock starts
 * (`timed-reread-mark.ts`) — each one whose route does not sit the pass out,
 * and any read still in flight when the pass begins. A read that fails while
 * such a pass is marked and running, with no move under way, is answered
 * `timed`: the guard is told a URL and nothing of who asked, so it states
 * that one fact and the part decides what to say.
 */
export async function guardRead<T>(serverLoader: () => Promise<T>): Promise<T | ReadFailed> {
  try {
    return await serverLoader();
  } catch (error) {
    if (isSettledByServer(error)) throw error;
    return isTimedRereadRunning() ? { readFailed: true, timed: true } : { readFailed: true };
  }
}

/**
 * {@link guardRead} for the read a fetcher carries as a POST (a query with a
 * body; the seat is the route's `clientAction`). What passes and what is
 * answered are the same as for a GET's read; the answer rides on
 * {@link TRANSPORT_FAILED_STATUS}, as a cut-off send's does and for the same
 * reason: behind a 2xx action result the router re-reads every loader the
 * page's own `shouldRevalidate` does not hold back — the shell's among them —
 * and with the line down those fail and take the page the answer meant to
 * keep. It is still a read: unlike {@link guardTransport}, the page's last
 * cut-off send is neither set nor cleared, so the "could not send" Banner
 * never speaks for it and is never withdrawn by it.
 */
export async function guardPostedRead<T>(
  serverAction: () => Promise<T>,
): Promise<T | ReturnType<typeof data<ReadFailed>>> {
  try {
    return await serverAction();
  } catch (error) {
    if (isSettledByServer(error)) throw error;
    return data<ReadFailed>({ readFailed: true }, { status: TRANSPORT_FAILED_STATUS });
  }
}

/**
 * A page's own loader data, for a route whose `clientLoader` guards only the
 * read a hosting panel makes of it (`isPanelRead`). `ReadFailed` is the
 * panel's answer and never a page: it can reach the page's component only
 * through a hand-typed marker on a move made inside the app, and that is a
 * page that could not be opened — thrown to the boundary like any failed
 * move (design README §8).
 */
export function pageLoaderData<T>(loaderData: T | ReadFailed): T {
  if (isReadFailed(loaderData)) throw new Error("The page's read did not reach an answer.");
  return loaderData;
}

/**
 * The page's latest cut-off send, as {@link guardTransport} answered it, for
 * the face's one Banner (`useSendFailed`, D-248). The router keeps an idle
 * fetcher's answer only inside that fetcher, so a face cannot read its other
 * hands' answers — this is where it hears them. A later send that reached a
 * verdict clears it (the line is back); it belongs to the path it failed on
 * — the root forgets it on the first landing on another path, whatever page
 * that is (`ForgetLeftSend`), and the error screen that takes the page's
 * place on the same path forgets it too (`ForgetLostFaceSend`) — and one cut
 * off under the settings modal belongs to the modal's tabs.
 */
export type LastSend = {
  failed: TransportFailed;
  /** The document path when the send was cut off (`""` off the browser). */
  pathname: string;
  /** Whether the settings modal was open — its tabs speak for their wires. */
  inSettings: boolean;
};
let lastSend: LastSend | null = null;
const sendListeners = new Set<() => void>();

function noteSend(failed: TransportFailed | null): void {
  if (failed === null && lastSend === null) return;
  lastSend =
    failed === null
      ? null
      : {
          failed,
          pathname: typeof window === "undefined" ? "" : window.location.pathname,
          inSettings:
            typeof window !== "undefined" &&
            new URLSearchParams(window.location.search).has("settings"),
        };
  for (const listener of sendListeners) listener();
}

export function subscribeLastSend(listener: () => void): () => void {
  sendListeners.add(listener);
  return () => sendListeners.delete(listener);
}

export function readLastSend(): LastSend | null {
  return lastSend;
}

export function readNoLastSend(): LastSend | null {
  return null;
}

/** Forget the cut-off send `entry` (the page it belonged to was left, or lost to an error screen). */
export function clearLastSend(entry: LastSend | null = lastSend): void {
  if (entry === null || lastSend !== entry) return;
  noteSend(null);
}
