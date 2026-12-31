import { type FormEvent, useEffect, useRef, useState } from "react";
import { useFetcher } from "react-router";
import { toast } from "../components/ui/toast";

/**
 * One fetcher rail for a page of discrete in-page saves (design README §1-6):
 * a submission leaves as a fetcher POST — no navigation, no full-screen
 * scrim — and the router's default revalidation refreshes the page data on
 * completion. While a POST is in flight further submissions are IGNORED,
 * never aborted, so a rapid double click cannot lose the active write (these
 * pages have no coalescing text edits — a /conditions-style serialized queue
 * is deliberately out of scope). A completed ok response fires one completion
 * toast; errors stay on the caller's existing Banner, read from the returned
 * data. The plain form post remains the no-JS leg.
 *
 * A send whose transport failed (the route's `clientAction` answered
 * `TransportFailed`) is the caller's Banner too, and `retry` sends the last
 * send again on the same rail: a form still on the page is read afresh (an
 * edit made after the failure rides along — the reply's draft is the
 * person's, never an older copy of it), and a payload with no form, a
 * form since unmounted, or a form whose own hand empties it as it sends
 * (`resend: "as-sent"` — adding an excluded company), is the
 * entries captured at dispatch time. A resend is the same send as the
 * press it repeats, so the record the press kept at its dispatch (a section's
 * saving state) is the caller's to keep again: `onResend` runs at each
 * resend the rail accepts, and is forgotten with the send it came with.
 */
/** What the router serializes from a form element: its fields plus the submitter's own name/value pair. */
function entriesOf(
  form: HTMLFormElement,
  submitter: HTMLButtonElement | HTMLInputElement | null,
): FormData {
  const payload = new FormData(form);
  if (submitter !== null && submitter.name !== "") payload.append(submitter.name, submitter.value);
  return payload;
}

/** What `retry` keeps again when it sends a payload once more. */
export interface ResendOptions {
  /**
   * Runs when `retry` dispatches this send again: the record the press kept
   * at its own dispatch, kept again for the resend. Only the last send's
   * runs; a later send without one forgets it.
   */
  onResend?: () => void;
}

/** How `retry` reads a form submission again. */
export interface SubmitSaveOptions extends ResendOptions {
  /**
   * `"as-sent"`: the form empties its own fields as it sends, so its current
   * entries are not what the person sent — `retry` sends the entries
   * captured at dispatch time even while the form is still on the page.
   */
  resend?: "as-sent";
}

