/**
 * When the page has settled after a face: the one clock a toast's sentence
 * (D-440) and an alert drawn again after a close (D-442) are both told by.
 * It imports only the closing interval, so a page that draws a `Banner` and
 * no face — the sign-in entries — loads it without the face's hands
 * (`pnpm payload:check`).
 */
import {
  NOTICE_AFTER_CLOSE_MS,
  overlayIsClosing,
  subscribeOverlayClosing,
} from "./overlay-closing";

/**
 * How long focus rests, once a face has left, before a notice is told. A
 * screen reader told of a focus move and of a notice in the same instant
 * speaks the focus alone, and one told of a focus move after a notice drops
 * the notice for it. The page hears most moves; it does not hear the one
 * where the element a closing face handed focus to is taken away — a card
 * that fades out some 300ms after the reload that dropped it — so the rest
 * after a close outlasts that (the length rests on the VoiceOver walks).
 * Away from a close, `NOTICE_AFTER_CLOSE_MS` is the rest.
 */
export const SENTENCE_AFTER_CLOSE_MS = 1000;

/**
 * How long a notice waits at most. A load that never ends, or focus that
 * never rests, does not keep a notice from being told.
 */
export const SENTENCE_WAITS_AT_MOST_MS = 3000;

/**
 * The page has settled when nothing is loading and focus has rested. Focus
 * moves when a control is pressed, when a face leaves, and when the load an
 * action started lands and redraws the page. From a face leaving until focus
 * has next rested — or until a load in flight by then has landed — every move
 * asks for the longer rest.
 */
let loading = false;
let restedAt = Number.NEGATIVE_INFINITY;
let afterClose = false;
/**
 * The load in flight when the last face left — the send the face was closed
 * on — until the commit it lands in has run.
 */
let closeLoad: "none" | "flying" | "landing" = "none";
const changes = new Set<() => void>();

function changed(): void {
  for (const listener of [...changes]) listener();
}

function focusMoved(faceLeft = false, loadLanded = false): void {
  const now = Date.now();
  // A load that was in flight when the rest ran out is still the close's.
  afterClose = faceLeft || (afterClose && (loadLanded || now < restedAt));
  restedAt = Math.max(
    restedAt,
    now + (afterClose ? SENTENCE_AFTER_CLOSE_MS : NOTICE_AFTER_CLOSE_MS),
  );
  changed();
}

/** Whether a navigation, a revalidation or a fetcher is in flight (the `Toaster`'s `LoadWatch`). */
export function pageIsLoading(next: boolean): void {
  if (loading === next) return;
  loading = next;
  if (!next && closeLoad === "flying") {
    closeLoad = "landing";
    // What the landing draws enters in this same commit, whichever effect runs first.
    queueMicrotask(() => {
      if (closeLoad === "landing") closeLoad = "none";
    });
  }
  if (!next) focusMoved(false, true);
  else {
    if (Date.now() >= restedAt) afterClose = false;
    changed();
  }
}

// A face that leaves moves focus even when nothing takes it.
subscribeOverlayClosing(() => {
  if (!overlayIsClosing()) return;
  closeLoad = loading ? "flying" : "none";
  focusMoved(true);
});
if (typeof document !== "undefined") document.addEventListener("focusin", () => focusMoved(), true);

/**
 * Whether what enters the page now enters in a close's beat: within the
 * closing interval (`overlay-closing.ts`), or with the load the face was
 * closed on still in flight or landing in this commit.
 */
export function inCloseBeat(): boolean {
  return overlayIsClosing() || closeLoad !== "none";
}

/**
 * When something held from `notBefore` is told: once the page has settled,
 * and at `atLatest` whatever the page is doing.
 */
export function settledAt(notBefore: number, atLatest: number): number {
  return loading ? atLatest : Math.min(atLatest, Math.max(notBefore, restedAt));
}

/**
 * A queue of things to tell once the page has settled. `onDue` takes every
 * item that came due at one moment in one call, so one write can tell them
 * all.
 */
export function settleQueue<T>(onDue: (items: T[]) => void): {
  hold: (item: T, notBefore: number, atLatest: number) => void;
  close: () => void;
} {
  let held: { item: T; notBefore: number; atLatest: number }[] = [];
  let next: ReturnType<typeof setTimeout> | undefined;
  const dueAt = (waiting: { notBefore: number; atLatest: number }): number =>
    settledAt(waiting.notBefore, waiting.atLatest);
  const release = (): void => {
    clearTimeout(next);
    if (held.length === 0) return;
    const now = Date.now();
    const due = held.filter((waiting) => dueAt(waiting) <= now);
    if (due.length > 0) {
      held = held.filter((waiting) => !due.includes(waiting));
      onDue(due.map((waiting) => waiting.item));
    }
    if (held.length === 0) return;
    next = setTimeout(release, Math.min(...held.map(dueAt)) - now);
  };
  changes.add(release);
  return {
    hold: (item, notBefore, atLatest) => {
      held.push({ item, notBefore, atLatest });
      release();
    },
    close: () => {
      changes.delete(release);
      clearTimeout(next);
      held = [];
    },
  };
}
