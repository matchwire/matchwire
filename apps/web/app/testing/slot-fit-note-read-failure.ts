import { expect } from "vitest";
import { thrownRouteError } from "../components/shell/route-error-test-fixture";
import { guardRead } from "../lib/transport-failure";
import { inputByTestId, setInputValue } from "./ime-interaction-test-utils";

/**
 * The note's place under a propose form when the read of its word is cut off
 * (design README §8, D-295), walked the same way on the two pages that carry
 * the form. Each page mounts itself and hands its own test ids, sentences
 * and send; what the place shows and what its status region is told are
 * asserted here once.
 */

/** What the page's stand-in for `/org/slot-fit` does with the next read. */
export type SlotFitReply = "within" | "outside" | "unknown" | "cut" | "unauthorized";

/** A reply, or one the walk gives later: the read stays on its way until then. */
export type SlotFitNext = SlotFitReply | Promise<SlotFitReply>;

/** The stand-in's loader: the route's own guard over a server answer the test picks. */
export function slotFitLoader(reply: () => SlotFitNext, asked: (search: string) => void) {
  return ({ request }: { request: Request }) =>
    guardRead(async () => {
      asked(new URL(request.url).search);
      const next = await reply();
      if (next === "cut") throw new TypeError("Failed to fetch");
      // As the single-fetch layer throws the server's own refusal.
      if (next === "unauthorized") throw await thrownRouteError(null, { status: 401 });
      return { fit: next };
    });
}

export interface SlotFitWalk {
  container: () => HTMLElement;
  /** The drawn paragraph's test id; the status region's is this plus `-status`. */
  noteTestId: string;
  dateTestId: string;
  startTestId: string;
  endTestId: string;
  submitTestId: string;
  reply: (next: SlotFitNext) => void;
  /** How many reads the stand-in has received. */
  asks: () => number;
  /** Let the fields rest past the debounce. */
  settle: () => Promise<void>;
  /** Let what the router holds be drawn. */
  drawn: () => Promise<void>;
  /** Press the form's submit with the next send answered as accepted. */
  propose: () => Promise<void>;
  /** How many sends the page's action has received. */
  sends: () => number;
  /** The note's sentence for 10:00 to `end` on the day the walk types (2030-01-15). */
  outside: (end: string) => string;
  unchecked: string;
}

function note(walk: SlotFitWalk): HTMLElement | null {
  return walk.container().querySelector<HTMLElement>(`[data-testid='${walk.noteTestId}']`);
}

function status(walk: SlotFitWalk): HTMLElement {
  const region = walk
    .container()
    .querySelector<HTMLElement>(`[data-testid='${walk.noteTestId}-status']`);
  if (region === null) throw new Error("the status region is not in the page");
  return region;
}

/** The place shows `sentence` (or nothing), and the region holds the same. */
function expectPlace(walk: SlotFitWalk, sentence: string | null): void {
  expect(note(walk)?.textContent ?? null).toBe(sentence);
  expect(status(walk).textContent).toBe(sentence ?? "");
  expect(status(walk).getAttribute("role")).toBe("status");
  if (sentence !== null) expect(note(walk)?.getAttribute("aria-hidden")).toBe("true");
}

/** Counts every rewrite of the status region from now on. */
function watchStatus(walk: SlotFitWalk): () => number {
  let rewrites = 0;
  const observer = new MutationObserver((records) => {
    rewrites += records.length;
  });
  observer.observe(status(walk), { childList: true, characterData: true, subtree: true });
  return () => {
    rewrites += observer.takeRecords().length;
    return rewrites;
  };
}

async function typeEnd(walk: SlotFitWalk, end: string): Promise<void> {
  await setInputValue(inputByTestId(walk.container(), walk.endTestId), end);
}

