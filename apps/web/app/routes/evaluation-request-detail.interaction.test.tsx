// @vitest-environment jsdom
import type { EvaluationRequest, JobEvalAspect } from "@matchwire/schema";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider, useActionData, useLoaderData } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { byTestId } from "../components/kept-read.test-helper";
import { jaTestInstance } from "../i18n/test-instance";
import EvaluationRequestDetailPage from "./evaluation-request-detail";
import type { Route } from "./+types/evaluation-request-detail";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const REQUEST_ID = uuid(1);
const CANDIDATE_ID = uuid(10);
/** A second card on the same page — its save revalidates the loader for every card. */
const CANDIDATE_B_ID = uuid(12);

const ASPECTS: JobEvalAspect[] = [
  {
    type: "choice",
    label: "Screening impression",
    required: true,
    options: ["Want to meet", "Decline"],
  },
  {
    type: "multi",
    label: "Points to check",
    required: false,
    options: ["Depth of experience", "Goals"],
  },
  { type: "text", label: "Feedback", required: true },
];

const request: EvaluationRequest = {
  id: REQUEST_ID,
  jobId: uuid(2),
  agreementId: null,
  requesterPersonId: uuid(3),
  evaluatorPersonId: uuid(4),
  origin: "manual",
  interviewSlotId: null,
  status: "open",
  createdAt: "2026-07-01T00:00:00Z",
  canceledAt: null,
  items: [
    { personId: CANDIDATE_ID, evaluated: false, evaluation: null },
    { personId: CANDIDATE_B_ID, evaluated: false, evaluation: null },
  ],
};

/** Every action body the route received, in arrival order. */
let actionBodies: Record<string, string | string[]>[] = [];
/** What the fake action answers next (null = { ok: true }). */
let nextActionResult: Record<string, unknown> | null = null;
/** How many times the loader ran — a save's revalidation is the second run. */
let loaderCalls = 0;

function PageHarness() {
  const loaderData = useLoaderData();
  const actionData = useActionData();
  const props = { loaderData, actionData, params: { requestId: REQUEST_ID } };
  return <EvaluationRequestDetailPage {...(props as unknown as Route.ComponentProps)} />;
}

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;

async function mount(): Promise<void> {
  router = createMemoryRouter(
    [
      {
        path: "/evaluation-requests/:requestId",
        Component: PageHarness,
        loader: () => ({
          metaTitle: `Evaluation request — matchwire (${++loaderCalls})`,
          request,
          jobTitle: "Backend Engineer",
          requesterName: "Minato Mashiba",
          evaluatorName: "Ao Hoshino",
          // A fresh array per call, as the real loader builds one from the DB
          // on every revalidation — the identity the summary must NOT follow.
          aspects: ASPECTS.map((aspect) => ({ ...aspect })),
          viewerIsEvaluator: true,
          interviewStartsAt: null,
          candidates: [
            {
              personId: CANDIDATE_ID,
              name: "Candidate A",
              avatarUrl: null,
              skills: [],
              evaluation: null,
              handoff: null,
            },
            {
              personId: CANDIDATE_B_ID,
              name: "Candidate B",
              avatarUrl: null,
              skills: [],
              evaluation: null,
              handoff: null,
            },
          ],
          timeZone: null,
          cardId: "5c3a7d1e-2b4f-4a6c-8d9e-0f1a2b3c4d5e",
          saved: false,
        }),
        action: async ({ request: post }) => {
          const form = await post.formData();
          const body: Record<string, string | string[]> = {};
          for (const name of new Set(form.keys())) {
            const all = form.getAll(name).filter((v): v is string => typeof v === "string");
            body[name] = all.length > 1 ? all : (all[0] ?? "");
          }
          actionBodies.push(body);
          // A fresh object per answer, as a parsed response body always is.
          return nextActionResult === null ? { ok: true } : { ...nextActionResult };
        },
      },
      { path: "*", loader: () => ({}), Component: () => null },
    ],
    { initialEntries: [`/evaluation-requests/${REQUEST_ID}`] },
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <RouterProvider router={router} />
      </I18nextProvider>,
    );
  });
}

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  actionBodies = [];
  nextActionResult = null;
  loaderCalls = 0;
});

