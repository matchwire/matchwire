// @vitest-environment jsdom
import type { CandidateSuggestion } from "@matchwire/schema";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { setInputValue as setValue } from "../testing/ime-interaction-test-utils";
import type { SuggestionOutcome } from "./candidate-suggestions";
import { SuggestionPartsHarness } from "./candidate-suggestions.test-harness";
import { LIST_FRAME_PROPS, watchAnswerPressed } from "./ui/answer-leave-focus";
import { settleOverlayOpenFocus } from "./ui/overlay-open-focus.test-helper";

/**
 * The inline fact form's fetcher wiring: a refused append renders one generic
 * failure line in place, and a success still resolves the card through
 * onResolve with no refusal shown.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/** The self-introduction a company asked for in a chat — the one fact that targets `basics`. */
function basicsSuggestion(): CandidateSuggestion {
  return {
    ruleKey: "question_unanswered",
    target: { sectionId: "basics" },
    factName: null,
    sourceEvent: {
      occurredAt: new Date("2026-07-05T09:00:00Z"),
      jobId: null,
      threadId: "22222222-2222-4222-8222-222222222222",
      count: 1,
    },
    sourceRef: "basics",
  };
}

let container: HTMLElement;
let root: Root;
/** Every fact-seat action invocation parks here until the test resolves it. */
let pending: Array<{ form: Record<string, unknown>; resolve: (value: unknown) => void }>;

