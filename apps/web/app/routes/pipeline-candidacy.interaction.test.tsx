// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  createMemoryRouter,
  createRoutesStub,
  data,
  RouterProvider,
  useActionData,
  useLoaderData,
} from "react-router";
import { afterEach, expect, it } from "vitest";
import { getDecisionUndoQueue, takeDecisionUndo } from "../components/decision-undo";
import { Toaster } from "../components/ui/toast";
import { jaTestInstance } from "../i18n/test-instance";
import jaPipeline from "../locales/ja/pipeline.json";
import { inputByTestId, setInputValue } from "../testing/ime-interaction-test-utils";
import {
  type SlotFitNext,
  type SlotFitWalk,
  slotFitLoader,
  walkCutOffRead,
  walkEmptiedField,
  walkFailedRereadOverAnAnswer,
  walkRefusedRead,
  walkRereadUnderTheLine,
  walkRetypeUnderTheLine,
} from "../testing/slot-fit-note-read-failure";
import type { Route } from "./+types/pipeline-candidacy";
import PipelineCandidacyPage from "./pipeline-candidacy";
import {
  settleOverlayOpenFocus,
  settleReturnedFocus,
} from "../components/ui/overlay-open-focus.test-helper";
import { unpressable } from "../testing/unpressable";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

type LoaderData = Route.ComponentProps["loaderData"];

const JOB_ID = "11111111-1111-4111-8111-111111111111";
const CANDIDACY_ID = "22222222-2222-4222-8222-222222222222";
const PROPOSED_SLOT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const DONE_SLOT_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
/** A confirmed interview still ahead — the one whose cancel asks once. */
const UPCOMING_SLOT_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const PAST = new Date(Date.now() - 86_400_000);
const FUTURE = new Date(Date.now() + 86_400_000);

/** The overlap the loader offers first: one pressable time in Tokyo, from the viewer's own. */
const OVERLAP = {
  basis: "viewer" as const,
  basisNames: [],
  overlap: [{ startsAt: "2030-01-15T01:00:00.000Z", endsAt: "2030-01-15T02:00:00.000Z" }],
};

function loaderData(state: string, overlap = false): LoaderData {
  return {
    metaTitle: "Screening details — matchwire",
    view: {
      detail: {
        candidacyId: CANDIDACY_ID,
        personId: "33333333-3333-4333-8333-333333333333",
        personName: "Taro Candidate",
        state,
        profileVersion: null,
        appliedAt: PAST,
        stateChangedAt: PAST,
        confirmedSlotStartsAt: null,
        personToken: "44444444-4444-4444-8444-444444444444",
        jobId: JOB_ID,
        jobTitle: "Founding Engineer",
        jobPublished: true,
        requisitionState: "open",
        transitions: [],
        slots: [
          {
            // A completed, confirmed slot awaiting a verdict anchors the input.
            id: DONE_SLOT_ID,
            startsAt: PAST,
            endsAt: null,
            status: "confirmed",
            candidateResponse: "accepted",
            respondedAt: PAST,
            confirmedAt: PAST,
            cancelledAt: null,
            createdAt: PAST,
            candidateVerdict: null,
            candidateVerdictAt: null,
            employerVerdict: null,
            employerVerdictAt: null,
            started: true,
          },
          {
            id: UPCOMING_SLOT_ID,
            startsAt: FUTURE,
            endsAt: null,
            status: "confirmed",
            candidateResponse: "accepted",
            respondedAt: PAST,
            confirmedAt: PAST,
            cancelledAt: null,
            createdAt: PAST,
            candidateVerdict: null,
            candidateVerdictAt: null,
            employerVerdict: null,
            employerVerdictAt: null,
            started: false,
          },
          {
            id: PROPOSED_SLOT_ID,
            startsAt: FUTURE,
            endsAt: null,
            status: "proposed",
            candidateResponse: null,
            respondedAt: null,
            confirmedAt: null,
            cancelledAt: null,
            createdAt: PAST,
            candidateVerdict: null,
            candidateVerdictAt: null,
            employerVerdict: null,
            employerVerdictAt: null,
            started: false,
          },
        ],
        employment: null,
      },
      sharedContacts: null,
    },
    availabilityFit: {},
    slotProposal: overlap ? OVERLAP : { basis: null, basisNames: [], overlap: [] },
    timeZone: "Asia/Tokyo",
  } as unknown as LoaderData;
}

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
let received: Array<Record<string, unknown>>;
let responses: unknown[];
let mounted: LoaderData;
let slotFit: SlotFitNext;
let slotFitAsks: string[];

