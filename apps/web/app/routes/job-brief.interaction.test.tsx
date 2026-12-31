// @vitest-environment jsdom
import { jobPostingSchema, JOB_POSTING_VERSION } from "@matchwire/schema";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import {
  createMemoryRouter,
  data,
  Outlet,
  redirect,
  type RouteObject,
  RouterProvider,
  useActionData,
  useLoaderData,
  useParams,
} from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DraftDiscardSender, requestDraftDiscard } from "../components/draft-discard-sender";
import { byTestId, settle as settleOnce } from "../components/kept-read.test-helper";
import { landingOptions } from "../components/landing-focus";
import { Toaster } from "../components/ui/toast";
import { jaTestInstance } from "../i18n/test-instance";
import { clearLastSend, guardRead } from "../lib/transport-failure";
import { timedPass } from "../lib/timed-pass.test-helper";
import { shouldRevalidateTypedSuggestions } from "../lib/typed-suggestion-revalidate";
import type { Route } from "./+types/job-brief";
import JobBriefPage, { clientAction } from "./job-brief";
import { toastWords } from "../testing/toast-words";
import { settleOverlayOpenFocus } from "../components/ui/overlay-open-focus.test-helper";
import { settleReturnedFocus } from "../components/ui/overlay-open-focus.test-helper";
import { unpressable } from "../testing/unpressable";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const JOB_ID = "55555555-5555-4555-8555-555555555555";
const OTHER_JOB_ID = "66666666-6666-4666-8666-666666666666";

const POSTING = jobPostingSchema.parse({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Accounting staff",
  description: "Monthly close",
  hiringOrganization: { name: "Harukawa" },
});

/** Every statutory publish item met — the publish hand enables on this one. */
const PUBLISHABLE_POSTING = jobPostingSchema.parse({
  ...POSTING,
  jobLocation: "JP-13",
  baseSalary: { currency: "JPY", min: 8_000_000, max: 14_000_000, unit: "YEAR" },
  laborConditions: {
    placeOfWork: "Head office, 1-1-1 Marunouchi, Chiyoda, Tokyo",
    placeOfWorkChangeScope: "Company-designated offices",
    workScopeChange: "Duties assigned by the company",
    contractPeriod: { type: "indefinite" },
    probation: { exists: true, detail: "Three months with unchanged terms" },
    workingHours: { start: "09:00", end: "18:00", breakMinutes: 60, overtime: true },
    socialInsurance: ["health_insurance", "employees_pension"],
    smokingPolicy: { measures: "no_smoking_indoors" },
  },
});

/** The location state the page mounts with (a duplicate's landing carries `{ duplicated }`). */
let landingState: unknown = null;
/** Set by a successful discard: the brief's loader then redirects (its row is gone). */
let serverDiscarded = false;
/** When set, the discard action throws a redirect instead of answering. */
let discardThrows = false;
/** Mutable server-side facts — revalidation reads the flips. */
let serverPosting = POSTING;
let serverVersion = 1;
let serverPublishedAt: string | null = "2026-01-10T00:00:00.000Z";
/** When set, the unpublish action refuses with this typed body instead. */
let refusal: { body: Record<string, unknown>; status: number } | null = null;
/** When set, the save action refuses 400 (no version bump — no remount). */
let saveRefusal: Record<string, unknown> | null = null;
/** When set, the save action refuses 409 (conflict — no remount). */
let saveRefusal409: Record<string, unknown> | null = null;
/** When set, the save action refuses 422 (not publishable — no remount). */
let saveRefusal422: Record<string, unknown> | null = null;
/** When set, the action parks until the test resolves it (busy window). */
let gate: Promise<void> | null = null;
/** How many of the next saves drop before the server's verdict (D-248). */
let saveCuts = 0;
/** Every action body the route received, in arrival order. */
let actionBodies: Record<string, string>[] = [];
let serverConditionRows: Array<{
  id: string;
  text: string;
  classification: "auto" | "subjective";
  enabled: boolean;
}> = [];
/** Canned answers for the job-condition verbs, consumed in arrival order. */
let conditionResponses: unknown[] = [];
let serverExternal: Record<string, unknown> | null = null;
/** Canned answers for the two external-publication verbs, consumed in arrival order. */
let externalResponses: unknown[] = [];
/** The title of every occupation-suggestion read, in order. */
let suggestionReads: string[] = [];
/** What the suggestion route answers for a title; `"cut"` drops the read like a cut line. */
let suggestionServer: (
  title: string,
) => Array<{ id: string; name: string; exact: boolean }> | "cut" = () => [];

const EXTERNAL_ITEMS = [
  "employer_name",
  "employer_address",
  "employer_contact",
  "work_content",
  "place_of_work",
  "wage",
  "japan_work_location",
] as const;

function externalView(
  permission: Partial<{
    version: number;
    permissionStatus: "not-permitted" | "permitted" | "expired";
    originalPublishedAt: string | null;
    validThrough: string | null;
  }> = {},
): Record<string, unknown> {
  return {
    permission: {
      version: 0,
      permissionStatus: "not-permitted",
      originalPublishedAt: null,
      validThrough: null,
      ...permission,
    },
    readiness: { ready: true, items: EXTERNAL_ITEMS.map((id) => ({ id, met: true })) },
    postingVersion: 1,
    publishedAt: "2026-01-10T00:00:00.000Z",
    publicUrl: `https://app.matchwire.example/public/jobs/${JOB_ID}`,
  };
}

let router: ReturnType<typeof createMemoryRouter>;
let container: HTMLElement;
let root: Root;

function PageHarness() {
  const loaderData = useLoaderData();
  const actionData = useActionData();
  const { jobId = JOB_ID } = useParams();
  const props = { loaderData, actionData, params: { jobId } };
  return <JobBriefPage {...(props as unknown as Route.ComponentProps)} />;
}

// A forgotten canned answer throws a Response: the route's real
// `clientAction` passes it on to the boundary, where a thrown Error would
// read as a cut line and answer quietly with the Banner.
function nextConditionResponse() {
  const next = conditionResponses.shift();
  if (next === undefined) throw new Response("no canned job-condition response", { status: 500 });
  return next;
}

function nextExternalResponse() {
  const next = externalResponses.shift();
  if (next === undefined)
    throw new Response("no canned external-publication response", { status: 500 });
  return next;
}

/** Let the router finish an action, its revalidation and any redirect. */
async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await settleOnce();
  }
}

/** The root's shape: the resident undo sender outlives every page (ADR-0138 rule 3). */
function withResidentSender(routes: RouteObject[]): RouteObject[] {
  return [
    {
      Component: () => (
        <>
          <Outlet />
          <DraftDiscardSender />
        </>
      ),
      children: routes,
    },
  ];
}

/** The server's side of the brief's writes, as the mock route answers them. */
async function answer(request: Request): Promise<unknown> {
  const form = await request.formData();
  const body: Record<string, string> = {};
  for (const [name, value] of form.entries()) {
    if (typeof value === "string") body[name] = value;
  }
  actionBodies.push(body);
  if (body._action?.endsWith("-job-condition") === true) {
    return nextConditionResponse();
  }
  if (body.intent === "external-grant" || body.intent === "external-withdraw") {
    return nextExternalResponse();
  }
  if (gate !== null) await gate;
  if (body.intent === "save") {
    if (saveCuts > 0) {
      saveCuts -= 1;
      throw new TypeError("Failed to fetch");
    }
    if (saveRefusal !== null) return data(saveRefusal, { status: 400 });
    if (saveRefusal409 !== null) return data(saveRefusal409, { status: 409 });
    if (saveRefusal422 !== null) return data(saveRefusal422, { status: 422 });
    serverVersion += 1;
    return { ok: true, version: serverVersion };
  }
  if (refusal !== null) return data(refusal.body, { status: refusal.status });
  if (body.intent === "discard-draft") {
    if (discardThrows) throw redirect("/jobs");
    serverDiscarded = true;
    return { ok: true, discarded: true };
  }
  if (body.intent === "publish") {
    // The route's publish arm saves first (a version bump) and
    // answers the marker with the published echo.
    serverVersion += 1;
    serverPublishedAt = "2026-01-11T00:00:00.000Z";
    return { ok: true, published: true };
  }
  serverPublishedAt = null;
  return { ok: true };
}

