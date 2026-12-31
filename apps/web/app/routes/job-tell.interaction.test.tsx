// @vitest-environment jsdom
import type { BriefGuideResult } from "@matchwire/schema";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, data, RouterProvider, useLoaderData } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { Toaster } from "../components/ui/toast";
import { jaTestInstance } from "../i18n/test-instance";
import jaJobs from "../locales/ja/jobs.json";
import type { Route } from "./+types/job-tell";
import JobTellPage, { clientAction, shouldRevalidate } from "./job-tell";
import { clearLastSend } from "../lib/transport-failure";
import { JOB_POSTING_VERSION } from "@matchwire/schema";
import { toastWords } from "../testing/toast-words";
import { unpressable } from "../testing/unpressable";
import { readBeforeOverlayOpenFocus } from "../components/ui/overlay-open-focus.test-helper";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const JOB_ID = "00000000-0000-4000-8000-000000000077";

const GUIDE: BriefGuideResult = {
  points: [
    { point: "meetConcrete", status: "ok", note: "The meeting criteria are specific." },
    { point: "declineSafe", status: "ok", note: "The decline conditions look fine." },
    {
      point: "salaryConsistent",
      status: "unknown",
      note: "No published salary to evaluate.",
    },
    { point: "talkingGrounded", status: "attention", note: "The claim lacks evidence." },
    { point: "unknownsListed", status: "unknown", note: "Missing questions for the interview." },
  ],
};

type LoaderData = Route.ComponentProps["loaderData"];

function loaderData(overrides: Record<string, unknown> = {}): LoaderData {
  return {
    metaTitle: "Brief — matchwire",
    title: "SRE",
    posting: { schemaVersion: JOB_POSTING_VERSION, title: "SRE", description: "-" },
    published: true,
    rawRequisitionState: "open",
    hasConvertedHire: false,
    brief: null,
    version: 0,
    closed: false,
    orgRows: [],
    draft: null,
    ...overrides,
  } as unknown as LoaderData;
}

const DRAFT = {
  text: "Decline if the interviewer answers “Seems difficult” to “Can you join the on-call rotation?”",
  count: 3,
  from: "2026-06-20T00:00:00.000Z",
  to: "2026-07-02T00:00:00.000Z",
};

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
/** Save posts and guide posts, split by the `_action` marker. */
let savePosts: Array<Record<string, unknown>>;
let guidePosts: Array<Record<string, unknown>>;
let saveResponses: unknown[];
let guideResponses: unknown[];
/** How many times the route loader ran, and what a later read returns on top of the mount's overrides. */
let loaderCalls: number;
let laterRead: Record<string, unknown>;

function Host() {
  const data_ = useLoaderData() as LoaderData;
  return (
    <JobTellPage
      {...({ loaderData: data_, params: { jobId: JOB_ID } } as unknown as Route.ComponentProps)}
    />
  );
}

/** A save answer that never arrives: the line drops before the server's verdict (D-248). */
const CUT = Symbol("cut");

async function mount(loaderOverrides: Record<string, unknown> = {}): Promise<void> {
  savePosts = [];
  guidePosts = [];
  saveResponses = [];
  guideResponses = [];
  loaderCalls = 0;
  laterRead = {};
  router = createMemoryRouter(
    [
      {
        path: "/jobs/:jobId/tell",
        loader: (): LoaderData => {
          loaderCalls += 1;
          return loaderData({ ...loaderOverrides, ...laterRead });
        },
        // The framework's seat: the route's REAL `clientAction` over a
        // `serverAction` the test answers — or cuts off (`CUT`).
        action: ({ request, params, context }) =>
          clientAction({
            request,
            params,
            context,
            serverAction: async () => {
              const body = Object.fromEntries((await request.formData()).entries());
              if (body._action === "brief-guide") {
                guidePosts.push(body);
                return guideResponses.shift() ?? { ok: true, guide: GUIDE };
              }
              savePosts.push(body);
              const next = saveResponses.shift();
              if (next === CUT) throw new TypeError("Failed to fetch");
              return next ?? { ok: true, version: 1 };
            },
          } as unknown as Parameters<typeof clientAction>[0]),
        shouldRevalidate,
        HydrateFallback: () => null,
        Component: Host,
      },
      { path: "/jobs/:jobId", Component: () => <p data-testid="room-landing">room</p> },
    ],
    { initialEntries: [`/jobs/${JOB_ID}/tell`] },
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
  act(() => {
    root.unmount();
  });
  container.remove();
  // A send a test left cut off belongs to that test's page alone.
  clearLastSend();
});

