// @vitest-environment jsdom
import { JOB_POSTING_VERSION, jobPostingSchema } from "@matchwire/schema";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider } from "react-router";
import { timedPass, whileTimedPassRuns } from "../lib/timed-pass.test-helper";
import { afterEach, describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { guardRead } from "../lib/transport-failure";
import { shouldRevalidateTypedSuggestions } from "../lib/typed-suggestion-revalidate";
import { setInputValue as setValue } from "../testing/ime-interaction-test-utils";
import { JobPostingEditor } from "./job-posting-editor";
import { thrownRouteError } from "./shell/route-error-test-fixture";
import { unpressable } from "../testing/unpressable";

/**
 * The brief editor's two reads, failing the way a dropped line does, through
 * the real (memory) router: the stubbed routes answer through the same
 * `guardRead` the real routes' `clientLoader`s do. The page and the draft
 * stay; the count card says the one sentence where the number goes, with the
 * one hand that reads again, and shows neither a number nor the line about
 * what was counted; the row of occupation candidates is simply absent. A
 * verdict (401) still reaches the page's boundary.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const READ_FAILED = "読み込めませんでした。通信を確認して、もう一度お試しください。";

/** What a route's server does for the next read: answer, drop like a cut line, or throw a verdict. */
type Server<T> = (asked: string) => T | "cut" | { thrown: unknown };

let container: HTMLElement;
let router: ReturnType<typeof createMemoryRouter>;
let root: Root;
let countServer: Server<number>;
let suggestionServer: Server<Array<{ id: string; name: string; exact: boolean }>>;
/** The query of every count read, in order. */
let countReads: string[] = [];
/** The title of every suggestion read, in order. */
let suggestionReads: string[] = [];
/** Count reads held until released, so the in-flight face can be seen. */
let held: Array<() => void> | null = null;
/** Suggestion reads held until released. */
let heldSuggestions: Array<() => void> | null = null;
/** Every write the page's own action received. */
let pageWrites = 0;

function settle<T>(answer: T | "cut" | { thrown: unknown }): T {
  if (answer === "cut") throw new TypeError("Failed to fetch");
  if (typeof answer === "object" && answer !== null && "thrown" in answer) throw answer.thrown;
  return answer;
}

async function mount(): Promise<void> {
  countReads = [];
  suggestionReads = [];
  held = null;
  heldSuggestions = null;
  pageWrites = 0;
  const posting = jobPostingSchema.parse({
    schemaVersion: JOB_POSTING_VERSION,
    title: "Accounting staff",
    description: "Monthly close",
    hiringOrganization: { name: "Harukawa" },
  });
  router = createMemoryRouter(
    [
      {
        path: "/jobs/x",
        Component: () => (
          <JobPostingEditor
            initialPosting={posting}
            version={1}
            result={undefined}
            jobId="00000000-0000-0000-0000-000000000001"
            published={false}
            viewerPersonId="00000000-0000-4000-8000-000000000001"
            initialPeople={{
              owners: [
                { personId: "00000000-0000-0000-0000-0000000000aa", name: "Hajime Hoshino" },
              ],
              interviewers: [],
            }}
            tellFilled={0}
            organizationName="Harukawa"
            companyIntro={null}
            memberOptions={[]}
          />
        ),
        ErrorBoundary: () => <p data-testid="boundary">Page failed to load</p>,
        action: () => {
          pageWrites += 1;
          return { ok: true };
        },
      },
      {
        path: "/candidates/count",
        loader: ({ request }) =>
          guardRead(async () => {
            countReads.push(new URL(request.url).search);
            if (held !== null) await new Promise<void>((release) => held?.push(release));
            return { count: settle(countServer("")) };
          }),
      },
      {
        path: "/api/occupation-suggestions",
        // The rule the real route exports (`read-transport-coverage.test.ts` holds the route to it).
        shouldRevalidate: shouldRevalidateTypedSuggestions,
        loader: ({ request }) =>
          guardRead(async () => {
            const title = new URL(request.url).searchParams.get("title") ?? "";
            suggestionReads.push(title);
            const waiting = heldSuggestions;
            if (waiting !== null) await new Promise<void>((release) => waiting.push(release));
            return { title, hits: settle(suggestionServer(title)) };
          }),
      },
      { path: "/api/skills", loader: () => ({ hits: [] }) },
      { path: "/api/certifications", loader: () => ({ hits: [] }) },
    ],
    { initialEntries: ["/jobs/x"] },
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
});

const byTestId = (testId: string): HTMLElement | null =>
  document.querySelector<HTMLElement>(`[data-testid='${testId}']`);

function must<T extends HTMLElement = HTMLElement>(testId: string): T {
  const element = byTestId(testId);
  if (element === null) throw new Error(`${testId} missing`);
  return element as T;
}

async function until(seen: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!seen()) {
    if (Date.now() > deadline) throw new Error(`${what} never happened`);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
}

/** Longer than the title's 300ms debounce — for asserting something stays absent. */
async function beat(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 400));
  });
}