async function typeSlot(walk: SlotFitWalk, end: string): Promise<void> {
  await setInputValue(inputByTestId(walk.container(), walk.dateTestId), "2030-01-15");
  await setInputValue(inputByTestId(walk.container(), walk.startTestId), "10:00");
  await typeEnd(walk, end);
}

function expectFormLive(walk: SlotFitWalk): void {
  for (const testId of [walk.dateTestId, walk.startTestId, walk.endTestId, walk.submitTestId]) {
    const control = walk
      .container()
      .querySelector<HTMLInputElement | HTMLButtonElement>(`[data-testid='${testId}']`);
    expect(control?.disabled, testId).toBe(false);
  }
  expect(
    walk
      .container()
      .querySelector(`[data-testid='${walk.submitTestId}']`)
      ?.getAttribute("aria-busy"),
  ).not.toBe("true");
}

/**
 * Nothing here waits on the clock for an answer. A step that expects a
 * change draws until it is there ({@link eventually}); a step that expects
 * the place to hold still keeps the read on its way ({@link held}) and looks
 * while it is — right after the typing and again once the read was made — or
 * waits for the read to have been made and drawn.
 */
async function eventually(walk: SlotFitWalk, check: () => void): Promise<void> {
  let failure: unknown;
  for (let draws = 0; draws < 100; draws += 1) {
    try {
      check();
      return;
    } catch (error) {
      failure = error;
      await walk.drawn();
    }
  }
  throw failure;
}

/** A read kept on its way until the walk answers it. */
function held(walk: SlotFitWalk): (next: SlotFitReply) => Promise<void> {
  let answer!: (next: SlotFitReply) => void;
  walk.reply(
    new Promise<SlotFitReply>((resolve) => {
      answer = resolve;
    }),
  );
  return async (next) => {
    answer(next);
    await walk.drawn();
  };
}

/** The fields rested, and the read numbered `count` reached the stand-in. */
async function asked(walk: SlotFitWalk, count: number): Promise<void> {
  await walk.settle();
  await eventually(walk, () => expect(walk.asks()).toBe(count));
}

/** The send went through and the router's re-read behind it — the read numbered `count` — was drawn. */
async function proposed(walk: SlotFitWalk, count: number): Promise<void> {
  const sent = walk.sends();
  await walk.propose();
  await eventually(walk, () => {
    expect(walk.sends()).toBe(sent + 1);
    expect(walk.asks()).toBe(count);
  });
  await walk.drawn();
  await walk.drawn();
}

/** AC6: a cut-off read says so in the place, quietly, and the form stays live. */
export async function walkCutOffRead(walk: SlotFitWalk): Promise<void> {
  // The region is resident: it is in the page before anything is typed.
  expectPlace(walk, null);
  walk.reply("cut");
  await typeSlot(walk, "11:00");
  await asked(walk, 1);
  await eventually(walk, () => expectPlace(walk, walk.unchecked));
  expect(note(walk)?.dataset.face).toBe("unchecked");
  expect(note(walk)?.className).toBe("w-full text-fg-muted text-sub");
  expectFormLive(walk);
  expect(inputByTestId(walk.container(), walk.endTestId).value).toBe("11:00");
  // The form still sends.
  await proposed(walk, 2);
}

