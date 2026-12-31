// @vitest-environment jsdom
import type {
  CandidateMaterialDecision,
  CandidateProposalDecision,
  CandidateSlotDecision,
} from "@matchwire/schema";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { type GatedDecisionList, mountGatedDecisionList } from "../testing/gated-decision-list";
import { DecisionCard, settleProposal } from "./decision-card";
import { toast } from "./ui/toast";

type FetcherFace = { state: "idle" | "submitting" | "loading"; data: unknown };
/**
 * A stand-in for the card's fetcher, off unless a test turns it on: the real
 * router cannot be made to skip the `submitting` render on demand, and the
 * card owes its answer and its fold to the send either way.
 */
const standIn = vi.hoisted(() => ({
  face: null as FetcherFace | null,
  submit: null as ((...args: unknown[]) => void) | null,
}));

vi.mock("react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router")>();
  return {
    ...actual,
    useFetcher: ((...args: Parameters<typeof actual.useFetcher>) => {
      const real = actual.useFetcher(...args);
      return standIn.face === null ? real : { ...standIn.face, submit: standIn.submit };
    }) as typeof actual.useFetcher,
  };
});

vi.mock("./ui/toast", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ui/toast")>();
  return { ...actual, toast: vi.fn() };
});

/**
 * The candidate card's optimistic hide belongs to the ENTRY it hid, not to
 * the seat — the employer card's contract
 * (`employer-decision-card.interaction.test.tsx`, the last describe). A list
 * keeps a card mounted by key across reads, so a hide keyed on the seat would
 * outlive a row that a later read hands back under the same key. The slot
 * card is the arm that does: its key (`slot:{candidacyId}`) survives an
 * answer, and an answer declines only the slots the card's own read carried —
 * a slot the company added since stays unanswered, so the next read hands the
 * row back with it.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const REF = "11111111-1111-4111-8111-111111111111";
const SLOT_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_SLOT_ID = "33333333-3333-4333-8333-333333333333";
const ADDED_SLOT_ID = "44444444-4444-4444-8444-444444444444";
const CARD_TEST_ID = `decision-card-slot-${REF}`;

const slotDecision = (): CandidateSlotDecision => ({
  kind: "slot",
  ref: REF,
  waitingSince: new Date("2026-08-01T10:00:00.000Z"),
  subject: { companyName: "Acme Ltd.", jobTitle: "Founding Engineer" },
  agreementId: null,
  slots: [
    { slotId: SLOT_ID, startsAt: new Date("2026-08-03T01:00:00.000Z"), endsAt: null },
    { slotId: OTHER_SLOT_ID, startsAt: new Date("2026-08-04T01:00:00.000Z"), endsAt: null },
  ],
});

let container: HTMLElement;
let root: Root;
let received: Record<string, unknown> | null;
/** What `/decisions` answers the next decide POST with. */
let decideAnswer: Record<string, unknown> = { ok: true };

async function decideAction({ request }: { request: Request }) {
  received = Object.fromEntries((await request.formData()).entries());
  return decideAnswer;
}

function ReadHost({ first }: { first: CandidateSlotDecision }) {
  return (
    <DecisionCard decision={first} availabilitySlots={[]} timeZone="Asia/Tokyo" leadTime={null} />
  );
}

