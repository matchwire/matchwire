// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReadFailed } from "../lib/transport-failure";
import {
  type SlotFields,
  type SlotFitFace,
  SlotFitNote,
  useSlotFitNote,
} from "./slot-proposal-overlap";

/**
 * The note's place when a read's answer and the end of that read reach it a
 * draw apart (design README §8, D-295). A fetcher's answer can be read the
 * moment it arrives while its state follows in a transition, and a fetcher
 * follows a changed key one render pass late. The pages' own suites hear
 * both at once; here the hook is handed each draw as it is, and every face
 * it answers — a pass React throws away included — is kept and judged.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

type Answer = { fit: "within" | "outside" | "unknown" } | ReadFailed;
interface Drawn {
  state: "idle" | "loading";
  data: Answer | undefined;
}

const NOT_READ: Drawn = { state: "idle", data: undefined };
/** What each read's fetcher is handed on the next draw, by the read's key. */
const stage = new Map<string, Drawn>();
/** The reads the hook started. */
let loads: string[];

vi.mock("react-router", async (original) => ({
  ...(await original<typeof import("react-router")>()),
  // As the router's own: the key is followed one render pass late.
  useFetcher: ({ key }: { key: string }) => {
    const [bound, setBound] = useState(key);
    if (bound !== key) setBound(key);
    return {
      ...(stage.get(bound) ?? NOT_READ),
      load: (href: string) => {
        loads.push(href);
      },
    };
  },
}));

const UNCHECKED = "could not check";
const outside = (slot: string) => `${slot} is outside`;
const A: SlotFields = { date: "2030-01-15", start: "10:00", end: "11:00" };
const B: SlotFields = { date: "2030-01-15", start: "13:00", end: "14:00" };
const LABEL_A = "2030/1/15(火)10:00〜11:00";
const LABEL_B = "2030/1/15(火)13:00〜14:00";
const hrefOf = (startsAt: string, endsAt: string) =>
  `/org/slot-fit?threadId=t1&startsAt=${encodeURIComponent(startsAt)}&endsAt=${encodeURIComponent(endsAt)}`;
const HREF_A = hrefOf("2030-01-15T01:00:00.000Z", "2030-01-15T02:00:00.000Z");
const HREF_B = hrefOf("2030-01-15T04:00:00.000Z", "2030-01-15T05:00:00.000Z");

let container: HTMLElement;
let root: Root;
/** Every face the hook answered, in order — committed or not. */
let faces: SlotFitFace[];
/** Every text the status region was given, in order. */
let said: string[];
let observer: MutationObserver;
let type: (fields: SlotFields) => void;
let redraw: () => void;

function Host() {
  const [fields, setFields] = useState<SlotFields>({ date: "", start: "", end: "" });
  const [, setDraws] = useState(0);
  type = setFields;
  redraw = () => setDraws((count) => count + 1);
  const face = useSlotFitNote({
    record: { threadId: "t1" },
    fields,
    timeZone: "Asia/Tokyo",
    locale: "ja",
    separator: "〜",
  });
  faces.push(face);
  return <SlotFitNote face={face} outside={outside} unchecked={UNCHECKED} testId="note" />;
}

const status = () => container.querySelector("[data-testid='note-status']") as HTMLElement;
const shown = () => container.querySelector("[data-testid='note']")?.textContent ?? null;

/** Collect what the region was told since the last look. */
function hear(): string[] {
  for (const _ of observer.takeRecords()) said.push(status().textContent ?? "");
  return said;
}

/** One draw: the read named `href` is handed `next`. */
function draw(href: string, next: Drawn): void {
  act(() => {
    stage.set(href, next);
    redraw();
  });
  hear();
}

/** The fields are typed, and rest past the debounce: the read starts. */
function typeAndRest(fields: SlotFields): void {
  act(() => {
    type(fields);
  });
  hear();
  act(() => {
    vi.advanceTimersByTime(300);
  });
  hear();
}