/** Let the router process a response/revalidation before asserting. */
async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function byTestId(testId: string): HTMLElement {
  const element = container.querySelector<HTMLElement>(`[data-testid='${testId}']`);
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

/** React controlled textareas need the native value setter plus an input event. */
async function setTextareaValue(testId: string, value: string): Promise<void> {
  const textarea = byTestId(testId) as HTMLTextAreaElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("saves without navigation and triggers one tell.saved toast and one guide run (AC4)", async () => {
  await mount();
  const locationKey = router.state.location.key;

  await setTextareaValue(
    "tell-field-meetCriteria",
    "Meet candidates who can explain design decisions.",
  );
  saveResponses.push({ ok: true });
  await click("tell-save");
  await flush();
  await flush();

  expect(savePosts).toHaveLength(1);
  expect(savePosts[0]).toMatchObject({
    meetCriteria: "Meet candidates who can explain design decisions.",
  });
  expect(router.state.navigation.state).toBe("idle");
  expect(router.state.location.key).toBe(locationKey);
  expect(toasts(jaJobs.tell.saved)).toHaveLength(1);
  // Goes in the pull request that supersedes D-152.
  expect(
    toastWords(toasts(jaJobs.tell.saved)[0]),
    "a toast that says when a save takes effect is retired (D-152)",
  ).toBe("保存しました。");
  // The guide ran exactly once off the rail's completion and rendered its
  // five points.
  expect(guidePosts).toHaveLength(1);
  expect(byTestId("tell-guide-points")).not.toBeNull();
  expect(byTestId("tell-guide-status-talkingGrounded").textContent).not.toBe("");
});

it("keeps the save toast and reports 502 guide failure in the panel (AC4)", async () => {
  await mount();

  saveResponses.push({ ok: true });
  guideResponses.push(data({ error: "Could not run the guide." }, { status: 502 }));
  await click("tell-save");
  await flush();
  await flush();

  expect(toasts(jaJobs.tell.saved)).toHaveLength(1);
  expect(guidePosts).toHaveLength(1);
  expect(byTestId("tell-guide-error").textContent).toContain("Could not run the guide.");
});

it("shows 400 and 409 in tell-error without toasting or running the guide (AC4)", async () => {
  await mount();

  await setTextareaValue("tell-field-declineCriteria", "Decline applicants aged 35 or younger");
  saveResponses.push(
    data(
      {
        error:
          "Cannot save prohibited criteria. Decline criteria: age 35 or younger. Describe the applicant’s aptitude, ability, experience or working conditions instead.",
      },
      { status: 400 },
    ),
  );
  await click("tell-save");
  await flush();

  expect(byTestId("tell-error").textContent).toContain("Cannot save prohibited criteria");
  expect(container.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
  expect(guidePosts).toHaveLength(0);
  // The controlled input survives the refusal.
  expect((byTestId("tell-field-declineCriteria") as HTMLTextAreaElement).value).toBe(
    "Decline applicants aged 35 or younger",
  );

  // The closed-seat 409 reports through the same Banner, still without a run.
  saveResponses.push(data({ error: "Cannot save a filled opening." }, { status: 409 }));
  await click("tell-save");
  await flush();
  expect(byTestId("tell-error").textContent).toBe("Cannot save a filled opening.");
  expect(container.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
  expect(guidePosts).toHaveLength(0);
});

it("saves the initial version, retains text on conflict and advances version only on local success", async () => {
  await mount({ version: 3, orgRows: [ORG_ROW] });
  const loadsAtMount = loaderCalls;

  await setTextareaValue(
    "tell-field-salaryLatitude",
    "Up to 10 million yen for an immediate contributor",
  );
  saveResponses.push(data({ error: jaJobs.tell.conflict }, { status: 409 }));
  await click("tell-save");
  await flush();
  await flush();

  expect(savePosts).toHaveLength(1);
  expect(savePosts[0]).toMatchObject({
    expectedVersion: "3",
    salaryLatitude: "Up to 10 million yen for an immediate contributor",
  });
  expect(byTestId("tell-error").textContent).toBe(jaJobs.tell.conflict);
  expect(container.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
  expect(guidePosts).toHaveLength(0);
  expect(loaderCalls).toBe(loadsAtMount);
  expect((byTestId("tell-field-salaryLatitude") as HTMLTextAreaElement).value).toBe(
    "Up to 10 million yen for an immediate contributor",
  );

  // A re-read this tab did not write for (the settings modal's save, a
  // rewrite, a guide run) moves neither the fields nor the version under them.
  laterRead = { version: 9 };
  await act(async () => {
    await router.revalidate();
  });
  await flush();
  expect(loaderCalls).toBe(loadsAtMount + 1);
  saveResponses.push(data({ error: jaJobs.tell.conflict }, { status: 409 }));
  await click("tell-save");
  await flush();
  expect(savePosts[1]).toMatchObject({ expectedVersion: "3" });

  // An org-row write carries no version, and its answer moves the form's.
  saveResponses.push({ ok: true, org: true, version: 4 });
  await click(`tell-org-suppress-${ORG_ROW.id}`);
  await flush();
  await flush();
  expect(savePosts[2]).toMatchObject({ _action: "save-org-override", mode: "suppress" });
  expect(savePosts[2]).not.toHaveProperty("expectedVersion");

  // A document save claims it, and the next save claims what that one answered.
  saveResponses.push({ ok: true, version: 5 });
  await click("tell-save");
  await flush();
  await flush();
  expect(savePosts[3]).toMatchObject({ expectedVersion: "4" });
  await click("tell-save");
  await flush();
  await flush();
  expect(savePosts[4]).toMatchObject({ expectedVersion: "5" });
});

it("fills a blank field, dismisses the card, moves focus and toasts once without server writes", async () => {
  await mount({ draft: DRAFT });

  expect(byTestId("tell-draft").textContent).toContain(DRAFT.text);
  expect(byTestId("tell-draft-source").textContent).toContain("の見送り3件の記録");
  // The selection history link opens the selection tab.
  expect(byTestId("tell-draft-records-link").getAttribute("href")).toBe(`/jobs/${JOB_ID}/pipeline`);
  await click("tell-draft-accept");

  const field = byTestId("tell-field-declineCriteria") as HTMLTextAreaElement;
  expect(field.value).toBe(DRAFT.text);
  expect(container.querySelector("[data-testid='tell-draft']")).toBeNull();
  expect(document.activeElement).toBe(field);
  expect(toasts(jaJobs.tell.draft.acceptedToast)).toHaveLength(1);
  // Applying updates client state only. The existing save action owns the write.
  expect(savePosts).toHaveLength(0);
  expect(guidePosts).toHaveLength(0);
});

it("appends to nonempty text with one newline (AC7)", async () => {
  await mount({ draft: DRAFT });

  await setTextareaValue("tell-field-declineCriteria", "Existing condition");
  await click("tell-draft-accept");

  expect((byTestId("tell-field-declineCriteria") as HTMLTextAreaElement).value).toBe(
    `Existing condition\n${DRAFT.text}`,
  );
  expect(savePosts).toHaveLength(0);
});

it("dismisses a draft without editing, toasting or saving (AC7)", async () => {
  await mount({ draft: DRAFT });

  await setTextareaValue("tell-field-declineCriteria", "Existing condition");
  await click("tell-draft-dismiss");

  expect(container.querySelector("[data-testid='tell-draft']")).toBeNull();
  expect((byTestId("tell-field-declineCriteria") as HTMLTextAreaElement).value).toBe(
    "Existing condition",
  );
  expect(container.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
  expect(savePosts).toHaveLength(0);
});

it("omits the card without a qualifying draft or in normal mode (R4)", async () => {
  await mount();
  expect(container.querySelector("[data-testid='tell-draft']")).toBeNull();
});

/** A pinned org row in its inherited state (the override editor opens on it). */
const ORG_ROW = {
  id: "00000000-0000-4000-9000-000000000011",
  field: "meetCriteria",
  categoryLabel: "When to meet",
  text: "Can visit customer sites",
  state: "inherited",
  overrideText: null,
  recheck: false,
};
const LEAVE_CONFIRM = "保存していない変更があります。このページを離れますか？";

it("AC6: marks text edits and warns on tab changes until successful save", async () => {
  await mount();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  expect(container.querySelector("[data-testid='job-head-editing']")).toBeNull();

  await setTextareaValue(
    "tell-field-meetCriteria",
    "Meet candidates who can explain design decisions.",
  );
  expect(byTestId("job-head-editing").textContent).toBe("編集中");
  await click("job-tab-overview");
  await flush();
  expect(confirm).toHaveBeenCalledWith(LEAVE_CONFIRM);
  expect(router.state.location.pathname).toBe(`/jobs/${JOB_ID}/tell`);
  expect((byTestId("tell-field-meetCriteria") as HTMLTextAreaElement).value).toBe(
    "Meet candidates who can explain design decisions.",
  );

  saveResponses.push({ ok: true });
  await click("tell-save");
  await flush();
  await flush();
  expect(toasts(jaJobs.tell.saved)).toHaveLength(1);
  expect(container.querySelector("[data-testid='job-head-editing']")).toBeNull();
  await click("job-tab-overview");
  await flush();
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(router.state.location.pathname).toBe(`/jobs/${JOB_ID}`);
  vi.restoreAllMocks();
});

it("AC7: warns on leaving edited overrides until canceled", async () => {
  await mount({ orgRows: [ORG_ROW] });
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);

  await click(`tell-org-override-${ORG_ROW.id}`);
  await setTextareaValue(`tell-org-edit-${ORG_ROW.id}`, "Can visit customer sites (override)");
  expect(byTestId("job-head-editing").textContent).toBe("編集中");
  await click("job-tab-overview");
  await flush();
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(router.state.location.pathname).toBe(`/jobs/${JOB_ID}/tell`);

  const cancel = Array.from(
    byTestId(`tell-org-row-${ORG_ROW.id}`).querySelectorAll<HTMLButtonElement>("button"),
  ).find((button) => button.textContent === jaJobs.tell.org.cancel);
  if (cancel === undefined) throw new Error("cancel missing");
  await act(async () => cancel.click());
  expect(container.querySelector("[data-testid='job-head-editing']")).toBeNull();
  await click("job-tab-overview");
  await flush();
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(router.state.location.pathname).toBe(`/jobs/${JOB_ID}`);
  vi.restoreAllMocks();
});

it("AC11: disables the busy save button until completion", async () => {
  await mount();
  let release: (value: unknown) => void = () => {};
  saveResponses.push(new Promise((resolve) => (release = resolve)));
  await setTextareaValue(
    "tell-field-meetCriteria",
    "Meet candidates who can explain design decisions.",
  );
  await click("tell-save");
  const save = byTestId("tell-save") as HTMLButtonElement;
  expect(save.getAttribute("aria-busy")).toBe("true");
  expect(unpressable(save)).toBe(true);

  await act(async () => release({ ok: true }));
  await flush();
  await flush();
  expect(save.getAttribute("aria-busy")).toBeNull();
  expect(unpressable(save)).toBe(false);
});

it("keeps edits made during save marked unsaved with a navigation prompt", async () => {
  await mount();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  let release: (value: unknown) => void = () => {};
  saveResponses.push(new Promise((resolve) => (release = resolve)));
  await setTextareaValue(
    "tell-field-meetCriteria",
    "Meet candidates who can explain design decisions.",
  );
  await click("tell-save");
  await setTextareaValue(
    "tell-field-meetCriteria",
    "Meet candidates who can explain design decisions. Visit the site too.",
  );

  await act(async () => release({ ok: true }));
  await flush();
  await flush();
  expect(toasts(jaJobs.tell.saved)).toHaveLength(1);
  expect(byTestId("job-head-editing").textContent).toBe("編集中");
  await click("job-tab-overview");
  await flush();
  expect(confirm).toHaveBeenCalledWith(LEAVE_CONFIRM);
  expect(router.state.location.pathname).toBe(`/jobs/${JOB_ID}/tell`);
  vi.restoreAllMocks();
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

it("focuses override text on open and restores action focus after cancellation or successful save", async () => {
  await mount({ orgRows: [ORG_ROW] });
  const door = () => byTestId(`tell-org-override-${ORG_ROW.id}`);
  await readBeforeOverlayOpenFocus(
    () => press(door()),
    () => expect(document.activeElement).toBe(document.body),
  );
  await beat();
  expect(document.activeElement).toBe(byTestId(`tell-org-edit-${ORG_ROW.id}`));

  const cancel = Array.from(
    byTestId(`tell-org-row-${ORG_ROW.id}`).querySelectorAll<HTMLButtonElement>("button"),
  ).find((button) => button.textContent === jaJobs.tell.org.cancel);
  if (cancel === undefined) throw new Error("cancel missing");
  await act(async () => cancel.click());
  await beat();
  expect(document.activeElement).toBe(door());

  // While the save travels the editor stays open: its hand spins and holds
  // the focus, the field and the cancel are out of reach. A refusal leaves
  // all of it as it was; the written answer closes it and returns to the door.
  await press(door());
  await beat();
  const save = () => byTestId(`tell-org-save-${ORG_ROW.id}`) as HTMLButtonElement;
  let release: (value: unknown) => void = () => {};
  saveResponses.push(new Promise((resolve) => (release = resolve)));
  await setTextareaValue(`tell-org-edit-${ORG_ROW.id}`, "Rewritten sentence");
  await press(save());
  expect(save().getAttribute("aria-busy")).toBe("true");
  expect(save().disabled).toBe(false);
  expect((byTestId(`tell-org-edit-${ORG_ROW.id}`) as HTMLTextAreaElement).disabled).toBe(true);
  await act(async () => release({ error: "Could not save" }));
  await flush();
  await beat();
  expect(document.activeElement).toBe(save());
  expect(save().getAttribute("aria-busy")).toBeNull();
  expect((byTestId(`tell-org-edit-${ORG_ROW.id}`) as HTMLTextAreaElement).value).toBe(
    "Rewritten sentence",
  );
  await press(save());
  await flush();
  await beat();
  expect(container.querySelector(`[data-testid='tell-org-edit-${ORG_ROW.id}']`)).toBeNull();
  expect(document.activeElement).toBe(door());

  // The answer took the door away (the row is no longer told for this job):
  // the row's first hand that can be pressed takes the focus.
  await press(door());
  await beat();
  laterRead = { orgRows: [{ ...ORG_ROW, state: "suppressed" }] };
  await click(`tell-org-save-${ORG_ROW.id}`);
  await flush();
  await beat();
  expect(container.querySelector(`[data-testid='tell-org-override-${ORG_ROW.id}']`)).toBeNull();
  expect(document.activeElement).toBe(byTestId(`tell-org-revert-${ORG_ROW.id}`));
});

it("retains the same focused element across exclusion and inheritance actions and spins only the active control", async () => {
  await mount({ orgRows: [ORG_ROW] });
  const seat = byTestId(`tell-org-suppress-${ORG_ROW.id}`) as HTMLButtonElement;
  let release: (value: unknown) => void = () => {};
  saveResponses.push(new Promise((resolve) => (release = resolve)));
  laterRead = { orgRows: [{ ...ORG_ROW, state: "suppressed" }] };
  await press(seat);
  expect(seat.getAttribute("aria-busy")).toBe("true");
  expect(seat.disabled).toBe(false);
  const door = byTestId(`tell-org-override-${ORG_ROW.id}`) as HTMLButtonElement;
  expect(door.disabled).toBe(true);
  expect(door.getAttribute("aria-busy")).toBeNull();
  await act(async () => release({ ok: true, version: 1 }));
  await flush();
  expect(byTestId(`tell-org-revert-${ORG_ROW.id}`)).toBe(seat);
  expect(seat.textContent).toBe(jaJobs.tell.org.revert);
  expect(document.activeElement).toBe(seat);

  laterRead = { orgRows: [ORG_ROW] };
  await press(seat);
  await flush();
  expect(byTestId(`tell-org-suppress-${ORG_ROW.id}`)).toBe(seat);
  expect(document.activeElement).toBe(seat);
});

it("spins guide refresh only for manual requests and disables it during automatic post-save reads", async () => {
  await mount();
  let release: (value: unknown) => void = () => {};
  guideResponses.push(new Promise((resolve) => (release = resolve)));
  await setTextareaValue(
    "tell-field-meetCriteria",
    "Meet candidates who can explain design decisions.",
  );
  await click("tell-save");
  await flush();
  const rerun = () => byTestId("tell-guide-rerun") as HTMLButtonElement;
  expect(rerun().disabled).toBe(true);
  expect(rerun().getAttribute("aria-busy")).toBeNull();
  await act(async () => release({ ok: true, guide: GUIDE }));
  await flush();

  guideResponses.push(new Promise((resolve) => (release = resolve)));
  await press(rerun());
  expect(rerun().getAttribute("aria-busy")).toBe("true");
  expect(rerun().disabled).toBe(false);
  expect(document.activeElement).toBe(rerun());
  await act(async () => release({ error: "Could not generate the guide" }));
  await flush();
  expect(rerun().getAttribute("aria-busy")).toBeNull();
  expect(document.activeElement).toBe(rerun());
});

/** A response the test resolves later, holding the fetcher in flight. */
function deferred(): { promise: Promise<unknown>; resolve: (value: unknown) => void } {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

it("queues save behind organization defaults and sends once with the new version without a banner", async () => {
  await mount({ version: 3, orgRows: [ORG_ROW] });
  const rowAnswer = deferred();
  saveResponses.push(rowAnswer.promise);
  laterRead = { orgRows: [{ ...ORG_ROW, state: "suppressed" }] };
  await press(byTestId(`tell-org-suppress-${ORG_ROW.id}`));
  await flush();
  expect(savePosts).toHaveLength(1);

  await setTextareaValue("tell-field-talkingPoints", "Substantial autonomy");
  const save = byTestId("tell-save") as HTMLButtonElement;
  await press(save);
  await flush();
  expect(savePosts).toHaveLength(1);
  expect(save.getAttribute("aria-busy")).toBe("true");
  expect(document.activeElement).toBe(save);

  await act(async () => rowAnswer.resolve({ ok: true, org: true, version: 4 }));
  await flush();
  await flush();
  expect(savePosts).toHaveLength(2);
  expect(savePosts[1]).toMatchObject({
    expectedVersion: "4",
    talkingPoints: "Substantial autonomy",
  });
  await flush();
  expect(container.querySelector("[data-testid='tell-error']")).toBeNull();
  expect(toasts(jaJobs.tell.saved)).toHaveLength(1);
});

it("queues pending row actions behind save and uses the updated row version on the next save", async () => {
  await mount({ version: 3, orgRows: [ORG_ROW] });
  const saveAnswer = deferred();
  saveResponses.push(saveAnswer.promise);
  await setTextareaValue("tell-field-talkingPoints", "Substantial autonomy");
  await click("tell-save");
  await flush();
  expect(savePosts).toHaveLength(1);

  const seat = byTestId(`tell-org-suppress-${ORG_ROW.id}`) as HTMLButtonElement;
  await press(seat);
  await flush();
  expect(savePosts).toHaveLength(1);
  expect(seat.getAttribute("aria-busy")).toBe("true");
  expect(document.activeElement).toBe(seat);

  const rowAnswer = deferred();
  saveResponses.push(rowAnswer.promise);
  await act(async () => saveAnswer.resolve({ ok: true, version: 4 }));
  await flush();
  await flush();
  await flush();
  expect(savePosts).toHaveLength(2);
  expect(savePosts[1]).toMatchObject({ _action: "save-org-override", mode: "suppress" });
  // Sent at its turn, the pressed hand keeps its in-flight face and the focus.
  expect(seat.getAttribute("aria-busy")).toBe("true");
  expect(seat.disabled).toBe(false);
  expect(seat.getAttribute("aria-disabled")).toBe("true");
  expect(document.activeElement).toBe(seat);
  laterRead = { orgRows: [{ ...ORG_ROW, state: "suppressed" }] };
  await act(async () => rowAnswer.resolve({ ok: true, org: true, version: 5 }));
  await flush();
  await flush();

  await click("tell-save");
  await flush();
  await flush();
  expect(savePosts[2]).toMatchObject({ expectedVersion: "5" });
  expect(container.querySelector("[data-testid='tell-error']")).toBeNull();
});

it("limits the queue to one write and retries with the original version on refusal, reporting external conflicts", async () => {
  const other = {
    ...ORG_ROW,
    id: "00000000-0000-4000-9000-000000000012",
    field: "talkingPoints",
    text: "Discuss the evaluation process",
  };
  await mount({ version: 3, orgRows: [ORG_ROW, other] });
  const rowAnswer = deferred();
  saveResponses.push(rowAnswer.promise);
  await press(byTestId(`tell-org-suppress-${ORG_ROW.id}`));
  await flush();
  await setTextareaValue("tell-field-talkingPoints", "Substantial autonomy");
  await press(byTestId("tell-save"));
  await flush();
  const otherSeat = byTestId(`tell-org-suppress-${other.id}`) as HTMLButtonElement;
  await press(otherSeat);
  await flush();
  expect(savePosts).toHaveLength(1);
  expect(otherSeat.getAttribute("aria-busy")).toBeNull();

  saveResponses.push(data({ error: jaJobs.tell.conflict }, { status: 409 }));
  await act(async () => rowAnswer.resolve(data({ error: jaJobs.tell.conflict }, { status: 409 })));
  await flush();
  await flush();
  expect(savePosts).toHaveLength(2);
  expect(savePosts[1]).toMatchObject({ expectedVersion: "3" });
  expect(savePosts.filter((post) => post.rowId === other.id)).toHaveLength(0);
  await flush();
  expect(byTestId("tell-error").textContent).toBe(jaJobs.tell.conflict);
});

it("drops queued writes for rows removed during revalidation", async () => {
  await mount({ version: 3, orgRows: [ORG_ROW] });
  const saveAnswer = deferred();
  saveResponses.push(saveAnswer.promise);
  await click("tell-save");
  await flush();
  await press(byTestId(`tell-org-suppress-${ORG_ROW.id}`));
  await flush();
  expect(savePosts).toHaveLength(1);

  laterRead = { orgRows: [] };
  await act(async () => saveAnswer.resolve({ ok: true, version: 4 }));
  await flush();
  await flush();
  await flush();
  expect(container.querySelector(`[data-testid='tell-org-row-${ORG_ROW.id}']`)).toBeNull();
  expect(savePosts).toHaveLength(1);
});

it("clears unsaved status and navigation warnings after successful save retry", async () => {
  await mount();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  await setTextareaValue(
    "tell-field-meetCriteria",
    "Meet candidates who can explain design decisions.",
  );
  saveResponses.push(CUT);
  await click("tell-save");
  await flush();
  expect(byTestId("send-failed")).not.toBeNull();
  expect(byTestId("job-head-editing").textContent).toBe("編集中");

  saveResponses.push({ ok: true, version: 2 });
  await click("send-failed-retry");
  await flush();
  await flush();
  expect(savePosts).toHaveLength(2);
  expect(savePosts[1]).toEqual(savePosts[0]);
  expect(toasts(jaJobs.tell.saved)).toHaveLength(1);
  expect(container.querySelector("[data-testid='job-head-editing']")).toBeNull();
  await click("job-tab-overview");
  await flush();
  expect(confirm).not.toHaveBeenCalled();
  expect(router.state.location.pathname).toBe(`/jobs/${JOB_ID}`);
  vi.restoreAllMocks();
});

it("focuses the busy banner retry while waiting and sends once with the advanced version after restoring save focus", async () => {
  await mount({ version: 3, orgRows: [ORG_ROW] });
  await setTextareaValue("tell-field-talkingPoints", "Substantial autonomy");
  saveResponses.push(CUT);
  await click("tell-save");
  await flush();
  expect(byTestId("send-failed")).not.toBeNull();

  const rowAnswer = deferred();
  saveResponses.push(rowAnswer.promise);
  laterRead = { orgRows: [{ ...ORG_ROW, state: "suppressed" }] };
  await press(byTestId(`tell-org-suppress-${ORG_ROW.id}`));
  await flush();
  expect(savePosts).toHaveLength(2);

  const resent = deferred();
  saveResponses.push(resent.promise);
  const retry = byTestId("send-failed-retry") as HTMLButtonElement;
  await press(retry);
  await flush();
  expect(savePosts).toHaveLength(2);
  expect(retry.getAttribute("aria-busy")).toBe("true");
  expect(retry.disabled).toBe(false);
  expect(document.activeElement).toBe(retry);
  const save = byTestId("tell-save");
  expect(save.getAttribute("aria-busy")).toBeNull();

  await act(async () => rowAnswer.resolve({ ok: true, org: true, version: 4 }));
  await flush();
  await flush();
  expect(container.querySelector("[data-testid='send-failed']")).toBeNull();
  expect(savePosts).toHaveLength(3);
  expect(savePosts[2]).toMatchObject({
    expectedVersion: "4",
    talkingPoints: "Substantial autonomy",
  });
  expect(document.activeElement).toBe(byTestId("tell-save"));

  await act(async () => resent.resolve({ ok: true, version: 5 }));
  await flush();
  expect(savePosts).toHaveLength(3);
  expect(container.querySelector("[data-testid='tell-error']")).toBeNull();
  expect(toasts(jaJobs.tell.saved)).toHaveLength(1);
});
