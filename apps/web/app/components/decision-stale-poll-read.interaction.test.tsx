// @vitest-environment jsdom
import type { CandidateSlotDecision, EmployerDecision } from "@matchwire/schema";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import {
  inFlightPollReadSerial,
  MATCH_FADE_MS,
  MATCH_REFRESH_INTERVAL_MS,
  replaceStalePollRead,
  useVisibleRefresh,
} from "../lib/vanishing";
import { type GatedDecisionList, mountGatedDecisionList } from "../testing/gated-decision-list";
import { DecisionCard } from "./decision-card";
import { requestDecisionUndo } from "./decision-undo";
import { DecisionUndoSender } from "./decision-undo-sender";
import {
  EmployerDecisionCard,
  MatchedHands,
  useEmployerDecideSend,
} from "./employer-decision-card";
import { JobReferenceOpenerProvider } from "./job-reference-env";
import { toast } from "./ui/toast";

vi.mock("./ui/toast", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ui/toast")>();
  return { ...actual, toast: vi.fn() };
});

/**
 * A 15-second poll read that started before a decision's write and lands
 * AFTER the write's own re-read carries the list as it was before the answer,
 * and the router lets the later arrival win — so the answered row came back
 * for up to one interval. The senders now ask the polling host to replace
 * that read once the send settles, and only when the read they saw in flight
 * at the answer is still the one in flight: the router aborts it and only the
 * fresh read reaches the screen. Real router, the real poll on the host, read
 * and POST at gates; `list.reads` says which read the router dropped.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// Radix Popper positions through floating-ui, which observes the anchor with
// ResizeObserver — absent from jsdom, stubbed as inert.
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
vi.stubGlobal("ResizeObserver", ResizeObserverStub);

let container: HTMLElement;
let root: Root;

beforeEach(() => {
  vi.mocked(toast).mockClear();
  // Only the poll's clock is faked: the router and React settle on real timers.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  vi.useRealTimers();
});

/** The poll's clock reaches its next tick. */
async function tick(list: { flush(): Promise<void> }): Promise<void> {
  act(() => {
    vi.advanceTimersByTime(MATCH_REFRESH_INTERVAL_MS);
  });
  await list.flush();
}

const aborted = (list: { reads: AbortSignal[] }): boolean[] =>
  list.reads.map((signal) => signal.aborted);

const REF = "11111111-1111-4111-8111-111111111111";
const SLOT_ID = "22222222-2222-4222-8222-222222222222";
const CARD_TEST_ID = `decision-card-slot-${REF}`;

const slotDecision = (): CandidateSlotDecision => ({
  kind: "slot",
  ref: REF,
  waitingSince: new Date("2026-08-01T10:00:00.000Z"),
  subject: { companyName: "Acme Ltd.", jobTitle: "Founding Engineer" },
  agreementId: null,
  slots: [{ slotId: SLOT_ID, startsAt: new Date("2026-08-03T01:00:00.000Z"), endsAt: null }],
});