/** AC7: the line stays through the next interval's read, and is told once. */
export async function walkRetypeUnderTheLine(walk: SlotFitWalk): Promise<void> {
  walk.reply("cut");
  await typeSlot(walk, "11:00");
  await asked(walk, 1);
  await eventually(walk, () => expectPlace(walk, walk.unchecked));
  const rewrites = watchStatus(walk);

  // The next interval's read is on its way: the line has not left.
  let answer = held(walk);
  await typeEnd(walk, "12:00");
  expectPlace(walk, walk.unchecked);
  await asked(walk, 2);
  expectPlace(walk, walk.unchecked);
  await answer("cut");
  await walk.drawn();
  expectPlace(walk, walk.unchecked);
  expect(rewrites()).toBe(0);

  answer = held(walk);
  await typeEnd(walk, "13:00");
  expectPlace(walk, walk.unchecked);
  await asked(walk, 3);
  expectPlace(walk, walk.unchecked);
  await answer("outside");
  await eventually(walk, () => expectPlace(walk, walk.outside("13:00")));
  expect(note(walk)?.dataset.face).toBe("outside");

  // An "outside" word leaves with the interval it named, before the next answer.
  answer = held(walk);
  await typeEnd(walk, "14:00");
  expectPlace(walk, null);
  await asked(walk, 4);
  expectPlace(walk, null);
  await answer("cut");
  await eventually(walk, () => expectPlace(walk, walk.unchecked));

  answer = held(walk);
  await typeEnd(walk, "15:00");
  expectPlace(walk, walk.unchecked);
  await asked(walk, 5);
  expectPlace(walk, walk.unchecked);
  await answer("within");
  await eventually(walk, () => expectPlace(walk, null));
}

/** AC8: a word that arrived is kept through a failed re-read behind a send, in silence. */
export async function walkFailedRereadOverAnAnswer(walk: SlotFitWalk): Promise<void> {
  walk.reply("outside");
  await typeSlot(walk, "11:00");
  await asked(walk, 1);
  await eventually(walk, () => expectPlace(walk, walk.outside("11:00")));
  const rewrites = watchStatus(walk);

  // The router reads the word again behind the send, and that read fails.
  walk.reply("cut");
  await proposed(walk, 2);
  expectPlace(walk, walk.outside("11:00"));
  expect(rewrites()).toBe(0);

  walk.reply("within");
  await typeEnd(walk, "12:00");
  await asked(walk, 3);
  await eventually(walk, () => expectPlace(walk, null));
  walk.reply("cut");
  await proposed(walk, 4);
  expectPlace(walk, null);
}

/** AC9: under the line, the re-read behind a send answers for it or leaves it as it is. */
export async function walkRereadUnderTheLine(walk: SlotFitWalk): Promise<void> {
  walk.reply("cut");
  await typeSlot(walk, "11:00");
  await asked(walk, 1);
  await eventually(walk, () => expectPlace(walk, walk.unchecked));
  const rewrites = watchStatus(walk);

  await proposed(walk, 2);
  expectPlace(walk, walk.unchecked);
  expect(rewrites()).toBe(0);

  walk.reply("outside");
  await proposed(walk, 3);
  await eventually(walk, () => expectPlace(walk, walk.outside("11:00")));

  // The same re-read, answering "within" over the note, takes the note away.
  walk.reply("within");
  await proposed(walk, 4);
  await eventually(walk, () => expectPlace(walk, null));
}

/** AC10: an emptied field empties the place, whatever it showed. */
export async function walkEmptiedField(walk: SlotFitWalk): Promise<void> {
  walk.reply("cut");
  await typeSlot(walk, "11:00");
  await asked(walk, 1);
  await eventually(walk, () => expectPlace(walk, walk.unchecked));
  await typeEnd(walk, "");
  expectPlace(walk, null);

  // Nothing is carried over an empty place: the line does not come back while the read is made.
  const answer = held(walk);
  await typeEnd(walk, "11:00");
  expectPlace(walk, null);
  await asked(walk, 2);
  expectPlace(walk, null);
  await answer("outside");
  await eventually(walk, () => expectPlace(walk, walk.outside("11:00")));
  // An end before the start is no interval either.
  await typeEnd(walk, "09:00");
  expectPlace(walk, null);
}

/** AC10: the server's own refusal is not a failed read — the page's boundary takes it. */
export async function walkRefusedRead(walk: SlotFitWalk): Promise<void> {
  walk.reply("unauthorized");
  await typeSlot(walk, "11:00");
  await asked(walk, 1);
  await eventually(walk, () =>
    expect(walk.container().querySelector(`[data-testid='${walk.dateTestId}']`)).toBeNull(),
  );
}