function mountRead(first: CandidateSlotDecision, answer: Record<string, unknown>): void {
  received = null;
  decideAnswer = answer;
  vi.mocked(toast).mockClear();
  const router = createMemoryRouter(
    [{ path: "/decisions", element: <ReadHost first={first} />, action: decideAction }],
    { initialEntries: ["/decisions"] },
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
}

/** Let the router finish the fetcher submission started by a click. */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

const mounted = (): boolean => document.querySelector(`[data-testid='${CARD_TEST_ID}']`) !== null;

function chooseFirstSlot(): void {
  const button = document.querySelector<HTMLElement>(
    `[data-testid='decision-slot-choose-${SLOT_ID}']`,
  );
  if (button === null) throw new Error("slot button not mounted");
  act(() => {
    button.click();
  });
}

function typeNoneFitNote(value: string): void {
  const input = document.querySelector<HTMLInputElement>("[data-testid='decision-slot-none-note']");
  if (input === null) throw new Error("note line not mounted");
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function pressNoneFit(): void {
  const button = document.querySelector<HTMLElement>("[data-testid='decision-slot-none']");
  if (button === null) throw new Error("none-fit button not mounted");
  act(() => {
    button.click();
  });
}

describe("availability notes when no slots fit (D-139)", () => {
  it("trims availabilityNote in the declineAll fields", async () => {
    mountRead(slotDecision(), { ok: true });
    typeNoneFitNote("  Weekdays after 7 pm  ");
    pressNoneFit();
    await settle();
    expect(received).toMatchObject({
      _action: "decide",
      kind: "slot",
      slotOp: "declineAll",
      availabilityNote: "Weekdays after 7 pm",
    });
  });

  it("omits the note when empty", async () => {
    mountRead(slotDecision(), { ok: true });
    pressNoneFit();
    await settle();
    expect(received).toMatchObject({ _action: "decide", kind: "slot", slotOp: "declineAll" });
    expect(received).not.toHaveProperty("availabilityNote");
  });
});

describe("ties optimistic collapse to the specific row", () => {
  it("shows a reason below the title for rejected files", async () => {
    mountRead(slotDecision(), {
      refused: "material_upload_failed",
      uploadRefusal: "content_too_large",
    });

    chooseFirstSlot();
    await settle();

    expect(mounted()).toBe(true);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast).mock.calls[0]?.[0]).toEqual({
      title: "ファイルを登録できませんでした。",
      description: "サイズが上限を超えているため読み込めません",
      variant: "error",
    });
  });

  it.each([
    [{ refused: "material_upload_failed" }, "ファイルを登録できませんでした。"],
    [
      { refused: "material_upload_failed", uploadRefusal: "upload_failed" },
      "ファイルを登録できませんでした。",
    ],
    // A reason beside any other refusal is not this card's to read.
    [
      { refused: "material_not_found", uploadRefusal: "content_too_large" },
      "資料が見つかりません。",
    ],
  ])("shows only the title for a refusal without a reason %j", async (answer, title) => {
    mountRead(slotDecision(), answer);

    chooseFirstSlot();
    await settle();

    expect(toast).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast).mock.calls[0]?.[0]).toEqual({ title, variant: "error" });
  });
});

/**
 * The fold holds for the whole SEND: from the press until the hand's fetcher
 * is back to idle carrying this answer — the answer returned AND the re-read
 * that follows it landed. A page re-read (the 15-second poll) that lands in
 * between hands the card a fresh object under the same key; the card must not
 * stand on it. The list below is a real router whose read and POST wait at
 * gates, so each test fixes the order the two land in.
 */