describe("replacing candidate reads started before an action that outlast its refresh", () => {
  let list: GatedDecisionList<CandidateSlotDecision>;

  async function mountList(first: CandidateSlotDecision): Promise<void> {
    list = mountGatedDecisionList<CandidateSlotDecision>({
      refresh: true,
      entries: [first],
      keyOf: (entry) => `slot:${entry.ref}`,
      renderCard: (entry) => (
        <DecisionCard
          decision={entry}
          availabilitySlots={[]}
          timeZone="Asia/Tokyo"
          leadTime={null}
        />
      ),
    });
    root = list.root;
    container = list.container;
    await list.flush();
  }

  const mounted = (): boolean => document.querySelector(`[data-testid='${CARD_TEST_ID}']`) !== null;
  function chooseSlot(): void {
    const button = document.querySelector<HTMLElement>(
      `[data-testid='decision-slot-choose-${SLOT_ID}']`,
    );
    if (button === null) throw new Error("slot button not mounted");
    act(() => {
      button.click();
    });
  }

  it("AC1: aborts and discards late data without reopening the card, with three reads, one POST and one toast", async () => {
    await mountList(slotDecision());
    expect(list.reads).toHaveLength(1);
    list.holdReads();
    list.holdPosts();

    chooseSlot();
    await list.flush();
    expect(list.countHeldPosts()).toBe(1);
    expect(mounted()).toBe(false);

    // The poll's read starts while the POST is out …
    await tick(list);
    expect(list.countHeldReads()).toBe(1);
    // … the answer returns and starts its own re-read …
    await list.releasePost({ ok: true });
    expect(list.countHeldReads()).toBe(2);
    expect(toast).toHaveBeenCalledTimes(1);
    // … which lands first and drops the row.
    await list.releaseNewestRead([]);
    expect(mounted()).toBe(false);

    // The send settled with the stale read still out: the host replaced it.
    expect(aborted(list)).toEqual([false, true, false, false]);
    expect(list.countHeldReads()).toBe(2);
    // The stale read's answer — the row as it stood before — is dropped.
    await list.releaseRead([slotDecision()]);
    expect(mounted()).toBe(false);
    // The replacement lands, and the list settles empty.
    await list.releaseRead([]);
    expect(mounted()).toBe(false);
    expect(list.countHeldReads()).toBe(0);
    expect(list.reads).toHaveLength(4);
    expect(list.posts).toHaveLength(1);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(inFlightPollReadSerial()).toBeNull();
  });

  it("AC5: avoids replacement when the older read finishes before refresh, totaling two reads", async () => {
    await mountList(slotDecision());
    list.holdReads();
    list.holdPosts();

    chooseSlot();
    await list.flush();
    await tick(list);
    await list.releasePost({ ok: true });
    expect(list.countHeldReads()).toBe(2);
    // The stale read lands first …
    await list.releaseRead([slotDecision()]);
    expect(mounted()).toBe(false);
    // … then the answer's re-read: nothing is left to replace.
    await list.releaseRead([]);
    expect(mounted()).toBe(false);
    expect(list.countHeldReads()).toBe(0);
    expect(list.reads).toHaveLength(3);
    expect(aborted(list)).toEqual([false, false, false]);
    expect(list.posts).toHaveLength(1);
  });

  it("AC6: preserves reads started after the response, totaling two reads", async () => {
    await mountList(slotDecision());
    list.holdReads();
    list.holdPosts();

    chooseSlot();
    await list.flush();
    // No poll read in flight at the answer.
    await list.releasePost({ ok: true });
    expect(list.countHeldReads()).toBe(1);
    expect(toast).toHaveBeenCalledTimes(1);
    // The poll fires before the send's window closes: that read started after the write.
    await tick(list);
    expect(list.countHeldReads()).toBe(2);
    // The answer's re-read lands, the window closes — the newer read is left alone.
    await list.releaseRead([]);
    expect(mounted()).toBe(false);
    expect(aborted(list)).toEqual([false, false, false]);
    await list.releaseRead([]);
    expect(mounted()).toBe(false);
    expect(list.countHeldReads()).toBe(0);
    expect(list.reads).toHaveLength(3);
  });

  it("AC7: reads only once on response if no read is pending and no poll occurs during submission", async () => {
    await mountList(slotDecision());
    list.holdPosts();

    chooseSlot();
    await list.flush();
    await list.releasePost({ ok: true });
    expect(mounted()).toBe(false);
    expect(list.reads).toHaveLength(2);
    expect(aborted(list)).toEqual([false, false]);
    expect(list.posts).toHaveLength(1);
  });

  it("AC8: restores the card on refusal and lets the pending read finish without replacement", async () => {
    await mountList(slotDecision());
    list.holdReads();
    list.holdPosts();

    chooseSlot();
    await list.flush();
    await tick(list);
    await list.releasePost({ refused: "slot_not_found" });
    expect(mounted()).toBe(true);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast).mock.calls[0]?.[0]).toMatchObject({ variant: "error" });
    // The refusal's re-read lands first, then the poll's read, untouched.
    await list.releaseNewestRead([slotDecision()]);
    expect(aborted(list)).toEqual([false, false, false]);
    await list.releaseRead([slotDecision()]);
    expect(mounted()).toBe(true);
    expect(list.countHeldReads()).toBe(0);
    expect(list.reads).toHaveLength(3);
  });
});

