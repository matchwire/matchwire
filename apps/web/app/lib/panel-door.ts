/**
 * A row's door that is not a link (D-390): a chip or a button that opens the
 * list-over-detail panel by moving the router itself. The panel kernel on the
 * page hears a link's press where it is pressed; a door like this one asks
 * here first, and moves itself only when no kernel took the press.
 *
 * A kernel takes a door while one of its own hands is still waiting to reach
 * the router, or while reads are on their way back: it draws the row at once
 * and sends the door's move when the reads return (`list-detail-panel.tsx`).
 */

type DoorSeat = (href: string) => boolean;

const seats = new Set<DoorSeat>();

/** The kernel's seat for the doors on its page; returns the hand that takes it away. */
export function seatPanelDoors(seat: DoorSeat): () => void {
  seats.add(seat);
  return () => {
    seats.delete(seat);
  };
}

/** True when a kernel on the page took the door to `href` (a path with its search). */
export function panelDoorTaken(href: string): boolean {
  for (const seat of seats) {
    if (seat(href)) return true;
  }
  return false;
}