async function mount(): Promise<void> {
  router = createMemoryRouter(
    withResidentSender([
      {
        path: "/jobs/:jobId/brief",
        Component: PageHarness,
        loader: () => {
          // The row is gone once the undo deleted it: the brief answers like the real one.
          if (serverDiscarded) throw redirect("/jobs");
          return {
            metaTitle: "x",
            requisitionState: "open",
            rawRequisitionState: "open",
            hasConvertedHire: false,
            closed: false,
            importTray: { sources: [], hasPending: false, storageConfigured: false, drafts: {} },
            posting: serverPosting,
            version: serverVersion,
            publishedAt: serverPublishedAt,
            people: { owners: [], interviewers: [] },
            delegation: { status: "unstarted" },
            tellFilled: 0,
            memberOptions: [],
            organizationName: "Harukawa",
            companyIntro: null,
            jobConditionRows: serverConditionRows,
            externalPublication: serverExternal,
          };
        },
        // The framework's seat: the route's REAL `clientAction` over a
        // `serverAction` the test answers — or cuts off (`saveCuts`).
        action: ({ request, params, context }) =>
          clientAction({
            request,
            params,
            context,
            serverAction: () => answer(request),
          } as unknown as Parameters<typeof clientAction>[0]),
      },
      // The room the confirmed publish lands in, and the draft list the
      // duplicate's undo lands on.
      { path: "/jobs/:jobId", Component: () => <p data-testid="room-landing">room</p> },
      { path: "/jobs", Component: () => <p data-testid="jobs-landing">jobs</p> },
      // The editor's fit-count fetcher read on mount.
      { path: "/candidates/count", loader: () => ({ count: 0 }) },
      {
        path: "/api/occupation-suggestions",
        shouldRevalidate: shouldRevalidateTypedSuggestions,
        loader: ({ request }: { request: Request }) =>
          guardRead(async () => {
            const title = new URL(request.url).searchParams.get("title") ?? "";
            suggestionReads.push(title);
            const hits = suggestionServer(title);
            if (hits === "cut") throw new TypeError("Failed to fetch");
            return { title, hits };
          }),
      },
    ]),
    { initialEntries: [{ pathname: `/jobs/${JOB_ID}/brief`, state: landingState }] },
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <RouterProvider router={router} />
        <Toaster />
      </I18nextProvider>,
    );
  });
}

afterEach(async () => {
  // Drain the module-level toast store (close every live toast) so entries
  // never leak into the next test's fresh Toaster.
  for (const close of Array.from(
    container.querySelectorAll<HTMLElement>("[data-testid='toast'] > button"),
  )) {
    await act(async () => close.click());
  }
  await act(async () => {
    root.unmount();
  });
  container.remove();
  await settleReturnedFocus();
  landingState = null;
  serverDiscarded = false;
  discardThrows = false;
  serverPosting = POSTING;
  serverVersion = 1;
  serverPublishedAt = "2026-01-10T00:00:00.000Z";
  refusal = null;
  saveRefusal = null;
  saveRefusal409 = null;
  saveRefusal422 = null;
  gate = null;
  saveCuts = 0;
  clearLastSend();
  actionBodies = [];
  serverConditionRows = [];
  conditionResponses = [];
  serverExternal = null;
  externalResponses = [];
  suggestionReads = [];
  suggestionServer = () => [];
});

const toasts = (text: string): HTMLElement[] =>
  Array.from(document.querySelectorAll<HTMLElement>("[data-testid='toast']")).filter((node) =>
    toastWords(node).includes(text),
  );

const titleInput = (): HTMLInputElement | null =>
  document.querySelector<HTMLInputElement>("[data-testid='posting-title']");