describe("keeps the row collapsed until the action and subsequent refresh complete", () => {
  let list: GatedDecisionList<CandidateSlotDecision>;
  const onDecided = vi.fn();

  async function mountList(first: CandidateSlotDecision): Promise<void> {
    vi.mocked(toast).mockClear();
    onDecided.mockClear();
    list = mountGatedDecisionList<CandidateSlotDecision>({
      entries: [first],
      keyOf: (entry) => `slot:${entry.ref}`,
      renderCard: (entry) => (
        <DecisionCard
          decision={entry}
          availabilitySlots={[]}
          timeZone="Asia/Tokyo"
          leadTime={null}
          onDecided={onDecided}
        />
      ),
    });
    // The file's `afterEach` unmounts these.
    root = list.root;
    container = list.container;
    await list.flush();
  }

  afterEach(() => {
    standIn.face = null;
    standIn.submit = null;
  });

  const countHands = (): number =>
    document.querySelectorAll("[data-testid^='decision-slot-choose-']").length;
  const addedSlot = (): CandidateSlotDecision => ({
    ...slotDecision(),
    slots: [
      { slotId: ADDED_SLOT_ID, startsAt: new Date("2026-08-05T01:00:00.000Z"), endsAt: null },
    ],
  });

  it("keeps a new same-key row collapsed during POST and fade-out with no actions and just one request", async () => {
    await mountList(slotDecision());
    expect(mounted()).toBe(true);
    list.holdPosts();
    list.holdReads();

    chooseFirstSlot();
    await list.flush();
    expect(list.countHeldPosts()).toBe(1);
    expect(mounted()).toBe(false);

    // The poll's re-read lands while the POST is still out.
    await list.revalidate();
    expect(list.countHeldReads()).toBe(1);
    await list.releaseRead([slotDecision()]);
    expect(mounted()).toBe(false);
    expect(countHands()).toBe(0);
    expect(list.posts).toHaveLength(1);

    // The answer, then its own re-read drops the row: the fade fold hands
    // back the LAST row it saw — the one the poll brought mid-send.
    await list.releasePost({ ok: true });
    expect(list.countHeldReads()).toBe(1);
    expect(mounted()).toBe(false);
    await list.releaseRead([]);
    expect(mounted()).toBe(false);
    expect(countHands()).toBe(0);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(list.posts).toHaveLength(1);
  });

  it("stays collapsed when a pre-submit read arrives between the response and its refresh", async () => {
    await mountList(slotDecision());
    list.holdPosts();
    list.holdReads();

    chooseFirstSlot();
    await list.flush();
    // The stale read starts while the POST is out …
    await list.revalidate();
    expect(list.countHeldReads()).toBe(1);
    // … the answer returns and starts its own re-read …
    await list.releasePost({ ok: true });
    expect(list.countHeldReads()).toBe(2);
    expect(toast).toHaveBeenCalledTimes(1);
    // … and the stale read lands first.
    await list.releaseRead([slotDecision()]);
    expect(mounted()).toBe(false);
    expect(countHands()).toBe(0);

    await list.releaseRead([]);
    expect(mounted()).toBe(false);
    expect(list.posts).toHaveLength(1);
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it("keeps the same row collapsed after slot selection but shows a new row with the same key", async () => {
    const standing = slotDecision();
    await mountList(standing);

    // The answer's re-read hands the same row back: the hide stands.
    chooseFirstSlot();
    await list.flush();
    expect(list.posts).toHaveLength(1);
    expect(list.posts[0]).toMatchObject({
      _action: "decide",
      kind: "slot",
      slotOp: "choose",
      chooseSlotId: SLOT_ID,
    });
    expect(mounted()).toBe(false);

    // A later read carries the key again with the slot the company added.
    list.setEntries([addedSlot()]);
    await list.revalidate();
    expect(mounted()).toBe(true);
    expect(
      document.querySelector(`[data-testid='decision-slot-choose-${ADDED_SLOT_ID}']`),
    ).not.toBeNull();
  });

  it("opens the card immediately when the response refresh returns a new same-key row", async () => {
    await mountList(slotDecision());
    list.holdReads();

    chooseFirstSlot();
    await list.flush();
    expect(list.countHeldReads()).toBe(1);
    expect(mounted()).toBe(false);
    await list.releaseRead([addedSlot()]);
    expect(mounted()).toBe(true);
    expect(countHands()).toBe(1);
  });

  it("keeps one toast while retrying after refusal and fires the success toast and onDecided once", async () => {
    await mountList(slotDecision());
    list.setAnswer({ refused: "slot_not_found" });

    chooseFirstSlot();
    await list.flush();
    expect(mounted()).toBe(true);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast).mock.calls[0]?.[0]).toMatchObject({ variant: "error" });

    list.holdPosts();
    chooseFirstSlot();
    await list.flush();
    expect(list.countHeldPosts()).toBe(1);
    expect(mounted()).toBe(false);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(onDecided).not.toHaveBeenCalled();

    await list.releasePost({ ok: true });
    expect(toast).toHaveBeenCalledTimes(2);
    expect(vi.mocked(toast).mock.calls[1]?.[0]).not.toMatchObject({ variant: "error" });
    expect(onDecided).toHaveBeenCalledTimes(1);
    expect(mounted()).toBe(false);
    expect(list.posts).toHaveLength(2);
  });

  it("shows one toast and stays collapsed until idle even when loading skips the submitting state", async () => {
    standIn.face = { state: "idle", data: undefined };
    const submit = vi.fn();
    standIn.submit = submit;
    await mountList(slotDecision());

    chooseFirstSlot();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(mounted()).toBe(false);

    standIn.face = { state: "loading", data: { ok: true } };
    await list.redraw();
    expect(toast).toHaveBeenCalledTimes(1);
    expect(onDecided).toHaveBeenCalledTimes(1);

    // A read lands while the answer's re-read is still out: a fresh row, same key.
    list.setEntries([slotDecision()]);
    await list.revalidate();
    expect(mounted()).toBe(false);

    standIn.face = { state: "idle", data: standIn.face.data };
    await list.redraw();
    await list.redraw();
    expect(mounted()).toBe(false);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(onDecided).toHaveBeenCalledTimes(1);

    // The send is over: the next fresh row under the key stands.
    list.setEntries([slotDecision()]);
    await list.revalidate();
    expect(mounted()).toBe(true);
  });
});