const card = () => must("fit-count-card");
const status = () => must("fit-count-read-failed");
const retry = () => must<HTMLButtonElement>("fit-count-read-failed-retry");
const title = () => must<HTMLInputElement>("posting-title");
const salaryMin = () => must<HTMLInputElement>("posting-salary-min");

/** The card with no number in any form: not the count, not the loading dash, not a number made of the failure. */
function expectNoNumber(): void {
  expect(byTestId("fit-count")).toBeNull();
  expect(byTestId("fit-note")).toBeNull();
  expect(card().textContent).not.toContain("人(いま)");
  expect(card().textContent).not.toContain("NaN");
  expect(card().textContent).not.toContain("—");
  expect(card().textContent).not.toContain("数えています");
}

describe("network failures when loading matching candidate counts in the job editor (D-295)", () => {
  it("preserves the page and draft on initial failure and shows retry instead of count and criteria", async () => {
    countServer = () => "cut";
    suggestionServer = () => [];
    await mount();
    await until(() => status().textContent !== "", "the sentence");

    expect(byTestId("boundary")).toBeNull();
    expect(title().value).toBe("Accounting staff");
    expect(status().getAttribute("role")).toBe("status");
    expect(status().textContent).toBe(READ_FAILED);
    expect(retry().textContent).toBe("もう一度読み込む");
    expect(unpressable(retry())).toBe(false);
    expect(card().textContent).toContain("この条件に合う候補者");
    expectNoNumber();
    // Muted text and a small outline button: no meaning colour is worn.
    expect(card().innerHTML).not.toMatch(/error|warning|amber/);
    expect(countReads).toHaveLength(1);
    // The rest of the editor still works: the save hand is there, and nothing was sent.
    expect(unpressable(must<HTMLButtonElement>("posting-save"))).toBe(false);
  });

  it("retries the same criteria once with a disabled busy button and focuses the restored count on success", async () => {
    countServer = () => "cut";
    suggestionServer = () => [];
    await mount();
    await until(() => status().textContent !== "", "the sentence");
    await setValue(title(), "Accounting staff (closing)");

    countServer = () => 334;
    held = [];
    await act(async () => {
      retry().focus();
      retry().click();
    });
    await until(() => held?.length === 1, "the second read");
    expect(countReads).toHaveLength(2);
    expect(countReads[1]).toBe(countReads[0]);
    expect(retry().getAttribute("aria-busy")).toBe("true");
    expect(unpressable(retry())).toBe(true);
    // Still on the card for the eye while the pressed read is on its way.
    expect(card().textContent).toContain(READ_FAILED);
    expectNoNumber();

    await act(async () => {
      for (const release of held ?? []) release();
    });
    await until(() => byTestId("fit-count") !== null, "the number");
    expect(must("fit-count").textContent).toBe("334人(いま)");
    expect(must("fit-note").textContent).toBe("条件が未入力のため、全候補者を数えています。");
    expect(status().textContent).toBe("");
    expect(card().textContent).not.toContain(READ_FAILED);
    expect(byTestId("fit-count-read-failed-retry")).toBeNull();
    expect(document.activeElement).toBe(must("fit-count"));
    expect(title().value).toBe("Accounting staff (closing)");
    expect(byTestId("boundary")).toBeNull();
  });

  it("preserves focus moved elsewhere during retry", async () => {
    countServer = () => "cut";
    suggestionServer = () => [];
    await mount();
    await until(() => status().textContent !== "", "the sentence");

    countServer = () => 12;
    held = [];
    await act(async () => {
      retry().focus();
      retry().click();
    });
    await until(() => held?.length === 1, "the second read");
    await act(async () => {
      title().focus();
    });
    await act(async () => {
      for (const release of held ?? []) release();
    });
    await until(() => byTestId("fit-count") !== null, "the number");
    expect(document.activeElement).toBe(title());
  });

  it("repeats the live announcement on another failure and restores focus to enabled retry", async () => {
    countServer = () => "cut";
    suggestionServer = () => [];
    await mount();
    await until(() => status().textContent !== "", "the sentence");

    const region = status();
    const said: string[] = [];
    const observer = new MutationObserver(() => said.push(region.textContent ?? ""));
    observer.observe(region, { childList: true, characterData: true, subtree: true });

    held = [];
    await act(async () => {
      retry().focus();
      retry().click();
    });
    await until(() => held?.length === 1, "the second read");
    // Out of the announcement while the pressed read is on its way, so its failure is said anew.
    expect(region.textContent).toBe("");
    await act(async () => {
      for (const release of held ?? []) release();
    });
    await until(() => countReads.length === 2 && !unpressable(retry()), "the second failure");
    observer.disconnect();

    expect(status()).toBe(region);
    expect(region.textContent).toBe(READ_FAILED);
    expect(said).toEqual(["", READ_FAILED]);
    expect(retry().getAttribute("aria-busy")).toBeNull();
    expect(document.activeElement).toBe(retry());
    // Exactly one sentence on the card again.
    expect(card().textContent?.split(READ_FAILED)).toHaveLength(2);
    expectNoNumber();
    expect(byTestId("boundary")).toBeNull();
  });

  it("avoids repeating the live message or moving focus on another failure after changing criteria", async () => {
    countServer = () => "cut";
    suggestionServer = () => [];
    await mount();
    await until(() => status().textContent !== "", "the sentence");

    const region = status();
    let mutations = 0;
    const observer = new MutationObserver((records) => {
      mutations += records.length;
    });
    observer.observe(region, { childList: true, characterData: true, subtree: true });

    await act(async () => {
      salaryMin().focus();
    });
    await setValue(salaryMin(), "800");
    await until(() => countReads.length === 2, "the read for the new criteria");
    expect(countReads[1]).not.toBe(countReads[0]);
    await beat();
    observer.disconnect();

    expect(status()).toBe(region);
    expect(region.textContent).toBe(READ_FAILED);
    expect(mutations).toBe(0);
    expect(unpressable(retry())).toBe(false);
    expect(retry().getAttribute("aria-busy")).toBeNull();
    expect(document.activeElement).toBe(salaryMin());
    expectNoNumber();
  });

  it("shows the current count and criteria on recovery without moving focus from the edited field", async () => {
    countServer = () => "cut";
    suggestionServer = () => [];
    await mount();
    await until(() => status().textContent !== "", "the sentence");

    countServer = () => 41;
    await act(async () => {
      salaryMin().focus();
    });
    await setValue(salaryMin(), "800");
    await until(() => byTestId("fit-count") !== null, "the number");
    expect(must("fit-count").textContent).toBe("41人(いま)");
    expect(must("fit-note").textContent).toBe("年収で数えています。");
    expect(status().textContent).toBe("");
    expect(byTestId("fit-count-read-failed-retry")).toBeNull();
    expect(document.activeElement).toBe(salaryMin());
  });

  it("replaces a stale count with an explanation on failure", async () => {
    countServer = () => 334;
    suggestionServer = () => [];
    await mount();
    await until(() => byTestId("fit-count")?.textContent === "334人(いま)", "the first number");
    expect(status().textContent).toBe("");

    countServer = () => "cut";
    await setValue(salaryMin(), "800");
    await until(() => status().textContent !== "", "the sentence");
    expect(status().textContent).toBe(READ_FAILED);
    expectNoNumber();
    expect(card().textContent).not.toContain("334");
    expect(salaryMin().value).toBe("800");
    expect(byTestId("boundary")).toBeNull();
  });

  it("silently preserves count and criteria on failed polls until the next successful update", async () => {
    countServer = () => 334;
    suggestionServer = () => [];
    await mount();
    await until(() => byTestId("fit-count")?.textContent === "334人(いま)", "the first number");
    const line = must("fit-count");
    const note = must("fit-note").textContent;
    const region = status();
    let mutations = 0;
    const observer = new MutationObserver((records) => {
      mutations += records.length;
    });
    observer.observe(region, { childList: true, characterData: true, subtree: true });

    countServer = () => "cut";
    await timedPass(router);
    await timedPass(router);
    observer.disconnect();
    expect(countReads).toHaveLength(3);
    expect(must("fit-count")).toBe(line);
    expect(line.textContent).toBe("334人(いま)");
    expect(must("fit-note").textContent).toBe(note);
    expect(status().textContent).toBe("");
    expect(mutations).toBe(0);
    expect(byTestId("fit-count-read-failed-retry")).toBeNull();
    expect(card().textContent).not.toContain(READ_FAILED);
    expect(title().value).toBe("Accounting staff");

    countServer = () => 335;
    await timedPass(router);
    expect(must("fit-count").textContent).toBe("335人(いま)");
    expect(status().textContent).toBe("");
    expect(byTestId("boundary")).toBeNull();
  });

  it("replaces the previous count on failed criteria changes after polling and stays silent on subsequent failed polls", async () => {
    countServer = () => 334;
    suggestionServer = () => [];
    await mount();
    await until(() => byTestId("fit-count")?.textContent === "334人(いま)", "the first number");
    countServer = () => "cut";
    await timedPass(router);
    expect(must("fit-count").textContent).toBe("334人(いま)");

    await setValue(salaryMin(), "800");
    await until(() => status().textContent !== "", "the sentence");
    expect(status().textContent).toBe(READ_FAILED);
    expectNoNumber();
    expect(card().textContent).not.toContain("334");

    const region = status();
    let mutations = 0;
    const observer = new MutationObserver((records) => {
      mutations += records.length;
    });
    observer.observe(region, { childList: true, characterData: true, subtree: true });
    await timedPass(router);
    await timedPass(router);
    observer.disconnect();
    expect(region.textContent).toBe(READ_FAILED);
    expect(mutations).toBe(0);
    expectNoNumber();
    expect(unpressable(retry())).toBe(false);

    // The line is back: the beat that arrives brings the number for the criteria as they are now.
    countServer = () => 41;
    await timedPass(router);
    expect(must("fit-count").textContent).toBe("41人(いま)");
    expect(status().textContent).toBe("");
  });

  it("retains the previous card without premature errors while loading changed criteria after a silent polling failure", async () => {
    countServer = () => 334;
    suggestionServer = () => [];
    await mount();
    await until(() => byTestId("fit-count")?.textContent === "334人(いま)", "the first number");
    countServer = () => "cut";
    await timedPass(router);
    expect(must("fit-count").textContent).toBe("334人(いま)");

    const said: string[] = [];
    const observer = new MutationObserver(() => said.push(status().textContent ?? ""));
    observer.observe(status(), { childList: true, characterData: true, subtree: true });
    countServer = () => 41;
    held = [];
    await setValue(salaryMin(), "800");
    await until(() => held?.length === 1, "the read for the new criteria");
    // On its way: no sentence, no hand — the failure the clock's pass left is not this read's.
    expect(status().textContent).toBe("");
    expect(byTestId("fit-count-read-failed-retry")).toBeNull();
    expect(card().textContent).not.toContain(READ_FAILED);
    const waiting = held ?? [];
    held = null;
    await act(async () => {
      for (const release of waiting) release();
    });
    await until(() => byTestId("fit-count")?.textContent === "41人(いま)", "the new number");
    observer.disconnect();
    expect(said).toEqual([]);
    expect(must("fit-note").textContent).toBe("年収で数えています。");
  });

  it("replaces outdated counts on criteria failure even during a poll and simultaneous edits", async () => {
    countServer = () => 334;
    suggestionServer = () => [];
    await mount();
    await until(() => byTestId("fit-count")?.textContent === "334人(いま)", "the first number");
    countServer = () => "cut";
    await whileTimedPassRuns(router, async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      await act(async () => {
        setter?.call(salaryMin(), "800");
        salaryMin().dispatchEvent(new Event("input", { bubbles: true }));
        setter?.call(title(), "Accounting staff 2");
        title().dispatchEvent(new Event("input", { bubbles: true }));
      });
      await until(() => status().textContent !== "", "the sentence");
    });
    expect(status().textContent).toBe(READ_FAILED);
    expectNoNumber();
    expect(card().textContent).not.toContain("334");
  });

  it("repeats the announcement and retains retry focus on manual failure during a poll", async () => {
    countServer = () => "cut";
    suggestionServer = () => [];
    await mount();
    await until(() => status().textContent !== "", "the sentence");
    await timedPass(router);
    held = [];
    await whileTimedPassRuns(router, async () => {
      await act(async () => {
        retry().focus();
        retry().click();
      });
      await until(() => held?.length === 1, "the pressed read");
      // Out of the announcement while the pressed read is on its way.
      expect(status().textContent).toBe("");
      expect(unpressable(retry())).toBe(true);
      const waiting = held ?? [];
      held = null;
      await act(async () => {
        for (const release of waiting) release();
      });
      await until(() => status().textContent !== "", "the sentence again");
    });
    expect(status().textContent).toBe(READ_FAILED);
    expect(unpressable(retry())).toBe(false);
    expect(document.activeElement).toBe(retry());
  });

  it("forwards a 401 count response to the error boundary", async () => {
    const unauthorized = await thrownRouteError({ error: "unauthorized" }, { status: 401 });
    countServer = () => ({ thrown: unauthorized });
    suggestionServer = () => [];
    await mount();
    await until(() => byTestId("boundary") !== null, "the boundary");
    expect(byTestId("fit-count-card")).toBeNull();
  });
});