/** Drive a controlled input through React's own onChange path. */
function typeInto(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function armUnpublish(): Promise<void> {
  await act(async () => {
    byTestId("posting-unpublish")?.click();
  });
}

/** The confirmed unpublish: arm, then press the armed face's confirm. */
async function unpublish(): Promise<void> {
  await armUnpublish();
  await act(async () => {
    byTestId("posting-unpublish-confirm")?.click();
  });
}

describe("unpublishing through a fetcher", () => {
  it("shows 409 in save-error and retains published status", async () => {
    refusal = {
      body: {
        error: "This job posting was changed somewhere else. Reload the page and try again.",
      },
      status: 409,
    };
    await mount();

    await unpublish();

    expect(byTestId("save-error")?.textContent).toContain(
      "This job posting was changed somewhere else.",
    );
    expect(byTestId("posting-unpublish")).not.toBeNull();
    expect(byTestId("job-head-state")?.textContent).toBe("公開中");
  });

  it("keeps a stale unpublish error from masking a later navigation save", async () => {
    refusal = {
      body: {
        error: "This job posting was changed somewhere else. Reload the page and try again.",
      },
      status: 409,
    };
    await mount();
    await unpublish();
    expect(byTestId("save-error")).not.toBeNull();

    // A later save that FAILS (400 — no version bump, no remount) must show
    // its own fieldErrors, not the fetcher's lingering 409.
    refusal = null;
    saveRefusal = { fieldErrors: [{ path: "title", message: "Required" }] };
    await act(async () => {
      byTestId("posting-save")?.click();
    });
    expect(byTestId("posting-title-error")?.textContent).toBe("Required");
    expect(byTestId("field-errors")?.textContent).toContain("求人タイトル: Required");
    expect(byTestId("save-error")).toBeNull();
  });

  it("disables save, publish and unpublish together while busy", async () => {
    let release: () => void = () => {};
    gate = new Promise((resolve) => {
      release = resolve;
    });
    await mount();

    // Fire without flushing the action: the gate holds the fetcher in flight.
    await armUnpublish();
    act(() => {
      byTestId("posting-unpublish-confirm")?.click();
    });
    await act(async () => {});
    expect(unpressable(byTestId("posting-save") as HTMLButtonElement)).toBe(true);
    expect(byTestId("posting-save")?.getAttribute("aria-busy")).toBeNull();
    expect(unpressable(byTestId("posting-unpublish") as HTMLButtonElement)).toBe(true);
    expect(byTestId("posting-unpublish")?.getAttribute("aria-busy")).toBe("true");
    expect(byTestId("posting-unpublish-question")).toBeNull();

    await act(async () => {
      release();
    });
    // The flip landed after the gate opened; nothing stays stuck busy.
    expect(byTestId("job-head-state")?.textContent).toBe("下書き");
    expect(document.querySelectorAll("[aria-busy='true']")).toHaveLength(0);
  });

  it("focuses the named publication card when withdrawal replaces its actions", async () => {
    await mount();
    const frame = byTestId("publish-card");
    expect(frame?.hasAttribute("data-list-frame")).toBe(true);
    expect(frame?.getAttribute("tabindex")).toBe("-1");
    expect(frame?.getAttribute("role")).toBe("group");
    const name = document.getElementById(frame?.getAttribute("aria-labelledby") ?? "");
    expect(name?.textContent).toBe("公開");

    await armUnpublish();
    byTestId("posting-unpublish-confirm")?.focus();
    await act(async () => {
      byTestId("posting-unpublish-confirm")?.click();
    });
    await settleReturnedFocus();
    expect(byTestId("posting-unpublish")).toBeNull();
    expect(document.activeElement).toBe(frame);
  });

  it("unpublishes with the panel marker without navigating or losing draft edits", async () => {
    await mount();
    const before = router.state.location;
    const input = titleInput();
    if (input === null) throw new Error("title input missing");
    typeInto(input, "Accounting staff (editing)");

    await unpublish();

    // No navigation: same location object semantics (path, search, key).
    expect(router.state.location.pathname).toBe(before.pathname);
    expect(router.state.location.key).toBe(before.key);
    // The action got ONE fetcher post carrying the marker and the version.
    expect(actionBodies).toHaveLength(1);
    expect(actionBodies[0]?.intent).toBe("unpublish");
    expect(actionBodies[0]?._panel).toBe("1");
    expect(actionBodies[0]?.expectedVersion).toBe("1");
    // Revalidation flipped the publish card and the header chip…
    expect(byTestId("posting-unpublish")).toBeNull();
    expect(byTestId("posting-publish")).not.toBeNull();
    expect(byTestId("job-head-state")?.textContent).toBe("下書き");
    // …while the in-progress draft survived — no remount, no reset.
    expect(titleInput()?.value).toBe("Accounting staff (editing)");
    expect(byTestId("save-error")).toBeNull();
    expect(byTestId("publish-blocked")).toBeNull();
  });

  it("uses the refreshed expectedVersion when unpublishing after save", async () => {
    await mount();

    // A navigation save bumps the version; the remounted editor reseeds.
    await act(async () => {
      byTestId("posting-save")?.click();
    });
    expect(actionBodies[0]?.intent).toBe("save");
    expect(actionBodies[0]?.expectedVersion).toBe("1");

    await unpublish();
    expect(actionBodies[1]?.intent).toBe("unpublish");
    // The fetcher post carries the REVALIDATED version, not the mount-time one.
    expect(actionBodies[1]?.expectedVersion).toBe("2");
    expect(byTestId("job-head-state")?.textContent).toBe("下書き");
  });
});

describe("confirms publishing and unpublishing before a single submission", () => {
  it("names the job and closure, restores focus on Escape and submits and toasts once on confirmation", async () => {
    await mount();

    await armUnpublish();
    expect(actionBodies).toHaveLength(0);
    const question = byTestId("posting-unpublish-question");
    expect(question?.textContent).toContain("『Accounting staff』");
    expect(question?.textContent).toContain("掲載終了");
    expect(byTestId("job-head-state")?.textContent).toBe("公開中");
    // The armed face takes focus on its cancel, never on the confirm.
    const cancel = document.querySelector<HTMLButtonElement>("[data-confirm-cancel='true']");
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(cancel);

    await act(async () => {
      cancel?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(byTestId("posting-unpublish-question")).toBeNull();
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(byTestId("posting-unpublish"));
    expect(actionBodies).toHaveLength(0);

    await unpublish();
    expect(actionBodies).toHaveLength(1);
    expect(actionBodies[0]?.intent).toBe("unpublish");
    expect(actionBodies[0]?._panel).toBe("1");
    expect(toasts("公開を停止しました。")).toHaveLength(1);
    expect(byTestId("job-head-state")?.textContent).toBe("下書き");
    expect(byTestId("posting-unpublish-question")).toBeNull();
  });

  it("names the job, publishes once with the panel marker and toasts before opening the room", async () => {
    serverPublishedAt = null;
    serverPosting = PUBLISHABLE_POSTING;
    await mount();
    const before = router.state.location;

    expect(unpressable(byTestId("posting-publish") as HTMLButtonElement)).toBe(false);
    await act(async () => {
      byTestId("posting-publish")?.click();
    });
    expect(actionBodies).toHaveLength(0);
    expect(byTestId("posting-publish-question")?.textContent).toContain("『Accounting staff』");
    expect(byTestId("job-head-state")?.textContent).toBe("下書き");
    expect(router.state.location.pathname).toBe(before.pathname);

    // The answer is held until the face has been read: the accepted confirm
    // folds the question and the returned “Publish” spins while the save
    // button holds without spinning.
    let release: () => void = () => {};
    gate = new Promise((resolve) => {
      release = resolve;
    });
    act(() => {
      byTestId("posting-publish-confirm")?.click();
    });
    await act(async () => {});
    expect(byTestId("posting-publish-question")).toBeNull();
    expect(unpressable(byTestId("posting-publish") as HTMLButtonElement)).toBe(true);
    expect(byTestId("posting-publish")?.getAttribute("aria-busy")).toBe("true");
    expect(unpressable(byTestId("posting-save") as HTMLButtonElement)).toBe(true);
    expect(byTestId("posting-save")?.getAttribute("aria-busy")).toBeNull();
    await act(async () => {
      release();
    });
    // The confirm dispatched ONE fetcher post on the rail — no navigation
    // submission — and the route landed in the room after the toast.
    expect(actionBodies).toHaveLength(1);
    expect(actionBodies[0]?.intent).toBe("publish");
    expect(actionBodies[0]?._panel).toBe("1");
    expect(actionBodies[0]?.expectedVersion).toBe("1");
    expect(toasts("公開しました。候補者の代理人AIが検討を始めます。")).toHaveLength(1);
    expect(router.state.location.pathname).toBe(`/jobs/${JOB_ID}`);
    expect(byTestId("room-landing")).not.toBeNull();
    // The move carries the landing mark: the room's heading takes the focus.
    expect(router.state.location.state).toEqual(landingOptions().state);
  });

  it("routes confirmed 422 refusals to publish-blocked without save-error or a toast", async () => {
    refusal = { body: { unmetItems: ["title"] }, status: 422 };
    await mount();
    await unpublish();
    expect(byTestId("publish-blocked")).not.toBeNull();
    expect(byTestId("save-error")).toBeNull();
    expect(toasts("公開を停止しました。")).toHaveLength(0);
    expect(byTestId("job-head-state")?.textContent).toBe("公開中");
  });
});

describe("toast and undo after duplication", () => {
  it("suppresses the toast without location.state.duplicated", async () => {
    await mount();
    expect(toasts("を下書きとして作りました。")).toHaveLength(0);
  });

  it("announces the draft, sends a versioned discard on undo and reaches /jobs?tab=draft despite revalidation redirects", async () => {
    landingState = { duplicated: { title: "Copy of Accounting staff" } };
    await mount();
    const created = toasts("『Copy of Accounting staff』を下書きとして作りました。");
    expect(created).toHaveLength(1);
    // Read once: the history entry's state is cleared so a reload stays silent.
    expect(window.history.state?.usr ?? null).toBeNull();
    const undo = created[0]?.querySelector<HTMLButtonElement>("[data-testid='toast-action']");
    expect(undo?.textContent).toBe("取り消す");

    await act(async () => {
      undo?.click();
    });
    expect(actionBodies).toHaveLength(1);
    expect(actionBodies[0]?.intent).toBe("discard-draft");
    expect(actionBodies[0]?.expectedVersion).toBe("1");
    expect(actionBodies[0]?._panel).toBe("1");
    expect(toasts("下書きを取り消しました。")).toHaveLength(1);
    expect(router.state.location.pathname).toBe("/jobs");
    expect(router.state.location.search).toBe("?tab=draft");
    expect(byTestId("jobs-landing")).not.toBeNull();
  });

  it("allows undo after navigation without leaving the current page (ADR-0138 rule 3)", async () => {
    landingState = { duplicated: { title: "Copy of Accounting staff" } };
    await mount();
    const undo = toasts("を下書きとして作りました。")[0]?.querySelector<HTMLButtonElement>(
      "[data-testid='toast-action']",
    );
    await act(async () => {
      await router.navigate("/jobs");
    });
    expect(byTestId("jobs-landing")).not.toBeNull();
    await act(async () => {
      undo?.click();
    });
    await settle();
    expect(actionBodies).toHaveLength(1);
    expect(actionBodies[0]?.intent).toBe("discard-draft");
    expect(toasts("下書きを取り消しました。")).toHaveLength(1);
    expect(router.state.location.pathname).toBe("/jobs");
    expect(router.state.location.search).toBe("");
  });

  it("recovers from thrown undo actions without replaying the previous result", async () => {
    landingState = { duplicated: { title: "Copy of Accounting staff" } };
    await mount();
    // A first answered discard leaves its data on the resident fetcher.
    await act(async () => {
      await router.navigate("/jobs");
    });
    requestDraftDiscard({
      jobId: JOB_ID,
      expectedVersion: 1,
      doneTitle: "下書きを取り消しました。",
    });
    await settle();
    expect(toasts("下書きを取り消しました。")).toHaveLength(1);
    // Close it, so a repeated report could not hide behind the dedupe key.
    for (const close of Array.from(
      container.querySelectorAll<HTMLElement>("[data-testid='toast'] > button"),
    )) {
      await act(async () => close.click());
    }
    expect(toasts("下書きを取り消しました。")).toHaveLength(0);
    // The next one throws: the previous answer is not said again…
    serverDiscarded = false;
    discardThrows = true;
    requestDraftDiscard({
      jobId: JOB_ID,
      expectedVersion: 1,
      doneTitle: "下書きを取り消しました。",
    });
    await settle();
    expect(toasts("下書きを取り消しました。")).toHaveLength(0);
    // …and the drain is free: a third request is delivered and answered.
    discardThrows = false;
    requestDraftDiscard({
      jobId: JOB_ID,
      expectedVersion: 1,
      doneTitle: "下書きを取り消しました。",
    });
    await settle();
    expect(actionBodies.filter((b) => b.intent === "discard-draft")).toHaveLength(3);
    expect(serverDiscarded).toBe(true);
    expect(toasts("下書きを取り消しました。")).toHaveLength(1);
  });

  it("reports undo refusal with an error toast and stays on the page", async () => {
    landingState = { duplicated: { title: "Copy of Accounting staff" } };
    refusal = {
      body: {
        error: "Cannot undo this draft. It has been saved, published or linked to a candidate.",
      },
      status: 409,
    };
    await mount();
    const undo = toasts("を下書きとして作りました。")[0]?.querySelector<HTMLButtonElement>(
      "[data-testid='toast-action']",
    );
    await act(async () => {
      undo?.click();
    });
    await settle();
    const refused = toasts("Cannot undo");
    expect(refused).toHaveLength(1);
    expect(refused[0]?.getAttribute("data-variant")).toBe("error");
    expect(toasts("下書きを取り消しました。")).toHaveLength(0);
    expect(router.state.location.pathname).toBe(`/jobs/${JOB_ID}/brief`);
  });
});

describe("saving through the in-page rail", () => {
  it("toasts editor.saved once with the version across remounts without navigation or success banner", async () => {
    await mount();
    const before = router.state.location;
    const input = titleInput();
    if (input === null) throw new Error("title input missing");
    typeInto(input, "Accounting staff (editing)");

    await act(async () => {
      byTestId("posting-save")?.click();
    });

    // No navigation: same location object semantics (path, key).
    expect(router.state.location.pathname).toBe(before.pathname);
    expect(router.state.location.key).toBe(before.key);
    expect(actionBodies).toHaveLength(1);
    expect(actionBodies[0]?.intent).toBe("save");
    expect(actionBodies[0]?.expectedVersion).toBe("1");
    // ONE completion toast with the loader-confirmed version — fired by the
    // ROUTE-owned rail, so the version-keyed editor remount cannot drop it.
    expect(toasts("保存しました。")).toHaveLength(1);
    // Goes in the pull request that supersedes D-216.
    expect(
      toastWords(toasts("保存しました。")[0]),
      "the version number in a save's toast is retired (D-216)",
    ).toBe("保存しました。");
    // The remount reseeded the editor from the (stubbed) saved record.
    expect(byTestId("job-head-state")?.textContent).toBe("公開中");
  });

  it("disables publication controls during save and restores them afterward", async () => {
    let release: () => void = () => {};
    gate = new Promise((resolve) => {
      release = resolve;
    });
    await mount();

    // Fire without flushing the action: the gate holds the save in flight.
    act(() => {
      byTestId("posting-save")?.click();
    });
    await act(async () => {});
    expect(unpressable(byTestId("posting-save") as HTMLButtonElement)).toBe(true);
    expect(byTestId("posting-save")?.getAttribute("aria-busy")).toBe("true");
    expect(unpressable(byTestId("posting-unpublish") as HTMLButtonElement)).toBe(true);
    expect(byTestId("posting-unpublish")?.getAttribute("aria-busy")).toBeNull();
    // Further submissions are ignored, never aborted; one server arrival.
    act(() => {
      byTestId("posting-save")?.click();
    });
    await act(async () => {});
    expect(actionBodies).toHaveLength(1);

    await act(async () => {
      release();
    });
    expect(unpressable(byTestId("posting-save") as HTMLButtonElement)).toBe(false);
    expect(unpressable(byTestId("posting-unpublish") as HTMLButtonElement)).toBe(false);
    expect(document.querySelectorAll("[aria-busy='true']")).toHaveLength(0);
    expect(toasts("保存しました。")).toHaveLength(1);
  });

  it("shows save-error without toasting on 409 and clears it on the next write", async () => {
    saveRefusal409 = {
      error: "This job posting was changed somewhere else. Reload the page and try again.",
    };
    await mount();

    await act(async () => {
      byTestId("posting-save")?.click();
    });
    expect(byTestId("save-error")?.textContent).toContain(
      "This job posting was changed somewhere else.",
    );
    expect(document.querySelectorAll("[data-testid='toast']")).toHaveLength(0);

    // The NEXT write (a successful unpublish) dismisses the lingering 409.
    saveRefusal409 = null;
    await unpublish();
    expect(byTestId("job-head-state")?.textContent).toBe("下書き");
    expect(byTestId("save-error")).toBeNull();
  });

  it("refocuses the save error after repeated identical 409 responses without disturbing typing (D-378)", async () => {
    const sentence = "This job posting was changed somewhere else. Reload the page and try again.";
    saveRefusal409 = { error: sentence };
    await mount();
    await act(async () => {
      byTestId("posting-save")?.click();
    });
    const box = byTestId("save-error");
    expect(document.activeElement).toBe(box);

    // Typing while the refusal stays re-renders the same answer: focus stays put.
    const input = titleInput();
    if (input === null) throw new Error("title input missing");
    await act(async () => {
      input.focus();
      typeInto(input, "Accounting staff (editing)");
    });
    expect(byTestId("save-error")).not.toBeNull();
    expect(document.activeElement).toBe(input);

    // Pressed again unchanged: a new response body with the same sentence.
    await act(async () => {
      byTestId("posting-save")?.focus();
    });
    saveRefusal409 = { error: sentence };
    await act(async () => {
      byTestId("posting-save")?.click();
    });
    expect(actionBodies.filter((body) => body.intent === "save")).toHaveLength(2);
    expect(byTestId("save-error")?.textContent).toContain(
      "This job posting was changed somewhere else.",
    );
    expect(document.activeElement).toBe(byTestId("save-error"));
  });

  it("refocuses the publication error after repeated identical 422 responses without disturbing typing (D-378)", async () => {
    saveRefusal422 = { unmetItems: ["title"] };
    await mount();
    await act(async () => {
      byTestId("posting-save")?.click();
    });
    expect(document.activeElement).toBe(byTestId("publish-blocked"));

    const input = titleInput();
    if (input === null) throw new Error("title input missing");
    await act(async () => {
      input.focus();
      typeInto(input, "Accounting staff (editing)");
    });
    expect(byTestId("publish-blocked")).not.toBeNull();
    expect(document.activeElement).toBe(input);

    await act(async () => {
      byTestId("posting-save")?.focus();
    });
    saveRefusal422 = { unmetItems: ["title"] };
    await act(async () => {
      byTestId("posting-save")?.click();
    });
    expect(actionBodies.filter((body) => body.intent === "save")).toHaveLength(2);
    expect(document.activeElement).toBe(byTestId("publish-blocked"));
  });

  it("routes save 422 responses to the publish-blocked banner", async () => {
    saveRefusal422 = { unmetItems: ["title"] };
    await mount();

    await act(async () => {
      byTestId("posting-save")?.click();
    });
    expect(byTestId("publish-blocked")).not.toBeNull();
    expect(byTestId("save-error")).toBeNull();
    expect(document.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
  });
});

describe("restoring save focus after successful remount", () => {
  const saveHand = (): HTMLButtonElement => byTestId("posting-save") as HTMLButtonElement;
  const heldEnterRepeat = (): KeyboardEvent =>
    new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });

  it("restores focus to the replacement save button only when the original held focus", async () => {
    await mount();
    const pressedHand = saveHand();
    pressedHand.focus();
    await act(async () => {
      pressedHand.click();
    });
    expect(pressedHand.isConnected).toBe(false);
    expect(document.activeElement).toBe(saveHand());

    // A press that leaves the focus where it was (a browser that does not
    // focus a clicked button) moves nothing: the field's own focus fell with
    // the rebuild and nobody picks it up.
    titleInput()?.focus();
    await act(async () => {
      saveHand().click();
    });
    expect(actionBodies).toHaveLength(2);
    expect(document.activeElement).toBe(document.body);
  });

  it("preserves focus moved elsewhere during submission", async () => {
    await mount();
    let release: () => void = () => {};
    gate = new Promise((resolve) => {
      release = resolve;
    });
    saveHand().focus();
    act(() => {
      saveHand().click();
    });
    await act(async () => {});
    expect(document.activeElement).toBe(saveHand());
    titleInput()?.focus();
    await act(async () => {
      release();
    });
    await settle();
    expect(actionBodies).toHaveLength(1);
    expect(document.activeElement).toBe(document.body);
  });

  it("avoids focusing save on another job opened while waiting", async () => {
    await mount();
    let release: () => void = () => {};
    gate = new Promise((resolve) => {
      release = resolve;
    });
    saveHand().focus();
    act(() => {
      saveHand().click();
    });
    await act(async () => {});
    const pressedHand = saveHand();
    await act(async () => {
      await router.navigate(`/jobs/${OTHER_JOB_ID}/brief`);
    });
    await settle();
    expect(router.state.location.pathname).toBe(`/jobs/${OTHER_JOB_ID}/brief`);
    expect(saveHand()).not.toBe(pressedHand);
    expect(document.activeElement).not.toBe(saveHand());
    await act(async () => {
      release();
    });
    await settle();
  });

  it("does not focus save during successful publication after a rejected save", async () => {
    serverPublishedAt = null;
    serverPosting = PUBLISHABLE_POSTING;
    saveRefusal409 = { error: "conflict" };
    await mount();
    saveHand().focus();
    await act(async () => {
      saveHand().click();
    });
    await settle();
    expect(byTestId("save-error")).not.toBeNull();

    saveRefusal409 = null;
    const focused: Array<string | null> = [];
    const focus = vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (
      this: HTMLElement,
    ) {
      focused.push(this.getAttribute("data-testid"));
    });
    try {
      // Nobody holds the focus when the publish's own save rebuilds the editor.
      (document.activeElement as HTMLElement | null)?.blur();
      await act(async () => {
        byTestId("posting-publish")?.click();
      });
      await act(async () => {
        byTestId("posting-publish-confirm")?.click();
      });
      await settle();
    } finally {
      focus.mockRestore();
    }
    expect(byTestId("room-landing")).not.toBeNull();
    expect(focused).not.toContain("posting-save");
  });

  it("ignores repeated Enter on restored save until keyup then accepts the next press", async () => {
    await mount();
    saveHand().focus();
    await act(async () => {
      saveHand().click();
    });
    const rebuilt = saveHand();
    expect(document.activeElement).toBe(rebuilt);

    const repeat = heldEnterRepeat();
    rebuilt.dispatchEvent(repeat);
    expect(repeat.defaultPrevented).toBe(true);

    rebuilt.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true }));
    const afterRelease = heldEnterRepeat();
    rebuilt.dispatchEvent(afterRelease);
    expect(afterRelease.defaultPrevented).toBe(false);
    await act(async () => {
      rebuilt.click();
    });
    expect(actionBodies).toHaveLength(2);
  });
});

