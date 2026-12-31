import { type RefObject, useRef } from "react";
import { dropThePressRepeatsOn } from "./press-repeats";

/**
 * A chip's remove hand leaves with its chip the moment it is pressed, and a
 * browser drops the focus of the element it removed to `body`: no ring, no
 * place for a screen reader, and the next Tab starts wherever the browser
 * remembers. The focus the hand held goes to the chip beside it instead —
 * the one that follows, or the one before when none follows — and, when no
 * chip is left, to the field that adds to that list.
 *
 * A chip's seat is the row around it (`CHIP_SEAT_PROPS`): no control, so it
 * is out of the Tab order and draws no ring, and the next Tab is that chip's
 * own remove hand. The focus is never put on the neighbour's remove hand
 * itself: a held Enter would take every chip of the list, one per repeat. On
 * the field, the key that pressed is dropped until it comes up
 * (`press-repeats.ts`).
 *
 * A row that is no chip reads it the same way when its own remove hand takes
 * the row away: the draft option rows of the evaluation aspect card wear the
 * seat, and their Delete calls the watch with the field that adds an option.
 * So do a row that leaves only once its send is answered (a company fact's
 * Delete: the watch stands through the wait, and a press on the waiting hand
 * calls it again) and a chip hidden at the press whose list is read again
 * after the answer (a profile skill). Both lists are addressed by position,
 * so their rows are keyed by {@link useSeatKeys}: a row keyed by its position
 * would hand its own element to the next entry, and the pressed hand would
 * stay on the page as that entry's.
 *
 * Nothing is placed when the press was a pointer's (a browser may leave the
 * focus on a button it clicked, and a tap that focused the field would raise
 * a phone's keyboard), when the hand did not hold the focus at the press,
 * when the chip stayed (a list that refuses to lose its last one), or when
 * the focus is on another element by the time the chip is gone — the box of
 * an open face included, whose own trap takes a focus that fell inside it.
 * The landing is put in the turn the chip left the document, before the
 * browser paints it. Imports only `press-repeats.ts`, which imports nothing.
 */

/** What a chip's row wears to be the seat a neighbour's remove hand lands on. */
export const CHIP_SEAT_PROPS = { tabIndex: -1, "data-chip-seat": "" } as const;

/** The seat is no control: it draws no ring. */
export const CHIP_SEAT_CLASS = "outline-none";

const SEAT = "[data-chip-seat]";

/**
 * A key per row of a list whose entries carry no id: a mark given to the row
 * when it first appears and kept for as long as it stays. The list is read
 * again by name — the rows before and after a change keep their marks, a row
 * that left takes its mark with it, a row that came gets a new one, and a row
 * renamed in place keeps its own (its edit door holds the focus through the
 * reread). So the seat the focus landed on is the same element after the list
 * is read again. Of two rows another writer gave one name, the first to leave
 * cannot be told from the second: the later one's mark goes.
 */
export function useSeatKeys(names: readonly string[]): string[] {
  return useHeldSeats(names, null).keys;
}

type SeatMark = { key: string; name: string };

/** The mark each name keeps from the list as it stood before; none for a row that came. */
function keptMarks(
  before: readonly SeatMark[],
  names: readonly string[],
): Array<string | undefined> {
  let head = 0;
  while (head < before.length && head < names.length && before[head]?.name === names[head])
    head += 1;
  let tail = 0;
  while (
    tail < before.length - head &&
    tail < names.length - head &&
    before[before.length - 1 - tail]?.name === names[names.length - 1 - tail]
  )
    tail += 1;
  // What lies between: as many rows as before are the same rows renamed.
  const renamed = before.length === names.length;
  return names.map((_, at) =>
    at < head
      ? before[at]?.key
      : at >= names.length - tail
        ? before[before.length - (names.length - at)]?.key
        : renamed
          ? before[at]?.key
          : undefined,
  );
}

/**
 * {@link useSeatKeys} for a list one of whose rows a person is writing in:
 * `held` is that row's mark and the name it had as the editor opened. The
 * mark goes with the name: however many rows came and left around it in one
 * reread, the row that reads that name holds it, and the marks that stay keep
 * their order, so the editor's element is neither made again nor moved. While
 * no row reads the name, a row renamed in place keeps the mark; with no such
 * row either, the held row left the list — `goneAt` is then how many rows
 * stand before the place its editor keeps: right below the nearest row above
 * it that is still there.
 */
