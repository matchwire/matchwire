// @vitest-environment jsdom
import type { JobImportReview } from "@matchwire/schema";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, data, RouterProvider, useFetcher, useLoaderData } from "react-router";
import { afterEach, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { unpressable } from "../testing/unpressable";
import { JobImportReviewPanel } from "./job-import-review-panel";
import { endPressedHandWatch } from "./ui/answer-leave-focus";

/**
 * The job's import review under a page that owns the send for “Leave out”
 * “Keep current” and “Replace with imported value”, as the job's page does: the panel reads
 * which hand that send answers from the send itself. The pressed hand alone
 * spins and keeps the focus, every other hand is closed for the length of the
 * send, and the card that leaves with the answer hands its focus to the
 * section it stood in — to the review when the section left with it.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const source = { sourceId: "11111111-1111-4111-8111-111111111111", sourceLabel: "Job posting.pdf" };
const walked: JobImportReview = {
  publicFacts: [{ entryKey: "fact-required", field: "skillsRequired", value: ["Go"], ...source }],
  briefMaterials: [
    {
      entryKey: "material-meet",
      field: "meetCriteria",
      value: "Instrumentation experience",
      mode: "fill",
      ...source,
    },
    {
      entryKey: "material-talk",
      field: "talkingPoints",
      value: "Autonomy",
      mode: "append",
      ...source,
    },
  ],
  openQuestions: [{ entryKey: "question-remote", text: "Remote work eligibility", ...source }],
  conflicts: [
    {
      entryKey: "conflict-description",
      field: "description",
      currentValue: "Current text",
      draftValue: "Imported text",
      ...source,
    },
  ],
  summary: { publicFacts: 1, briefMaterials: 2, openQuestions: 1, conflicts: 1 },
};
const without = (...entryKeys: string[]): JobImportReview => {
  const left = <Entry extends { entryKey: string }>(entries: Entry[]): Entry[] =>
    entries.filter((entry) => !entryKeys.includes(entry.entryKey));
  return {
    ...walked,
    publicFacts: left(walked.publicFacts),
    briefMaterials: left(walked.briefMaterials),
    openQuestions: left(walked.openQuestions),
    conflicts: left(walked.conflicts),
  };
};

let container: HTMLElement;
let root: Root;
let received: Array<Record<string, unknown>>;
let responses: unknown[];
let shown: JobImportReview;

/** The page: it holds the one send that consumes an entry without the panel's own apply. */
function Page() {
  const review = useLoaderData() as JobImportReview;
  const resolve = useFetcher();
  const send = (entry: { sourceId: string; entryKey: string }, resolution: string) =>
    resolve.submit(
      {
        _action: "resolve-import-entries",
        ...{ sourceId: entry.sourceId },
        entryKey: entry.entryKey,
        resolution,
      },
      { method: "post" },
    );
  return (
    <>
      <h1>Job</h1>
      <JobImportReviewPanel
        review={review}
        busy={false}
        onApplyPublicFact={(entry) => send(entry, "applied")}
        onTakeConflict={(entry) => send(entry, "applied")}
        onDismiss={(entry) => send(entry, "dismissed")}
      />
    </>
  );
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** One opening beat (`OVERLAY_OPEN_FOCUS_DELAY`) and the task after it. */
async function beat(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function mount(): Promise<void> {
  received = [];
  responses = [];
  shown = walked;
  const router = createMemoryRouter(
    [
      {
        path: "/jobs/1/brief",
        loader: () => shown,
        action: async ({ request }) => {
          received.push(Object.fromEntries((await request.formData()).entries()));
          return responses.shift() ?? { ok: true };
        },
        HydrateFallback: () => null,
        Component: Page,
      },
    ],
    { initialEntries: ["/jobs/1/brief"] },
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
  await flush();
}

afterEach(() => {
  // A pressed hand whose card stayed is still watched: the unmount is not its answer.
  endPressedHandWatch();
  act(() => root.unmount());
  container.remove();
});

function hand(testId: string): HTMLButtonElement {
  const button = container.querySelector<HTMLButtonElement>(`[data-testid='${testId}']`);
  if (button === null) throw new Error(`${testId} missing`);
  return button;
}

/** A press as the keyboard makes it: the hand holds the focus when it is pressed. */
async function press(testId: string): Promise<void> {
  hand(testId).focus();
  await act(async () => hand(testId).click());
}

function deferred(): { promise: Promise<unknown>; resolve: (value: unknown) => void } {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const HANDS = [
  // The panel's own send.
  "import-apply-material-meet",
  "import-apply-question-remote",
  // The page's send.
  "import-dismiss-material-meet",
  "import-dismiss-question-remote",
  "import-dismiss-fact-required",
  "import-keep-conflict-description",
  "import-take-conflict-description",
];

it("spins and focuses only the activated card or page action, disabling all others until refusal restores them", async () => {
  await mount();
  for (const pressed of HANDS) {
    const pending = deferred();
    responses.push(pending.promise);
    await press(pressed);
    expect(hand(pressed).getAttribute("aria-busy")).toBe("true");
    expect(unpressable(hand(pressed))).toBe(true);
    expect(hand(pressed).disabled).toBe(false);
    expect(document.activeElement).toBe(hand(pressed));
    for (const other of [...HANDS, "import-apply-fact-required", "import-apply-material-talk"]) {
      if (other === pressed) continue;
      expect(hand(other).getAttribute("aria-busy")).toBeNull();
      expect(hand(other).disabled).toBe(true);
    }
    await act(async () =>
      pending.resolve(data({ error: "Cannot apply right now" }, { status: 400 })),
    );
    await flush();
    for (const each of HANDS) expect(unpressable(hand(each))).toBe(false);
    expect(document.activeElement).toBe(hand(pressed));
  }
  expect(received.map((form) => form.resolution ?? form._action)).toEqual([
    "apply-brief-import",
    "apply-brief-import",
    "dismissed",
    "dismissed",
    "dismissed",
    "dismissed",
    "applied",
  ]);
});

it("focuses the remaining section or import review when a completed card leaves", async () => {
  await mount();
  const answered = async (testId: string, left: JobImportReview): Promise<void> => {
    // What the page's fresh read shows once the answer is in.
    shown = left;
    await press(testId);
    await flush();
    await beat();
  };
  const frame = (testId: string): HTMLElement | null =>
    container.querySelector(`[data-testid='${testId}']`);

  await answered("import-apply-material-meet", without("material-meet"));
  const materials = frame("review-section-brief-materials");
  expect(document.activeElement).toBe(materials);
  expect(materials?.getAttribute("role")).toBe("group");
  expect(
    document.getElementById(materials?.getAttribute("aria-labelledby") ?? "")?.textContent,
  ).toBe("非公開の判断材料 (1)");

  await answered(
    "import-keep-conflict-description",
    without("material-meet", "conflict-description"),
  );
  expect(frame("review-section-conflicts")).toBeNull();
  const review = frame("brief-import-review");
  expect(document.activeElement).toBe(review);
  expect(review?.getAttribute("aria-label")).toBe("取込の確認");

  // Applying public facts via “Apply as is” fills the form and sends through the page as well.
  await answered(
    "import-apply-fact-required",
    without("material-meet", "conflict-description", "fact-required"),
  );
  expect(document.activeElement).toBe(review);
});