function expectContactSectionFields() {
  const section = byTestId("section-contact");
  expect(section).not.toBeNull();
  for (const id of ["posting-contact-phone", "posting-contact-email", "posting-contact-note"]) {
    expect(section?.querySelector(`[data-testid='${id}']`), id).not.toBeNull();
  }
}

describe("displaying fieldErrors after save (D-215)", () => {
  it("AC6/AC7: shows title and start time errors inline and focuses a named summary with links to both fields", async () => {
    saveRefusal = {
      fieldErrors: [
        { path: "title", message: "Please fill in this field." },
        {
          path: "laborConditions.workingHours.start",
          message: "Could not save. Check the input.",
        },
      ],
    };
    await mount();
    await act(async () => {
      byTestId("posting-has-working-hours")?.click();
    });
    await act(async () => {
      byTestId("posting-save")?.click();
    });

    expect(byTestId("posting-title-error")?.textContent).toBe("Please fill in this field.");
    expect(byTestId("posting-work-start-error")?.textContent).toContain("Could not save");
    expect(byTestId("posting-title")?.getAttribute("aria-invalid")).toBe("true");
    expect(byTestId("posting-work-start")?.getAttribute("aria-invalid")).toBe("true");
    // The inline box is the field's one alert, and the input describes itself with it.
    expect(byTestId("posting-title")?.getAttribute("aria-describedby")).toBe(
      byTestId("posting-title-error")?.id,
    );
    // One summary alert + two inline alerts.
    expect(document.querySelectorAll('[role="alert"]')).toHaveLength(3);
    const summary = byTestId("field-errors");
    expect(summary?.querySelector("p")?.textContent).toBe("修正が必要な項目が2件あります");
    const items = Array.from(summary?.querySelectorAll("li") ?? []).map((item) => item.textContent);
    expect(items).toEqual([
      "求人タイトル: Please fill in this field.",
      "始業 (HH:MM): Could not save. Check the input.",
    ]);
    // AC7: the summary takes focus; its item moves focus to the field.
    expect(document.activeElement).toBe(summary);
    await act(async () => {
      summary?.querySelector("a")?.click();
    });
    expect(document.activeElement).toBe(byTestId("posting-title"));
    expect(byTestId("save-error")).toBeNull();
  });

  it("AC8: identifies the required phone field inline and in the summary", async () => {
    saveRefusal = {
      fieldErrors: [{ path: "contact.phone", message: "Please fill in this field." }],
    };
    await mount();
    await act(async () => {
      byTestId("posting-save")?.click();
    });

    // The section draws all three fields, unconditionally.
    expectContactSectionFields();
    expect(byTestId("posting-contact-phone-error")?.textContent).toBe("Please fill in this field.");
    expect(byTestId("posting-contact-phone")?.getAttribute("aria-invalid")).toBe("true");
    expect(byTestId("posting-contact-email-error")).toBeNull();
    const summary = byTestId("field-errors");
    expect(summary?.querySelector("p")?.textContent).toBe("修正が必要な項目が1件あります");
    expect(summary?.querySelector("li")?.textContent).toBe("電話番号: Please fill in this field.");
    expect(document.activeElement).toBe(summary);
    await act(async () => {
      summary?.querySelector("a")?.click();
    });
    expect(document.activeElement).toBe(byTestId("posting-contact-phone"));
  });

  it("AC9: names known fields in the summary and shows only text for unknown paths", async () => {
    saveRefusal = {
      fieldErrors: [
        { path: "title", message: "Please fill in this field." },
        {
          path: "occupations.0.uri",
          message: "Could not save. Check the input.",
        },
        {
          path: "schemaVersion",
          message: "Could not save. Check the input.",
        },
      ],
    };
    await mount();
    await act(async () => {
      byTestId("posting-save")?.click();
    });

    // Every configurable widget group draws unconditionally, so the
    // occupations error is placeable inline; the unknown path has no seat.
    expect(byTestId("posting-title-error")?.textContent).toBe("Please fill in this field.");
    expect(byTestId("posting-occupations-error")?.textContent).toContain("Could not save");
    const summary = byTestId("field-errors");
    const items = Array.from(summary?.querySelectorAll("li") ?? []);
    expect(items.map((item) => item.textContent)).toEqual([
      "求人タイトル: Please fill in this field.",
      "職種: Could not save. Check the input.",
      "Could not save. Check the input.",
    ]);
    expect(items.map((item) => item.querySelector("a") !== null)).toEqual([true, true, false]);
    expect(summary?.textContent).not.toContain("schemaVersion");
  });

  it("refocuses the summary on new failures but not rerenders", async () => {
    saveRefusal = { fieldErrors: [{ path: "title", message: "Please fill in this field." }] };
    await mount();
    await act(async () => {
      byTestId("posting-save")?.click();
    });
    expect(document.activeElement).toBe(byTestId("field-errors"));
    await act(async () => {
      byTestId("posting-title")?.focus();
    });
    // Typing re-renders the editor with the same failure.
    const input = titleInput();
    if (input === null) throw new Error("title input missing");
    typeInto(input, "Accounting staff (editing)");
    expect(document.activeElement).toBe(input);
    // The next refusal is a new response body (a new identity, as a parsed
    // JSON body always is), and a new arrival takes focus again.
    saveRefusal = { fieldErrors: [{ path: "title", message: "Please fill in this field." }] };
    await act(async () => {
      byTestId("posting-save")?.click();
    });
    expect(document.activeElement).toBe(byTestId("field-errors"));
  });
});

