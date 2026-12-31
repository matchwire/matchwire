// @vitest-environment jsdom
import type { EmployerDecision, JobEvalAspect } from "@matchwire/schema";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { settle } from "../kept-read.test-helper";
import { toast } from "../ui/toast";
import { DocJudgmentCard } from "./doc-judgment-card";
import { settleReturnedFocus } from "../ui/overlay-open-focus.test-helper";

vi.mock("../ui/toast", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ui/toast")>();
  return { ...actual, toast: vi.fn() };
});

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const REF = "55555555-5555-4555-8555-555555555555";

const decision = {
  kind: "advance",
  ref: REF,
  waitingSince: new Date(Date.now() - 86_400_000),
  jobId: "22222222-2222-4222-8222-222222222222",
  addressees: [{ personId: "33333333-3333-4333-8333-333333333333", name: "Interviewer" }],
  subject: { candidateName: "Taro Candidate", personId: null, jobTitle: "Founding Engineer" },
  state: "applied",
  doneSlot: null,
} as unknown as EmployerDecision & { kind: "advance" };

const ASPECTS: JobEvalAspect[] = [
  {
    type: "choice",
    label: "Screening impression",
    required: true,
    options: ["Strong interest", "Pass"],
  },
  {
    type: "multi",
    label: "Questions for the interview",
    required: false,
    options: ["Design depth", "Conditions"],
  },
];

let container: HTMLElement;
let root: Root;
let received: FormData | null;
let decideAnswer: Record<string, unknown> = { ok: true };
let decided = false;

async function decideAction({ request }: { request: Request }) {
  received = await request.formData();
  return decideAnswer;
}