describe("equivalent ordering on employer cards at /org/decisions", () => {
  const MATCHED_REF = "77777777-7777-4777-8777-777777777777";
  const matchedDecision = (): EmployerDecision =>
    ({
      kind: "matched",
      ref: MATCHED_REF,
      waitingSince: new Date("2026-08-01T10:00:00.000Z"),
      jobId: "88888888-8888-4888-8888-888888888888",
      addressees: [{ personId: "11111111-1111-4111-8111-111111111111", name: "Hana Recruiter" }],
      subject: {
        candidateName: "Taro Candidate",
        personId: "99999999-9999-4999-8999-999999999999",
        jobTitle: "Founding Engineer",
      },
      identified: true,
      origin: { kind: "matched", at: new Date("2026-08-01T10:00:00.000Z") },
      interestArrivedAt: null,
      note: null,
      fit: { salary: "fit", workstyle: "near", occupation: "out", location: "none" },
    }) as unknown as EmployerDecision;
  const cardTestId = `decision-card-matched-${MATCHED_REF}`;
  let list: GatedDecisionList<EmployerDecision>;

  async function mountList(first: EmployerDecision): Promise<void> {
    list = mountGatedDecisionList<EmployerDecision>({
      refresh: true,
      path: "/org/decisions",
      entries: [first],
      keyOf: (entry) => `${entry.kind}:${entry.ref}`,
      renderCard: (entry) => (
        <JobReferenceOpenerProvider value={() => undefined}>
          <EmployerDecisionCard decision={entry} />
        </JobReferenceOpenerProvider>
      ),
    });
    root = list.root;
    container = list.container;
    await list.flush();
  }

  const mounted = (): boolean => document.querySelector(`[data-testid='${cardTestId}']`) !== null;
  function pass(): void {
    const button = document.querySelector<HTMLElement>("[data-testid='decision-matched-pass']");
    if (button === null) throw new Error("pass button not mounted");
    act(() => {
      button.click();
    });
  }

  it("AC2: aborts and replaces stale employer data without reopening the card, with three reads, one POST and one toast", async () => {
    await mountList(matchedDecision());
    list.holdReads();
    list.holdPosts();

    pass();
    await list.flush();
    expect(mounted()).toBe(false);
    await tick(list);
    expect(list.countHeldReads()).toBe(1);
    await list.releasePost({ ok: true });
    expect(list.countHeldReads()).toBe(2);
    expect(toast).toHaveBeenCalledTimes(1);
    await list.releaseNewestRead([]);
    expect(mounted()).toBe(false);

    expect(aborted(list)).toEqual([false, true, false, false]);
    await list.releaseRead([matchedDecision()]);
    expect(mounted()).toBe(false);
    await list.releaseRead([]);
    expect(mounted()).toBe(false);
    expect(list.countHeldReads()).toBe(0);
    expect(list.reads).toHaveLength(4);
    expect(list.posts).toHaveLength(1);
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it("AC5: avoids replacement when the older employer read finishes first", async () => {
    await mountList(matchedDecision());
    list.holdReads();
    list.holdPosts();

    pass();
    await list.flush();
    await tick(list);
    await list.releasePost({ ok: true });
    await list.releaseRead([matchedDecision()]);
    await list.releaseRead([]);
    expect(mounted()).toBe(false);
    expect(list.reads).toHaveLength(3);
    expect(aborted(list)).toEqual([false, false, false]);
  });
});

describe("keeping faded RoomMatchedHands rows hidden", () => {
  const PERSON_ID = "99999999-9999-4999-8999-999999999999";
  const JOB_ID = "88888888-8888-4888-8888-888888888888";
  interface Row {
    personId: string;
    ref: string;
  }
  const row = (): Row => ({ personId: PERSON_ID, ref: REF });
  let list: GatedDecisionList<Row>;

  /** The band row's seat: the hook the row reads, feeding the shared hands. */
  function RowHands({ entry, leaving }: { entry: Row; leaving: boolean }) {
    const { decide, sending } = useEmployerDecideSend({});
    return (
      <MatchedHands
        matchedRef={entry.ref}
        personId={entry.personId}
        jobId={JOB_ID}
        candidateName="Taro Candidate"
        decide={decide}
        sending={sending}
        disabled={leaving}
        testIdSuffix={`-${entry.personId}`}
      />
    );
  }

  async function mountRow(): Promise<void> {
    list = mountGatedDecisionList<Row>({
      refresh: true,
      path: "/org/decisions",
      entries: [row()],
      keyOf: (entry) => entry.personId,
      renderCard: (entry, leaving) => <RowHands entry={entry} leaving={leaving} />,
    });
    root = list.root;
    container = list.container;
    await list.flush();
  }

  const passButton = (): HTMLButtonElement | null =>
    document.querySelector<HTMLButtonElement>(`[data-testid='decision-matched-pass-${PERSON_ID}']`);
  const standing = (): boolean => passButton() !== null;
  const leavingRow = (): boolean => document.querySelector("li[data-leaving='true']") !== null;
  const open = (): boolean => passButton()?.disabled === false;

  it("AC3: ignores late stale data and removes the fading row when its replacement arrives", async () => {
    await mountRow();
    expect(open()).toBe(true);
    list.holdReads();
    list.holdPosts();

    act(() => {
      passButton()?.click();
    });
    await list.flush();
    await tick(list);
    expect(list.countHeldReads()).toBe(1);
    await list.releasePost({ ok: true });
    expect(list.countHeldReads()).toBe(2);
    expect(toast).toHaveBeenCalledTimes(1);
    // The answer's re-read drops the row: it fades, hands closed.
    await list.releaseNewestRead([]);
    expect(standing()).toBe(true);
    expect(leavingRow()).toBe(true);
    expect(open()).toBe(false);

    expect(aborted(list)).toEqual([false, true, false, false]);
    // The stale read's row is dropped: the row never stands again.
    await list.releaseRead([row()]);
    expect(leavingRow() || !standing()).toBe(true);
    expect(open()).toBe(false);
    await list.releaseRead([]);
    expect(open()).toBe(false);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, MATCH_FADE_MS + 80));
    });
    expect(standing()).toBe(false);
    expect(list.reads).toHaveLength(4);
    expect(list.posts).toHaveLength(1);
  });
});