export function useInPageSave<Data>(
  /**
   * Maps a completed response to its toast; `null` = no toast (errors).
   * The optional fields carry an undo action (`durationMs: UNDO_TOAST_MS` +
   * `action`, ADR-0138) — a subset of `toast()`'s own input shape.
   */
  toastFor: (saved: Data) => {
    title: string;
    dedupeKey: string;
    durationMs?: number;
    action?: { label: string; onClick: () => void };
  } | null,
): {
  /** The latest fetcher response — the caller's error-banner source. */
  data: Data | undefined;
  /**
   * Whether a save is in flight — for callers whose controls disable while
   * one runs (the page-wide mutual exclusion org-security keeps).
   */
  busy: boolean;
  /** Synchronous rail state for sibling handlers during React's render gap. */
  isBusy: () => boolean;
  /**
   * Form `onSubmit` handler: always claims the event (the ignored branch
   * must not fall through to a navigation submission), dispatches on the
   * fetcher when idle. Returns whether the submission was dispatched, so a
   * caller can gate its local state resets on acceptance.
   */
  submitSave: (event: FormEvent<HTMLFormElement>, options?: SubmitSaveOptions) => boolean;
  /**
   * Programmatic entry for a save with no form element (an editor that
   * assembles its payload as FormData): the same rail — in-flight ignore,
   * completion toast, dedupe, and `busy` shared with `submitSave`.
   */
  submitPayload: (formData: FormData, options?: ResendOptions) => boolean;
  /**
   * Sends the last send again: the last form's current entries (plus its
   * submitter's name/value pair) while that form is still on the page
   * and was not sent `resend: "as-sent"`,
   * otherwise the entries captured when it was dispatched. Nothing
   * dispatched yet, or a save in flight: nothing happens. An accepted resend
   * runs the last send's `onResend`. Returns whether the resend was
   * dispatched. `asSent` sends the entries as last sent even while the form
   * is on the page: a page whose form no longer means what was pressed (a
   * row now holding another item) sends what was pressed, with the version
   * it carried, for the server's version check to refuse aloud.
   */
  retry: (options?: { asSent?: boolean }) => boolean;
} {
  // Untyped fetcher: `SerializeFrom` cannot resolve an unconstrained generic,
  // so the caller-declared response shape is asserted once here.
  const fetcher = useFetcher();
  // Track in-flight synchronously — fetcher state stays idle until the render
  // after submit, so state alone cannot stop a same-tick double click.
  const inFlight = useRef(false);
  // The ref owns synchronous admission while this state also rerenders sibling
  // controls (Cancel/regenerate/text inputs) during the fetcher's idle gap.
  const [pending, setPending] = useState(false);
  // Response identity prevents effect reruns from duplicating toasts.
  const lastToasted = useRef<Data | undefined>(undefined);
  // The mapper closes over render values (t); read the latest without
  // retriggering the completion effect.
  const toastForRef = useRef(toastFor);
  toastForRef.current = toastFor;
  // The last send, held for `retry` after a transport failure: the form and
  // submitter it came from (re-read while mounted) and the entries as sent.
  const lastSubmission = useRef<{
    form: HTMLFormElement | null;
    submitter: HTMLButtonElement | HTMLInputElement | null;
    payload: FormData;
    onResend: (() => void) | undefined;
  } | null>(null);

  const { state } = fetcher;
  const data = fetcher.data as Data | undefined;
  useEffect(() => {
    if (state !== "idle" || data === undefined) return;
    inFlight.current = false;
    setPending(false);
    if (data === lastToasted.current) return;
    lastToasted.current = data;
    const entry = toastForRef.current(data);
    if (entry !== null) toast(entry);
  }, [state, data]);

  const submitSave = (event: FormEvent<HTMLFormElement>, options?: SubmitSaveOptions): boolean => {
    event.preventDefault();
    if (inFlight.current || fetcher.state !== "idle") return false;
    inFlight.current = true;
    setPending(true);
    // Submit via the submitter so a button-borne name/value pair (the consent
    // add form's level) rides the payload exactly as a native post would.
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    const form = event.currentTarget;
    const viaSubmitter =
      submitter instanceof HTMLButtonElement || submitter instanceof HTMLInputElement;
    const submitterElement = viaSubmitter ? submitter : null;
    lastSubmission.current = {
      form: options?.resend === "as-sent" ? null : form,
      submitter: submitterElement,
      payload: entriesOf(form, submitterElement),
      onResend: options?.onResend,
    };
    void fetcher.submit(submitterElement ?? form);
    return true;
  };

  const dispatch = (formData: FormData, options?: ResendOptions): boolean => {
    if (inFlight.current || fetcher.state !== "idle") return false;
    inFlight.current = true;
    setPending(true);
    lastSubmission.current = {
      form: null,
      submitter: null,
      payload: formData,
      onResend: options?.onResend,
    };
    void fetcher.submit(formData, { method: "post" });
    return true;
  };

  const retry = (options?: { asSent?: boolean }): boolean => {
    const last = lastSubmission.current;
    if (last === null) return false;
    const payload =
      options?.asSent !== true && last.form?.isConnected === true
        ? entriesOf(last.form, last.submitter)
        : last.payload;
    // The resend stays the last send, its record with it: a second resend
    // after another cut keeps it again, and reads the same form afresh — the
    // fields and the version it holds then.
    if (!dispatch(payload, { onResend: last.onResend })) return false;
    lastSubmission.current = { ...last, payload };
    last.onResend?.();
    return true;
  };

  return {
    data,
    busy: pending || state !== "idle",
    isBusy: () => inFlight.current || fetcher.state !== "idle",
    submitSave,
    submitPayload: dispatch,
    retry,
  };
}

/**
 * Whether THIS form's send is the rail's in-flight one, on a page whose rail
 * serves several forms (README §8): `true` from an accepted dispatch
 * until the rail idles, so only the pressed button wears the Spinner.
 */
export function useOwnSend(busy: boolean): { sending: boolean; markSent: () => void } {
  const [sent, setSent] = useState(false);
  useEffect(() => {
    if (!busy) setSent(false);
  }, [busy]);
  return { sending: sent && busy, markSent: () => setSent(true) };
}

/**
 * Which hand's send the rail carries, on a page whose one rail serves several
 * hands (README §8): `press` records the key of a send the rail
 * accepted, and the key is forgotten once the rail idles — so a send no hand
 * started (the Banner's resend) spins none of them, and an older hand never
 * spins for a later send.
 */
export function usePressedHand(busy: boolean): {
  pressed: string | null;
  press: (hand: string) => void;
} {
  const [hand, setHand] = useState<string | null>(null);
  useEffect(() => {
    if (!busy) setHand(null);
  }, [busy]);
  return { pressed: busy ? hand : null, press: setHand };
}