describe("network failures for occupation suggestions based on job titles (D-295)", () => {
  const SRE = { id: "5a0b7d3e-1c2f-4a6b-8d9e-0f1a2b3c4d5e", name: "Site Reliability Engineer" };

  it("omits suggestions without editing the draft and retries for the next title", async () => {
    countServer = () => 7;
    suggestionServer = () => "cut";
    await mount();
    await until(() => suggestionReads.length === 1, "the read for the mounted title");
    await beat();

    expect(byTestId("boundary")).toBeNull();
    expect(byTestId("posting-occupations-suggestions")).toBeNull();
    expect(byTestId("posting-occupations-chip-0")).toBeNull();
    expect(container.textContent).not.toContain(READ_FAILED);
    expect(container.textContent).not.toContain("タイトルからの候補");
    expect(title().value).toBe("Accounting staff");
    // The count is its own read and is not spoken for by this one.
    expect(must("fit-count").textContent).toBe("7人(いま)");
    expect(suggestionReads).toEqual(["Accounting staff"]);

    // Typed while the line is still down: the title stays as typed, and still no row and no word.
    await setValue(title(), "SR");
    await until(() => suggestionReads.length === 2, "the read for the retyped title");
    await beat();
    expect(title().value).toBe("SR");
    expect(byTestId("posting-occupations-suggestions")).toBeNull();
    expect(container.textContent).not.toContain(READ_FAILED);
    expect(byTestId("boundary")).toBeNull();

    // The line is back: the next title reads, and its row arrives.
    suggestionServer = () => [{ ...SRE, exact: true }];
    await setValue(title(), "SRE");
    await until(() => byTestId("posting-occupations-suggestions") !== null, "the row");
    expect(suggestionReads).toEqual(["Accounting staff", "SR", "SRE"]);
    expect(byTestId("posting-occupations-suggestion-0")?.textContent).toBe(`＋${SRE.name}`);
  });

  it("drops old suggestions if loading the next title fails", async () => {
    countServer = () => 7;
    suggestionServer = () => [{ ...SRE, exact: true }];
    await mount();
    await until(() => byTestId("posting-occupations-suggestions") !== null, "the first row");

    suggestionServer = () => "cut";
    await setValue(title(), "Accounting");
    await until(() => suggestionReads.length === 2, "the second read");
    await beat();
    expect(byTestId("posting-occupations-suggestions")).toBeNull();
    expect(title().value).toBe("Accounting");
    expect(byTestId("boundary")).toBeNull();
  });

  it("forwards a 401 suggestion response to the error boundary", async () => {
    const unauthorized = await thrownRouteError({ error: "unauthorized" }, { status: 401 });
    countServer = () => 7;
    suggestionServer = () => ({ thrown: unauthorized });
    await mount();
    await until(() => byTestId("boundary") !== null, "the boundary");
    expect(byTestId("fit-count-card")).toBeNull();
  });
});