describe("keeping rows restored by undo visible despite late responses", () => {
  interface Row {
    id: string;
  }
  const row = (): Row => ({ id: "row-1" });
  let list: GatedDecisionList<Row>;

  async function mountList(entries: readonly Row[]): Promise<void> {
    list = mountGatedDecisionList<Row>({
      refresh: true,
      entries,
      keyOf: (entry) => entry.id,
      renderCard: (entry) => <span data-testid={`row-${entry.id}`} />,
      beside: <DecisionUndoSender />,
    });
    root = list.root;
    container = list.container;
    await list.flush();
  }

  const shown = (): boolean => document.querySelector("[data-testid='row-row-1']") !== null;

  it("AC4: aborts the stale list missing the restored row and replaces it with one containing the row", async () => {
    await mountList([]);
    expect(shown()).toBe(false);
    list.holdReads();
    list.holdPosts();

    // The poll's read — the list without the row — is out when undo is asked.
    await tick(list);
    expect(list.countHeldReads()).toBe(1);
    act(() => {
      requestDecisionUndo({
        realm: "candidate",
        fields: { kind: "slot", slotOp: "undo-choose", chooseSlotId: SLOT_ID },
      });
    });
    await list.flush();
    expect(list.countHeldPosts()).toBe(1);
    expect(list.posts[0]).toMatchObject({ _action: "decide", kind: "slot" });

    // The undo answers, its re-read brings the row back first.
    await list.releasePost({ ok: true });
    expect(list.countHeldReads()).toBe(2);
    expect(toast).toHaveBeenCalledTimes(1);
    await list.releaseNewestRead([row()]);
    expect(shown()).toBe(true);

    // The sender is idle with the stale read still out: the host replaced it.
    expect(aborted(list)).toEqual([false, true, false, false]);
    await list.releaseRead([]);
    expect(shown()).toBe(true);
    await list.releaseRead([row()]);
    expect(shown()).toBe(true);
    expect(list.countHeldReads()).toBe(0);
    expect(list.reads).toHaveLength(4);
    expect(list.posts).toHaveLength(1);
  });
});

