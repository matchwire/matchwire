// @vitest-environment jsdom
import { messageThreadSlotsAsidePoint } from "@matchwire/edition";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import {
  createMemoryRouter,
  data,
  isRouteErrorResponse,
  RouterProvider,
  useActionData,
  useLoaderData,
  useRouteError,
} from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { thrownRouteError } from "../components/shell/route-error-test-fixture";
import {
  readBeforeOverlayOpenFocus,
  settleReturnedFocus,
} from "../components/ui/overlay-open-focus.test-helper";
import { Toaster } from "../components/ui/toast";
import { jaTestInstance } from "../i18n/test-instance";
import jaMessages from "../locales/ja/messages.json";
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
import type { Route } from "./+types/message-thread";
import MessageThreadPage, { clientAction, ErrorBoundary } from "./message-thread";
import { unpressable } from "../testing/unpressable";

/**
 * The fragment table of the build under test: empty, as the file is in a
 * build without a module, or holding a fake fragment at the room's point,
 * as a build pointed at a module answers it.
 */
const table = vi.hoisted(() => ({ components: {} as Record<string, unknown> }));
vi.mock("../edition-web-fragment-table", () => ({
  get editionWebFragmentComponents() {
    return table.components;
  },
}));

/** The props the fake fragment was handed, one entry per render. */
const handed: object[] = [];

/** A fake fragment at the room's point: records what the page handed it and stands as a paragraph. */
function AsideFragment(props: object) {
  handed.push(props);
  return <p data-testid="test-ee-fragment" />;
}

/** The table of a build made without a module: the file as it is. */
async function communityTable(): Promise<void> {
  const actual = await vi.importActual<typeof import("../edition-web-fragment-table")>(
    "../edition-web-fragment-table",
  );
  table.components = actual.editionWebFragmentComponents;
}

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

type LoaderData = Route.ComponentProps["loaderData"];

const VIEWER_ID = "11111111-1111-4111-8111-111111111111";
const CANDIDATE_ID = "22222222-2222-4222-8222-222222222222";
const COLLEAGUE_ID = "33333333-3333-4333-8333-333333333333";
const THREAD_ID = "44444444-4444-4444-8444-444444444444";
const JOB_ID = "77777777-7777-4777-8777-777777777777";
const SLOT_ID = "88888888-8888-4888-8888-888888888888";

const AGREEMENT_ID = "99999999-9999-4999-8999-999999999999";
const CANDIDACY_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

/** The overlap the loader offers first: one pressable time in Tokyo, from the interviewer's own. */
const OVERLAP = {
  basis: "interviewer" as const,
  basisNames: ["Kotani"],
  overlap: [{ startsAt: "2030-01-15T01:00:00.000Z", endsAt: "2030-01-15T02:00:00.000Z" }],
};

function loaderData(
  options: {
    assignee?: boolean;
    // Membership alone does not give the viewer permission to speak for the company.
    participant?: boolean;
    agreementSeat?: boolean;
    confirmedSlot?: boolean;
    overlap?: boolean;
    aside?: unknown;
    /** The team's status the read returns; unsaid, the chat is open. */
    status?: "open" | "in_progress" | "closed";
    /** The job picker's rows; unsaid, the chat offers no “Propose a job”. */
    proposal?: unknown;
  } = {},
): LoaderData {
  // The agreed-terms seat with its completed, unverdicted interview (D-069):
  // the chat is the stance home, so the slot row carries the verdict hands.
  const seat =
    options.agreementSeat === true
      ? {
          jobId: null,
          topic: { kind: "agreement", agreementId: AGREEMENT_ID, openedAt: "2026-07-20T03:00:00Z" },
          agreement: {
            id: AGREEMENT_ID,
            recordedAt: "2026-07-20T02:00:00Z",
            answer: "proceed",
            answeredAt: "2026-07-20T03:00:00Z",
          },
          candidacy: { id: CANDIDACY_ID, state: "applied" },
          interviewSlots: [
            {
              id: SLOT_ID,
              status: "confirmed",
              startsAt: new Date("2026-07-25T10:00:00.000Z").toISOString(),
              endsAt: new Date("2026-07-25T11:00:00.000Z").toISOString(),
              candidateResponse: "accepted",
              respondedAt: null,
              confirmedAt: new Date("2026-07-21T00:00:00.000Z").toISOString(),
              employerVerdict: null,
              employerVerdictAt: null,
              candidateVerdict: null,
              candidateVerdictAt: null,
              done: true,
            },
          ],
        }
      : {
          topic: {
            kind: "job",
            jobId: JOB_ID,
            jobTitle: "Founding Engineer",
            jobPublished: true,
            openedAt: "2026-07-01T00:00:00Z",
          },
          earlierTopics: [],
        };
  return {
    metaTitle: "Message details — matchwire",
    detail: {
      threadId: THREAD_ID,
      jobId: JOB_ID,
      jobTitle: "Founding Engineer",
      jobPublished: true,
      candidatePersonId: CANDIDATE_ID,
      candidateName: "Hana Smith",
      employerParticipantPersonId: options.participant === false ? COLLEAGUE_ID : VIEWER_ID,
      employerParticipantName: options.participant === false ? "Taro Recruiter" : "Yuji Isobe",
      viewerCanReply: options.participant !== false,
      messageCount: 0,
      latestMessageAt: null,
      snippet: null,
      receivedAt: new Date("2026-07-09T00:00:00Z").toISOString(),
      workstate: {
        status: options.status ?? "open",
        assigneePersonId: options.assignee === true ? VIEWER_ID : null,
        assigneeName: options.assignee === true ? "Yuji Isobe" : null,
        assigneeAvatarUrl: null,
      },
      messages: [],
      interviewSlots: [
        {
          id: SLOT_ID,
          // A test states a confirmed, not-yet-started interview.
          status: options.confirmedSlot === true ? "confirmed" : "proposed",
          startsAt: new Date("2026-08-01T10:00:00.000Z").toISOString(),
          endsAt: null,
          candidateResponse: options.confirmedSlot === true ? "accepted" : null,
          respondedAt: null,
          confirmedAt:
            options.confirmedSlot === true
              ? new Date("2026-07-20T09:00:00.000Z").toISOString()
              : null,
          cancelledAt: null,
          cancelledBy: null,
          cancelledByName: null,
          candidateAvailabilityNote: null,
          done: false,
          started: false,
        },
      ],
      pairMutual: true,
      openedByMutualAt: null,
      // The room is open — the sharing-end clock has not closed it.
      closedAt: null,
      ...seat,
    },
    timeZone: "Asia/Tokyo",
    viewerPersonId: VIEWER_ID,
    sharedContacts: null,
    slotProposal: options.overlap === true ? OVERLAP : { basis: null, basisNames: [], overlap: [] },
    // What a module's `load` answered for the room's point, under the
    // point's id — absent, as a community loader's data is, unless a test says.
    ...(options.aside !== undefined ? { [messageThreadSlotsAsidePoint.id]: options.aside } : {}),
    ...(options.proposal !== undefined ? { proposal: options.proposal } : {}),
  } as unknown as LoaderData;
}

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
let received: Array<Record<string, unknown>>;
let responses: unknown[];
/** How many times the route's loader ran — the revalidation counter. */
let loaderRuns: number;
let mounted: LoaderData;
let slotFit: SlotFitNext;
let slotFitAsks: string[];