function Host() {
  const data_ = useLoaderData() as LoaderData;
  const actionData = useActionData();
  return (
    <PipelineCandidacyPage
      {...({ loaderData: data_, actionData } as unknown as Route.ComponentProps)}
    />
  );
}

/** A response the test resolves later, holding the fetcher in flight. */
function deferred(): { promise: Promise<unknown>; resolve: (value: unknown) => void } {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function mount(state = "interviewing", overlap = false): Promise<void> {
  received = [];
  responses = [];
  slotFit = "unknown";
  slotFitAsks = [];
  mounted = loaderData(state, overlap);
  router = createMemoryRouter(
    [
      {
        path: "/jobs/:jobId/pipeline/:candidacyId",
        loader: (): LoaderData => mounted,
        action: async ({ request }) => {
          received.push(Object.fromEntries((await request.formData()).entries()));
          return responses.shift() ?? { ok: true };
        },
        HydrateFallback: () => null,
        Component: Host,
      },
      {
        path: "/org/slot-fit",
        loader: slotFitLoader(
          () => slotFit,
          (search) => slotFitAsks.push(search),
        ),
      },
    ],
    { initialEntries: [`/jobs/${JOB_ID}/pipeline/${CANDIDACY_ID}`] },
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <RouterProvider router={router} />
        <Toaster />
      </I18nextProvider>,
    );
  });
  // The initial loader resolves asynchronously; settle before interacting.
  await flush();
}

afterEach(async () => {
  // Drain the module-level toast store (close every live toast) so entries
  // never leak into the next test's fresh Toaster.
  for (const close of Array.from(
    container.querySelectorAll<HTMLElement>("[data-testid='toast'] > button"),
  )) {
    await act(async () => close.click());
  }
  // The decision-undo channel is module-level too; no sender is mounted here.
  while (takeDecisionUndo() !== undefined) {
    // drained
  }
  act(() => {
    root.unmount();
  });
  container.remove();
  await settleReturnedFocus();
});

/** Let the router process a response/revalidation before asserting. */
async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function byTestId(testId: string): HTMLElement {
  // Query the document: ConfirmPopover renders its face through a portal.
  const element = document.querySelector<HTMLElement>(`[data-testid='${testId}']`);
  if (element === null) throw new Error(`${testId} missing`);
  return element;
}

async function click(testId: string): Promise<void> {
  await act(async () => {
    byTestId(testId).click();
  });
}

function toasts(text: string): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>("[data-testid='toast']")).filter(
    (node) => node.textContent?.includes(text) === true,
  );
}

it("deduplicates transition and record-verdict fetcher actions with one toast per action and no navigation (AC1)", async () => {
  await mount();
  const locationKey = router.state.location.key;

  responses.push({ ok: true, intent: "transition", to: "offered" });
  // The forward verb asks once in place (D-196); the armed step dispatches.
  await click("transition-offered");
  await click("transition-confirm-offered");
  await flush();

  expect(received[0]).toEqual({ _action: "transition", to: "offered" });
  expect(router.state.navigation.state).toBe("idle");
  expect(router.state.location.key).toBe(locationKey);
  // The state interpolation rides the shipped candidacyState label.
  const moved = jaPipeline.candidacy.movedNote.replace(
    "{state}",
    jaPipeline.candidacyState.offered,
  );
  expect(toasts(moved)).toHaveLength(1);

  // Advance(Next) rides the same state-saved dedupeKey: one gesture, one toast.
  responses.push({ ok: true, intent: "record-verdict", verdict: "passed" });
  await click("record-verdict-passed");
  await flush();
  expect(received[1]).toEqual({
    _action: "record-verdict",
    slotId: DONE_SLOT_ID,
    verdict: "passed",
  });
  expect(toasts(jaPipeline.candidacy.verdictPassedNote)).toHaveLength(1);
  expect(toasts(moved)).toHaveLength(0);
});

