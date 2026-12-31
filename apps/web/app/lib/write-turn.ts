import { useEffect, useMemo, useRef, useState } from "react";

/**
 * One of this tab's version-moving writes at a time (D-424, D-431). A page whose
 * writes to one document leave on separate rails let a write pressed while
 * another was in flight carry the version the earlier one was about to move,
 * so the person's own write refused it with the "changed elsewhere, reload"
 * band. `take` answers `now` when no rail is sending; otherwise it keeps the
 * one write that may wait (`waits`) and refuses any further one (`refused`).
 * The kept write is sent one render after every rail is idle — the earlier
 * answer's revalidation is on the page by then, and so is whatever that
 * answer closed — through `send`, which reads the form or the version as they
 * are then.
 *
 * `idle` is the rails' rendered state (it wakes the turn); `busyNow` reads
 * them at the moment of a press or of the turn, so a send accepted in the
 * same tick is not missed.
 */
export function useWriteTurn(
  idle: boolean,
  busyNow: () => boolean,
): {
  /** The hand whose write is waiting: it wears its in-flight face meanwhile. */
  waitingHand: string | null;
  take: (hand: string, send: () => void) => "now" | "waits" | "refused";
  /** The waiting write is no longer wanted (its editor was closed, its row left). */
  drop: (hand: string) => void;
} {
  const waiting = useRef<{ hand: string; send: () => void } | null>(null);
  const [waitingHand, setWaitingHand] = useState<string | null>(null);
  const [turn, setTurn] = useState(0);
  const busyNowRef = useRef(busyNow);
  busyNowRef.current = busyNow;
  useEffect(() => {
    if (idle && waiting.current !== null) setTurn((count) => count + 1);
  }, [idle]);
  useEffect(() => {
    const next = waiting.current;
    if (turn === 0 || next === null) return;
    if (busyNowRef.current()) return;
    waiting.current = null;
    setWaitingHand(null);
    next.send();
  }, [turn]);
  return useMemo(
    () => ({
      waitingHand,
      take: (hand, send) => {
        if (waiting.current !== null) return "refused";
        if (!busyNowRef.current()) return "now";
        waiting.current = { hand, send };
        setWaitingHand(hand);
        return "waits";
      },
      drop: (hand) => {
        if (waiting.current?.hand !== hand) return;
        waiting.current = null;
        setWaitingHand(null);
      },
    }),
    [waitingHand],
  );
}

/** The turn's name for the Banner's resend of the save its hand sent. */
const RESEND_HAND = "resend:";

/** A save the rail sent, as the Banner's retry button would send it again. */
export interface SentSave {
  /** The turn's name of the hand that sent it. */
  hand: string;
  /** The form it left from: read again at its turn, as a press of it would be. */
  form: HTMLFormElement;
  /** Whether it carries the document version, and so must wait for the tab's other writes. */
  carriesVersion: boolean;
  /** Whether the row it was pressed on still holds what was pressed (D-424 (5), D-446 (5)). */
  stillMeant?: () => boolean;
}

/** The first submit button of a form, where its keyboard user presses it. */
function submitButtonOf(form: HTMLFormElement): HTMLButtonElement | null {
  for (const element of form.elements)
    if (element instanceof HTMLButtonElement && element.type === "submit") return element;
  return null;
}

/**
 * The Banner's retry action as one more press of the save it sends again
 * (D-449). The rail's `retry` sends the last send straight away; a page whose
 * writes take turns (`useWriteTurn`) would let it leave while another of the
 * tab's writes was in flight, carrying the version that write was about to
 * move, and the person's own write refused it. So a resend of a save that
 * carries the version takes the turn the form's own press would: it leaves
 * now when no rail sends, and otherwise waits for that answer and its re-read
 * and leaves with the form as it is then — not when the form has left the
 * page by then, nor when its row no longer holds what was pressed. A save that
 * carries none, or whose form was already gone at the press, goes now, as
 * before. A row that no longer holds what was pressed at the press sends
 * what was pressed, with the version it carried, so the server's version
 * check refuses it aloud rather than the row's new item being sent.
 *
 * The wait is the Banner's hand's alone: it waits under a name of its own, so
 * the form's button does not wear it (D-360 keeps the resend off the original
 * hand), and the Banner's hand spins and keeps the focus. The earlier answer
 * takes the Banner away (D-248) before the resend leaves; the focus the
 * spinning hand held then goes to the form's submit button rather than
 * falling onto the page. A focus the person moved elsewhere is left alone.
 */
export function useResendTurn(
  turns: ReturnType<typeof useWriteTurn>,
  rail: { retry: (options?: { asSent?: boolean }) => boolean; isBusy: () => boolean },
  bannerShown: boolean,
): {
  /** Records the save the rail accepted, the one the Banner would send again. */
  sent: (save: SentSave) => void;
  /** The Banner's `send`: whether the press was taken (sent now, or waiting its turn). */
  resend: () => boolean;
  /** Whether the Banner's hand is out of reach: the rail sends, or a write waits its turn. */
  busy: (railBusy: boolean) => boolean;
  /** The save of `hand` is no longer wanted (its editor closed, another opened): so is its resend. */
  drop: (hand: string) => void;
} {
  const last = useRef<SentSave | null>(null);
  const waited = useRef(false);
  // The turn sends through the rail of the render it fires in.
  const railRef = useRef(rail);
  railRef.current = rail;
  const shown = useRef(bannerShown);
  useEffect(() => {
    const wasShown = shown.current;
    shown.current = bannerShown;
    if (!wasShown || bannerShown || !waited.current) return;
    waited.current = false;
    const form = last.current?.form;
    if (form === undefined || !form.isConnected) return;
    const focused = document.activeElement;
    if (focused !== null && focused !== document.body) return;
    submitButtonOf(form)?.focus();
  }, [bannerShown]);
  return {
    sent: (save) => {
      last.current = save;
    },
    resend: () => {
      const save = last.current;
      waited.current = false;
      if (save === null || !save.carriesVersion) return railRef.current.retry();
      // The row now holds another item: what was pressed goes as it was sent,
      // its old version refused by the server — never the new item's delete.
      if (!(save.stillMeant?.() ?? true)) return railRef.current.retry({ asSent: true });
      const meant = () => save.form.isConnected && (save.stillMeant?.() ?? true);
      // A form already gone at the press has no turn to wait for: the rail
      // sends what it kept, as it always did, whichever rail is busy.
      if (!save.form.isConnected || railRef.current.isBusy()) return railRef.current.retry();
      const turn = turns.take(`${RESEND_HAND}${save.hand}`, () => {
        if (meant()) railRef.current.retry();
      });
      if (turn === "now") return railRef.current.retry();
      waited.current = turn === "waits";
      return waited.current;
    },
    busy: (railBusy) => railBusy || turns.waitingHand !== null,
    drop: (hand) => turns.drop(`${RESEND_HAND}${hand}`),
  };
}