beforeEach(() => {
  vi.useFakeTimers();
  stage.clear();
  loads = [];
  faces = [];
  said = [];
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(<Host />);
  });
  observer = new MutationObserver((records) => {
    for (const _ of records) said.push(status().textContent ?? "");
  });
  observer.observe(status(), { childList: true, characterData: true, subtree: true });
});

afterEach(() => {
  observer.disconnect();
  act(() => {
    root.unmount();
  });
  container.remove();
  vi.useRealTimers();
});

const failed = (): ReadFailed => ({ readFailed: true });
const namesB = (face: SlotFitFace) => face?.kind === "outside" && face.slot === LABEL_B;

it("the last interval's answer is never drawn under the next interval's name (AC11)", () => {
  typeAndRest(A);
  expect(loads).toEqual([HREF_A]);
  draw(HREF_A, { state: "loading", data: undefined });
  draw(HREF_A, { state: "idle", data: { fit: "outside" } });
  expect(shown()).toBe(outside(LABEL_A));

  // B sits inside the availability. The pass that first sees it is still
  // handed A's fetcher: idle, and answering "outside".
  act(() => {
    type(B);
  });
  hear();
  expect(shown()).toBeNull();
  act(() => {
    vi.advanceTimersByTime(300);
  });
  expect(loads).toEqual([HREF_A, HREF_B]);
  draw(HREF_B, { state: "loading", data: undefined });
  expect(shown()).toBeNull();
  draw(HREF_B, { state: "loading", data: { fit: "within" } });
  draw(HREF_B, { state: "idle", data: { fit: "within" } });
  expect(shown()).toBeNull();

  expect(faces.filter(namesB)).toEqual([]);
  expect(hear()).toEqual([outside(LABEL_A), ""]);
});

it("a failed answer that arrives a draw before its read is over is said once (AC12)", () => {
  typeAndRest(A);
  draw(HREF_A, { state: "loading", data: undefined });
  expect(shown()).toBeNull();

  // Decided by what arrived: the line is there before the read is over.
  const answer = failed();
  draw(HREF_A, { state: "loading", data: answer });
  expect(shown()).toBe(UNCHECKED);
  draw(HREF_A, { state: "idle", data: answer });
  expect(shown()).toBe(UNCHECKED);
  expect(hear()).toEqual([UNCHECKED]);

  // The next interval's read, failing the same way a draw early, is the same outage.
  typeAndRest(B);
  draw(HREF_B, { state: "loading", data: undefined });
  expect(shown()).toBe(UNCHECKED);
  const next = failed();
  draw(HREF_B, { state: "loading", data: next });
  draw(HREF_B, { state: "idle", data: next });
  expect(shown()).toBe(UNCHECKED);
  expect(hear()).toEqual([UNCHECKED]);
  expect(faces.filter(namesB)).toEqual([]);
});

it("a re-read of the same interval never takes the note away, whatever it answers a draw early (AC13)", () => {
  typeAndRest(A);
  const first = { fit: "outside" } as const;
  draw(HREF_A, { state: "loading", data: undefined });
  draw(HREF_A, { state: "idle", data: first });
  expect(hear()).toEqual([outside(LABEL_A)]);
  const drawnBefore = faces.length;

  // The router reads again behind a send: the same word arrives, then the read ends.
  draw(HREF_A, { state: "loading", data: first });
  const second = { fit: "outside" } as const;
  draw(HREF_A, { state: "loading", data: second });
  draw(HREF_A, { state: "idle", data: second });

  // And once more, cut off: the answer is the failure, a draw before the read ends.
  draw(HREF_A, { state: "loading", data: second });
  const cut = failed();
  draw(HREF_A, { state: "loading", data: cut });
  draw(HREF_A, { state: "idle", data: cut });

  const since = faces.slice(drawnBefore);
  expect(since.length).toBeGreaterThanOrEqual(6);
  expect(since.every((face) => face?.kind === "outside" && face.slot === LABEL_A)).toBe(true);
  expect(shown()).toBe(outside(LABEL_A));
  expect(hear()).toEqual([outside(LABEL_A)]);
  // One read per rest of the fields: the hook itself never reads again.
  expect(loads).toEqual([HREF_A]);
});
