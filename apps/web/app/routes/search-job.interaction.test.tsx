// @vitest-environment jsdom
import { jobPostingSchema, JOB_POSTING_VERSION } from "@matchwire/schema";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import {
  createMemoryRouter,
  data,
  RouterProvider,
  useActionData,
  useLoaderData,
} from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { Toaster } from "../components/ui/toast";
import { jaTestInstance } from "../i18n/test-instance";
import jaSearch from "../locales/ja/search.json";
import type { Route } from "./+types/search-job";
import SearchJobPage from "./search-job";
import { unpressable } from "../testing/unpressable";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

type LoaderData = Route.ComponentProps["loaderData"];

const JOB_ID = "22222222-2222-4222-8222-222222222222";
/** The loader's `standing` for a round card with no proposal on it. */
const ROUND_CARD = { draft: null, origin: "round", proposalOfferedAt: null } as const;

const posting = jobPostingSchema.parse({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Platform Engineer",
  description: "Build data infrastructure with TypeScript.",
  hiringOrganization: { name: "Acme Ltd." },
});

function loaderData(overrides: Record<string, unknown> = {}): LoaderData {
  return {
    metaTitle: "Platform Engineer — matchwire",
    jobId: JOB_ID,
    posting,
    publishedAt: new Date().toISOString(),
    mine: {},
    mutual: false,
    note: null,
    standing: null,
    outreachDraft: null,
    candidacy: null,
    companyIntro: null as string | null,
    frameProfile: {},
    otherJobs: [] as unknown[],
    threadId: null as string | null,
    from: { value: "search" as const, backHref: "/search", carry: "" },
    ...overrides,
  } as unknown as LoaderData;
}

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
let received: Array<Record<string, unknown>>;
let responses: unknown[];
let mounted: LoaderData;