function mount(aspects: readonly JobEvalAspect[] = ASPECTS): void {
  received = null;
  decided = false;
  decideAnswer = { ok: true };
  const router = createMemoryRouter(
    [
      {
        path: "/",
        element: (
          <DocJudgmentCard
            decision={decision}
            aspects={aspects}
            disabled={false}
            advanceNote="Outcome note"
            onDecided={() => {
              decided = true;
            }}
          />
        ),
      },
      { path: "/org/decisions", action: decideAction },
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
}

afterEach(async () => {
  act(() => {
    root.unmount();
  });
  container.remove();
  await settleReturnedFocus();
  vi.mocked(toast).mockClear();
});

function byTestId(testId: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(`[data-testid='${testId}']`);
  if (found === null) throw new Error(`${testId} not mounted`);
  return found;
}

describe("client validation of required answers", () => {
  it("blocks screening approval with inline errors until required answers accompany the decision", async () => {
    mount();
    expect(
      document.querySelector("[data-testid='evaluation-aspect-error-0-doc-decide']"),
    ).toBeNull();
    act(() => {
      byTestId("decision-advance-pass").click();
    });
    await settle();
    expect(received).toBeNull();
    expect(byTestId("evaluation-aspect-error-0-doc-decide")).toBeTruthy();

    // Answer the required choice, tick a multi option, and write both notes.
    act(() => {
      byTestId("evaluation-aspect-0-opt-0-doc-decide").click();
      byTestId("evaluation-aspect-1-opt-1-doc-decide").click();
    });
    const deciding = byTestId("doc-judgment-deciding-note") as HTMLTextAreaElement;
    const handoff = byTestId("doc-judgment-handoff-note") as HTMLTextAreaElement;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(deciding, " Implementation and communication ");
      deciding.dispatchEvent(new Event("input", { bubbles: true }));
      setter?.call(handoff, "Explore design rationale");
      handoff.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => {
      byTestId("decision-advance-pass").click();
    });
    await settle();
    expect(received).not.toBeNull();
    const form = received as FormData;
    expect(form.get("kind")).toBe("advance");
    expect(form.get("candidacyId")).toBe(REF);
    expect(form.get("to")).toBe("screening_passed");
    expect(form.get("docStage")).toBe("1");
    expect(form.get("aspect:0")).toBe("Strong interest");
    expect(form.getAll("aspect:1")).toEqual(["Conditions"]);
    // Each answer travels beside the name of the aspect the card showed.
    expect(form.get("aspect-label:0")).toBe("Screening impression");
    expect(form.get("aspect-label:1")).toBe("Questions for the interview");
    expect(form.get("decidingNote")).toBe("Implementation and communication");
    expect(form.get("handoffNote")).toBe("Explore design rationale");
    expect(decided).toBe(true);
    // The inline error cleared on the successful collect.
    expect(
      document.querySelector("[data-testid='evaluation-aspect-error-0-doc-decide']"),
    ).toBeNull();
  });

  it("blocks decline even after reason confirmation until required answers accompany declineKind", async () => {
    mount();
    act(() => {
      byTestId("decision-advance-decline").click();
    });
    act(() => {
      byTestId("decision-decline-kind-requirements_unmet").click();
    });
    act(() => {
      byTestId("decision-advance-decline-confirm").click();
    });
    await settle();
    expect(received).toBeNull();
    expect(byTestId("evaluation-aspect-error-0-doc-decide")).toBeTruthy();

    act(() => {
      byTestId("evaluation-aspect-0-opt-1-doc-decide").click();
    });
    act(() => {
      byTestId("decision-advance-decline").click();
    });
    act(() => {
      byTestId("decision-decline-kind-requirements_unmet").click();
    });
    act(() => {
      byTestId("decision-advance-decline-confirm").click();
    });
    await settle();
    expect(received).not.toBeNull();
    const form = received as FormData;
    expect(form.get("to")).toBe("declined");
    expect(form.get("declineKind")).toBe("requirements_unmet");
    expect(form.get("docStage")).toBe("1");
    expect(form.get("aspect:0")).toBe("Pass");
  });
});

describe("reflecting server refusals", () => {
  it("maps required_unanswered missingIndices to inline errors without a toast", async () => {
    // An optional-only lane passes the client mirror; the server (whose
    // definitions may be newer) still refuses — its indices land inline.
    mount([
      {
        type: "choice",
        label: "Screening impression",
        required: false,
        options: ["Meet", "Decline"],
      },
    ]);
    decideAnswer = { refused: "required_unanswered", missingIndices: [0] };
    act(() => {
      byTestId("decision-advance-pass").click();
    });
    await settle();
    expect(received).not.toBeNull();
    expect(byTestId("evaluation-aspect-error-0-doc-decide")).toBeTruthy();
    expect(vi.mocked(toast)).not.toHaveBeenCalled();
  });
});

describe("refusal after criteria change", () => {
  it("includes a hidden name per criterion and keeps input while requesting reload in one aspects_changed toast", async () => {
    mount();
    const names = [
      ...document.querySelectorAll<HTMLInputElement>("input[type='hidden'][name^='aspect-label:']"),
    ];
    expect(names.map((input) => [input.name, input.value])).toEqual([
      ["aspect-label:0", "Screening impression"],
      ["aspect-label:1", "Questions for the interview"],
    ]);
    decideAnswer = { refused: "aspects_changed" };
    act(() => {
      byTestId("evaluation-aspect-0-opt-0-doc-decide").click();
    });
    act(() => {
      byTestId("decision-advance-pass").click();
    });
    await settle();
    expect(vi.mocked(toast)).toHaveBeenCalledWith({
      title: "観点は別の場所で変更されました。ページを再読み込みしてやり直してください。",
      variant: "error",
    });
    expect(decided).toBe(false);
    const picked = byTestId("evaluation-aspect-0-opt-0-doc-decide") as HTMLInputElement;
    expect(picked.checked).toBe(true);
  });
});

describe("jobs without criteria", () => {
  it("keeps both memo fields without criteria and adds only docStage to the decision POST", async () => {
    mount([]);
    expect(document.querySelector("[data-testid='doc-judgment-aspects']")).toBeNull();
    expect(byTestId("doc-judgment-deciding-note")).toBeTruthy();
    expect(byTestId("doc-judgment-privacy-note")).toBeTruthy();
    act(() => {
      byTestId("decision-advance-pass").click();
    });
    await settle();
    expect(received).not.toBeNull();
    const form = received as FormData;
    expect(form.get("docStage")).toBe("1");
    expect(form.get("decidingNote")).toBeNull();
    // Advancing is a transition the staff member's History tab reads.
    expect(vi.mocked(toast).mock.calls.at(-1)?.[0]).toMatchObject({
      description: "決めたことは履歴に残ります。",
    });
  });
});