export function useHeldSeats(
  names: readonly string[],
  held: { key: string; name: string } | null,
): { keys: string[]; goneAt: number | null } {
  const rows = useRef<{
    next: number;
    marks: SeatMark[];
    gone: { key: string; at: number } | null;
  }>({ next: 0, marks: [], gone: null });
  const seats = rows.current;
  const before = seats.marks;
  const goneAt = held !== null && seats.gone?.key === held.key ? seats.gone.at : null;
  if (before.length === names.length && before.every((mark, at) => mark.name === names[at]))
    return { keys: before.map((mark) => mark.key), goneAt };

  let kept = keptMarks(before, names);
  const stood = before.findIndex((mark) => mark.key === held?.key);
  const heldAt = stood === -1 ? (goneAt ?? before.length) : stood;
  if (held !== null) {
    const stands = names[kept.indexOf(held.key)];
    const named = names.indexOf(held.name);
    const others = before.filter((mark) => mark.key !== held.key);
    if (named === -1) {
      // Another row's name of before is no rename of this one: the held row left.
      if (others.some((mark) => mark.name === stands)) kept = keptMarks(others, names);
    } else if (stands !== held.name)
      kept = [
        ...keptMarks(before.slice(0, heldAt), names.slice(0, named)),
        held.key,
        ...keptMarks(before.slice(stood === -1 ? heldAt : heldAt + 1), names.slice(named + 1)),
      ];
  }
  seats.marks = names.map((name, at) => {
    const key = kept[at];
    if (key !== undefined) return { key, name };
    seats.next += 1;
    return { key: `seat-${seats.next}`, name };
  });
  const keys = seats.marks.map((mark) => mark.key);
  seats.gone = null;
  if (held !== null && !keys.includes(held.key)) {
    const above = before.slice(0, heldAt).map((mark) => mark.key);
    const stays = keys.map((key) => above.includes(key));
    seats.gone = { key: held.key, at: stays.lastIndexOf(true) + 1 };
  }
  return { keys, goneAt: seats.gone?.at ?? null };
}

/** The watch of the last pressed remove hand; one stands at a time. */
let stopWatching: (() => void) | undefined;

function seatBeside(seat: Element, side: "after" | "before"): HTMLElement | null {
  const beside = side === "after" ? seat.nextElementSibling : seat.previousElementSibling;
  return beside instanceof HTMLElement && beside.matches(SEAT) ? beside : null;
}

/**
 * At the press of a chip's remove hand, before the list is told: `press` is
 * the click on the button, `addField` the field that adds to the chip's
 * list, as the consumer names it. A click a key made counts no pointer press
 * (`detail` 0); a pointer's counts at least one. The watch ends when the chip
 * left, when the focus went to another element, or at the next press of a key
 * or a pointer.
 */
export function watchChipRemovePressed(
  press: { currentTarget: HTMLElement; detail: number },
  addField: RefObject<HTMLElement | null>,
): void {
  stopWatching?.();
  const hand = press.currentTarget;
  if (press.detail !== 0 || document.activeElement !== hand) return;
  const seat = hand.closest<HTMLElement>(SEAT);
  if (seat === null) return;
  // The neighbours as they stood at the press: the list tells no order once the chip is out of it.
  const landings = [seatBeside(seat, "after"), seatBeside(seat, "before")];

  const observer = new MutationObserver(() => {
    if (hand.isConnected) return;
    stop();
    const active = document.activeElement;
    if (active !== null && active !== document.body) return;
    const neighbour = landings.find((landing) => landing?.isConnected === true);
    if (neighbour != null) {
      neighbour.focus({ preventScroll: true });
      return;
    }
    const field = addField.current;
    if (field === null || !field.isConnected) return;
    field.focus({ preventScroll: true });
    if (document.activeElement === field) dropThePressRepeatsOn(field);
  });
  const stop = (): void => {
    observer.disconnect();
    document.removeEventListener("focusin", movedOn, true);
    document.removeEventListener("pointerdown", stop, true);
    document.removeEventListener("keydown", pressedAgain, true);
    if (stopWatching === stop) stopWatching = undefined;
  };
  const movedOn = (event: FocusEvent): void => {
    if (event.target !== hand) stop();
  };
  // A held key's repeats are the same press; a refused chip's hand takes them itself.
  const pressedAgain = (event: KeyboardEvent): void => {
    if (!event.repeat) stop();
  };
  observer.observe(document.body, { childList: true, subtree: true });
  document.addEventListener("focusin", movedOn, true);
  document.addEventListener("pointerdown", stop, true);
  document.addEventListener("keydown", pressedAgain, true);
  stopWatching = stop;
}