function Host() {
  const data_ = useLoaderData() as LoaderData;
  const actionData = useActionData();
  return (
    <SearchJobPage {...({ loaderData: data_, actionData } as unknown as Route.ComponentProps)} />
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

async function mount(overrides: Record<string, unknown> = {}): Promise<void> {
  received = [];
  responses = [];
  mounted = loaderData(overrides);
  router = createMemoryRouter(
    [
      {
        path: "/search/:jobId",
        loader: (): LoaderData => mounted,
        action: async ({ request }) => {
          received.push(Object.fromEntries((await request.formData()).entries()));
          return responses.shift() ?? { ok: true };
        },
        HydrateFallback: () => null,
        Component: Host,
      },
    ],
    { initialEntries: [`/search/${JOB_ID}`] },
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
  vi.useRealTimers();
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

it("saved uses a fetcher without navigation, sends only {_action,kind} and shows a toast without undo (AC4)", async () => {
  await mount();
  const locationKey = router.state.location.key;

  responses.push({ ok: true, verb: "saved" });
  await click("job-star");
  await flush();

  expect(received[0]).toEqual({ _action: "record-interest", kind: "saved" });
  expect(router.state.navigation.state).toBe("idle");
  expect(router.state.location.key).toBe(locationKey);
  const [savedToast] = toasts(jaSearch.job.savedToast);
  expect(savedToast).toBeDefined();
  expect(savedToast?.querySelector("[data-testid='toast-action']")).toBeNull();
});

it("undoing dismissed records saved again and shows a completion toast (AC4)", async () => {
  await mount({ mine: { weak: "saved" } });

  responses.push({ ok: true, verb: "dismissed" });
  await click("job-star");
  await flush();
  expect(received[0]).toEqual({ _action: "record-interest", kind: "dismissed" });
  const [dismissToast] = toasts(jaSearch.job.unsavedToast);
  expect(dismissToast).toBeDefined();
  const undo = dismissToast?.querySelector<HTMLButtonElement>("[data-testid='toast-action']");
  expect(undo?.textContent).toBe("取り消す");

  responses.push({ ok: true, verb: "saved" });
  await act(async () => {
    undo?.click();
  });
  await flush();
  expect(received[1]).toEqual({ _action: "record-interest", kind: "saved" });
  expect(toasts(jaSearch.job.savedToast)).toHaveLength(1);
});

it("undoing interested appends withdrawn and confirms the withdrawal (AC4)", async () => {
  await mount();

  responses.push({ ok: true, verb: "interested" });
  await click("verb-interested");
  await flush();
  // The empty box sends an empty note field the action drops.
  expect(received[0]).toEqual({ _action: "record-interest", note: "", kind: "interested" });
  const [interestedToast] = toasts(jaSearch.job.interestedToast);
  expect(interestedToast).toBeDefined();
  const undo = interestedToast?.querySelector<HTMLButtonElement>("[data-testid='toast-action']");
  expect(undo?.textContent).toBe("取り消す");

  responses.push({ ok: true, verb: "withdrawn" });
  await act(async () => {
    undo?.click();
  });
  await flush();
  // The undo arm: `withdrawn` is appended, and a card the interest
  // folded reopens with it — the page never names the verb itself.
  expect(received[1]).toEqual({ _action: "undo-interest" });
  expect(toasts(jaSearch.job.interestedUndoneToast)).toHaveLength(1);
});

it("the mutual: true toast names the company, announces that chat will open and offers no undo", async () => {
  await mount();

  responses.push({ ok: true, verb: "interested", mutual: true });
  await click("verb-interested");
  await flush();
  expect(received[0]).toEqual({ _action: "record-interest", note: "", kind: "interested" });
  const [interestedToast] = toasts("Acme Ltd.と両想いになりました。チャットが開きます。");
  expect(interestedToast).toBeDefined();
  expect(toasts(jaSearch.job.interestedToast)).toHaveLength(0);
  // Mutual interest is a fixed fact (D-059): no undo action, and nothing
  // further is posted.
  expect(interestedToast?.querySelector("[data-testid='toast-action']")).toBeNull();
  expect(received).toHaveLength(1);
});

it("per-verb dedupeKey keeps an active undo window open when another toast appears (AC4)", async () => {
  await mount();

  responses.push({ ok: true, verb: "interested" });
  await click("verb-interested");
  await flush();
  expect(toasts(jaSearch.job.interestedToast)).toHaveLength(1);

  // A later completion on the face's plain key must not evict the live
  // interested undo window (per-verb keys — the pipeline-candidacy stance).
  responses.push({ ok: true, verb: "saved" });
  await click("job-star");
  await flush();
  const [interestedToast] = toasts(jaSearch.job.interestedToast);
  expect(interestedToast).toBeDefined();
  expect(interestedToast?.querySelector("[data-testid='toast-action']")).not.toBeNull();
  expect(toasts(jaSearch.job.savedToast)).toHaveLength(1);
});

it("with active interest, the withdrawal button posts undo-interest once and confirms withdrawal", async () => {
  await mount({
    mine: { strong: "interested" },
    note: "I am interested in your infrastructure renewal.",
  });
  expect(container.querySelector("[data-testid='verb-interested']")).toBeNull();

  responses.push({ ok: true, verb: "withdrawn" });
  await click("verb-withdraw-interest");
  await flush();
  // The same byte payload the toast's undo posts — one entrance on the server.
  expect(received).toEqual([{ _action: "undo-interest" }]);
  expect(toasts(jaSearch.job.interestedUndoneToast)).toHaveLength(1);
});

it("repeating the same verb reaches the server twice and shows only the latest toast (AC4)", async () => {
  // The stub keeps the first state visible so a second press can reach the server.
  await mount();

  responses.push({ ok: true, verb: "interested" });
  await click("verb-interested");
  await flush();
  responses.push({ ok: true, verb: "interested" });
  await click("verb-interested");
  await flush();

  expect(received).toHaveLength(2);
  expect(received).toEqual([
    { _action: "record-interest", note: "", kind: "interested" },
    { _action: "record-interest", note: "", kind: "interested" },
  ]);
  // The dedupe key keeps only the LAST completion notice visible.
  expect(toasts(jaSearch.job.interestedToast)).toHaveLength(1);
});

it("a 400 on the star undo POST shows the error message in a toast and suppresses the saved toast (AC4)", async () => {
  await mount({ mine: { weak: "saved" } });

  responses.push({ ok: true, verb: "dismissed" });
  await click("job-star");
  await flush();
  const undo = toasts(jaSearch.job.unsavedToast)[0]?.querySelector<HTMLButtonElement>(
    "[data-testid='toast-action']",
  );
  expect(undo).toBeDefined();

  responses.push(data({ error: "Invalid request." }, { status: 400 }));
  await act(async () => {
    undo?.click();
  });
  await flush();
  // The star's refusal reads as the error toast (the mark's own fetcher);
  // the rail's Banner stays for the hands' own posts.
  expect(toasts("Invalid request.")).toHaveLength(1);
  expect(container.querySelector("[data-testid='interest-error']")).toBeNull();
  expect(toasts(jaSearch.job.savedToast)).toHaveLength(0);
});

it("a 400 on the interest POST shows the message in the interest-error Banner (AC4)", async () => {
  await mount();
  responses.push(data({ error: "Invalid request." }, { status: 400 }));
  await click("verb-interested");
  await flush();
  expect(byTestId("interest-error").textContent).toBe("Invalid request.");
  expect(toasts(jaSearch.job.interestedToast)).toHaveLength(0);
});

it("repeated clicks in flight send once, only the interest button spins, pass is disabled and the editor is read-only (AC4, D-363)", async () => {
  await mount({ standing: ROUND_CARD });
  const pending = deferred();
  responses.push(pending.promise);

  await click("verb-interested");
  const interested = byTestId("verb-interested") as HTMLButtonElement;
  const pass = byTestId("verb-pass-match") as HTMLButtonElement;
  expect(unpressable(interested)).toBe(true);
  expect(interested.getAttribute("aria-busy")).toBe("true");
  expect(unpressable(pass)).toBe(true);
  expect(pass.getAttribute("aria-busy")).toBeNull();
  // The accepted interest quotes the note as sent, so the box reads only.
  expect((byTestId("posting-note") as HTMLTextAreaElement).readOnly).toBe(true);
  await click("verb-interested");
  expect(received).toHaveLength(1);

  pending.resolve({ ok: true, verb: "interested" });
  await flush();
  expect(received).toHaveLength(1);
  expect(toasts(jaSearch.job.interestedToast)).toHaveLength(1);
});

it("a final: true toast for passing on a proposal offers no undo", async () => {
  // A date outside the current year is shown with its year.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-03-06T03:00:00.000Z") });
  await mount({
    standing: { ...ROUND_CARD, proposalOfferedAt: new Date("2026-03-05T03:00:00.000Z") },
  });
  expect(byTestId("posting-proposal-chip").textContent).toBe("会社から提案が届きました・3/5");

  responses.push({ ok: true, verb: "passed", final: true });
  await click("verb-pass-match");
  await flush();
  expect(received[0]).toEqual({ _action: "pass-match" });
  const [passedToast] = toasts(jaSearch.job.passedToast);
  expect(passedToast).toBeDefined();
  expect(passedToast?.querySelector("[data-testid='toast-action']")).toBeNull();
});

it("passing on a matched job posts pass-match and undo posts undo-pass and confirms the reversal", async () => {
  await mount({ standing: { ...ROUND_CARD, draft: "I am interested in your infrastructure." } });

  responses.push({ ok: true, verb: "passed" });
  await click("verb-pass-match");
  await flush();
  expect(received[0]).toEqual({ _action: "pass-match" });
  const [passedToast] = toasts(jaSearch.job.passedToast);
  expect(passedToast).toBeDefined();
  const undo = passedToast?.querySelector<HTMLButtonElement>("[data-testid='toast-action']");
  expect(undo?.textContent).toBe("取り消す");

  responses.push({ ok: true, verb: "reopened" });
  await act(async () => {
    undo?.click();
  });
  await flush();
  expect(received[1]).toEqual({ _action: "undo-pass" });
  expect(toasts(jaSearch.job.passUndoneToast)).toHaveLength(1);
});

it("interest in a matched job sends the editor text as note", async () => {
  await mount({ standing: { ...ROUND_CARD, draft: "I am interested in your infrastructure." } });
  responses.push({ ok: true, verb: "interested" });
  await click("verb-interested");
  await flush();
  expect(received[0]).toEqual({
    _action: "record-interest",
    note: "I am interested in your infrastructure.",
    kind: "interested",
  });
});

const pill = () => byTestId("posting-polish");

/** Set a controlled textarea the way a person's typing does (React reads the native setter). */
async function typeInto(testId: string, value: string): Promise<void> {
  const box = byTestId(testId) as HTMLTextAreaElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(box, value);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("an empty editor offers draft creation via redraft, fills in the result, switches to polish and sends the draft as note", async () => {
  await mount();
  const box = byTestId("posting-note") as HTMLTextAreaElement;
  expect(box.value).toBe("");
  expect(pill().dataset.mode).toBe("draft");
  expect(pill().textContent).toContain("下書きを作る");
  expect(pill().getAttribute("aria-label")).toBe(
    "matchwireにAcme Ltd.への一言の下書きを作ってもらう",
  );

  responses.push({ ok: true, draft: "Your instrumentation work prompted me to get in touch." });
  await click("posting-polish");
  await flush();
  expect(received[0]).toEqual({ _action: "redraft", jobId: JOB_ID });
  expect(box.value).toBe("Your instrumentation work prompted me to get in touch.");
  expect(toasts("下書きを作りました。")).toHaveLength(1);
  expect(pill().dataset.mode).toBe("polish");
  expect(pill().textContent).toContain("整える");
  expect(pill().getAttribute("aria-label")).toBe("matchwireに文章を整えてもらう");

  responses.push({ ok: true, verb: "interested" });
  await click("verb-interested");
  await flush();
  expect(received[1]).toEqual({
    _action: "record-interest",
    note: "Your instrumentation work prompted me to get in touch.",
    kind: "interested",
  });
});

it("one character switches to polish via rewrite-field and clearing or leaving only whitespace restores draft creation", async () => {
  await mount({ outreachDraft: "Previous draft." });
  expect((byTestId("posting-note") as HTMLTextAreaElement).value).toBe("Previous draft.");
  expect(pill().dataset.mode).toBe("polish");

  responses.push({ ok: true, text: "This is the previous draft." });
  await click("posting-polish");
  await flush();
  expect(received[0]).toMatchObject({
    _action: "rewrite-field",
    kind: "beautify",
    field: "interest.note",
    text: "Previous draft.",
  });
  expect(received.some((post) => post._action === "redraft")).toBe(false);

  await typeInto("posting-note", "");
  expect(pill().dataset.mode).toBe("draft");
  await typeInto("posting-note", "  \n ");
  expect(pill().dataset.mode).toBe("draft");
  await typeInto("posting-note", "A");
  expect(pill().dataset.mode).toBe("polish");
});

it("an empty editor on matched jobs also offers draft creation via redraft", async () => {
  await mount({ standing: ROUND_CARD });
  expect(pill().dataset.mode).toBe("draft");
  responses.push({ ok: true, draft: "I read the job posting." });
  await click("posting-polish");
  await flush();
  expect(received[0]).toEqual({ _action: "redraft", jobId: JOB_ID });
  expect((byTestId("posting-note") as HTMLTextAreaElement).value).toBe("I read the job posting.");
});

it("keeps the editor empty and reports a failed draft when generation yields nothing", async () => {
  await mount();
  responses.push({ ok: true, draft: null });
  await click("posting-polish");
  await flush();
  expect((byTestId("posting-note") as HTMLTextAreaElement).value).toBe("");
  expect(toasts("下書きを作れませんでした。")).toHaveLength(1);
  expect(pill().dataset.mode).toBe("draft");
});