/** The route's real boundary under the data router, which hands the error through the hook. */
function Boundary() {
  const error = useRouteError();
  return <ErrorBoundary {...({ error } as unknown as Route.ErrorBoundaryProps)} />;
}

function Host() {
  const data_ = useLoaderData() as LoaderData;
  const actionData = useActionData();
  return (
    <MessageThreadPage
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

async function mount(
  options: {
    assignee?: boolean;
    participant?: boolean;
    agreementSeat?: boolean;
    confirmedSlot?: boolean;
    overlap?: boolean;
    aside?: unknown;
    status?: "open" | "in_progress" | "closed";
    proposal?: unknown;
  } = {},
): Promise<void> {
  received = [];
  responses = [];
  loaderRuns = 0;
  handed.length = 0;
  slotFit = "unknown";
  slotFitAsks = [];
  mounted = loaderData(options);
  router = createMemoryRouter(
    [
      {
        path: "/messages/:threadId",
        loader: (): LoaderData => {
          loaderRuns += 1;
          return mounted;
        },
        // The framework's seat for `clientAction`: the route's real one, over
        // a `serverAction` that answers the next queued response — or throws
        // it, as the single-fetch layer throws a cut-off POST's `TypeError`
        // and a server-thrown route response alike.
        action: ({ request, params, context }) =>
          clientAction({
            request,
            params,
            context,
            serverAction: async () => {
              received.push(Object.fromEntries((await request.formData()).entries()));
              const next = responses.shift() ?? { ok: true };
              if (next instanceof Error || isRouteErrorResponse(next)) throw next;
              return next;
            },
          } as unknown as Route.ClientActionArgs),
        HydrateFallback: () => null,
        Component: Host,
        ErrorBoundary: Boundary,
      },
      {
        path: "/org/slot-fit",
        loader: slotFitLoader(
          () => slotFit,
          (search) => slotFitAsks.push(search),
        ),
      },
    ],
    { initialEntries: [`/messages/${THREAD_ID}`] },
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

/** Drop the live root and its container, so a second mount in one test never leaves a stale room in the document. */
async function unmount(): Promise<void> {
  // Drain the module-level toast store (close every live toast) so entries
  // never leak into the next test's fresh Toaster.
  for (const close of Array.from(
    container.querySelectorAll<HTMLElement>("[data-testid='toast'] > button"),
  )) {
    await act(async () => close.click());
  }
  act(() => {
    root.unmount();
  });
  container.remove();
}

afterEach(async () => {
  await unmount();
  table.components = {};
});

/** Let the router process a response/revalidation before asserting. */
async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function byTestId(testId: string): HTMLElement {
  // Query the document: Confirm faces may render through a portal.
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

/** The textarea sibling of setInputValue: React needs the NATIVE setter. */
async function setTextareaValue(testId: string, value: string): Promise<void> {
  const textarea = container.querySelector<HTMLTextAreaElement>(`[data-testid='${testId}']`);
  if (textarea === null) throw new Error(`${testId} textarea missing`);
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("submits status and assignment changes without navigation and deduplicates action toasts by work state (AC4)", async () => {
  await mount();
  const locationKey = router.state.location.key;

  responses.push({ ok: true, intent: "set-status", status: "in_progress" });
  await click("set-status-in_progress");
  await flush();
  expect(received[0]).toEqual({ _action: "set-status", status: "in_progress" });
  expect(router.state.navigation.state).toBe("idle");
  expect(router.state.location.key).toBe(locationKey);
  const statusSetNote = jaMessages.thread.statusSetNote.replace(
    "{status}",
    jaMessages.workStatus.in_progress,
  );
  expect(toasts(statusSetNote)).toHaveLength(1);

  // The assign toast rides the same workstate dedupeKey: one seat, one toast.
  responses.push({ ok: true, intent: "assign" });
  await click("assign-self");
  await flush();
  expect(received[1]).toEqual({ _action: "assign" });
  expect(toasts(jaMessages.thread.assignedNote)).toHaveLength(1);
  expect(toasts(statusSetNote)).toHaveLength(0);
});

it("explains who can reply without exposing the composer even after claiming the conversation", async () => {
  await mount({ participant: false });
  expect(container.querySelector("[data-testid='reply-body']")).toBeNull();
  const note = byTestId("reply-locked-note");
  expect(note.textContent).toBe(jaMessages.thread.replyLockedNote);
  expect(note.textContent).not.toContain("参加者");
  expect(note.textContent).toContain("管理者");
  // The rail's hand is the team's workstate, not the reply seat.
  expect(byTestId("assign-self").textContent).toBe(jaMessages.thread.assignSelf);
  responses.push({ ok: true, intent: "assign" });
  await click("assign-self");
  await flush();
  expect(toasts(jaMessages.thread.assignedNote)).toHaveLength(1);
  expect(container.querySelector("[data-testid='reply-body']")).toBeNull();
  expect(byTestId("reply-locked-note").textContent).toBe(jaMessages.thread.replyLockedNote);
});

it("submits unassignment through the rail with one specific toast (AC4)", async () => {
  await mount({ assignee: true });

  responses.push({ ok: true, intent: "unassign" });
  await click("unassign-self");
  await flush();
  expect(received[0]).toEqual({ _action: "unassign" });
  expect(toasts(jaMessages.thread.unassignedNote)).toHaveLength(1);
});

it("toasts once per scheduling action without undo on scout confirmation (AC4)", async () => {
  await mount();

  await setInputValue(inputByTestId(container, "thread-slot-propose-date"), "2030-01-15");
  await setInputValue(inputByTestId(container, "thread-slot-propose-start"), "10:00");
  await setInputValue(
    inputByTestId(container, "thread-slot-propose-contact-email"),
    "interviewer@example.com",
  );
  responses.push({ ok: true, intent: "propose-slot" });
  await click("thread-slot-propose");
  await flush();
  // The day-of contact row posts through the same rail submission (D-044).
  expect(received[0]).toMatchObject({
    _action: "propose-slot",
    date: "2030-01-15",
    contactPhone: "",
    contactEmail: "interviewer@example.com",
    contactNote: "",
  });
  expect(toasts(jaMessages.slots.proposedNote)).toHaveLength(1);

  responses.push({ ok: true, intent: "confirm-slot" });
  await click(`thread-slot-confirm-${SLOT_ID}`);
  await flush();
  expect(received[1]).toEqual({ _action: "confirm-slot", slotId: SLOT_ID });
  const [confirmToast] = toasts(jaMessages.slots.confirmedNote);
  expect(confirmToast).toBeDefined();
  // Not the /decisions decided-record verb (ADR-0138 table has no scout
  // row): no undo action — the first-class cancel beside it compensates.
  expect(confirmToast?.querySelector("[data-testid='toast-action']")).toBeNull();

  responses.push({ ok: true, intent: "cancel-slot" });
  await click(`thread-slot-cancel-${SLOT_ID}`);
  await flush();
  expect(received[2]).toEqual({ _action: "cancel-slot", slotId: SLOT_ID });
  expect(toasts(jaMessages.slots.cancelledNote)).toHaveLength(1);
});

it("requires confirmation before canceling a slot and shows only a terminal cancellation toast", async () => {
  await mount({ confirmedSlot: true });

  await click(`thread-slot-cancel-${SLOT_ID}`);
  await flush();
  expect(received).toHaveLength(0);
  expect(byTestId(`thread-slot-cancel-question-${SLOT_ID}`).textContent).toContain(
    "Hana Smithさんとの面談を取り消します。取り消しは候補者に伝わり、元に戻せません。",
  );
  // “Cancel” closes the question and writes nothing.
  await act(async () => {
    Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
      .find((button) => button.textContent === "やめる")
      ?.click();
  });
  await flush();
  expect(received).toHaveLength(0);
  expect(
    document.querySelector(`[data-testid='thread-slot-cancel-confirm-${SLOT_ID}']`),
  ).toBeNull();

  await click(`thread-slot-cancel-${SLOT_ID}`);
  responses.push({ ok: true, intent: "cancel-slot", interview: true });
  await click(`thread-slot-cancel-confirm-${SLOT_ID}`);
  await flush();
  expect(received).toEqual([{ _action: "cancel-slot", slotId: SLOT_ID }]);
  const [cancelToast] = toasts("面談を取り消しました。");
  expect(cancelToast).toBeDefined();
  expect(cancelToast?.querySelector("[data-testid='toast-action']")).toBeNull();
  expect(toasts(jaMessages.slots.cancelledNote)).toHaveLength(0);
});

it("focuses the named interview section after cancellation removes the action", async () => {
  await mount({ confirmedSlot: true });
  const frame = byTestId("thread-slot-section");
  expect(frame.hasAttribute("data-list-frame")).toBe(true);
  expect(frame.getAttribute("tabindex")).toBe("-1");
  const name = document.getElementById(frame.getAttribute("aria-labelledby") ?? "");
  expect(name?.textContent).toBe(jaMessages.slots.heading);

  await click(`thread-slot-cancel-${SLOT_ID}`);
  byTestId(`thread-slot-cancel-confirm-${SLOT_ID}`).focus();
  // The answer's read carries the slot as cancelled: its hand is gone.
  mounted = {
    ...mounted,
    detail: {
      ...mounted.detail,
      interviewSlots: mounted.detail.interviewSlots.map((slot) => ({
        ...slot,
        status: "cancelled",
      })),
    },
  } as LoaderData;
  responses.push({ ok: true, intent: "cancel-slot", interview: true });
  await click(`thread-slot-cancel-confirm-${SLOT_ID}`);
  await flush();
  await settleReturnedFocus();
  expect(document.querySelector(`[data-testid='thread-slot-cancel-${SLOT_ID}']`)).toBeNull();
  expect(document.activeElement).toBe(frame);
});

it("submits agreement passes with record-verdict and one pipeline toast but waits for a decline reason", async () => {
  await mount({ agreementSeat: true });

  responses.push({ ok: true, intent: "record-verdict", verdict: "passed" });
  await click(`thread-slot-verdict-passed-${SLOT_ID}`);
  await flush();
  expect(received[0]).toEqual({ _action: "record-verdict", slotId: SLOT_ID, verdict: "passed" });
  expect(toasts(jaPipeline.candidacy.verdictPassedNote)).toHaveLength(1);
  expect(router.state.navigation.state).toBe("idle");

  // The decline opens its reason face; the confirm stays disabled until a
  // reason is chosen, and nothing reaches the server meanwhile.
  await click(`thread-slot-decline-open-${SLOT_ID}`);
  await flush();
  const confirm = byTestId(`thread-slot-decline-confirm-${SLOT_ID}`);
  expect(unpressable(confirm as HTMLButtonElement)).toBe(true);
  expect(received).toHaveLength(1);
});

it("clears the composer without toasting on reply (AC4)", async () => {
  await mount();
  const locationKey = router.state.location.key;

  const composer = container.querySelector<HTMLTextAreaElement>("[data-testid='reply-body']");
  if (composer === null) throw new Error("reply-body missing");
  await setTextareaValue("reply-body", "Thank you for reaching out.");
  responses.push({ ok: true, intent: "reply" });
  await click("reply-submit");
  await flush();

  expect(received[0]).toEqual({ _action: "reply", body: "Thank you for reaching out." });
  expect(router.state.navigation.state).toBe("idle");
  expect(router.state.location.key).toBe(locationKey);
  // The sender's own bubble is the completion surface: no toast, clean composer.
  expect(container.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
  expect(composer.value).toBe("");
});

it("keeps the page and draft after transport failure and retries the same write before clearing the banner", async () => {
  await mount();
  const composer = container.querySelector<HTMLTextAreaElement>("[data-testid='reply-body']");
  if (composer === null) throw new Error("reply-body missing");
  await setTextareaValue("reply-body", "Reply in progress.");

  // The POST never reaches the server's verdict: the fetch rejects.
  responses.push(new TypeError("Failed to fetch"));
  await click("set-status-in_progress");
  await flush();
  expect(received).toEqual([{ _action: "set-status", status: "in_progress" }]);
  // The pane stayed: no boundary face, the record and the composer intact.
  expect(container.textContent).not.toContain("ホームへ戻る");
  expect(byTestId("message-thread-pane")).toBeTruthy();
  expect(byTestId("thread-messages-empty")).toBeTruthy();
  expect(composer.value).toBe("Reply in progress.");
  const banner = byTestId("message-error");
  expect(banner.getAttribute("role")).toBe("alert");
  expect(banner.textContent).toContain(
    "送れませんでした。通信を確認して、もう一度お試しください。",
  );
  expect(banner.textContent).toContain("もう一度試す");
  expect(container.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
  // No verdict, no re-read: the loaders did not run behind the failure (in
  // an outage that read would fail too and take the shell's boundary).
  expect(loaderRuns).toBe(1);

  // The retry resends the same entries on the same rail. While it is out
  // the Banner's hand is the one spinning (D-360), not the status hand that
  // started the cut-off send, and the reply box stays open: the resend is
  // not a reply.
  const pending = deferred();
  responses.push(pending.promise);
  await click("message-error-retry");
  expect(Array.from(container.querySelectorAll("[aria-busy='true']"))).toEqual([
    byTestId("message-error-retry"),
  ]);
  expect(unpressable(composer)).toBe(false);

  // The verdict's toast fires once and the Banner clears.
  pending.resolve({ ok: true, intent: "set-status", status: "in_progress" });
  await flush();
  expect(received).toEqual([
    { _action: "set-status", status: "in_progress" },
    { _action: "set-status", status: "in_progress" },
  ]);
  expect(container.querySelector("[data-testid='message-error']")).toBeNull();
  expect(toasts("対応中にしました。")).toHaveLength(1);
  expect(composer.value).toBe("Reply in progress.");
  // The verdict re-reads the page as every rail save does.
  expect(loaderRuns).toBe(2);
});

it("inserts only on request, protects edits across reloads and clears them on a chat change", async () => {
  await mount();
  const body = "We look forward to meeting you.";
  mounted = {
    ...mounted,
    interviewDraft: {
      body,
      source: { kind: "interview_confirmed", occurredAt: "2026-07-20T09:00:00.000Z" },
    },
  };
  await act(async () => {
    await router.revalidate();
  });
  await flush();
  const composer = byTestId("reply-body") as HTMLTextAreaElement;
  expect(document.getElementById("reply-draft")?.textContent).toContain(body);
  expect(composer.value).toBe("");
  await click("insert-draft");
  expect(document.activeElement).toBe(composer);
  expect(composer.value).toBe(body);
  expect(received).toEqual([]);
  await setTextareaValue("reply-body", "Edited");
  await act(async () => {
    await router.revalidate();
  });
  await flush();
  expect(unpressable(byTestId("insert-draft") as HTMLButtonElement)).toBe(true);
  await click("insert-draft");
  expect(composer.value).toBe("Edited");
  responses.push(new TypeError("Failed to fetch"));
  await click("reply-submit");
  await flush();
  expect(received).toEqual([{ _action: "reply", body: "Edited" }]);
  expect(composer.value).toBe("Edited");
  expect(byTestId("message-error-retry")).toBeTruthy();
  mounted = loaderData();
  mounted.detail.threadId = "another-chat";
  await act(async () => {
    await router.navigate("/messages/another-chat");
  });
  await flush();
  expect((byTestId("reply-body") as HTMLTextAreaElement).value).toBe("");
  expect(container.querySelector("[data-testid='message-error-retry']")).toBeNull();
  expect(container.querySelector("[data-testid='message-error']")).toBeNull();
  expect(received).toHaveLength(1);
});

it("preserves failed reply text and sends edited content on retry before clearing the composer", async () => {
  await mount();
  const composer = container.querySelector<HTMLTextAreaElement>("[data-testid='reply-body']");
  if (composer === null) throw new Error("reply-body missing");
  await setTextareaValue("reply-body", "I will send it.");
  responses.push(new TypeError("Failed to fetch"));
  await click("reply-submit");
  await flush();
  expect(received).toEqual([{ _action: "reply", body: "I will send it." }]);
  expect(composer.value).toBe("I will send it.");
  expect(byTestId("message-error").textContent).toContain("送れませんでした");
  expect(byTestId("message-error").getAttribute("role")).toBe("alert");
  expect(byTestId("reply-status").textContent).toBe("");
  expect(container.textContent).not.toContain("ホームへ戻る");

  // The draft edited after the failure is what the retry sends — never an
  // older copy that the verdict would then clear from under the person.
  await setTextareaValue("reply-body", "I will send it. Next week works.");
  // While the resend is out the box it read is closed — its success empties
  // it — and the Banner's hand is the one spinning, not “Send reply” (D-360).
  const pending = deferred();
  responses.push(pending.promise);
  await click("message-error-retry");
  expect(unpressable(composer)).toBe(true);
  expect(Array.from(container.querySelectorAll("[aria-busy='true']"))).toEqual([
    byTestId("message-error-retry"),
  ]);
  pending.resolve({ ok: true, intent: "reply" });
  await flush();
  expect(received[1]).toEqual({ _action: "reply", body: "I will send it. Next week works." });
  expect(container.querySelector("[data-testid='message-error']")).toBeNull();
  expect(composer.value).toBe("");
  expect(container.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
});

it("retains oversized replies without retry or boundary on 413 and permits shorter resubmission", async () => {
  await mount();
  const composer = container.querySelector<HTMLTextAreaElement>("[data-testid='reply-body']");
  if (composer === null) throw new Error("reply-body missing");
  await setTextareaValue("reply-body", "A very long reply.");
  responses.push(await thrownRouteError(null, { status: 413 }));
  await click("reply-submit");
  await flush();
  expect(composer.value).toBe("A very long reply.");
  expect(byTestId("message-error").getAttribute("role")).toBe("alert");
  expect(byTestId("message-error").textContent).toBe(
    "送った内容が大きすぎて受け付けられませんでした。内容を減らして、もう一度お試しください。",
  );
  expect(container.querySelector("[data-testid='message-error-retry']")).toBeNull();
  expect(container.textContent).not.toContain("ホームへ戻る");

  await setTextareaValue("reply-body", "A short reply.");
  responses.push({ ok: true, intent: "reply" });
  await click("reply-submit");
  await flush();
  expect(received.map((entry) => entry.body)).toEqual(["A very long reply.", "A short reply."]);
  expect(container.querySelector("[data-testid='message-error']")).toBeNull();
  expect(composer.value).toBe("");
});

it("passes definitive thrown 4xx responses to the boundary", async () => {
  await mount();
  responses.push(await thrownRouteError("Access denied.", { status: 403 }));
  await click("set-status-in_progress");
  await flush();
  expect(received).toEqual([{ _action: "set-status", status: "in_progress" }]);
  expect(container.textContent).toContain("Access denied.");
  expect(container.textContent).toContain("ホームへ戻る");
  expect(container.querySelector("[data-testid='message-thread-pane']")).toBeNull();
});

/** The slot section and the messages' section, between which the room's point sits. */
function slotCardAndMessages(): { slotCard: HTMLElement; messages: HTMLElement } {
  const slotCard = byTestId("thread-slot-section");
  const messages = byTestId("thread-messages-empty").closest("section");
  if (messages === null) throw new Error("messages section missing");
  return { slotCard, messages };
}

it("omits the space between slots and messages without extension data in either edition", async () => {
  await communityTable();
  await mount();
  let { slotCard, messages } = slotCardAndMessages();
  expect(slotCard.nextElementSibling).toBe(messages);
  expect(document.querySelector("[data-testid='test-ee-fragment']")).toBeNull();

  // A fragment at the point, but the loader handed nothing for it: still nothing.
  await unmount();
  table.components = { [messageThreadSlotsAsidePoint.id]: AsideFragment };
  await mount();
  ({ slotCard, messages } = slotCardAndMessages());
  expect(slotCard.nextElementSibling).toBe(messages);
  expect(document.querySelector("[data-testid='test-ee-fragment']")).toBeNull();
  expect(handed).toEqual([]);
});

it("renders the extension between slots and messages with only data", async () => {
  table.components = { [messageThreadSlotsAsidePoint.id]: AsideFragment };
  await mount({ aside: { marker: "x" } });
  const { slotCard, messages } = slotCardAndMessages();
  const fragment = byTestId("test-ee-fragment");
  expect(slotCard.nextElementSibling).toBe(fragment);
  expect(fragment.nextElementSibling).toBe(messages);
  // No wrapper of the page's own around it: the fragment is the room's direct child.
  expect(fragment.parentElement).toBe(slotCard.parentElement);
  expect(handed.length).toBeGreaterThan(0);
  for (const props of handed) expect(props).toStrictEqual({ data: { marker: "x" } });
});

it("submits once on repeated clicks, marks only the active action busy and disables siblings until completion (AC4)", async () => {
  await mount();
  const pending = deferred();
  responses.push(pending.promise);

  await click("set-status-closed");
  const closed = byTestId("set-status-closed") as HTMLButtonElement;
  const inProgress = byTestId("set-status-in_progress") as HTMLButtonElement;
  const assign = byTestId("assign-self") as HTMLButtonElement;
  const reply = byTestId("reply-submit") as HTMLButtonElement;
  // The pressed hand wears the spinner; the rail's other hands only refuse.
  expect(closed.getAttribute("aria-busy")).toBe("true");
  expect(unpressable(closed)).toBe(true);
  expect(inProgress.getAttribute("aria-busy")).toBeNull();
  expect(unpressable(inProgress)).toBe(true);
  expect(assign.getAttribute("aria-busy")).toBeNull();
  expect(unpressable(assign)).toBe(true);
  expect(unpressable(reply)).toBe(true);
  expect(byTestId("reply-status").textContent).toBe("");
  await click("set-status-closed");
  expect(received).toHaveLength(1);

  pending.resolve({ ok: true, intent: "set-status", status: "closed" });
  await flush();
  expect(received).toHaveLength(1);
  expect(byTestId("reply-status").textContent).toBe("");
  expect(closed.getAttribute("aria-busy")).toBeNull();
  expect(unpressable(closed)).toBe(false);
  expect(unpressable(inProgress)).toBe(false);
  expect(unpressable(assign)).toBe(false);
  expect(unpressable(reply)).toBe(false);
  expect(
    toasts(jaMessages.thread.statusSetNote.replace("{status}", jaMessages.workStatus.closed)),
  ).toHaveLength(1);
});

/** Press “Mark in progress” and let the answer and the reread that makes it the current status land. */
async function pressInProgress(): Promise<HTMLButtonElement> {
  const hand = byTestId("set-status-in_progress") as HTMLButtonElement;
  responses.push({ ok: true, intent: "set-status", status: "in_progress" });
  mounted = loaderData({ status: "in_progress" });
  await click("set-status-in_progress");
  await flush();
  expect(byTestId("thread-status").textContent).toBe(jaMessages.workStatus.in_progress);
  return hand;
}

it("retains focused current status without accepting clicks until focus leaves", async () => {
  await mount();
  byTestId("set-status-in_progress").focus();
  const hand = await pressInProgress();

  expect(byTestId("set-status-in_progress")).toBe(hand);
  expect(document.activeElement).toBe(hand);
  expect(hand.hasAttribute("disabled")).toBe(false);
  expect(hand.getAttribute("aria-disabled")).toBe("true");
  expect(hand.hasAttribute("aria-busy")).toBe(false);

  // A key press reaches a button as a click: neither sends.
  await click("set-status-in_progress");
  await click("set-status-in_progress");
  await flush();
  expect(received).toEqual([{ _action: "set-status", status: "in_progress" }]);
  expect(document.activeElement).toBe(hand);

  await act(async () => {
    byTestId("set-status-closed").focus();
  });
  expect(hand.disabled).toBe(true);
  expect(hand.hasAttribute("aria-disabled")).toBe(false);
  expect(document.activeElement).toBe(byTestId("set-status-closed"));
});

it("keeps unfocused current status actions natively disabled", async () => {
  await mount({ status: "in_progress" });
  const standing = byTestId("set-status-in_progress") as HTMLButtonElement;
  expect(standing.disabled).toBe(true);
  expect(standing.hasAttribute("aria-disabled")).toBe(false);
  await unmount();

  // A pointer press in a browser that leaves the focus where it was — on another hand.
  await mount();
  byTestId("assign-self").focus();
  const hand = await pressInProgress();
  expect(document.activeElement).toBe(byTestId("assign-self"));
  expect(hand.disabled).toBe(true);
  expect(hand.hasAttribute("aria-disabled")).toBe(false);
});

it("forgets removed controls and skips their disabled replacements in tab order", async () => {
  await mount();
  byTestId("set-status-in_progress").focus();
  await pressInProgress();

  // The chat becomes a record to read: the hands leave with no blur to hear.
  mounted = { ...loaderData({ status: "in_progress" }), recordOnly: true } as LoaderData;
  await act(async () => {
    await router.revalidate();
  });
  await flush();
  expect(document.querySelector("[data-testid='set-status-in_progress']")).toBeNull();

  mounted = loaderData({ status: "in_progress" });
  await act(async () => {
    await router.revalidate();
  });
  await flush();
  const back = byTestId("set-status-in_progress") as HTMLButtonElement;
  expect(back.disabled).toBe(true);
  expect(back.hasAttribute("aria-disabled")).toBe(false);
});

it("keeps focus across window blur and restores interactivity after a status change", async () => {
  await mount();
  byTestId("set-status-in_progress").focus();
  const hand = await pressInProgress();

  // Leaving the window: the hand hears a blur while the focus is still its own.
  await act(async () => {
    hand.dispatchEvent(new FocusEvent("blur"));
    hand.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  });
  expect(document.activeElement).toBe(hand);
  expect(hand.hasAttribute("disabled")).toBe(false);
  expect(hand.getAttribute("aria-disabled")).toBe("true");

  // A colleague closed the chat: the reread makes another status the current one.
  mounted = loaderData({ status: "closed" });
  await act(async () => {
    await router.revalidate();
  });
  await flush();
  expect(byTestId("thread-status").textContent).toBe(jaMessages.workStatus.closed);
  expect(byTestId("set-status-in_progress")).toBe(hand);
  expect(hand.disabled).toBe(false);
  expect(hand.hasAttribute("aria-disabled")).toBe(false);
  expect(document.activeElement).toBe(hand);
  expect((byTestId("set-status-closed") as HTMLButtonElement).disabled).toBe(true);
});

it("disables the busy reply button and body during submission and clears text only on success", async () => {
  await mount();
  await setTextareaValue("reply-body", "Checking the sending state.");
  const pending = deferred();
  responses.push(pending.promise);

  const status = byTestId("reply-status");
  expect(status.getAttribute("role")).toBe("status");
  expect(status.getAttribute("aria-live")).toBe("polite");
  expect(status.classList.contains("sr-only")).toBe(true);
  expect(status.textContent).toBe("");

  await click("reply-submit");
  const submit = byTestId("reply-submit") as HTMLButtonElement;
  const body = byTestId("reply-body") as HTMLTextAreaElement;
  expect(submit.getAttribute("aria-busy")).toBe("true");
  expect(unpressable(submit)).toBe(true);
  expect(unpressable(body)).toBe(true);
  expect(received).toHaveLength(1);
  expect(status.textContent).toBe(jaMessages.thread.replySending);

  pending.resolve({ ok: true, intent: "reply" });
  await flush();
  expect(submit.getAttribute("aria-busy")).toBeNull();
  expect(unpressable(submit)).toBe(false);
  expect(unpressable(body)).toBe(false);
  expect(body.value).toBe("");
  expect(status.textContent).toBe(jaMessages.thread.replySentNote);
  expect(container.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
});

it("blocks blank replies with a linked inline error that clears on typing without a banner", async () => {
  await mount();
  const body = byTestId("reply-body") as HTMLTextAreaElement;
  // No native `required`: the browser's bubble is not the inline error, and
  // it would let whitespace through anyway.
  expect(body.hasAttribute("required")).toBe(false);
  await setTextareaValue("reply-body", "  \n\t ");
  await click("reply-submit");
  expect(received).toHaveLength(0);
  const error = byTestId("reply-body-error");
  expect(error.textContent).toBe(jaMessages.thread.bodyRequired);
  expect(error.getAttribute("role")).toBe("alert");
  expect(body.getAttribute("aria-invalid")).toBe("true");
  expect(body.getAttribute("aria-describedby")?.split(" ")).toContain(error.id);
  expect(document.activeElement).toBe(body);
  expect(container.querySelector("[data-testid='message-error']")).toBeNull();
  expect(body.value).toBe("  \n\t ");

  await setTextareaValue("reply-body", "B");
  expect(container.querySelector("[data-testid='reply-body-error']")).toBeNull();
  expect(body.getAttribute("aria-invalid")).toBeNull();
});

it("shows body-specific 400 inline with retained text and other 400s in the banner", async () => {
  await mount();
  const body = byTestId("reply-body") as HTMLTextAreaElement;
  await setTextareaValue("reply-body", "Body");
  responses.push(data({ error: jaMessages.thread.bodyRequired, field: "body" }, { status: 400 }));
  await click("reply-submit");
  await flush();
  expect(byTestId("reply-body-error").textContent).toBe(jaMessages.thread.bodyRequired);
  expect(body.getAttribute("aria-invalid")).toBe("true");
  expect(container.querySelector("[data-testid='message-error']")).toBeNull();
  expect(body.value).toBe("Body");
  expect(container.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
  // The refusal's own `role="alert"` does the telling: the status region
  // clears “Sending your reply.” to avoid a second announcement.
  expect(byTestId("reply-status").textContent).toBe("");

  // Another hand's answer on the rail leaves the field's sentence standing;
  // only typing, or the reply's own send, moves it.
  responses.push({ ok: true, intent: "set-status", status: "closed" });
  await click("set-status-closed");
  await flush();
  expect(byTestId("reply-body-error").textContent).toBe(jaMessages.thread.bodyRequired);

  // The reply's own accepted send empties the box at acceptance, before any
  // answer; a body refusal for that send fills it again.
  const pending = deferred();
  responses.push(pending.promise);
  await click("reply-submit");
  expect(container.querySelector("[data-testid='reply-body-error']")).toBeNull();
  pending.resolve(data({ error: jaMessages.thread.bodyRequired, field: "body" }, { status: 400 }));
  await flush();
  expect(byTestId("reply-body-error").textContent).toBe(jaMessages.thread.bodyRequired);

  // A field-less refusal of the reply goes to the Banner, not the field.
  await setTextareaValue("reply-body", "Edited body");
  expect(container.querySelector("[data-testid='reply-body-error']")).toBeNull();
  const toastTexts = () =>
    Array.from(container.querySelectorAll("[data-testid='toast']"), (node) => node.textContent);
  const toastsBefore = toastTexts();
  responses.push(data({ error: "Cannot reply in this room." }, { status: 400 }));
  await click("reply-submit");
  await flush();
  expect(byTestId("message-error").textContent).toBe("Cannot reply in this room.");
  expect(container.querySelector("[data-testid='reply-body-error']")).toBeNull();
  expect(body.getAttribute("aria-invalid")).toBeNull();
  expect(body.value).toBe("Edited body");
  expect(toastTexts()).toEqual(toastsBefore);
  expect(toasts("Cannot reply in this room.")).toHaveLength(0);
});

it("leaves prior actions idle and all five controls disabled during a slot proposal", async () => {
  await mount();
  responses.push({ ok: true, intent: "assign" });
  await click("assign-self");
  await flush();
  expect(toasts(jaMessages.thread.assignedNote)).toHaveLength(1);

  await setInputValue(inputByTestId(container, "thread-slot-propose-date"), "2030-01-15");
  await setInputValue(inputByTestId(container, "thread-slot-propose-start"), "10:00");
  await setInputValue(
    inputByTestId(container, "thread-slot-propose-contact-email"),
    "interviewer@example.com",
  );
  const pending = deferred();
  responses.push(pending.promise);
  await click("thread-slot-propose");
  const assign = byTestId("assign-self") as HTMLButtonElement;
  const reply = byTestId("reply-submit") as HTMLButtonElement;
  const closed = byTestId("set-status-closed") as HTMLButtonElement;
  const inProgress = byTestId("set-status-in_progress") as HTMLButtonElement;
  expect(received[1]).toMatchObject({ _action: "propose-slot" });
  // The slot's send is not any standing hand's: no spinner on them, only the rail-wide refusal.
  for (const hand of [assign, reply, closed, inProgress]) {
    expect(hand.getAttribute("aria-busy")).toBeNull();
    expect(unpressable(hand)).toBe(true);
  }

  pending.resolve({ ok: true, intent: "propose-slot" });
  await flush();
  expect(unpressable(assign)).toBe(false);
  expect(unpressable(reply)).toBe(false);
  expect(unpressable(closed)).toBe(false);
  expect(unpressable(inProgress)).toBe(false);
  expect(toasts(jaMessages.slots.proposedNote)).toHaveLength(1);
});

/** Let the fit debounce elapse and the fetcher answer. */
async function settleSlotFit(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 350));
  });
  await flush();
}

it("prefills date, start and end from matching slots above the fields and hides empty suggestions", async () => {
  await mount({ overlap: true });
  expect(byTestId("thread-slot-overlap").textContent).toContain(jaMessages.slots.overlapHeading);
  expect(byTestId("thread-slot-overlap").textContent).toContain(
    jaMessages.slots.overlapNoteInterviewer.replace("{names}", "Kotani"),
  );
  // The button is as wide as its label in a wrapping row. No browser lane draws it, so the class is read here.
  expect(byTestId("thread-slot-overlap-0").classList).toContain("wrap-anywhere");
  await click("thread-slot-overlap-0");
  expect(inputByTestId(container, "thread-slot-propose-date").value).toBe("2030-01-15");
  expect(inputByTestId(container, "thread-slot-propose-start").value).toBe("10:00");
  expect(inputByTestId(container, "thread-slot-propose-end").value).toBe("11:00");
  act(() => {
    root.unmount();
  });
  container.remove();
  await mount();
  expect(document.querySelector("[data-testid='thread-slot-overlap']")).toBeNull();
});

it("checks complete slots and warns without blocking submission only outside availability", async () => {
  await mount();
  slotFit = "outside";
  await setInputValue(inputByTestId(container, "thread-slot-propose-date"), "2030-01-15");
  await setInputValue(inputByTestId(container, "thread-slot-propose-start"), "10:00");
  expect(slotFitAsks).toEqual([]);
  await setInputValue(inputByTestId(container, "thread-slot-propose-end"), "11:00");
  await settleSlotFit();
  expect(slotFitAsks).toEqual([
    `?threadId=${THREAD_ID}&startsAt=2030-01-15T01%3A00%3A00.000Z&endsAt=2030-01-15T02%3A00%3A00.000Z`,
  ]);
  expect(byTestId("thread-slot-fit-note").textContent).toBe(
    jaMessages.slots.fitOutside.replace("{slot}", "2030/1/15(火)10:00〜11:00"),
  );
  responses.push({ ok: true, intent: "propose-slot" });
  await click("thread-slot-propose");
  await flush();
  expect(received[0]).toMatchObject({ _action: "propose-slot", date: "2030-01-15" });

  slotFit = "within";
  await setInputValue(inputByTestId(container, "thread-slot-propose-end"), "12:00");
  await settleSlotFit();
  // The action's revalidation may re-ask; the last ask is the new interval's.
  expect(slotFitAsks.at(-1)).toContain("endsAt=2030-01-15T03%3A00%3A00.000Z");
  expect(document.querySelector("[data-testid='thread-slot-fit-note']")).toBeNull();
});

/** The chat's propose form, for the walk of its note's place (D-295). */
const slotFitWalk: SlotFitWalk = {
  container: () => container,
  noteTestId: "thread-slot-fit-note",
  dateTestId: "thread-slot-propose-date",
  startTestId: "thread-slot-propose-start",
  endTestId: "thread-slot-propose-end",
  submitTestId: "thread-slot-propose",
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
    await click("thread-slot-propose");
  },
  sends: () => received.length,
  outside: (end) => jaMessages.slots.fitOutside.replace("{slot}", `2030/1/15(火)10:00〜${end}`),
  unchecked: jaMessages.slots.fitUnchecked,
};

it("announces lookup failure inline while keeping all fields, proposal and draft reply available", async () => {
  await mount();
  await setTextareaValue("reply-body", "Reply in progress.");
  await walkCutOffRead(slotFitWalk);
  const composer = container.querySelector<HTMLTextAreaElement>("[data-testid='reply-body']");
  expect(composer?.value).toBe("Reply in progress.");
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
  await unmount();
  await mount();
  await walkRefusedRead(slotFitWalk);
});

/** One opening beat (`OVERLAY_OPEN_FOCUS_DELAY`) and the task after it. */
async function beat(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** A press as the keyboard makes it: the hand holds the focus when it is pressed. */
async function press(hand: HTMLElement): Promise<void> {
  hand.focus();
  await act(async () => hand.click());
}

/** One row of the job picker; `proposable: false` is a row that cannot be picked. */
function proposalRow(jobId: string, title: string, proposable: boolean) {
  return {
    jobId,
    title,
    proposable,
    current: null,
    facts: {
      title,
      summary: null,
      baseSalary: { currency: "JPY", unit: "YEAR" as const, min: 9_000_000, max: 12_000_000 },
      published: true,
    },
    assessment: null,
  };
}
const OTHER_JOB_ID = "77777777-7777-4777-8777-777777777778";

it("focuses the first selectable job after opening and restores the proposal trigger on cancel or submit", async () => {
  await mount({
    proposal: {
      options: [
        proposalRow(JOB_ID, "SRE Lead", false),
        proposalRow(OTHER_JOB_ID, "Infrastructure Engineer", true),
      ],
      terms: null,
    },
  });
  await readBeforeOverlayOpenFocus(
    () => press(byTestId("thread-propose-open")),
    () => expect(document.activeElement).toBe(document.body),
  );
  await beat();
  // The first row cannot be picked: its checkbox is not counted.
  expect(document.activeElement).toBe(byTestId(`room-propose-check-${OTHER_JOB_ID}`));

  await click("thread-propose-cancel");
  await beat();
  expect(document.activeElement).toBe(byTestId("thread-propose-open"));

  await press(byTestId("thread-propose-open"));
  await beat();
  await click(`room-propose-check-${OTHER_JOB_ID}`);
  responses.push({ ok: true, proposed: [{ jobId: OTHER_JOB_ID, state: "proposed" }] });
  await click("room-propose-submit");
  await flush();
  await beat();
  expect(received.at(-1)).toMatchObject({ _action: "propose", jobIds: OTHER_JOB_ID });
  expect(container.querySelector("[data-testid='room-propose']")).toBeNull();
  expect(document.activeElement).toBe(byTestId("thread-propose-open"));
});

it("focuses cancel when no jobs are selectable", async () => {
  await mount({
    proposal: { options: [proposalRow(JOB_ID, "SRE Lead", false)], terms: null },
  });
  await press(byTestId("thread-propose-open"));
  await beat();
  // Every checkbox and the send are closed to the person: the way out is the first hand.
  expect(unpressable(byTestId("room-propose-submit"))).toBe(true);
  expect(document.activeElement).toBe(byTestId("thread-propose-cancel"));
});
