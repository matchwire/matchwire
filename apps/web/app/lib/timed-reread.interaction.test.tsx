// @vitest-environment jsdom
import { act } from "react";
import { useFetcher } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type GatedDecisionList, mountGatedDecisionList } from "../testing/gated-decision-list";
import { armDecisionAckRevalidation, disarmDecisionAckRevalidation } from "./selection-revalidate";
import { endTimedReread, keepThroughTimedReread } from "./timed-reread";
import {
  inFlightPollReadSerial,
  MATCH_REFRESH_INTERVAL_MS,
  replaceStalePollRead,
} from "./vanishing";

/**
 * A page left open through a 15-second re-read that never reaches the
 * server: real (memory) router, the real poll on the host, the route wired
 * the way a route module is (`keep`), the read and the POST at gates so the
 * order they land in is fixed by the test. The page staying is read off the
 * DOM itself — the same elements, what was typed still in the field — and
 * the boundary's absence.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

interface Row {
  id: string;
  label: string;
}

const PATH = "/org/decisions";
const a: Row = { id: "a", label: "Kazuha Candidate" };
const b: Row = { id: "b", label: "Futaba Candidate" };
const c: Row = { id: "c", label: "Mitsuha Candidate" };

/** One card: its label, a field that holds what was typed in the DOM alone, and a hand that writes. */
function Card({ row }: { row: Row }) {
  const fetcher = useFetcher();
  return (
    <div data-testid={`row-${row.id}`}>
      <span>{row.label}</span>
      <textarea data-testid={`draft-${row.id}`} />
      <button
        type="button"
        data-testid={`pass-${row.id}`}
        onClick={() => void fetcher.submit({ ref: row.id }, { method: "post", action: PATH })}
      />
    </div>
  );
}

let list: GatedDecisionList<Row>;

function mount(entries: readonly Row[], refresh: true | "while-entries" = true): void {
  list = mountGatedDecisionList<Row>({
    path: PATH,
    refresh,
    keep: true,
    entries,
    keyOf: (row) => row.id,
    renderCard: (row) => <Card row={row} />,
  });
}

const node = (testId: string): HTMLElement | null =>
  document.querySelector<HTMLElement>(`[data-testid='${testId}']`);
/** The rows standing on screen — a row fading out after it left the read is not one. */
const standing = (): string[] =>
  [...document.querySelectorAll<HTMLElement>("li:not([data-leaving]) [data-testid^='row-']")].map(
    (row) => row.dataset.testid ?? "",
  );
const boundary = (): boolean => node("boundary") !== null;

async function tick(): Promise<void> {
  act(() => {
    vi.advanceTimersByTime(MATCH_REFRESH_INTERVAL_MS);
  });
  await list.flush();
}

function type(testId: string, text: string): void {
  const field = node(testId);
  if (!(field instanceof HTMLTextAreaElement)) throw new Error(`${testId} is not mounted`);
  field.value = text;
}
const typed = (testId: string): string | undefined => {
  const field = node(testId);
  return field instanceof HTMLTextAreaElement ? field.value : undefined;
};

beforeEach(() => {
  // Only the poll's clock is faked: the router and React settle on real timers.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
});

afterEach(() => {
  act(() => {
    list?.root.unmount();
  });
  list?.container.remove();
  disarmDecisionAckRevalidation();
  endTimedReread();
  vi.useRealTimers();
});