describe("loading occupation suggestions only when the title changes", () => {
  /** One candidate named after the title it was read for, so a row says whose answer it is. */
  const hitsFor = (asked: string) => [
    { id: "5a0b7d3e-1c2f-4a6b-8d9e-0f1a2b3c4d5e", name: `${asked} role`, exact: true },
  ];
  const row = () => byTestId("posting-occupations-suggestion-0");

  /** A write on the same page, the way a rail sends one: the router re-reads the page behind it. */
  async function writeOnPage(): Promise<void> {
    await act(async () => {
      await router.fetch("write", "0", "/jobs/x", {
        formMethod: "post",
        formData: new FormData(),
      });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  it("keeps suggestions across writes and successful or failed polls and reads once per new title", async () => {
    countServer = () => 7;
    suggestionServer = hitsFor;
    await mount();
    await until(() => row() !== null, "the row");
    const shown = must("posting-occupations-suggestion-0");
    expect(shown.textContent).toBe("＋Accounting staff role");

    await writeOnPage();
    expect(pageWrites).toBe(1);
    await timedPass(router);
    suggestionServer = () => "cut";
    await timedPass(router);
    await beat();
    expect(suggestionReads).toEqual(["Accounting staff"]);
    expect(row()).toBe(shown);
    // The count is the page's read on every pass: the page did re-read.
    expect(countReads.length).toBeGreaterThan(1);

    suggestionServer = hitsFor;
    await setValue(title(), "SRE");
    await until(() => row()?.textContent === "＋SRE role", "the retyped title's row");
    expect(suggestionReads).toEqual(["Accounting staff", "SRE"]);
  });

  it("skips a reverted edit with the same trimmed title and keeps the suggestions", async () => {
    countServer = () => 7;
    suggestionServer = hitsFor;
    await mount();
    await until(() => row() !== null, "the row");

    await setValue(title(), "Accounting staff 2");
    await setValue(title(), "Accounting staff");
    await beat();
    expect(suggestionReads).toEqual(["Accounting staff"]);
    expect(row()?.textContent).toBe("＋Accounting staff role");
  });

  it("reloads a restored title during an outstanding request and ignores stale results", async () => {
    countServer = () => 7;
    suggestionServer = hitsFor;
    await mount();
    await until(() => row() !== null, "the row");

    heldSuggestions = [];
    await setValue(title(), "SRE");
    await until(() => suggestionReads.length === 2, "the read for the other title");
    await setValue(title(), "Accounting staff");
    await beat();
    expect(suggestionReads).toEqual(["Accounting staff", "SRE", "Accounting staff"]);

    const waiting = heldSuggestions ?? [];
    heldSuggestions = null;
    await act(async () => {
      for (const release of waiting) release();
    });
    await beat();
    expect(title().value).toBe("Accounting staff");
    expect(row()?.textContent).toBe("＋Accounting staff role");
    expect(suggestionReads).toEqual(["Accounting staff", "SRE", "Accounting staff"]);
  });

  it("reloads a restored title after another title resolves without showing the other suggestions", async () => {
    countServer = () => 7;
    suggestionServer = hitsFor;
    await mount();
    await until(() => row() !== null, "the row");

    await setValue(title(), "SRE");
    await until(() => row()?.textContent === "＋SRE role", "the other title's row");
    const seen: string[] = [];
    const look = () => {
      const text = row()?.textContent;
      if (text !== undefined && text !== null) seen.push(`${title().value}: ${text}`);
    };
    const observer = new MutationObserver(look);
    observer.observe(container, { childList: true, characterData: true, subtree: true });
    await setValue(title(), "Accounting staff");
    // The title is back and the held answer is the other title's: no row until the read lands.
    look();
    await until(() => row()?.textContent === "＋Accounting staff role", "the first title's row");
    observer.disconnect();
    expect(suggestionReads).toEqual(["Accounting staff", "SRE", "Accounting staff"]);
    expect(seen.filter((line) => line !== "Accounting staff: ＋Accounting staff role")).toEqual([]);
  });
});