describe("idle screens and unmounted hosts", () => {
  interface Row {
    id: string;
  }
  let list: GatedDecisionList<Row>;

  async function mountList(): Promise<void> {
    list = mountGatedDecisionList<Row>({
      refresh: true,
      entries: [{ id: "a" }],
      keyOf: (entry) => entry.id,
      renderCard: (entry) => <span data-testid={`row-${entry.id}`} />,
    });
    root = list.root;
    container = list.container;
    await list.flush();
  }

  it("AC9: reads once per idle poll across three intervals and skips polls during active reads", async () => {
    await mountList();
    expect(list.reads).toHaveLength(1);
    await tick(list);
    await tick(list);
    await tick(list);
    expect(list.reads).toHaveLength(4);
    expect(inFlightPollReadSerial()).toBeNull();

    list.holdReads();
    await tick(list);
    expect(list.countHeldReads()).toBe(1);
    expect(inFlightPollReadSerial()).not.toBeNull();
    await tick(list);
    await tick(list);
    expect(list.countHeldReads()).toBe(1);
    expect(list.reads).toHaveLength(5);
    await list.releaseRead([{ id: "a" }]);
    expect(inFlightPollReadSerial()).toBeNull();
    expect(aborted(list)).toEqual([false, false, false, false, false]);
  });

  it("AC10: aborts the pending read and empties the ledger on navigation, ignoring later replacement requests", async () => {
    await mountList();
    list.holdReads();
    await tick(list);
    const serial = inFlightPollReadSerial();
    expect(serial).not.toBeNull();
    if (serial === null) throw new Error("no poll read in flight");

    await list.leave();
    expect(document.querySelector("[data-testid='elsewhere']")).not.toBeNull();
    expect(aborted(list)).toEqual([false, true]);
    expect(inFlightPollReadSerial()).toBeNull();

    replaceStalePollRead(serial);
    await list.flush();
    expect(list.reads).toHaveLength(2);
    expect(inFlightPollReadSerial()).toBeNull();
  });

  it("R7: ignores replacement requests without a polling host", async () => {
    // A host WITHOUT the poll: the ledger has no hand registered.
    list = mountGatedDecisionList<Row>({
      entries: [{ id: "a" }],
      keyOf: (entry) => entry.id,
      renderCard: (entry) => <span data-testid={`row-${entry.id}`} />,
    });
    root = list.root;
    container = list.container;
    await list.flush();
    expect(inFlightPollReadSerial()).toBeNull();
    replaceStalePollRead(1);
    await list.flush();
    expect(list.reads).toHaveLength(1);
  });
});

describe("removes a host's reads from the ledger on unmount", () => {
  it("returns null for the sequence number when the host unmounts mid-read", async () => {
    let readCount = 0;
    const gate: { release: (() => void) | null } = { release: null };
    function Host() {
      useVisibleRefresh(true);
      return <p data-testid="host" />;
    }
    const router = createMemoryRouter(
      [
        {
          path: "/",
          element: <Host />,
          loader: () => {
            readCount += 1;
            return readCount === 1
              ? {}
              : new Promise<Record<string, never>>((resolve) => {
                  gate.release = () => resolve({});
                });
          },
        },
      ],
      { initialEntries: ["/"] },
    );
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        <I18nextProvider i18n={jaTestInstance()}>
          <RouterProvider router={router} />
        </I18nextProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    act(() => {
      vi.advanceTimersByTime(MATCH_REFRESH_INTERVAL_MS);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(readCount).toBe(2);
    expect(inFlightPollReadSerial()).not.toBeNull();

    act(() => {
      root.unmount();
    });
    expect(inFlightPollReadSerial()).toBeNull();
    gate.release?.();
    // The file's afterEach unmounts again — a no-op on an unmounted root.
  });
});