describe("failed 15-second refresh", () => {
  it("AC7: preserves rows and DOM through repeated failures without a boundary until the next success", async () => {
    mount([a, b]);
    await list.flush();
    type("draft-a", "Draft reply");
    const rowBefore = node("row-a");
    const fieldBefore = node("draft-a");
    list.holdReads();

    for (const beat of [1, 2, 3]) {
      await tick();
      expect(list.countHeldReads(), `beat ${beat}`).toBe(1);
      await list.failRead();
      expect(boundary(), `beat ${beat}`).toBe(false);
      expect(standing(), `beat ${beat}`).toEqual(["row-a", "row-b"]);
      expect(node("row-a"), `beat ${beat}`).toBe(rowBefore);
      expect(node("draft-a"), `beat ${beat}`).toBe(fieldBefore);
      expect(typed("draft-a"), `beat ${beat}`).toBe("Draft reply");
    }

    await tick();
    await list.releaseRead([a, b, c]);
    expect(boundary()).toBe(false);
    expect(standing()).toEqual(["row-a", "row-b", "row-c"]);
    expect(node("row-a")).toBe(rowBefore);
    expect(typed("draft-a")).toBe("Draft reply");
    // Every beat read once; none was dropped by the router.
    expect(list.reads).toHaveLength(5);
    expect(list.reads.map((signal) => signal.aborted)).toEqual([false, false, false, false, false]);
  });

  it("AC8: preserves post-write rows after a later refresh failure without restoring answered rows", async () => {
    mount([a, b]);
    await list.flush();
    type("draft-b", "Retained draft");
    list.holdReads();
    list.holdPosts();

    // The poll's read goes out with the list as it stood …
    await tick();
    expect(list.countHeldReads()).toBe(1);
    // … the hand is pressed, the write answers and starts its own re-read …
    act(() => {
      node("pass-a")?.click();
    });
    await list.flush();
    await list.releasePost({ ok: true });
    expect(list.countHeldReads()).toBe(2);
    // … which lands first, without the answered row.
    await list.releaseNewestRead([b]);
    expect(standing()).toEqual(["row-b"]);

    // The poll's own read is then cut off: the page keeps what it draws now.
    await list.failRead();
    expect(boundary()).toBe(false);
    expect(standing()).toEqual(["row-b"]);
    expect(typed("draft-b")).toBe("Retained draft");
  });

  it("AC10: shows the boundary instead of cached data on failed tab changes during refresh", async () => {
    mount([a, b]);
    await list.flush();
    list.holdReads();
    await tick();
    expect(list.countHeldReads()).toBe(1);

    await list.startMove(`${PATH}?tab=reply`);
    // The move dropped the poll's read and waits on its own.
    expect(list.reads.map((signal) => signal.aborted)).toEqual([false, true, false]);
    await list.failNewestRead();
    expect(boundary()).toBe(true);
    expect(standing()).toEqual([]);
  });

  it("AC10: clears the marker on same-URL navigation and shows the boundary on failure", async () => {
    mount([a, b]);
    await list.flush();
    list.holdReads();
    await tick();
    expect(list.countHeldReads()).toBe(1);

    await list.startMove(PATH);
    expect(list.reads.map((signal) => signal.aborted)).toEqual([false, true, false]);
    await list.failNewestRead();
    expect(boundary()).toBe(true);
  });

  it("AC11: shows the boundary on failed panel decision acknowledgment", async () => {
    mount([a, b]);
    await list.flush();
    list.holdReads();

    armDecisionAckRevalidation("ack");
    await list.revalidate();
    expect(list.countHeldReads()).toBe(1);
    await list.failRead();
    expect(boundary()).toBe(true);
  });

  it("AC11: shows the boundary on an unmarked failure after a timed failure", async () => {
    mount([a, b]);
    await list.flush();
    list.holdReads();
    await tick();
    await list.failRead();
    expect(boundary()).toBe(false);

    armDecisionAckRevalidation("ack");
    await list.revalidate();
    await list.failRead();
    expect(boundary()).toBe(true);
  });

  it("shows the boundary on post-action refresh failures outside a timed refresh", async () => {
    mount([a, b]);
    await list.flush();
    list.holdReads();
    list.holdPosts();

    act(() => {
      node("pass-a")?.click();
    });
    await list.flush();
    await list.releasePost({ ok: true });
    // The write answered; its own re-read is the only read out, and it is cut off.
    expect(list.countHeldReads()).toBe(1);
    await list.failRead();
    expect(boundary()).toBe(true);
  });

  it("AC9: keeps answered rows removed after write revalidation reaches the router but before rendering", async () => {
    mount([a, b]);
    await list.flush();
    list.holdReads();
    list.holdPosts();

    await tick();
    act(() => {
      node("pass-a")?.click();
    });
    await list.flush();
    await list.releasePost({ ok: true });
    expect(list.countHeldReads()).toBe(2);
    // The write's re-read lands and the poll's read fails with no render between them.
    await list.landNewestThenFailOldest([b]);
    expect(boundary()).toBe(false);
    expect(standing()).toEqual(["row-b"]);
  });

  it("keeps the page after a failed refresh following panel navigation without a load", async () => {
    mount([a, b]);
    await list.flush();
    type("draft-a", "Draft reply");
    list.holdReads();
    // A selection-only move: the URL changes and no loader runs.
    await list.startMove(`${PATH}?panel=row%3Aa`);
    expect(list.reads).toHaveLength(1);

    await tick();
    expect(list.countHeldReads()).toBe(1);
    await list.failRead();
    expect(boundary()).toBe(false);
    expect(standing()).toEqual(["row-a", "row-b"]);
    expect(typed("draft-a")).toBe("Draft reply");
  });

  it("keeps the page if a pending refresh fails after answering the final card", async () => {
    mount([a], "while-entries");
    await list.flush();
    list.holdReads();
    list.holdPosts();

    await tick();
    expect(list.countHeldReads()).toBe(1);
    act(() => {
      node("pass-a")?.click();
    });
    await list.flush();
    await list.releasePost({ ok: true });
    // The write's re-read lands empty: nothing is left to poll for.
    await list.releaseNewestRead([]);
    expect(standing()).toEqual([]);

    await list.failRead();
    expect(boundary()).toBe(false);
  });

  it("keeps the page on failed replacement refresh", async () => {
    mount([a, b]);
    await list.flush();
    list.holdReads();
    await tick();
    const stale = inFlightPollReadSerial();
    if (stale === null) throw new Error("no poll read in flight");

    // A sender asks for the replacement: the router drops the read in flight and starts another.
    act(() => {
      replaceStalePollRead(stale);
    });
    await list.flush();
    expect(list.reads.map((signal) => signal.aborted)).toEqual([false, true, false]);
    await list.failNewestRead();
    expect(boundary()).toBe(false);
    expect(standing()).toEqual(["row-a", "row-b"]);
  });

  it("AC11: clears the flag even for a single-render failed cycle and exposes subsequent unmarked failures", async () => {
    mount([a, b]);
    await list.flush();
    list.holdReads();
    // The beat starts and its read fails inside one act scope: React draws neither `loading` nor the settle apart.
    await act(async () => {
      vi.advanceTimersByTime(MATCH_REFRESH_INTERVAL_MS);
      await new Promise((resolve) => setTimeout(resolve, 0));
      list.failReadUndrawn();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await list.flush();
    expect(boundary()).toBe(false);

    armDecisionAckRevalidation("ack");
    await list.revalidate();
    await list.failRead();
    expect(boundary()).toBe(true);
  });

  it("AC11: treats interrupting panel acknowledgment as untimed and shows the boundary on failure", async () => {
    mount([a, b]);
    await list.flush();
    list.holdReads();
    await tick();
    expect(list.countHeldReads()).toBe(1);

    // The panel's hand: it arms its own latch, lowers the clock's mark, and re-reads.
    armDecisionAckRevalidation("ack");
    endTimedReread();
    await list.revalidate();
    // The router dropped the clock's read for the panel's; both share one pass.
    expect(list.reads.map((signal) => signal.aborted)).toEqual([false, true, false]);
    await list.failNewestRead();
    expect(boundary()).toBe(true);
  });

  it("clears the refresh flag on navigation away", async () => {
    mount([a, b]);
    await list.flush();
    list.holdReads();
    await tick();
    expect(list.countHeldReads()).toBe(1);
    await list.leave();
    expect(node("elsewhere")).not.toBeNull();

    // The pass settled with the move: a read asked for now is nobody's timed re-read.
    const failure = new TypeError("Failed to fetch");
    await expect(
      keepThroughTimedReread(["list"], new Request("http://app.test/elsewhere"), async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
  });
});