const save = async (candidateId: string = CANDIDATE_ID) => {
  await act(async () => {
    byTestId(`evaluation-save-${candidateId}`)?.click();
  });
};

const typeInto = async (textarea: HTMLTextAreaElement, value: string) => {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    setter?.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

describe("inline required field validation", () => {
  it("blocks incomplete submissions with inline errors and clears them on correctly shaped submission", async () => {
    await mount();
    await save();

    // Nothing posted; the flagged fields carry their own error, the page top none.
    expect(actionBodies).toHaveLength(0);
    expect(byTestId(`evaluation-grade-error-${CANDIDATE_ID}`)?.textContent).toBe(
      "総合評価を選んでください。",
    );
    expect(byTestId(`evaluation-aspect-error-0-${CANDIDATE_ID}`)?.textContent).toBe(
      "必須の観点です。回答してください。",
    );
    expect(byTestId(`evaluation-aspect-error-2-${CANDIDATE_ID}`)).not.toBeNull();
    // The optional multi aspect is NOT flagged.
    expect(byTestId(`evaluation-aspect-error-1-${CANDIDATE_ID}`)).toBeNull();
    expect(byTestId("evaluation-error")).toBeNull();

    const summary = byTestId(`evaluation-error-summary-${CANDIDATE_ID}`);
    expect(summary).not.toBeNull();
    expect(summary?.textContent).toContain("修正が必要な項目が3件あります");
    expect(Array.from(summary?.querySelectorAll("li") ?? []).map((li) => li.textContent)).toEqual([
      "Screening impression: 必須の観点です。回答してください。",
      "Feedback: 必須の観点です。回答してください。",
      "総合: 総合評価を選んでください。",
    ]);
    expect(document.activeElement).toBe(summary);
    // AC2: an item jumps to the field's first control.
    const links = Array.from(summary?.querySelectorAll("a") ?? []);
    await act(async () => {
      links[2]?.click();
    });
    expect(document.activeElement).toBe(byTestId(`evaluation-grade-s-${CANDIDATE_ID}`));
    await act(async () => {
      links[0]?.click();
    });
    expect(document.activeElement).toBe(byTestId(`evaluation-aspect-0-opt-0-${CANDIDATE_ID}`));

    // Fill the required fields (multi stays unanswered — it is optional).
    await act(async () => {
      byTestId(`evaluation-aspect-0-opt-0-${CANDIDATE_ID}`)?.click();
      byTestId(`evaluation-grade-a-${CANDIDATE_ID}`)?.click();
    });
    const textarea = byTestId(`evaluation-aspect-2-text-${CANDIDATE_ID}`) as HTMLTextAreaElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(textarea, "Practical answers");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await save();

    expect(actionBodies).toHaveLength(1);
    const body = actionBodies[0];
    expect(body?.["aspect:0"]).toBe("Want to meet");
    expect(body?.["aspect:1"] ?? "").toBe("");
    expect(body?.["aspect:2"]).toBe("Practical answers");
    expect(body?.grade).toBe("A");
    expect(body?._panel).toBe("1");
    // The inline errors and the summary cleared with the successful submit.
    expect(byTestId(`evaluation-grade-error-${CANDIDATE_ID}`)).toBeNull();
    expect(byTestId(`evaluation-aspect-error-0-${CANDIDATE_ID}`)).toBeNull();
    expect(byTestId(`evaluation-error-summary-${CANDIDATE_ID}`)).toBeNull();
  });

  it("maps server required_unanswered and missing fields to inline errors without a banner", async () => {
    await mount();
    // The client check passes (everything filled) but the SERVER refuses —
    // the forged-POST backbone answering with the field shape.
    nextActionResult = {
      error: "A required aspect is unanswered.",
      personId: CANDIDATE_ID,
      missing: { aspects: [0] },
    };
    await act(async () => {
      byTestId(`evaluation-aspect-0-opt-0-${CANDIDATE_ID}`)?.click();
      byTestId(`evaluation-grade-s-${CANDIDATE_ID}`)?.click();
    });
    const textarea = byTestId(`evaluation-aspect-2-text-${CANDIDATE_ID}`) as HTMLTextAreaElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(textarea, "Response text");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await save();

    expect(actionBodies).toHaveLength(1);
    expect(byTestId(`evaluation-aspect-error-0-${CANDIDATE_ID}`)).not.toBeNull();
    expect(byTestId(`evaluation-grade-error-${CANDIDATE_ID}`)).toBeNull();
    // Field-shaped refusals never join the page banner.
    expect(byTestId("evaluation-error")).toBeNull();
    const summary = byTestId(`evaluation-error-summary-${CANDIDATE_ID}`);
    expect(summary?.textContent).toContain("修正が必要な項目が1件あります");
    expect(Array.from(summary?.querySelectorAll("li") ?? []).map((li) => li.textContent)).toEqual([
      "Screening impression: 必須の観点です。回答してください。",
    ]);
    expect(document.activeElement).toBe(summary);
  });

  it("preserves focus when another card saves and reloads the same error summary (D-215)", async () => {
    await mount();
    // Card A fails the client check: its summary arrives and takes focus.
    await save();
    const summaryA = byTestId(`evaluation-error-summary-${CANDIDATE_ID}`);
    expect(document.activeElement).toBe(summaryA);

    // The person moves on to card B: focus leaves A's summary, B is filled.
    const gradeB = byTestId(`evaluation-grade-a-${CANDIDATE_B_ID}`) as HTMLInputElement;
    await act(async () => {
      byTestId(`evaluation-aspect-0-opt-0-${CANDIDATE_B_ID}`)?.click();
      gradeB.click();
      gradeB.focus();
    });
    await typeInto(
      byTestId(`evaluation-aspect-2-text-${CANDIDATE_B_ID}`) as HTMLTextAreaElement,
      "Feedback",
    );
    expect(document.activeElement).toBe(gradeB);
    // B's save POSTs and the router revalidates the loader (new `aspects`
    // identity for every card) — A's unchanged failure must not steal focus.
    await save(CANDIDATE_B_ID);
    expect(actionBodies).toHaveLength(1);
    expect(actionBodies[0]?.personId).toBe(CANDIDATE_B_ID);
    // The revalidation DID happen (the loader ran again, handing out a fresh
    // `aspects` array) — the premise the pin discriminates on.
    expect(loaderCalls).toBe(2);
    expect(byTestId(`evaluation-error-summary-${CANDIDATE_ID}`)).toBe(summaryA);
    expect(byTestId(`evaluation-error-summary-${CANDIDATE_B_ID}`)).toBeNull();
    // Focus stays where the person last put it.
    expect(document.activeElement).toBe(gradeB);
  });
});

describe("refocuses the page error field even for identical retries (D-378)", () => {
  it("refocuses the field on a second identical rejection of the same card", async () => {
    await mount();
    // The client check passes; the server refuses with a sentence no field owns.
    nextActionResult = { error: "Keep the comment to 300 characters or fewer." };
    await act(async () => {
      byTestId(`evaluation-aspect-0-opt-0-${CANDIDATE_ID}`)?.click();
      byTestId(`evaluation-grade-s-${CANDIDATE_ID}`)?.click();
    });
    await typeInto(
      byTestId(`evaluation-aspect-2-text-${CANDIDATE_ID}`) as HTMLTextAreaElement,
      "Feedback",
    );
    await save();
    const box = byTestId("evaluation-error");
    expect(box?.textContent).toBe("Keep the comment to 300 characters or fewer.");
    expect(document.activeElement).toBe(box);

    // Back at the card's save button, the person presses it again unchanged.
    const saveButton = byTestId(`evaluation-save-${CANDIDATE_ID}`) as HTMLButtonElement;
    await act(async () => {
      saveButton.focus();
    });
    await save();
    expect(actionBodies).toHaveLength(2);
    expect(byTestId("evaluation-error")).toBe(box);
    expect(document.activeElement).toBe(box);
  });
});