it("confirms cancellation once for confirmed interviews with a title-only terminal toast and preserves one-click proposal cancellation (D-139)", async () => {
  await mount();

  await click(`slot-cancel-${UPCOMING_SLOT_ID}`);
  await flush();
  expect(received).toHaveLength(0);
  expect(
    document.querySelector(`[data-testid='slot-cancel-question-${UPCOMING_SLOT_ID}']`)?.textContent,
  ).toContain("Taro Candidateさんとの面談を取り消します。");
  responses.push({ ok: true, intent: "cancel-slot", interview: true });
  await click(`slot-cancel-confirm-${UPCOMING_SLOT_ID}`);
  await flush();
  expect(received).toEqual([{ _action: "cancel-slot", slotId: UPCOMING_SLOT_ID }]);
  const [cancelToast] = toasts(jaPipeline.candidacy.interviewCancelledNote);
  expect(cancelToast).toBeDefined();
  expect(cancelToast?.querySelector("[data-testid='toast-action']")).toBeNull();
  expect(toasts(jaPipeline.candidacy.slotCancelledNote)).toHaveLength(0);

  responses.push({ ok: true, intent: "cancel-slot" });
  await click(`slot-cancel-${PROPOSED_SLOT_ID}`);
  await flush();
  expect(received).toHaveLength(2);
  expect(toasts(jaPipeline.candidacy.slotCancelledNote)).toHaveLength(1);
});

it("queues compensation from confirm-slot Undo without losing the toast to later actions (AC1)", async () => {
  await mount();

  responses.push({ ok: true, intent: "confirm-slot" });
  await click(`slot-confirm-${PROPOSED_SLOT_ID}`);
  await flush();
  expect(received[0]).toEqual({ _action: "confirm-slot", slotId: PROPOSED_SLOT_ID });
  expect(toasts(jaPipeline.candidacy.slotConfirmedNote)).toHaveLength(1);

  expect(document.querySelector(`[data-testid='slot-cancel-${DONE_SLOT_ID}']`)).toBeNull();
  expect(document.querySelector(`[data-testid='slot-started-${DONE_SLOT_ID}']`)).not.toBeNull();
  responses.push({ ok: true, intent: "cancel-slot" });
  await click(`slot-cancel-${PROPOSED_SLOT_ID}`);
  await flush();
  expect(toasts(jaPipeline.candidacy.slotCancelledNote)).toHaveLength(1);
  expect(toasts(jaPipeline.candidacy.slotConfirmedNote)).toHaveLength(1);

  // The undo action publishes the compensating /decisions fields (ADR-0138).
  const [confirmToast] = toasts(jaPipeline.candidacy.slotConfirmedNote);
  const action = confirmToast?.querySelector<HTMLElement>("[data-testid='toast-action']");
  if (action === null || action === undefined) throw new Error("undo action missing");
  await act(async () => action.click());
  expect(getDecisionUndoQueue()).toEqual([
    {
      realm: "staff",
      fields: { kind: "schedule", scheduleOp: "cancel", slotId: PROPOSED_SLOT_ID },
    },
  ]);
});

it("shows one toast for propose-slot (AC1)", async () => {
  await mount();

  await setInputValue(inputByTestId(container, "slot-propose-date"), "2030-01-15");
  await setInputValue(inputByTestId(container, "slot-propose-start"), "10:00");
  await setInputValue(inputByTestId(container, "slot-propose-contact-phone"), "090-1234-5678");
  responses.push({ ok: true, intent: "propose-slot" });
  await click("slot-propose");
  await flush();
  // The day-of contact row posts through the same rail submission (D-044).
  expect(received[0]).toMatchObject({
    _action: "propose-slot",
    date: "2030-01-15",
    start: "10:00",
    contactPhone: "090-1234-5678",
    contactEmail: "",
    contactNote: "",
  });
  expect(toasts(jaPipeline.candidacy.slotProposedNote)).toHaveLength(1);
});

it("blocks empty hire dates with a focused inline error and required badge without native validation and maps field-specific 400s inline", async () => {
  await mount("accepted");
  const input = inputByTestId(container, "hire-start-date");
  expect(input.required).toBe(false);
  expect(input.closest("form")?.noValidate).toBe(true);
  expect(input.closest("label")?.textContent).toContain("必須");
  await setInputValue(input, "");

  await click("hire-open");
  await click("hire-confirm");
  await flush();
  expect(received).toHaveLength(0);
  const error = byTestId("hire-start-date-error");
  expect(error.getAttribute("role")).toBe("alert");
  expect(error.textContent).toBe(jaPipeline.candidacy.startDateRequired);
  expect(document.activeElement).toBe(input);
  expect(input.getAttribute("aria-invalid")).toBe("true");
  expect(input.getAttribute("aria-describedby")?.split(" ")).toContain(error.id);
  expect(input.validationMessage).toBe("");
  expect(container.querySelector("[data-testid='candidacy-error']")).toBeNull();
  expect(container.querySelectorAll("[data-testid='toast']")).toHaveLength(0);

  // Typing clears it; the action's own field-bound answer lands on the same field.
  await setInputValue(input, "2030-01-15");
  expect(container.querySelector("[data-testid='hire-start-date-error']")).toBeNull();
  responses.push(
    data({ error: jaPipeline.candidacy.startDateRequired, field: "startDate" }, { status: 400 }),
  );
  if (container.querySelector("[data-testid='hire-confirm']") === null) await click("hire-open");
  await click("hire-confirm");
  await flush();
  expect(received).toHaveLength(1);
  expect(received[0]).toMatchObject({ _action: "register-hire", startDate: "2030-01-15" });
  expect(byTestId("hire-start-date-error").textContent).toBe(
    jaPipeline.candidacy.startDateRequired,
  );
  expect(container.querySelector("[data-testid='candidacy-error']")).toBeNull();
  expect(toasts(jaPipeline.candidacy.hiredNote)).toHaveLength(0);
});