async function mount(element: React.ReactElement): Promise<void> {
  pending = [];
  const router = createMemoryRouter(
    [
      { path: "/decisions", loader: () => ({}), HydrateFallback: () => null, element },
      {
        path: "/decisions/fact/:ref",
        action: async ({ request }) => {
          const form = Object.fromEntries((await request.formData()).entries());
          return await new Promise((resolve) => pending.push({ form, resolve }));
        },
        element: <div />,
      },
      { path: "/profile", loader: () => ({}), element: <div /> },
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
  await flush();
}

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

/** Let the router process a resolved action/revalidation before asserting. */
async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function click(testId: string): void {
  const element = container.querySelector<HTMLElement>(`[data-testid='${testId}']`);
  if (element === null) throw new Error(`${testId} not rendered`);
  element.click();
}

async function submitFact(
  onResolve: (suggestion: CandidateSuggestion, outcome: SuggestionOutcome) => void,
): Promise<void> {
  await mount(
    <SuggestionPartsHarness
      suggestion={basicsSuggestion()}
      testId="card"
      hasWorkEntry={false}
      onResolve={onResolve}
    />,
  );
  await act(async () => click("card-yes-inline"));
  const input = container.querySelector<HTMLInputElement>("[data-testid='card-input']");
  if (input === null) throw new Error("input not rendered");
  await setValue(input, "Can negotiate in English");
  const form = container.querySelector<HTMLFormElement>("[data-testid='card-form']");
  if (form === null) throw new Error("form not rendered");
  await act(async () => form.requestSubmit());
  await flush();
}

describe("InlineFactForm fetcher outcomes", () => {
  it("shows one generic error banner for invalid_submission", async () => {
    await submitFact(() => {});
    expect(pending).toHaveLength(1);
    expect(pending[0]?.form._action).toBe("fact-append");
    await act(async () => pending[0]?.resolve({ refused: "invalid_submission" }));
    await flush();
    const refused = container.querySelector("[data-testid='card-refused']");
    expect(refused?.textContent).toBe("追記できませんでした。入力を確認してください。");
    expect(refused?.getAttribute("role")).toBe("alert");
  });

  it("calls onResolve(added) without rendering feedback on success", async () => {
    const onResolve = vi.fn();
    await submitFact(onResolve);
    await act(async () => pending[0]?.resolve({ ok: true }));
    await flush();
    expect(onResolve).toHaveBeenCalledWith(expect.anything(), {
      kind: "added",
      section: "basics",
    });
    expect(container.querySelector("[data-testid='card-refused']")).toBeNull();
  });
});

/**
 * The fact card's hands and the focus (D-245, D-246, D-376, D-393): each
 * answer leaves the focus somewhere a person can go on from. The host keeps
 * the settled face the way the pages' own hosts do, and stands the card in a
 * list's named section.
 */
describe("focus after fact card actions", () => {
  function Listed() {
    const [outcome, setOutcome] = useState<SuggestionOutcome | null>(null);
    return (
      <section aria-label="Fact to add to the profile" data-testid="frame" {...LIST_FRAME_PROPS}>
        <article data-testid="item">
          <SuggestionPartsHarness
            suggestion={basicsSuggestion()}
            testId="card"
            outcome={outcome}
            onResolve={(_suggestion, resolved) => setOutcome(resolved)}
          />
        </article>
      </section>
    );
  }

  const hand = (testId: string): HTMLElement => {
    const element = container.querySelector<HTMLElement>(`[data-testid='${testId}']`);
    if (element === null) throw new Error(`${testId} not rendered`);
    return element;
  };
  async function press(testId: string): Promise<void> {
    hand(testId).focus();
    await act(async () => hand(testId).click());
  }
  /** The beat a focus waits before it moves onto a face that just replaced another (D-245). */
  async function beat(): Promise<void> {
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      await settleOverlayOpenFocus();
    });
  }

  afterEach(async () => {
    // A watch still standing is ended by the next press, made from `body`.
    (document.activeElement as HTMLElement | null)?.blur();
    watchAnswerPressed();
    await beat();
  });

  it("keeps focus on the spinning No action while submitting and then focuses the response", async () => {
    await mount(<Listed />);
    await press("card-no");
    await flush();

    expect(pending[0]?.form._action).toBe("fact-none");
    const pressed = hand("card-no");
    expect(pressed.getAttribute("aria-busy")).toBe("true");
    expect(pressed.getAttribute("aria-disabled")).toBe("true");
    expect(pressed.hasAttribute("disabled")).toBe(false);
    expect(hand("card-later").hasAttribute("disabled")).toBe(true);
    expect(hand("card-later").hasAttribute("aria-busy")).toBe(false);
    expect(document.activeElement).toBe(pressed);

    await act(async () => pending[0]?.resolve({ ok: true }));
    await flush();

    expect(document.activeElement).toBe(hand("card-none"));
    expect(hand("card-none").tabIndex).toBe(-1);
  });

  it("focuses the inline input on opening and returns to the trigger on cancel", async () => {
    await mount(<Listed />);
    await press("card-yes-inline");
    await beat();
    expect(document.activeElement).toBe(hand("card-input"));

    await press("card-cancel");
    await beat();
    expect(document.activeElement).toBe(hand("card-yes-inline"));
  });

  it("keeps focus on the spinning Add action until the response focuses the badge", async () => {
    await mount(<Listed />);
    await press("card-yes-inline");
    await beat();
    await setValue(hand("card-input") as HTMLInputElement, "Can negotiate in English");
    await press("card-submit");
    await flush();

    const pressed = hand("card-submit");
    expect(pressed.getAttribute("aria-busy")).toBe("true");
    expect(pressed.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(pressed);

    await act(async () => pending[0]?.resolve({ ok: true }));
    await flush();

    expect(document.activeElement).toBe(hand("card-added"));
    expect(hand("card-added").tabIndex).toBe(-1);
    expect(container.querySelector("[data-testid='card-view']")).not.toBeNull();
  });

  it("focuses the badge after Enter submission even if focus moved within the form while waiting", async () => {
    await mount(<Listed />);
    await press("card-yes-inline");
    await beat();
    const input = hand("card-input") as HTMLInputElement;
    await setValue(input, "Can negotiate in English");
    input.focus();
    await act(async () => (hand("card-form") as HTMLFormElement).requestSubmit());
    await flush();
    // Moved inside the same form while the answer is out: still there.
    hand("card-alt").focus();
    await act(async () => pending[0]?.resolve({ ok: true }));
    await flush();

    expect(document.activeElement).toBe(hand("card-added"));
  });

  it("keeps the field and action on refusal with focus on the triggering control", async () => {
    await mount(<Listed />);
    await press("card-yes-inline");
    await beat();
    await setValue(hand("card-input") as HTMLInputElement, "Can negotiate in English");
    await press("card-submit");
    await flush();
    await act(async () => pending[0]?.resolve({ refused: "invalid_submission" }));
    await flush();

    expect(container.querySelector("[data-testid='card-refused']")).not.toBeNull();
    expect(hand("card-submit").hasAttribute("aria-busy")).toBe(false);
    expect(document.activeElement).toBe(hand("card-submit"));
  });

  it("starts tracking on Later and focuses the container when the card leaves the list", async () => {
    await mount(<Listed />);
    await press("card-later");
    await flush();

    expect(pending[0]?.form._action).toBe("fact-later");
    expect(hand("card-later").getAttribute("aria-busy")).toBe("true");
    expect(document.activeElement).toBe(hand("card-later"));

    // The re-read that follows the answer drops the card from the list.
    hand("item").remove();
    await beat();
    expect(document.activeElement).toBe(hand("frame"));
  });
});