describe("submits job conditions through a fetcher without losing editor drafts", () => {
  const savedToasts = () => toasts("保存しました。");

  it("clears input and toasts once on add, keeps title drafts and reports typed 400 in the section without navigation", async () => {
    await mount();
    const locationKey = router.state.location.key;
    const input = titleInput();
    if (input === null) throw new Error("title input missing");
    typeInto(input, "Accounting staff (editing)");

    conditionResponses.push({ ok: true, saved: "jobConditionAdded" });
    const conditionInput = byTestId("job-conditions-input") as HTMLInputElement;
    typeInto(conditionInput, "Fully remote work is unavailable");
    await act(async () => {
      byTestId("job-conditions-add")?.click();
    });
    await act(async () => {});

    expect(actionBodies).toHaveLength(1);
    expect(actionBodies[0]).toEqual({
      _action: "add-job-condition",
      input: "Fully remote work is unavailable",
    });
    expect(router.state.navigation.state).toBe("idle");
    expect(router.state.location.key).toBe(locationKey);
    // Exactly one completion toast, on the section's dedupe key — the title
    // alone: no second line forecasts when the change takes effect.
    expect(savedToasts()).toHaveLength(1);
    expect(toastWords(savedToasts()[0])).toBe("保存しました。");
    expect(toastWords(savedToasts()[0])).not.toContain("次の照合");
    expect((byTestId("job-conditions-input") as HTMLInputElement).value).toBe("");
    expect(titleInput()?.value).toBe("Accounting staff (editing)");

    // A typed 400 lands in the SECTION's own banner; the editor's rail stays untouched.
    conditionResponses.push(data({ error: "Request failed" }, { status: 400 }));
    typeInto(byTestId("job-conditions-input") as HTMLInputElement, "Something");
    await act(async () => {
      byTestId("job-conditions-add")?.click();
    });
    await act(async () => {});
    expect(byTestId("job-conditions-error")?.textContent).toBe("Request failed");
    expect(byTestId("save-error")).toBeNull();
    expect(byTestId("field-errors")).toBeNull();
    expect(savedToasts()).toHaveLength(1);
    expect(titleInput()?.value).toBe("Accounting staff (editing)");
  });

  it("hides deleted rows optimistically and restores the signed snapshot on undo", async () => {
    serverConditionRows = [
      {
        id: "row-1",
        text: "Fully remote work is unavailable",
        classification: "auto",
        enabled: true,
      },
    ];
    await mount();
    const input = titleInput();
    if (input === null) throw new Error("title input missing");
    typeInto(input, "Accounting staff (editing)");

    const snapshot = {
      text: "Fully remote work is unavailable",
      position: 0,
      classification: "auto",
      enabled: true,
      rule: { when: [{ field: "remote", anyOf: ["full"] }] },
    };
    conditionResponses.push({
      ok: true,
      saved: "jobConditionDeleted",
      snapshot,
      signature: "ab".repeat(32),
    });
    await act(async () => {
      byTestId("job-condition-delete")?.click();
    });
    await act(async () => {});

    expect(actionBodies[0]).toEqual({ _action: "delete-job-condition", rowId: "row-1" });
    // Optimistic hide: the row leaves the list before revalidation.
    expect(document.querySelectorAll("[data-testid='job-condition-row']")).toHaveLength(0);
    expect(toasts("「Fully remote work is unavailable」を削除しました")).toHaveLength(1);

    // Undo resubmits the CLASSIFIED snapshot with the server's signature — no re-classification.
    conditionResponses.push({ ok: true, saved: "jobConditionRestored" });
    const undoButton = byTestId("toast-action");
    expect(undoButton?.textContent).toBe("取り消す");
    await act(async () => {
      undoButton?.click();
    });
    await act(async () => {});
    expect(actionBodies[1]).toMatchObject({
      _action: "restore-job-condition",
      signature: "ab".repeat(32),
    });
    expect(JSON.parse(String(actionBodies[1]?.snapshot))).toEqual(snapshot);
    expect(toasts("元に戻しました")).toHaveLength(1);
    expect(titleInput()?.value).toBe("Accounting staff (editing)");
  });

  it("sends toggle intent with one toast", async () => {
    serverConditionRows = [
      {
        id: "row-1",
        text: "Fully remote work is unavailable",
        classification: "auto",
        enabled: true,
      },
    ];
    await mount();
    conditionResponses.push({ ok: true, saved: "jobConditionToggled", enabled: false });
    await act(async () => {
      byTestId("job-condition-switch")?.click();
    });
    await act(async () => {});
    expect(actionBodies[0]).toEqual({
      _action: "toggle-job-condition",
      rowId: "row-1",
      enabled: "0",
    });
    expect(savedToasts()).toHaveLength(1);
    expect(router.state.navigation.state).toBe("idle");
  });
});