it("submits advancement only on confirmation, restores focus on Escape and disarms after acceptance", async () => {
  await mount();

  // The press arms the question in place — nothing reaches the server.
  await click("transition-offered");
  expect(received).toHaveLength(0);
  const question = byTestId("transition-question-offered");
  // The question names the person, the job (the offer carries it) and the
  // target stage through the shipped labels.
  expect(question.textContent).toContain("Taro Candidateさん");
  expect(question.textContent).toContain("Founding Engineer");
  expect(question.textContent).toContain(jaPipeline.candidacyState.offered);
  expect(byTestId("transition-confirm-offered").textContent).toBe(
    jaPipeline.candidacy.moveConfirm.replace("{state}", jaPipeline.candidacyState.offered),
  );
  // The armed face takes focus on its cancel, never on the confirm.
  const cancel = document.querySelector<HTMLButtonElement>("[data-confirm-cancel='true']");
  expect(cancel).not.toBeNull();
  await settleOverlayOpenFocus();
  expect(document.activeElement).toBe(cancel);

  // Escape inside the armed face disarms and returns focus to the trigger.
  await act(async () => {
    cancel?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(document.querySelector("[data-testid='transition-question-offered']")).toBeNull();
  await settleOverlayOpenFocus();
  expect(document.activeElement).toBe(byTestId("transition-offered"));
  expect(received).toHaveLength(0);

  // One armed face at a time: arming another forward verb (interviewing
  // offers Make an offer and Decide) closes the first question, and a second press
  // of the same verb keeps exactly one armed face.
  await click("transition-offered");
  await click("transition-accepted");
  expect(document.querySelector("[data-testid='transition-question-offered']")).toBeNull();
  expect(document.querySelector("[data-testid='transition-question-accepted']")).not.toBeNull();
  expect(document.querySelectorAll("[data-confirm-armed='true']")).toHaveLength(1);
  expect(received).toHaveLength(0);
  await click("transition-offered");
  expect(document.querySelector("[data-testid='transition-question-accepted']")).toBeNull();
  expect(document.querySelectorAll("[data-confirm-armed='true']")).toHaveLength(1);

  // The armed step dispatches once, and the accepted dispatch disarms.
  responses.push({ ok: true, intent: "transition", to: "offered" });
  await click("transition-confirm-offered");
  await flush();
  expect(received).toEqual([{ _action: "transition", to: "offered" }]);
  expect(document.querySelector("[data-testid='transition-question-offered']")).toBeNull();
  expect(document.querySelector("[data-testid='transition-offered']")).not.toBeNull();
});

it("links to decisions only for required_unanswered 400 responses", async () => {
  // `applied` offers Advance past screening, the verb the document-stage choke refuses.
  await mount("applied");

  responses.push(
    data(
      {
        error: jaPipeline.refusal.required_unanswered,
        refused: "required_unanswered",
      },
      { status: 400 },
    ),
  );
  await click("transition-screening_passed");
  await click("transition-confirm-screening_passed");
  await flush();
  const banner = byTestId("candidacy-error");
  expect(banner.textContent).toContain(jaPipeline.refusal.required_unanswered);
  const door = banner.querySelector("[data-testid='candidacy-decision-face-link']");
  expect(door?.getAttribute("href")).toBe(`/org/decisions/advance/${CANDIDACY_ID}`);
  expect(door?.textContent).toBe(jaPipeline.candidacy.decisionFaceLink);
  expect(container.querySelectorAll("[data-testid='toast']")).toHaveLength(0);

  // The negative pin: another typed refusal renders the sentence alone.
  responses.push(
    data(
      { error: jaPipeline.refusal.confirmed_slot_conflict, refused: "confirmed_slot_conflict" },
      { status: 400 },
    ),
  );
  await click("transition-screening_passed");
  await click("transition-confirm-screening_passed");
  await flush();
  expect(byTestId("candidacy-error").textContent).toBe(jaPipeline.refusal.confirmed_slot_conflict);
  expect(document.querySelector("[data-testid='candidacy-decision-face-link']")).toBeNull();
});

function expectBusy(testId: string): void {
  const button = byTestId(testId) as HTMLButtonElement;
  expect(button.getAttribute("aria-busy")).toBe("true");
  expect(unpressable(button)).toBe(true);
}

/** A hand on the same rail while another send runs: disabled, no spinner. */
function expectHeld(testId: string): void {
  const button = byTestId(testId) as HTMLButtonElement;
  expect(button.getAttribute("aria-busy")).toBeNull();
  expect(unpressable(button)).toBe(true);
}

/** The idle face: pressable, no spinner. */
function expectIdle(testId: string): void {
  const button = byTestId(testId) as HTMLButtonElement;
  expect(button.getAttribute("aria-busy")).toBeNull();
  expect(unpressable(button)).toBe(false);
}

it("spins only the restored offer trigger after confirmation and disables peers until one success toast", async () => {
  await mount();
  const pending = deferred();
  responses.push(pending.promise);

  await click("transition-offered");
  await click("transition-confirm-offered");
  expect(received).toEqual([{ _action: "transition", to: "offered" }]);
  // The accepted dispatch folds the question; the returned trigger spins.
  expect(document.querySelector("[data-testid='transition-question-offered']")).toBeNull();
  expectBusy("transition-offered");
  expectHeld("transition-accepted");
  expectHeld("decline-open");
  expectHeld("record-verdict-passed");

  pending.resolve({ ok: true, intent: "transition", to: "offered" });
  await flush();
  expectIdle("transition-offered");
  expectIdle("transition-accepted");
  expectIdle("decline-open");
  expectIdle("record-verdict-passed");
  const moved = jaPipeline.candidacy.movedNote.replace(
    "{state}",
    jaPipeline.candidacyState.offered,
  );
  expect(toasts(moved)).toHaveLength(1);
});

it("prevents duplicate offers or opening decline while busy and spins Decline after accepting the popover (AC2)", async () => {
  await mount();
  const pending = deferred();
  responses.push(pending.promise);

  // Rapid double press: the second click lands on the disabled trigger — no
  // click event, no re-armed question, one server arrival (the rail's own
  // in-flight ignore stays the second net underneath).
  await click("transition-offered");
  await click("transition-confirm-offered");
  await click("transition-offered");
  expect(received).toHaveLength(1);
  expect(document.querySelector("[data-testid='transition-question-offered']")).toBeNull();
  expectBusy("transition-offered");

  // While the POST is in flight the decline's trigger is disabled, so the
  // popover never opens — nothing to lose, nothing to send.
  expectHeld("decline-open");
  await click("decline-open");
  expect(document.querySelector("[data-testid='decline-confirm']")).toBeNull();
  expect(received).toHaveLength(1);

  pending.resolve({ ok: true, intent: "transition", to: "offered" });
  await flush();
  expectIdle("decline-open");

  // Once idle, the decline opens, dispatches and closes its face on
  // acceptance; the trigger it returned to wears the in-flight face. The
  // verdict anchor slot is awaiting judgment, so decline rides the
  // record-verdict verb — the toast reads the same (one gesture).
  const declinePending = deferred();
  responses.push(declinePending.promise);
  await click("decline-open");
  await click("decision-decline-kind-requirements_unmet");
  await click("decline-confirm");
  expect(received).toHaveLength(2);
  expect(received[1]).toMatchObject({
    _action: "record-verdict",
    slotId: DONE_SLOT_ID,
    verdict: "declined",
    declineKind: "requirements_unmet",
  });
  expect(document.querySelector("[data-testid='decline-confirm']")).toBeNull();
  expectBusy("decline-open");
  expectHeld("transition-offered");

  declinePending.resolve({ ok: true, intent: "record-verdict", verdict: "declined" });
  await flush();
  expectIdle("decline-open");
  expect(toasts(jaPipeline.candidacy.declinedNote)).toHaveLength(1);
});

it("confirms hiring before submitting, spins the restored action and disables start date until one toast", async () => {
  await mount("accepted");
  const pending = deferred();
  responses.push(pending.promise);

  await click("hire-open");
  expect(received).toHaveLength(0);
  await click("hire-confirm");
  expect(received).toHaveLength(1);
  expect(received[0]).toMatchObject({ _action: "register-hire" });
  // The accepted dispatch folds the face (the forward verbs' rule, now the
  // hire's too); the returned trigger spins and the date cannot be edited.
  expect(document.querySelector("[data-testid='hire-confirm']")).toBeNull();
  expectBusy("hire-open");
  expect(unpressable(inputByTestId(container, "hire-start-date"))).toBe(true);

  pending.resolve({ ok: true, intent: "register-hire" });
  await flush();
  expectIdle("hire-open");
  expect(unpressable(inputByTestId(container, "hire-start-date"))).toBe(false);
  expect(toasts(jaPipeline.candidacy.hiredNote)).toHaveLength(1);
});

it("names the next actions region by its heading and allows programmatic focus outside tab order", async () => {
  await mount();
  const frame = byTestId("candidacy-moves");
  const heading = document.getElementById(frame.getAttribute("aria-labelledby") ?? "");
  expect(heading?.textContent).toBe(jaPipeline.candidacy.movesHeading);
  expect(frame.matches("[data-list-frame][tabindex='-1']")).toBe(true);
  frame.focus();
  expect(document.activeElement).toBe(frame);
});

it("focuses the page heading after Enter in the start date field confirms hiring and removes the section", async () => {
  await mount("accepted");
  const pending = deferred();
  responses.push(pending.promise);
  await click("hire-open");
  const input = inputByTestId(container, "hire-start-date");
  // Enter in a field asks its form to submit, by the form's own button.
  await act(async () => {
    input.focus();
    input.form?.requestSubmit(byTestId("hire-confirm"));
  });
  expect(received).toHaveLength(1);
  expect(document.querySelector("[data-testid='hire-confirm']")).toBeNull();

  // The answer converts the candidacy: the hire section leaves the rail.
  mounted = loaderData("converted");
  pending.resolve({ ok: true, intent: "register-hire" });
  await flush();
  expect(document.querySelector("[data-testid='hire-section']")).toBeNull();
  await settleOverlayOpenFocus();
  expect(document.activeElement).toBe(container.querySelector("h1"));
});

it("spins only the active confirmation or proposal action and disables conflicting controls", async () => {
  await mount();
  const confirmPending = deferred();
  responses.push(confirmPending.promise);

  await click(`slot-confirm-${PROPOSED_SLOT_ID}`);
  expect(received).toEqual([{ _action: "confirm-slot", slotId: PROPOSED_SLOT_ID }]);
  expectBusy(`slot-confirm-${PROPOSED_SLOT_ID}`);
  expectHeld(`slot-cancel-${PROPOSED_SLOT_ID}`);
  expectHeld(`slot-cancel-${UPCOMING_SLOT_ID}`);
  expectHeld("slot-propose");
  for (const field of ["slot-propose-date", "slot-propose-start", "slot-propose-end"]) {
    expect(unpressable(inputByTestId(container, field))).toBe(true);
  }

  confirmPending.resolve({ ok: true, intent: "confirm-slot" });
  await flush();
  expectIdle(`slot-confirm-${PROPOSED_SLOT_ID}`);
  expectIdle("slot-propose");
  for (const field of ["slot-propose-date", "slot-propose-start", "slot-propose-end"]) {
    expect(unpressable(inputByTestId(container, field))).toBe(false);
  }

  await setInputValue(inputByTestId(container, "slot-propose-date"), "2030-01-15");
  await setInputValue(inputByTestId(container, "slot-propose-start"), "10:00");
  const proposePending = deferred();
  responses.push(proposePending.promise);
  await click("slot-propose");
  expect(received[1]).toMatchObject({ _action: "propose-slot", date: "2030-01-15" });
  expectBusy("slot-propose");
  expectHeld(`slot-confirm-${PROPOSED_SLOT_ID}`);
  expectHeld(`slot-cancel-${PROPOSED_SLOT_ID}`);

  proposePending.resolve({ ok: true, intent: "propose-slot" });
  await flush();
  expectIdle("slot-propose");
  expect(toasts(jaPipeline.candidacy.slotProposedNote)).toHaveLength(1);
});

it("keeps cancellation confirmation open during other requests and spins Cancel after idle confirmation", async () => {
  await mount();

  // Arm the confirmed interview's question, then start another send.
  await click(`slot-cancel-${UPCOMING_SLOT_ID}`);
  expect(byTestId(`slot-cancel-question-${UPCOMING_SLOT_ID}`)).toBeDefined();
  const otherPending = deferred();
  responses.push(otherPending.promise);
  await click(`slot-cancel-${PROPOSED_SLOT_ID}`);
  expect(received).toEqual([{ _action: "cancel-slot", slotId: PROPOSED_SLOT_ID }]);
  expectBusy(`slot-cancel-${PROPOSED_SLOT_ID}`);
  // The armed confirm is disabled with the rail; a submit the form still
  // receives (Enter on the armed face) is the rail's ignored dispatch, and
  // an ignored dispatch keeps the question — the press is not lost.
  expectHeld(`slot-cancel-confirm-${UPCOMING_SLOT_ID}`);
  const armedForm = byTestId(`slot-cancel-confirm-${UPCOMING_SLOT_ID}`).closest("form");
  await act(async () => {
    armedForm?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(received).toHaveLength(1);
  expect(byTestId(`slot-cancel-question-${UPCOMING_SLOT_ID}`)).toBeDefined();

  otherPending.resolve({ ok: true, intent: "cancel-slot" });
  await flush();
  expectIdle(`slot-cancel-confirm-${UPCOMING_SLOT_ID}`);

  // Idle: the confirm dispatches, folds the question, and the returned
  // trigger wears the in-flight face until the terminal toast.
  const cancelPending = deferred();
  responses.push(cancelPending.promise);
  await click(`slot-cancel-confirm-${UPCOMING_SLOT_ID}`);
  expect(received[1]).toEqual({ _action: "cancel-slot", slotId: UPCOMING_SLOT_ID });
  expect(
    document.querySelector(`[data-testid='slot-cancel-question-${UPCOMING_SLOT_ID}']`),
  ).toBeNull();
  expectBusy(`slot-cancel-${UPCOMING_SLOT_ID}`);

  cancelPending.resolve({ ok: true, intent: "cancel-slot", interview: true });
  await flush();
  expectIdle(`slot-cancel-${UPCOMING_SLOT_ID}`);
  expect(toasts(jaPipeline.candidacy.interviewCancelledNote)).toHaveLength(1);
});

it("spins only the pass action and disables advance and decline while pending", async () => {
  await mount();
  const pending = deferred();
  responses.push(pending.promise);

  await click("record-verdict-passed");
  expect(received[0]).toEqual({
    _action: "record-verdict",
    slotId: DONE_SLOT_ID,
    verdict: "passed",
  });
  expectBusy("record-verdict-passed");
  expectHeld("transition-offered");
  expectHeld("decline-open");

  pending.resolve({ ok: true, intent: "record-verdict", verdict: "passed" });
  await flush();
  expectIdle("record-verdict-passed");
  expect(toasts(jaPipeline.candidacy.verdictPassedNote)).toHaveLength(1);
});

it("shows 400 messages in the same banner using actionData alone (AC2)", () => {
  const Stub = createRoutesStub([
    {
      path: "/jobs/:jobId/pipeline/:candidacyId",
      Component: () => (
        <PipelineCandidacyPage
          {...({
            loaderData: loaderData("interviewing"),
            actionData: { error: "A start date is required." },
          } as unknown as Route.ComponentProps)}
        />
      ),
    },
  ]);
  const markup = renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={[`/jobs/${JOB_ID}/pipeline/${CANDIDACY_ID}`]} />
    </I18nextProvider>,
  );
  expect(markup).toContain('data-testid="candidacy-error"');
  expect(markup).toContain("A start date is required.");
});

it("links to decisions on required_unanswered from actionData alone", () => {
  const Stub = createRoutesStub([
    {
      path: "/jobs/:jobId/pipeline/:candidacyId",
      Component: () => (
        <PipelineCandidacyPage
          {...({
            loaderData: loaderData("applied"),
            actionData: {
              error: jaPipeline.refusal.required_unanswered,
              refused: "required_unanswered",
            },
          } as unknown as Route.ComponentProps)}
        />
      ),
    },
  ]);
  const markup = renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={[`/jobs/${JOB_ID}/pipeline/${CANDIDACY_ID}`]} />
    </I18nextProvider>,
  );
  expect(markup).toMatch(
    new RegExp(
      `data-testid="candidacy-decision-face-link"[^>]*href="/org/decisions/advance/${CANDIDACY_ID}"`,
    ),
  );
  expect(markup).toContain(jaPipeline.candidacy.decisionFaceLink);
  // The door ends a sentence: WCAG 2.5.8's running-text exception, so it
  // stays an inline link without the coarse hit box (D-212).
  const door = /<a[^>]*data-testid="candidacy-decision-face-link"[^>]*>/.exec(markup)?.[0] ?? "";
  expect(door).toMatch(/class="[^"]*\binline-link\b/);
  expect(door).not.toMatch(/class="[^"]*\bcoarse-hit-target\b/);
  expect(door).not.toMatch(/class="[^"]*\binline-flex\b/);
});

