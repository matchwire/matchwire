import { isSelectionOnlyChange } from "./selection-revalidate";

/**
 * The list re-read a move on the page took away (D-387, widening D-374's
 * debt from the panel kernel's own pass to every write on the page). Read off
 * the router's own state, one update at a time, so the kernel owes the
 * re-read for a move it never made itself — a host's door, back, forward.
 *
 * Two ways a move leaves the page short of a read (both measured in a real
 * browser on react-router 8.5.1):
 *
 * - A write was answered and the router is re-reading for it when a selection
 *   move lands. The landing aborts that re-read, and a selection move reads
 *   nothing in its place (`selection-revalidate.ts`): the row the write
 *   changed stays as it was. A move that was already waiting when the answer
 *   came is not this — the write's re-read is the newer of the two and lands
 *   that move itself, list included. Nor is a landing the re-read outlives.
 * - A move that picked reads up on its way (the router hands a read in flight
 *   to a move while its revalidation flag is up) is replaced by another move
 *   before it lands. The write's own pass has lowered the flag by then, so
 *   the second move leaves those reads where they are: aborted, and
 *   "loading" in the router for good (`selection-revalidate.race.test.tsx`
 *   pins the router's side). A panel opened on such a read never shows it.
 *
 * Either one is the same single debt, paid by the kernel's one armed pass
 * after the landing. A walk with no write behind it raises neither: nothing
 * is re-reading for a landing to abort, and no write's pass can lower the
 * flag under a waiting move.
 */

interface SeenLocation {
  key: string;
  pathname: string;
  search: string;
}

/** The part of the router's state this module reads. */
export interface SeenRouter {
  location: SeenLocation;
  navigation: { state: string; formMethod?: string | undefined; location?: SeenLocation };
  loaderData: Readonly<Record<string, unknown>>;
  matches: ReadonlyArray<{ route: { id: string } }>;
  fetchers: ReadonlyMap<string, { state: string; formMethod?: string | undefined }>;
}

export interface RereadWatch {
  /** Each answered write still re-reading, with the move that was waiting when its re-read began. */
  rereads: Map<string, string | null>;
  /** The plain move on this page the router is waiting on, and whether it took reads with it. */
  move: { key: string; carrying: boolean } | null;
}

export function newRereadWatch(): RereadWatch {
  return { rereads: new Map(), move: null };
}

const asUrl = (location: SeenLocation) =>
  new URL(`${location.pathname}${location.search}`, "http://page.invalid");

function isSelectionMoveBetween(from: SeenLocation, to: SeenLocation): boolean {
  return isSelectionOnlyChange(asUrl(from), asUrl(to));
}

/**
 * The flag that makes a move pick reads up is private; what shows is the
 * write that raises it, and the same write lowers it when its own pass
 * settles. A pass asked with `revalidate()` keeps the flag up until a move
 * lands, so a move replaced under one is picked up again and owes nothing.
 */
function writeOut(state: SeenRouter): boolean {
  for (const fetcher of state.fetchers.values()) {
    if (fetcher.state !== "idle" && fetcher.formMethod !== undefined) return true;
  }
  return false;
}

/**
 * Whether the update carries the page's own read: a read replaces the
 * route's data, a skipped one leaves it. The list is the page's own route,
 * the deepest match — a shell above it re-reads on its own terms, and says
 * nothing about the list.
 */
function readThePage(prev: SeenRouter, next: SeenRouter): boolean {
  const page = next.matches.at(-1)?.route.id;
  return page !== undefined && prev.loaderData[page] !== next.loaderData[page];
}

function readOut(state: SeenRouter): boolean {
  for (const fetcher of state.fetchers.values()) {
    if (fetcher.state !== "idle" && fetcher.formMethod === undefined) return true;
  }
  return false;
}

/**
 * Reads one router update (`prev` is the state the last call saw) and
 * answers whether it took a list re-read away. Call it for every update, in
 * order; the first call passes the same state twice.
 */
export function owesRereadAfter(watch: RereadWatch, prev: SeenRouter, next: SeenRouter): boolean {
  let owes = false;
  const pending = next.navigation.state === "idle" ? undefined : next.navigation.location;

  const rereads = new Map<string, string | null>();
  for (const [key, fetcher] of next.fetchers) {
    if (fetcher.formMethod === undefined || fetcher.state !== "loading") continue;
    const waitingAtStart = watch.rereads.get(key);
    rereads.set(key, waitingAtStart === undefined ? (pending?.key ?? null) : waitingAtStart);
  }
  // A selection move landed and took a write's re-read with it: the re-read
  // began before that move, and is gone in the very update that shows the
  // landing. One that outlives the landing was not aborted (the router's
  // no-loader short cut), and delivers.
  // A page form's own landing read the list itself — unless the form was
  // refused: the router does not re-read the page after an answer of 400 or
  // above, and the landing aborts the older re-read all the same.
  if (
    next.location.key !== prev.location.key &&
    (prev.navigation.formMethod === undefined || !readThePage(prev, next)) &&
    isSelectionMoveBetween(prev.location, next.location)
  ) {
    for (const [key, waitingAtStart] of watch.rereads) {
      if (!rereads.has(key) && waitingAtStart !== next.location.key) owes = true;
    }
  }
  watch.rereads = rereads;
  // The same for a page form's write: its re-read is the loading half of its
  // own navigation, and a selection move that replaces that navigation reads
  // nothing in its place.
  if (
    prev.navigation.state === "loading" &&
    prev.navigation.formMethod !== undefined &&
    pending !== undefined &&
    next.navigation.formMethod === undefined &&
    pending.key !== prev.navigation.location?.key &&
    isSelectionMoveBetween(next.location, pending)
  ) {
    owes = true;
  }

  // A plain move on this page replaced the one that was carrying reads, after
  // the write that had the flag up settled: with a write still out, its
  // answer raises the flag again and re-reads what the move left.
  const plainMove =
    pending !== undefined &&
    next.navigation.state === "loading" &&
    next.navigation.formMethod === undefined;
  const moving = plainMove && pending.pathname === next.location.pathname ? pending.key : null;
  if (watch.move !== null && watch.move.key !== moving) {
    const replaced = plainMove && next.location.key !== watch.move.key;
    if (watch.move.carrying && replaced && !writeOut(next)) owes = true;
    watch.move = null;
  }
  if (moving !== null && watch.move === null) {
    watch.move = { key: moving, carrying: writeOut(next) && readOut(next) };
  }
  return owes;
}