describe("external publication section", () => {
  it("posts intent, both versions, dates and timeZone and focuses publication-status after the toast", async () => {
    serverExternal = externalView();
    externalResponses.push({ ok: true, saved: "externalGranted", changed: true });
    await mount();

    const validThrough = document.querySelector<HTMLInputElement>(
      "[data-testid='external-valid-through']",
    );
    const original = document.querySelector<HTMLInputElement>(
      "[data-testid='external-original-published-at']",
    );
    if (validThrough === null || original === null) throw new Error("date inputs missing");
    typeInto(validThrough, "2027-03-31");
    typeInto(original, "2026-09-01");
    await act(async () => {
      byTestId("external-publish")?.click();
    });
    await act(async () => {});

    expect(actionBodies.at(-1)).toMatchObject({
      intent: "external-grant",
      expectedPermissionVersion: "0",
      expectedPostingVersion: "1",
      validThrough: "2027-03-31",
      originalPublishedAt: "2026-09-01",
    });
    expect(actionBodies.at(-1)?.timeZone).toBeTruthy();
    expect(toasts("インターネットに掲載しました。")).toHaveLength(1);
    expect(document.activeElement?.id).toBe("publication-status");
    expect(byTestId("external-publication-error")).toBeNull();
  });

  it("blocks and focuses empty deadline then original publication date with custom inline validation", async () => {
    serverExternal = externalView();
    await mount();
    const validThrough = document.querySelector<HTMLInputElement>(
      "[data-testid='external-valid-through']",
    );
    const original = document.querySelector<HTMLInputElement>(
      "[data-testid='external-original-published-at']",
    );
    if (validThrough === null || original === null) throw new Error("date inputs missing");
    expect(validThrough.required).toBe(false);
    expect(original.required).toBe(false);
    expect(validThrough.closest("form")?.noValidate).toBe(true);
    const sent = actionBodies.length;

    await act(async () => {
      byTestId("external-publish")?.click();
    });
    expect(actionBodies).toHaveLength(sent);
    const deadlineError = byTestId("external-valid-through-error");
    expect(deadlineError?.getAttribute("role")).toBe("alert");
    expect(deadlineError?.textContent).toBe("募集期限を入力してください。");
    expect(document.activeElement).toBe(validThrough);
    expect(validThrough.getAttribute("aria-invalid")).toBe("true");
    expect(validThrough.getAttribute("aria-describedby")?.split(" ")).toContain(deadlineError?.id);
    expect(validThrough.validationMessage).toBe("");
    expect(byTestId("external-original-published-at-error")).toBeNull();
    expect(byTestId("external-publication-error")).toBeNull();

    // Typing clears it; the next empty field takes the refusal.
    typeInto(validThrough, "2027-03-31");
    expect(byTestId("external-valid-through-error")).toBeNull();
    await act(async () => {
      byTestId("external-publish")?.click();
    });
    expect(actionBodies).toHaveLength(sent);
    const originalError = byTestId("external-original-published-at-error");
    expect(originalError?.textContent).toBe("元の掲載日を入力してください。");
    expect(document.activeElement).toBe(original);
    expect(original.getAttribute("aria-invalid")).toBe("true");
    expect(byTestId("external-publication-error")).toBeNull();
  });

  it("checks only the deadline with a saved original publication date", async () => {
    serverExternal = externalView({
      version: 1,
      permissionStatus: "expired",
      originalPublishedAt: "2026-08-31T15:00:00.000000Z",
      validThrough: "2026-09-30T14:59:59.999000Z",
    });
    await mount();
    expect(byTestId("external-original-published-at")).toBeNull();
    expect(byTestId("external-original-published-at-stored")).not.toBeNull();
    const sent = actionBodies.length;
    await act(async () => {
      byTestId("external-publish")?.click();
    });
    expect(actionBodies).toHaveLength(sent);
    expect(byTestId("external-valid-through-error")?.textContent).toBe(
      "募集期限を入力してください。",
    );
    expect(byTestId("external-original-published-at-error")).toBeNull();
  });

  it("shows field-specific 400 responses inline and other 400s in the section banner", async () => {
    serverExternal = externalView();
    externalResponses.push(
      data({ error: "Enter the application deadline.", field: "validThrough" }, { status: 400 }),
    );
    await mount();
    const validThrough = document.querySelector<HTMLInputElement>(
      "[data-testid='external-valid-through']",
    );
    const original = document.querySelector<HTMLInputElement>(
      "[data-testid='external-original-published-at']",
    );
    if (validThrough === null || original === null) throw new Error("date inputs missing");
    typeInto(validThrough, "2027-03-31");
    typeInto(original, "2026-09-01");
    await act(async () => {
      byTestId("external-publish")?.click();
    });
    await act(async () => {});
    expect(actionBodies.at(-1)?.intent).toBe("external-grant");
    expect(byTestId("external-valid-through-error")?.textContent).toBe(
      "Enter the application deadline.",
    );
    expect(validThrough.getAttribute("aria-invalid")).toBe("true");
    expect(byTestId("external-publication-error")).toBeNull();
    expect(toasts("インターネットに掲載しました。")).toHaveLength(0);

    externalResponses.push(data({ error: "Publish to the market to list it." }, { status: 400 }));
    await act(async () => {
      byTestId("external-publish")?.click();
    });
    await act(async () => {});
    expect(byTestId("external-publication-error")?.textContent).toBe(
      "Publish to the market to list it.",
    );
    expect(byTestId("external-valid-through-error")).toBeNull();
  });

  it("shows the editor conflict message in the section without toasting on 409", async () => {
    serverExternal = externalView();
    externalResponses.push(
      data(
        {
          error: "This job posting was changed somewhere else. Reload the page and try again.",
        },
        { status: 409 },
      ),
    );
    await mount();
    const validThrough = document.querySelector<HTMLInputElement>(
      "[data-testid='external-valid-through']",
    );
    const original = document.querySelector<HTMLInputElement>(
      "[data-testid='external-original-published-at']",
    );
    if (validThrough === null || original === null) throw new Error("date inputs missing");
    typeInto(validThrough, "2027-03-31");
    typeInto(original, "2026-09-01");
    await act(async () => {
      byTestId("external-publish")?.click();
    });
    await act(async () => {});

    expect(byTestId("external-publication-error")?.textContent).toContain(
      "This job posting was changed somewhere else.",
    );
    expect(toasts("インターネットに掲載しました。")).toHaveLength(0);
    expect(byTestId("save-error")).toBeNull();
  });

  it("focuses cancel on open, restores trigger on Escape and focuses heading after confirmed revocation", async () => {
    serverExternal = externalView({
      version: 1,
      permissionStatus: "permitted",
      originalPublishedAt: "2026-08-31T15:00:00.000000Z",
      validThrough: "2027-03-31T14:59:59.999000Z",
    });
    externalResponses.push({ ok: true, saved: "externalWithdrawn", changed: true });
    await mount();

    expect(byTestId("external-public-url")?.textContent).toBe(
      `https://app.matchwire.example/public/jobs/${JOB_ID}`,
    );
    await act(async () => {
      byTestId("external-withdraw-start")?.click();
    });
    const armed = document.querySelector<HTMLElement>("[data-confirm-armed='true']");
    expect(armed?.textContent).toContain(
      "インターネットへの掲載を取り消します。市場での公開は続きます。取り消しても、検索エンジンや外部サイトの控えはすぐには消えません。",
    );
    const cancel = armed?.querySelector<HTMLElement>("[data-confirm-cancel='true']");
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(cancel);

    await act(async () => {
      cancel?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelector("[data-confirm-armed='true']")).toBeNull();
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(byTestId("external-withdraw-start"));

    await act(async () => {
      byTestId("external-withdraw-start")?.click();
    });
    await act(async () => {
      byTestId("external-withdraw-submit")?.click();
    });
    await act(async () => {});

    expect(actionBodies.at(-1)).toEqual({
      intent: "external-withdraw",
      expectedPermissionVersion: "1",
    });
    expect(toasts("掲載を取り消しました。市場での公開は続いています。")).toHaveLength(1);
    expect(document.activeElement?.id).toBe("publication-status");
  });
});

describe("unsaved change indicator, navigation warning and save synchronization", () => {
  const LEAVE_CONFIRM = "保存していない変更があります。このページを離れますか？";
  const probationDetail = (): HTMLInputElement =>
    byTestId("posting-probation-detail") as HTMLInputElement;
  /** A posting with a required skill chip, so a chip removal (no input event) can be driven. */
  const SKILLED_POSTING = jobPostingSchema.parse({ ...PUBLISHABLE_POSTING, skills: ["Excel"] });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("AC1: marks probation edits and chip removals even without input events", async () => {
    serverPosting = SKILLED_POSTING;
    await mount();
    expect(byTestId("job-head-editing")).toBeNull();

    await act(async () =>
      typeInto(probationDetail(), "Three months with unchanged terms. No extension"),
    );
    expect(byTestId("job-head-editing")?.textContent).toBe("編集中");
  });

  it("AC1: marks required skill chip removals as edits", async () => {
    serverPosting = SKILLED_POSTING;
    await mount();
    expect(byTestId("posting-skills-required-chip-0")?.textContent).toContain("Excel");
    await act(async () => {
      byTestId("posting-skills-required-remove-0")?.click();
    });
    expect(byTestId("posting-skills-required-chip-0")).toBeNull();
    expect(byTestId("job-head-editing")?.textContent).toBe("編集中");
  });

  it("AC2: preserves URL and input on canceled navigation and proceeds on confirmation", async () => {
    serverPosting = PUBLISHABLE_POSTING;
    await mount();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await act(async () => typeInto(probationDetail(), "6 months"));

    await act(async () => {
      byTestId("job-tab-overview")?.click();
    });
    await settle();
    expect(confirm).toHaveBeenCalledWith(LEAVE_CONFIRM);
    expect(router.state.location.pathname).toBe(`/jobs/${JOB_ID}/brief`);
    expect(probationDetail().value).toBe("6 months");
    expect(byTestId("job-head-editing")?.textContent).toBe("編集中");

    confirm.mockReturnValue(true);
    await act(async () => {
      byTestId("job-tab-overview")?.click();
    });
    await settle();
    expect(router.state.location.pathname).toBe(`/jobs/${JOB_ID}`);
    expect(byTestId("room-landing")).not.toBeNull();
  });

  it("AC3: clears the marker and warning after save but keeps both after 409", async () => {
    serverPosting = PUBLISHABLE_POSTING;
    await mount();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await act(async () => typeInto(probationDetail(), "6 months"));

    saveRefusal409 = { error: "This job posting was changed somewhere else." };
    await act(async () => {
      byTestId("posting-save")?.click();
    });
    await settle();
    expect(byTestId("save-error")?.textContent).toContain(
      "This job posting was changed somewhere else.",
    );
    expect(byTestId("job-head-editing")?.textContent).toBe("編集中");
    await act(async () => {
      byTestId("job-tab-overview")?.click();
    });
    await settle();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(router.state.location.pathname).toBe(`/jobs/${JOB_ID}/brief`);

    saveRefusal409 = null;
    await act(async () => {
      byTestId("posting-save")?.click();
    });
    await settle();
    expect(toasts("保存しました")).toHaveLength(1);
    expect(byTestId("job-head-editing")).toBeNull();
    await act(async () => {
      byTestId("job-tab-overview")?.click();
    });
    await settle();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(router.state.location.pathname).toBe(`/jobs/${JOB_ID}`);
  });

  it("AC4: publishes unsaved changes and opens the room without another prompt", async () => {
    serverPublishedAt = null;
    serverPosting = PUBLISHABLE_POSTING;
    await mount();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await act(async () => typeInto(probationDetail(), "6 months"));
    expect(byTestId("job-head-editing")?.textContent).toBe("編集中");

    await act(async () => {
      byTestId("posting-publish")?.click();
    });
    await act(async () => {
      byTestId("posting-publish-confirm")?.click();
    });
    await settle();
    expect(confirm).not.toHaveBeenCalled();
    expect(router.state.location.pathname).toBe(`/jobs/${JOB_ID}`);
    expect(byTestId("room-landing")).not.toBeNull();
  });
});

describe("retains occupation suggestions across editor remounts for the same job and title", () => {
  /** One candidate named after the title it was read for, so a row says whose answer it is. */
  const hitsFor = (asked: string) => [
    { id: "5a0b7d3e-1c2f-4a6b-8d9e-0f1a2b3c4d5e", name: `${asked} role`, exact: true },
  ];
  const row = () => byTestId("posting-occupations-suggestion-0");
  const titleNow = () => titleInput()?.value;

  async function until(seen: () => boolean, what: string): Promise<void> {
    const deadline = Date.now() + 3000;
    while (!seen()) {
      if (Date.now() > deadline) throw new Error(`${what} never happened`);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    }
  }

  /** Longer than the title's 300ms debounce — for asserting a read stays unsent. */
  async function beat(): Promise<void> {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
  }

  async function retitle(value: string): Promise<void> {
    const input = titleInput();
    if (input === null) throw new Error("title input missing");
    await act(async () => typeInto(input, value));
  }

  async function save(): Promise<void> {
    await act(async () => {
      byTestId("posting-save")?.click();
    });
    await settle();
  }

  /** Every face the row took while `run` ran: the title on show beside the row's words, or `none`. */
  async function rowFaces(run: () => Promise<void>): Promise<string[]> {
    const faces: string[] = [];
    const look = () => faces.push(`${titleNow()}: ${row()?.textContent ?? "none"}`);
    const observer = new MutationObserver(look);
    observer.observe(container, { childList: true, characterData: true, subtree: true });
    try {
      await run();
    } finally {
      observer.disconnect();
    }
    look();
    return faces;
  }

  it("keeps rows without requests across three saves and fetches once after editing the title", async () => {
    suggestionServer = hitsFor;
    await mount();
    await until(() => row() !== null, "the row");
    const firstEditor = titleInput();

    const faces = await rowFaces(async () => {
      for (let saves = 0; saves < 3; saves += 1) {
        await save();
        await beat();
      }
    });
    expect(actionBodies.map((body) => body.intent)).toEqual(["save", "save", "save"]);
    // The editor was rebuilt: the row the faces saw is a new editor's.
    expect(titleInput()).not.toBe(firstEditor);
    expect(suggestionReads).toEqual(["Accounting staff"]);
    expect(new Set(faces)).toEqual(new Set(["Accounting staff: ＋Accounting staff role"]));

    // The rebuilt editor holds a carried answer and has sent no read of its own.
    const retyped = await rowFaces(async () => {
      await retitle("SRE");
      await until(() => row()?.textContent === "＋SRE role", "the retyped title's row");
    });
    expect(suggestionReads).toEqual(["Accounting staff", "SRE"]);
    expect(retyped.filter((face) => face === "SRE: ＋Accounting staff role")).toEqual([]);
  });

  it("drops old suggestions and fetches once after another user changes the title", async () => {
    suggestionServer = hitsFor;
    await mount();
    await until(() => row() !== null, "the row");

    serverPosting = jobPostingSchema.parse({ ...POSTING, title: "SRE" });
    serverVersion += 1;
    const faces = await rowFaces(async () => {
      await timedPass(router);
      await until(() => row()?.textContent === "＋SRE role", "the arrived title's row");
    });
    expect(suggestionReads).toEqual(["Accounting staff", "SRE"]);
    expect(faces).toContain("SRE: none");
    expect(faces.filter((face) => !["SRE: none", "SRE: ＋SRE role"].includes(face))).toEqual([]);
  });

  it("carries forward only the edited title's results after save", async () => {
    suggestionServer = hitsFor;
    await mount();
    await until(() => row() !== null, "the row");
    await retitle("SRE");
    await until(() => row()?.textContent === "＋SRE role", "the retyped title's row");

    serverPosting = jobPostingSchema.parse({ ...POSTING, title: "SRE" });
    const faces = await rowFaces(async () => {
      await save();
      await beat();
    });
    expect(actionBodies[0]?.posting).toContain('"title":"SRE"');
    expect(suggestionReads).toEqual(["Accounting staff", "SRE"]);
    expect(new Set(faces)).toEqual(new Set(["SRE: ＋SRE role"]));
  });

  it("fetches the current title on remount when its request is still pending", async () => {
    suggestionServer = hitsFor;
    await mount();
    await until(() => row() !== null, "the row");
    await retitle("SRE");
    // Saved before the retyped title has its answer.
    serverPosting = jobPostingSchema.parse({ ...POSTING, title: "SRE" });
    const faces = await rowFaces(async () => {
      await save();
      await until(() => row()?.textContent === "＋SRE role", "the saved title's row");
    });
    // The rebuilt editor asks for the saved title. A slow machine lets the
    // debounce fire before the save, so the first editor may have asked too.
    expect(suggestionReads[0]).toBe("Accounting staff");
    expect(suggestionReads.length).toBeGreaterThan(1);
    expect(new Set(suggestionReads.slice(1))).toEqual(new Set(["SRE"]));
    expect(faces.filter((face) => face.endsWith("＋Accounting staff role"))).toEqual([]);
  });

  it("retries on remount after failed lookup instead of retaining stale results", async () => {
    suggestionServer = hitsFor;
    await mount();
    await until(() => row() !== null, "the row");

    suggestionServer = () => "cut";
    await retitle("SRE");
    await until(() => suggestionReads.length === 2, "the read that fails");
    await retitle("Accounting staff");
    await until(() => suggestionReads.length === 3, "the read back, failing too");
    await beat();
    expect(row()).toBeNull();

    suggestionServer = hitsFor;
    await save();
    await until(() => row()?.textContent === "＋Accounting staff role", "the row after the save");
    expect(suggestionReads).toEqual([
      "Accounting staff",
      "SRE",
      "Accounting staff",
      "Accounting staff",
    ]);
  });

  it("reloads identical titles on a different job or after leaving and returning", async () => {
    suggestionServer = hitsFor;
    await mount();
    await until(() => row() !== null, "the row");

    await act(async () => {
      await router.navigate(`/jobs/${OTHER_JOB_ID}/brief`);
    });
    await until(() => suggestionReads.length === 2, "the other posting's read");
    await until(() => row() !== null, "the other posting's row");

    await act(async () => {
      await router.navigate("/jobs");
    });
    expect(byTestId("jobs-landing")).not.toBeNull();
    await act(async () => {
      await router.navigate(`/jobs/${OTHER_JOB_ID}/brief`);
    });
    await until(() => suggestionReads.length === 3, "the read after coming back");
    await beat();
    expect(suggestionReads).toEqual(["Accounting staff", "Accounting staff", "Accounting staff"]);
  });
});

describe("resubmits the original save on banner retry", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("clears the editing indicator and navigation warning after successful network retry", async () => {
    serverPosting = PUBLISHABLE_POSTING;
    await mount();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await act(async () =>
      typeInto(byTestId("posting-probation-detail") as HTMLInputElement, "6 months"),
    );

    saveCuts = 1;
    await act(async () => {
      byTestId("posting-save")?.click();
    });
    await settle();
    expect(byTestId("send-failed")).not.toBeNull();
    expect(byTestId("job-head-editing")?.textContent).toBe("編集中");

    await act(async () => {
      byTestId("send-failed-retry")?.click();
    });
    await settle();
    const saves = actionBodies.filter((body) => body.intent === "save");
    expect(saves).toHaveLength(2);
    expect(saves[1]).toEqual(saves[0]);
    expect(toasts("保存しました")).toHaveLength(1);
    expect(byTestId("job-head-editing")).toBeNull();
    await act(async () => {
      byTestId("job-tab-overview")?.click();
    });
    await settle();
    expect(confirm).not.toHaveBeenCalled();
    expect(router.state.location.pathname).toBe(`/jobs/${JOB_ID}`);
  });
});