/** Let the fit debounce elapse and the fetcher answer. */
async function settleSlotFit(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 350));
  });
  await flush();
}

it("prefills date, start and end from matching slots above the fields and hides empty suggestions", async () => {
  await mount("interviewing", true);
  expect(byTestId("slot-overlap").textContent).toContain(jaPipeline.candidacy.overlapHeading);
  expect(byTestId("slot-overlap").textContent).toContain(jaPipeline.candidacy.overlapNoteViewer);
  const form = document.getElementById("propose-slot");
  expect(form?.tagName).toBe("FORM");
  expect(form?.contains(byTestId("slot-overlap"))).toBe(true);
  expect(
    (byTestId("slot-overlap").compareDocumentPosition(
      inputByTestId(container, "slot-propose-date"),
    ) &
      Node.DOCUMENT_POSITION_FOLLOWING) !==
      0,
  ).toBe(true);
  await click("slot-overlap-0");
  expect(inputByTestId(container, "slot-propose-date").value).toBe("2030-01-15");
  expect(inputByTestId(container, "slot-propose-start").value).toBe("10:00");
  expect(inputByTestId(container, "slot-propose-end").value).toBe("11:00");
  act(() => {
    root.unmount();
  });
  container.remove();
  await mount();
  expect(document.querySelector("[data-testid='slot-overlap']")).toBeNull();
});