/**
 * The material card's upload rides the import transport: the file under a
 * placeholder header name, its real name in the `fileNames` text field. The
 * router reads a multipart body back inside the browser before it is sent,
 * and a backslash in a part's header name does not survive that reading — so
 * what the card hands the fetcher is the whole of this contract.
 */
describe("sending material upload names as text fields", () => {
  const SHELF_ID = "77777777-7777-4777-8777-777777777777";
  const materialDecision = (): CandidateMaterialDecision => ({
    kind: "material",
    ref: REF,
    waitingSince: new Date("2026-08-01T10:00:00.000Z"),
    subject: { companyName: "Acme Ltd.", jobTitle: "Founding Engineer" },
    jobId: "55555555-5555-4555-8555-555555555555",
    agreementId: null,
    materialKind: "portfolio",
    detail: null,
    origin: "adhoc",
    note: null,
  });
  const submit = vi.fn();

  function mountMaterial(canAnswerWithFile?: boolean): void {
    submit.mockClear();
    standIn.face = { state: "idle", data: undefined };
    standIn.submit = submit;
    const router = createMemoryRouter(
      [
        {
          path: "/decisions",
          element: (
            <DecisionCard
              decision={materialDecision()}
              availabilitySlots={[]}
              timeZone="Asia/Tokyo"
              leadTime={null}
              materialAnswer={{
                shelf: [{ id: SHELF_ID, label: "Resume.pdf", kind: "file_document" }],
                boundary: null,
                policies: { identity: "on_match", email: "on_scheduling", phone: "on_scheduling" },
                contact: { email: "taro@example.com", phone: null },
                ...(canAnswerWithFile !== undefined && { canAnswerWithFile }),
              }}
            />
          ),
        },
      ],
      { initialEntries: ["/decisions"] },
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
  }

  afterEach(() => {
    standIn.face = null;
    standIn.submit = null;
  });

  const pressShare = (): void => {
    const button = document.querySelector<HTMLElement>("[data-testid='decision-material-share']");
    if (button === null) throw new Error("share button not mounted");
    act(() => {
      button.click();
    });
  };
  const sent = (): { form: FormData; options: Record<string, unknown> } => {
    expect(submit).toHaveBeenCalledTimes(1);
    const [form, options] = submit.mock.calls[0] as [FormData, Record<string, unknown>];
    return { form, options };
  };

  it("uploads one file under f0 with its original name encoded as JSON in fileNames", () => {
    mountMaterial();
    const input = document.querySelector<HTMLInputElement>(
      "[data-testid='decision-material-file']",
    );
    if (input === null) throw new Error("file input not mounted");
    const name = String.raw`a\\b.txt`;
    const picked = new File(["hello"], name, { type: "text/plain" });
    Object.defineProperty(input, "files", { configurable: true, value: [picked] });
    act(() => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    pressShare();

    const { form, options } = sent();
    expect(options).toMatchObject({ method: "post", encType: "multipart/form-data" });
    const files = form.getAll("file");
    expect(files).toHaveLength(1);
    expect(files[0]).toBeInstanceOf(File);
    expect((files[0] as File).name).toBe("f0");
    expect(form.getAll("fileNames")).toEqual([JSON.stringify([name])]);
    expect(
      Object.fromEntries([...form.entries()].filter(([, value]) => typeof value === "string")),
    ).toEqual({
      _action: "decide",
      kind: "material",
      requestId: REF,
      decision: "approved",
      fileNames: JSON.stringify([name]),
    });
  });

  it("disables sharing until a library document is selected on cards without uploads and sends that selection", () => {
    mountMaterial(false);
    expect(document.querySelector("[data-testid='decision-material-file']")).toBeNull();
    expect(document.querySelector("input[type='file']")).toBeNull();
    const door = document.querySelector<HTMLAnchorElement>(
      "[data-testid='decision-material-add-in-profile']",
    );
    expect(door?.getAttribute("href")).toBe("/profile");
    const share = document.querySelector<HTMLButtonElement>(
      "[data-testid='decision-material-share']",
    );
    expect(share?.disabled).toBe(true);
    pressShare();
    expect(submit).not.toHaveBeenCalled();

    const radio = document.querySelector<HTMLInputElement>(
      `[data-testid='decision-material-option-${SHELF_ID}'] input`,
    );
    if (radio === null) throw new Error("shelf option not mounted");
    act(() => {
      radio.click();
    });
    expect(share?.disabled).toBe(false);
    pressShare();

    const { form, options } = sent();
    expect(options).not.toHaveProperty("encType");
    expect(Object.fromEntries(form.entries())).toEqual({
      _action: "decide",
      kind: "material",
      requestId: REF,
      decision: "approved",
      sourceId: SHELF_ID,
    });
  });

  it("shares a library document without fileNames, files or multipart encoding", () => {
    mountMaterial();
    const radio = document.querySelector<HTMLInputElement>(
      `[data-testid='decision-material-option-${SHELF_ID}'] input`,
    );
    if (radio === null) throw new Error("shelf option not mounted");
    act(() => {
      radio.click();
    });
    pressShare();

    const { form, options } = sent();
    expect(options).not.toHaveProperty("encType");
    expect(form.has("fileNames")).toBe(false);
    expect(form.has("file")).toBe(false);
    expect(Object.fromEntries(form.entries())).toEqual({
      _action: "decide",
      kind: "material",
      requestId: REF,
      decision: "approved",
      sourceId: SHELF_ID,
    });
  });
});

/**
 * A proposal's terms row answered on a card that stays: the two hands are
 * replaced, where they stood, by the answer's sentence. The pressed hand
 * holds the focus for the length of the send, and the sentence takes it when
 * it appears. The host below is the seat's shape: it draws the answered item
 * from the answer itself.
 */
describe("moving focus from a proposal action to its inline result on a retained card", () => {
  const ORG = "55555555-5555-4555-8555-555555555555";
  const TERMS_ID = "66666666-6666-4666-8666-666666666666";
  const THREAD_ID = "77777777-7777-4777-8777-777777777777";
  const openProposal = (): CandidateProposalDecision => ({
    kind: "proposal",
    ref: ORG,
    waitingSince: new Date("2026-07-01T00:00:00.000Z"),
    subject: { companyName: "Acme Ltd.", jobTitle: null },
    terms: { agreementId: TERMS_ID, offeredAt: new Date("2026-07-01T00:00:00.000Z"), answer: null },
  });
  const INTERESTED = "decision-proposal-interested-terms";
  const PASS = "decision-proposal-pass-terms";
  const SENTENCE = "decision-proposal-answer-sentence";
  const ANSWERED = "decision-proposal-answered-terms";
  let list: GatedDecisionList<CandidateProposalDecision>;

  function Seat({ entry, inFace }: { entry: CandidateProposalDecision; inFace: boolean }) {
    const [settled, setSettled] = useState<CandidateProposalDecision | null>(null);
    const card = (
      <DecisionCard
        decision={settled ?? entry}
        availabilitySlots={[]}
        timeZone="Asia/Tokyo"
        leadTime={null}
        detailHref={null}
        onDecided={() =>
          setSettled(settleProposal(entry, { agreementId: TERMS_ID }, { kind: "passed" }))
        }
        onProposalSettled={setSettled}
      />
    );
    return inFace ? (
      <div role="dialog" aria-label="face">
        {card}
      </div>
    ) : (
      card
    );
  }

  async function mountSeat(inFace = false): Promise<void> {
    vi.mocked(toast).mockClear();
    list = mountGatedDecisionList<CandidateProposalDecision>({
      entries: [openProposal()],
      keyOf: (entry) => `proposal:${entry.ref}`,
      renderCard: (entry) => <Seat entry={entry} inFace={inFace} />,
      beside: (
        <button type="button" data-testid="another-hand">
          another
        </button>
      ),
    });
    root = list.root;
    container = list.container;
    await list.flush();
    list.holdPosts();
  }

  const byTestId = (testId: string): HTMLElement | null =>
    document.querySelector<HTMLElement>(`[data-testid='${testId}']`);
  const hand = (testId: string): HTMLElement => {
    const element = byTestId(testId);
    if (element === null) throw new Error(`${testId} not mounted`);
    return element;
  };
  async function press(testId: string, { focused }: { focused: boolean }): Promise<void> {
    if (focused) hand(testId).focus();
    act(() => hand(testId).click());
    await list.flush();
  }
  const interestedAck = { ok: true, threadId: THREAD_ID, mutual: true, final: true };

  it("keeps focus on the spinning interest action and then focuses the response outside the tab order", async () => {
    await mountSeat();
    await press(INTERESTED, { focused: true });

    expect(list.countHeldPosts()).toBe(1);
    const pressed = hand(INTERESTED);
    expect(pressed.getAttribute("aria-busy")).toBe("true");
    expect(pressed.getAttribute("aria-disabled")).toBe("true");
    expect(pressed.hasAttribute("disabled")).toBe(false);
    expect(hand(PASS).hasAttribute("disabled")).toBe(true);
    expect(hand(PASS).hasAttribute("aria-busy")).toBe(false);
    expect(document.activeElement).toBe(pressed);

    await list.releasePost(interestedAck);

    expect(byTestId(INTERESTED)).toBeNull();
    expect(document.activeElement).toBe(hand(SENTENCE));
    expect(hand(SENTENCE).tabIndex).toBe(-1);
    expect(hand(SENTENCE).querySelector("a")).toBeNull();
    expect(byTestId("decision-proposal-chat-terms")).not.toBeNull();
  });

  it("focuses the decline confirmation on the standalone decision page", async () => {
    await mountSeat();
    await press(PASS, { focused: true });
    expect(hand(PASS).getAttribute("aria-busy")).toBe("true");
    expect(hand(INTERESTED).hasAttribute("aria-busy")).toBe(false);
    await list.releasePost({ ok: true, final: true });

    expect(byTestId(SENTENCE)).toBeNull();
    expect(document.activeElement).toBe(hand(ANSWERED));
    expect(hand(ANSWERED).tabIndex).toBe(-1);
  });

  it("leaves focus alone after activating an unfocused control", async () => {
    await mountSeat();
    await press(INTERESTED, { focused: false });
    await list.releasePost(interestedAck);

    expect(byTestId(SENTENCE)).not.toBeNull();
    expect(document.activeElement).toBe(document.body);
  });

  it("preserves focus moved to another element before the response", async () => {
    await mountSeat();
    await press(INTERESTED, { focused: true });
    hand("another-hand").focus();
    await list.releasePost(interestedAck);

    expect(byTestId(SENTENCE)).not.toBeNull();
    expect(document.activeElement).toBe(hand("another-hand"));
  });

  it("skips focus placement on a card inside an open panel", async () => {
    await mountSeat(true);
    await press(INTERESTED, { focused: true });
    await list.releasePost(interestedAck);

    expect(byTestId(SENTENCE)).not.toBeNull();
    expect(document.activeElement).not.toBe(hand(SENTENCE));
  });

  it.each([
    ["refused request", { refused: "proposal_not_found" }],
    ["interrupted request", { transportFailed: true }],
  ])(
    "%s restores both actions and retains focus on the original control",
    async (_name, answer) => {
      await mountSeat();
      await press(INTERESTED, { focused: true });
      await list.releasePost(answer);

      const pressed = hand(INTERESTED);
      expect(pressed.hasAttribute("aria-busy")).toBe(false);
      expect(pressed.hasAttribute("aria-disabled")).toBe(false);
      expect(hand(PASS).hasAttribute("disabled")).toBe(false);
      expect(byTestId(SENTENCE)).toBeNull();
      expect(document.activeElement).toBe(pressed);
      expect(vi.mocked(toast)).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
    },
  );

  it("focuses the result when a refresh brings an answered row after refusal while the action still has focus", async () => {
    await mountSeat();
    await press(INTERESTED, { focused: true });
    await list.releasePost({ refused: "proposal_not_found" });
    expect(document.activeElement).toBe(hand(INTERESTED));

    // By whatever road: the next read carries the item answered.
    list.setEntries([
      settleProposal(
        openProposal(),
        { agreementId: TERMS_ID },
        { kind: "interested", threadId: THREAD_ID },
      ),
    ]);
    await list.revalidate();

    expect(byTestId(INTERESTED)).toBeNull();
    expect(document.activeElement).toBe(hand(SENTENCE));
  });

  it("restores lost result focus after list movement unless the user moved it elsewhere", async () => {
    await mountSeat();
    await press(INTERESTED, { focused: true });
    await list.releasePost(interestedAck);
    const sentence = hand(SENTENCE);
    expect(document.activeElement).toBe(sentence);

    // A list that moves the card: the browser drops the focus of a moved node.
    const moveTheCard = async (): Promise<void> => {
      const item = sentence.closest("li");
      if (item === null) throw new Error("card not in a list");
      await act(async () => {
        item.parentElement?.appendChild(item);
        sentence.blur();
        await Promise.resolve();
      });
    };
    await moveTheCard();
    expect(document.activeElement).toBe(sentence);

    hand("another-hand").focus();
    hand("another-hand").blur();
    await moveTheCard();
    expect(document.activeElement).toBe(document.body);
  });
});