it("checks complete slots and warns without blocking submission only outside availability", async () => {
  await mount();
  slotFit = "outside";
  await setInputValue(inputByTestId(container, "slot-propose-date"), "2030-01-15");
  await setInputValue(inputByTestId(container, "slot-propose-start"), "10:00");
  await setInputValue(inputByTestId(container, "slot-propose-end"), "11:00");
  await settleSlotFit();
  expect(slotFitAsks).toEqual([
    `?candidacyId=${CANDIDACY_ID}&startsAt=2030-01-15T01%3A00%3A00.000Z&endsAt=2030-01-15T02%3A00%3A00.000Z`,
  ]);
  expect(byTestId("slot-fit-note").textContent).toBe(
    jaPipeline.candidacy.slotFitOutside.replace("{slot}", "2030/1/15(火)10:00〜11:00"),
  );
  responses.push({ ok: true, intent: "propose-slot" });
  await click("slot-propose");
  await flush();
  expect(received[0]).toMatchObject({ _action: "propose-slot", date: "2030-01-15" });

  slotFit = "within";
  await setInputValue(inputByTestId(container, "slot-propose-end"), "12:00");
  await settleSlotFit();
  expect(document.querySelector("[data-testid='slot-fit-note']")).toBeNull();
});

/** The room's propose form, for the walk of its note's place (D-295). */
const slotFitWalk: SlotFitWalk = {
  container: () => container,
  noteTestId: "slot-fit-note",
  dateTestId: "slot-propose-date",
  startTestId: "slot-propose-start",
  endTestId: "slot-propose-end",
  submitTestId: "slot-propose",
  reply: (next) => {
    slotFit = next;
  },
  asks: () => slotFitAsks.length,
  settle: async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
  },
  drawn: flush,
  propose: async () => {
    responses.push({ ok: true, intent: "propose-slot" });
    await click("slot-propose");
  },
  sends: () => received.length,
  outside: (end) =>
    jaPipeline.candidacy.slotFitOutside.replace("{slot}", `2030/1/15(火)10:00〜${end}`),
  unchecked: jaPipeline.candidacy.slotFitUnchecked,
};

it("reports comparison failure inline and in a live region without disabling three fields or Propose", async () => {
  await mount();
  await walkCutOffRead(slotFitWalk);
  expect(received[0]).toMatchObject({ _action: "propose-slot", date: "2030-01-15" });
});

it("preserves the error without repeated announcement while edited input awaits results", async () => {
  await mount();
  await walkRetypeUnderTheLine(slotFitWalk);
});

it("retains existing notes silently on failed post-submit refresh", async () => {
  await mount();
  await walkFailedRereadOverAnAnswer(slotFitWalk);
});

it("replaces an error only on successful post-submit refresh", async () => {
  await mount();
  await walkRereadUnderTheLine(slotFitWalk);
});

it("clears feedback on any empty field and routes 401 to the boundary", async () => {
  await mount();
  await walkEmptiedField(slotFitWalk);
  act(() => {
    root.unmount();
  });
  container.remove();
  await mount();
  await walkRefusedRead(slotFitWalk);
});
