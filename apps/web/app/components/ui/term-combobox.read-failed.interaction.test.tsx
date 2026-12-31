// @vitest-environment jsdom
import { normalizeOccupationQuery } from "@matchwire/schema";
import { act, useContext, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub, UNSAFE_DataRouterContext, useFetcher } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { timedPass, whileTimedPassRuns } from "../../lib/timed-pass.test-helper";
import { guardRead } from "../../lib/transport-failure";
import { shouldRevalidateTypedSuggestions } from "../../lib/typed-suggestion-revalidate";
import { thrownRouteError } from "../shell/route-error-test-fixture";
import { TermCombobox, type TermComboboxHit } from "./term-combobox";

/**
 * A search that never reached the route's answer, through the real router:
 * the stubbed search route carries the same `clientLoader` the six
 * suggestion routes do (`guardRead(serverLoader)`) and the same
 * `shouldRevalidate`, and its `serverLoader` fails the way a dropped line
 * does. The field keeps what was typed and says the one line in the list;
 * nothing reaches the host route's boundary.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const READ_FAILED = "読み込めませんでした。通信を確認して、もう一度お試しください。";
const HIT: TermComboboxHit = { id: "hit-1", label: "Matchwire Inc.", matchTexts: ["matchwire"] };

/** What the search route's server does for a query: answer hits, fail like a dropped line, or throw a verdict. */
type Server = (query: string) => unknown;

let container: HTMLElement;
let root: Root;
let picked: string[];
/** Every query the search route's server was asked, in order — a read the router cancelled included. */
let reads: string[];
/** How many writes the page's own action has answered. */
let writes: number;
/** Reads wait from `hold()` until `release()`, so the gap before an answer can be drawn in. */
let held: Array<() => void> | null = null;
const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** One input event, with no draw waited for: the caller owns the `act` around it. */
function fire(element: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  element.focus();
  setter?.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}
async function release(): Promise<void> {
  const waiting = held ?? [];
  held = null;
  await act(async () => {
    for (const free of waiting) free();
    await tick(0);
  });
}
/** The stub's router, for a clock's pass over the page. */
let router: Parameters<typeof timedPass>[0];

function RouterTap() {
  const context = useContext(UNSAFE_DataRouterContext);
  if (context !== null) router = context.router;
  return null;
}

interface MountOptions {
  server: Server;
  createLabel?: (text: string) => string;
  createAfterSettle?: boolean;
  emptyNote?: string;
  /** Single mode only: where the walk rests before any ↑↓. */
  restOn?: "firstHit" | "input";
}

async function mount({ server, createLabel, createAfterSettle, emptyNote, restOn }: MountOptions) {
  picked = [];
  reads = [];
  writes = 0;
  held = null;
  function Host() {
    const [value, setValue] = useState("");
    const [other, setOther] = useState("");
    const writer = useFetcher();
    return (
      <form>
        <RouterTap />
        <button
          type="button"
          data-testid="write"
          data-state={writer.state}
          onClick={() => writer.submit({}, { method: "post", action: "/api/write" })}
        >
          Save
        </button>
        <input data-testid="other" value={other} onChange={(e) => setOther(e.target.value)} />
        {createLabel === undefined ? (
          <TermCombobox
            mode="single"
            value={value}
            onValueChange={setValue}
            searchPath="/api/terms"
            parseHits={(data) => (data as { hits: TermComboboxHit[] }).hits}
            normalizeTerm={normalizeOccupationQuery}
            onPick={(hit) => setValue(hit.label)}
            emptyNote={emptyNote}
            restOn={restOn}
            ariaLabel="Organization name"
            data-testid="term"
          />
        ) : (
          <TermCombobox
            mode="multi"
            searchPath="/api/terms"
            parseHits={(data) => (data as { hits: TermComboboxHit[] }).hits}
            normalizeTerm={normalizeOccupationQuery}
            onPick={(hit) => picked.push(hit.label)}
            createLabel={createLabel}
            createAfterSettle={createAfterSettle}
            onCreate={(text) => picked.push(text)}
            emptyNote={emptyNote}
            ariaLabel="Add a skill"
            data-testid="term"
          />
        )}
      </form>
    );
  }
  const Stub = createRoutesStub([
    {
      path: "/page",
      Component: Host,
      ErrorBoundary: () => <p data-testid="boundary">Could not load the page</p>,
    },
    {
      path: "/api/write",
      action: () => {
        writes += 1;
        return { ok: true };
      },
    },
    {
      path: "/api/terms",
      shouldRevalidate: shouldRevalidateTypedSuggestions,
      loader: ({ request }) =>
        guardRead(async () => {
          reads.push(new URL(request.url).searchParams.get("q") ?? "");
          const waiting = held;
          if (waiting !== null) await new Promise<void>((release) => waiting.push(release));
          const answer = server(new URL(request.url).searchParams.get("q") ?? "");
          if (answer === "cut") throw new TypeError("Failed to fetch");
          if (!Array.isArray(answer)) throw answer;
          return { hits: answer as TermComboboxHit[] };
        }),
    },
  ]);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/page"]} />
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

function input(testId = "term-input"): HTMLInputElement {
  const element = byTestId(testId);
  if (element === null) throw new Error(`${testId} missing`);
  return element as HTMLInputElement;
}

/** React's controlled inputs need the native setter + input event. */
async function type(element: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    element.focus();
    setter?.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** Real-timer wait (the 300ms debounce plus the stubbed read) until `seen` holds. */
async function until(seen: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!seen()) {
    if (Date.now() > deadline) throw new Error(`${what} never happened`);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
  }
}

const noteShown = () => byTestId("term-read-failed-note") !== null;
const status = () => byTestId("term-read-failed-status");

describe("failed suggestion requests", () => {
  it("shows and announces the same error without disturbing text, focus or other fields (AC5)", async () => {
    await mount({ server: () => "cut" });
    await type(input("other"), "Text typed in another field");
    await type(input(), "matchwire");

    // Still in the debounce: nothing is known yet, nothing is said.
    expect(noteShown()).toBe(false);
    expect(status()?.textContent).toBe("");

    await until(noteShown, "the failed-read line");

    expect(byTestId("boundary")).toBeNull();
    expect(input().value).toBe("matchwire");
    expect(document.activeElement).toBe(input());
    expect(input("other").value).toBe("Text typed in another field");

    const note = byTestId("term-read-failed-note");
    expect(note?.textContent).toBe(READ_FAILED);
    // The same seat and look as the settled-empty line, hidden from the listbox's readers.
    expect(note?.parentElement).toBe(byTestId("term-listbox"));
    expect(note?.getAttribute("aria-hidden")).toBe("true");
    expect(note?.className).toBe("m-0 px-3 py-1.5 text-fg-muted text-meta");
    expect(input().getAttribute("aria-expanded")).toBe("true");
    expect(byTestId("term-listbox")?.querySelectorAll("[role='option']")).toHaveLength(0);

    // The resident status carries the sentence to a screen reader, outside the listbox.
    expect(status()?.getAttribute("role")).toBe("status");
    expect(status()?.className).toBe("sr-only");
    expect(status()?.textContent).toBe(READ_FAILED);
    expect(byTestId("term-listbox")?.contains(status())).toBe(false);
  });

  it("omits the no-match message when matches are unknown (AC5)", async () => {
    await mount({ server: () => "cut", emptyNote: "No matching results" });
    await type(input(), "matchwire");
    await until(noteShown, "the failed-read line");
    expect(byTestId("term-empty-note")).toBeNull();
  });

  it("keeps the immediate create option visible and functional (AC5)", async () => {
    await mount({ server: () => "cut", createLabel: (text) => `Add ${text}` });
    await type(input(), "TypeScript");
    await until(noteShown, "the failed-read line");

    const create = byTestId("term-create");
    expect(create?.textContent).toContain("Add TypeScript");
    expect(byTestId("term-option-0")).toBeNull();
    await act(async () => {
      create?.click();
    });
    expect(picked).toEqual(["TypeScript"]);
  });

  it("hides creation when a successful lookup is required (AC5)", async () => {
    await mount({
      server: () => "cut",
      createLabel: (text) => `Add ${text} as is`,
      createAfterSettle: true,
      emptyNote: "No matching results",
    });
    await type(input(), "Data Engineer");
    await until(noteShown, "the failed-read line");
    expect(byTestId("term-create")).toBeNull();
    expect(byTestId("term-empty-note")).toBeNull();
    expect(byTestId("term-listbox")?.querySelectorAll("[role='option']")).toHaveLength(0);
  });

  it("replaces the error with matches after a successful edit and ignores failures for stale queries (AC6)", async () => {
    await mount({ server: (query) => (query === "match" ? "cut" : [HIT]) });
    await type(input(), "match");
    await until(noteShown, "the failed-read line");

    // The next text: while its own read is not back, the earlier failure says nothing.
    await type(input(), "matchw");
    expect(noteShown()).toBe(false);
    expect(status()?.textContent).toBe("");

    await until(() => byTestId("term-option-0") !== null, "the hit");
    expect(byTestId("term-option-0")?.textContent).toContain(HIT.label);
    expect(noteShown()).toBe(false);
    expect(status()?.textContent).toBe("");
    expect(input().value).toBe("matchw");
  });

  it("clears the error on empty input (AC6)", async () => {
    await mount({ server: () => "cut" });
    await type(input(), "matchwire");
    await until(noteShown, "the failed-read line");
    await type(input(), "");
    expect(noteShown()).toBe(false);
    expect(byTestId("term-listbox")).toBeNull();
    expect(status()?.textContent).toBe("");
  });

  it("clears the live region when blur closes the list", async () => {
    await mount({ server: () => "cut" });
    await type(input(), "matchwire");
    await until(noteShown, "the failed-read line");
    await act(async () => {
      input().blur();
    });
    await until(() => byTestId("term-listbox") === null, "the list closing");
    expect(status()?.textContent).toBe("");
    expect(input().value).toBe("matchwire");
  });

  it("closes the error list and clears announcements on Enter only when the typed value is the default", async () => {
    const enter = () =>
      act(async () => {
        input().dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        );
      });

    await mount({ server: () => "cut", restOn: "input" });
    await type(input(), "matchwire");
    await until(noteShown, "the failed-read line");
    await enter();
    expect(byTestId("term-listbox")).toBeNull();
    expect(status()?.textContent).toBe("");
    expect(input().value).toBe("matchwire");
    expect(document.activeElement).toBe(input());

    await act(async () => {
      root.unmount();
    });
    container.remove();
    await mount({ server: () => "cut" });
    await type(input(), "matchwire");
    await until(noteShown, "the failed-read line");
    await enter();
    expect(noteShown()).toBe(true);
    expect(status()?.textContent).toBe(READ_FAILED);
  });
});

const HIT_2: TermComboboxHit = {
  id: "hit-2",
  label: "Matchbox LLC",
  matchTexts: ["matchbox"],
};
const options = () => document.querySelectorAll("[role='option']").length;

/** A write on the page, waited for until its answer and the page's re-read behind it are both in. */
async function write(): Promise<void> {
  const sent = writes;
  await act(async () => {
    byTestId("write")?.click();
  });
  await until(
    () => writes === sent + 1 && byTestId("write")?.dataset.state === "idle",
    "the write and the re-read behind it",
  );
}

/** One more character typed and taken back: the same text, read again after the debounce. */
async function retype(text: string): Promise<void> {
  await act(async () => {
    fire(input(), `${text}w`);
    await tick(50);
    fire(input(), text);
    await tick(320);
  });
}

/** {@link retype}, with the read it starts waiting until `release()`. */
async function retypeAndHoldReread(text: string): Promise<void> {
  held = [];
  await retype(text);
  expect(held).toHaveLength(1);
}

/** Lets the reads that wait go, drawing nothing: for a read the router has already cancelled. */
function drop(waiting: Array<() => void> | null): void {
  for (const free of waiting ?? []) free();
}

describe("skips page revalidation for settled suggestion queries", () => {
  it("preserves results across writes and ticks, fetching only on retyping", async () => {
    let hits: TermComboboxHit[] = [HIT];
    await mount({ server: () => hits });
    await type(input(), "match");
    await until(() => byTestId("term-option-0") !== null, "the hit");
    const option = byTestId("term-option-0");

    hits = [HIT, HIT_2];
    await write();
    await timedPass(router);
    await timedPass(router);
    expect(reads).toEqual(["match"]);
    expect(byTestId("term-option-0")).toBe(option);
    expect(options()).toBe(1);
    expect(input().getAttribute("aria-expanded")).toBe("true");
    expect(input().value).toBe("match");

    await retype("match");
    await until(() => options() === 2, "the answer to the same text typed again");
    expect(reads).toEqual(["match", "match"]);
  });

  it("reissues pending initial, edited and repeated queries after a successful write and displays the response", async () => {
    let hits: TermComboboxHit[] = [HIT];
    await mount({ server: () => hits });

    // The field's first read is in flight when the write goes through.
    held = [];
    await act(async () => {
      fire(input(), "ma");
      await tick(320);
    });
    expect(held).toHaveLength(1);
    let cancelled: Array<() => void> | null = held;
    held = null;
    await write();
    await until(() => options() === 1, "the hit of the read issued again");
    expect(reads).toEqual(["ma", "ma"]);
    drop(cancelled);

    // Another text's read is in flight, over the answer the first text left.
    held = [];
    await act(async () => {
      fire(input(), "match");
      await tick(320);
    });
    expect(held).toHaveLength(1);
    expect(options()).toBe(0);
    cancelled = held;
    held = null;
    await write();
    await until(() => options() === 1, "the hit of the read issued again");
    expect(reads).toEqual(["ma", "ma", "match", "match"]);
    expect(input().value).toBe("match");
    drop(cancelled);

    // The same text is being read again: its candidates stay while the read issued again flies.
    hits = [HIT, HIT_2];
    await retypeAndHoldReread("match");
    cancelled = held;
    held = [];
    await act(async () => {
      byTestId("write")?.click();
      await tick(20);
    });
    expect(held).toHaveLength(1);
    expect(reads).toHaveLength(6);
    expect(options()).toBe(1);
    expect(byTestId("term-option-0")?.textContent).toContain(HIT.label);
    await release();
    expect(options()).toBe(2);
    drop(cancelled);
  });

  it("preserves errors and live regions across writes and ticks until a new query succeeds", async () => {
    let hits: TermComboboxHit[] | "cut" = "cut";
    await mount({ server: () => hits });
    await type(input(), "match");
    await until(noteShown, "the failed-read line");
    const region = status();
    const note = byTestId("term-read-failed-note");
    if (region === null) throw new Error("no status region");
    let mutations = 0;
    const observer = new MutationObserver((records) => {
      mutations += records.length;
    });
    observer.observe(region, { childList: true, characterData: true, subtree: true });

    // The line would answer now; nobody typed, so nobody asks.
    hits = [HIT];
    await write();
    await timedPass(router);
    await timedPass(router);
    observer.disconnect();
    expect(reads).toEqual(["match"]);
    expect(byTestId("term-read-failed-note")).toBe(note);
    expect(status()).toBe(region);
    expect(region.textContent).toBe(READ_FAILED);
    expect(mutations).toBe(0);
    expect(options()).toBe(0);

    await retype("match");
    await until(() => byTestId("term-option-0") !== null, "the hit");
    expect(reads).toEqual(["match", "match"]);
    expect(noteShown()).toBe(false);
    expect(status()?.textContent).toBe("");

    // Candidates on show, then another text whose read fails: said as before.
    hits = "cut";
    await type(input(), "matchw");
    await until(noteShown, "the failed-read line for the new text");
    expect(status()?.textContent).toBe(READ_FAILED);
    expect(byTestId("term-option-0")).toBeNull();
  });
});

describe("scheduled refresh failures", () => {
  it("keeps matches without a visible or spoken error when a timer restarts a pending repeat query that fails, then updates on retyping", async () => {
    let hits: TermComboboxHit[] | "cut" = [HIT];
    await mount({ server: () => hits, createLabel: (text) => `Register ${text}` });
    await type(input(), "match");
    await until(() => byTestId("term-option-0") !== null, "the hit");
    const shown = options();
    expect(shown).toBe(2);

    // The clock's pass cancels the read in flight and issues it again; that one is cut.
    await retypeAndHoldReread("match");
    const cancelled = held;
    held = null;
    hits = "cut";
    await timedPass(router);
    expect(reads).toEqual(["match", "match", "match"]);
    expect(noteShown()).toBe(false);
    expect(status()?.textContent).toBe("");
    expect(options()).toBe(shown);
    expect(byTestId("term-option-0")?.textContent).toContain(HIT.label);
    expect(input().value).toBe("match");
    expect(byTestId("boundary")).toBeNull();
    drop(cancelled);

    // The read has stopped on an answer, a failed one: the next pass does not ask again.
    await timedPass(router);
    expect(reads).toHaveLength(3);
    expect(options()).toBe(shown);
    expect(noteShown()).toBe(false);

    hits = [HIT, HIT_2];
    await retype("match");
    await until(() => options() === 3, "the answer to the same text typed again");
    expect(noteShown()).toBe(false);
  });

  it("reports a failed edit during timed revalidation and clears stale matches", async () => {
    let hits: TermComboboxHit[] | "cut" = [HIT];
    await mount({ server: () => hits });
    await type(input(), "match");
    await until(() => byTestId("term-option-0") !== null, "the hit");
    hits = "cut";
    await whileTimedPassRuns(router, async () => {
      await type(input(), "zz");
      await until(noteShown, "the failed-read line");
    });
    expect(status()?.textContent).toBe(READ_FAILED);
    expect(byTestId("term-option-0")).toBeNull();
    expect(input().value).toBe("zz");
  });

  it("never selects stale matches after editing, even if the new request fails during timed revalidation", async () => {
    let hits: TermComboboxHit[] | "cut" = [HIT];
    await mount({ server: () => hits });
    await type(input(), "match");
    await until(() => byTestId("term-option-0") !== null, "the hit");
    hits = "cut";
    await whileTimedPassRuns(router, async () => {
      held = [];
      await act(async () => {
        fire(input(), "zz");
        // The debounce fires and the read leaves; the router has not yet said so when another field draws.
        await tick(305);
        fire(input("other"), "x");
      });
      expect(byTestId("term-option-0")).toBeNull();
      await act(async () => {
        input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      expect(input().value).toBe("zz");
      await release();
      await until(noteShown, "the failed-read line");
    });
    expect(status()?.textContent).toBe(READ_FAILED);
    expect(byTestId("term-option-0")).toBeNull();
  });

  it("keeps an unrendered revalidation result separate from the next query", async () => {
    let hits: TermComboboxHit[] | "cut" = [HIT];
    await mount({ server: () => hits });
    await type(input(), "match");
    await until(() => byTestId("term-option-0") !== null, "the hit");
    hits = [HIT_2];
    let cancelled: Array<() => void> | null = null;
    await act(async () => {
      // The same text is read again and waits; the next text is typed.
      held = [];
      fire(input(), "matchw");
      await tick(50);
      fire(input(), "match");
      await tick(310);
      fire(input(), "zz");
      // A pass cancels that read and issues it again; its answer lands on the router, and nothing is drawn before the debounce fires.
      cancelled = held;
      held = null;
      await router.revalidate();
      held = [];
      await tick(310);
      fire(input("other"), "x");
    });
    drop(cancelled);
    expect(held).toHaveLength(1);
    expect(reads).toEqual(["match", "match", "match", "zz"]);
    expect(options()).toBe(0);
    hits = "cut";
    await whileTimedPassRuns(router, async () => {
      await release();
      await until(noteShown, "the failed-read line");
    });
    expect(options()).toBe(0);
    expect(status()?.textContent).toBe(READ_FAILED);
    expect(input().value).toBe("zz");
  });
});

describe("refreshing suggestions for the same query", () => {
  it("keeps results until a repeat query returns and replaces them with an error on failure", async () => {
    let hits: TermComboboxHit[] | "cut" = [HIT];
    await mount({ server: () => hits });
    await type(input(), "match");
    await until(() => byTestId("term-option-0") !== null, "the hit");

    hits = [HIT, HIT_2];
    await retypeAndHoldReread("match");
    expect(options()).toBe(1);
    expect(byTestId("term-option-0")?.textContent).toContain(HIT.label);
    expect(input().getAttribute("aria-expanded")).toBe("true");
    await release();
    expect(options()).toBe(2);

    // The next read of the same text does not arrive: said, as before.
    hits = "cut";
    await retypeAndHoldReread("match");
    expect(options()).toBe(2);
    expect(noteShown()).toBe(false);
    await release();
    await until(noteShown, "the failed-read line");
    expect(options()).toBe(0);
    expect(status()?.textContent).toBe(READ_FAILED);

    // The line was on show, not candidates: a further read hands none back.
    await retypeAndHoldReread("match");
    expect(options()).toBe(0);
    await release();
    expect(input().value).toBe("match");
  });

  it("removes stale results immediately on editing during a refresh so Enter cannot select them", async () => {
    await mount({ server: () => [HIT] });
    await type(input(), "match");
    await until(() => byTestId("term-option-0") !== null, "the hit");
    await retypeAndHoldReread("match");
    expect(options()).toBe(1);

    await type(input(), "zz");
    expect(options()).toBe(0);
    await act(async () => {
      input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      // The debounce fires and the read of the new text leaves, still unanswered.
      await tick(320);
    });
    expect(options()).toBe(0);
    expect(input().value).toBe("zz");

    // Back on the first text while the other text's read is the one in flight:
    // its own re-read has not left yet, so nothing is shown for it, as before.
    await type(input(), "match");
    expect(options()).toBe(0);
    await release();
  });

  it("displays and selects only current matches during a refresh even when another result arrived first", async () => {
    const OTHER: TermComboboxHit = { id: "zz-1", label: "ZZ Inc.", matchTexts: ["zz"] };
    await mount({ server: (query) => (query === "zz" ? [OTHER] : [HIT]) });
    await type(input(), "match");
    await until(() => byTestId("term-option-0") !== null, "the hit");

    // The other text's read leaves and waits; the field goes back to the first text.
    held = [];
    await act(async () => {
      fire(input(), "zz");
      await tick(320);
    });
    expect(held).toHaveLength(1);
    await type(input(), "match");
    // The other text's answer lands on the router, then the first text is read again and waits.
    await release();
    held = [];
    await act(async () => {
      await tick(320);
    });
    expect(held).toHaveLength(1);
    const labels = () =>
      [...document.querySelectorAll("[role='option']")].map((option) => option.textContent);
    expect(labels()).toEqual([HIT.label]);

    await act(async () => {
      input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(input().value).toBe(HIT.label);
    await release();
  });

  it("preserves the no-match message for an empty result", async () => {
    await mount({ server: () => [], emptyNote: "No matching results" });
    await type(input(), "match");
    await until(() => byTestId("term-empty-note") !== null, "the empty line");
    await retypeAndHoldReread("match");
    expect(byTestId("term-empty-note")?.textContent).toBe("No matching results");
    expect(input().getAttribute("aria-expanded")).toBe("true");
    await release();
    expect(byTestId("term-empty-note")).not.toBeNull();
  });

  it("keeps the deferred create row visible and functional", async () => {
    await mount({
      server: () => [],
      createLabel: (text) => `Add ${text} as is`,
      createAfterSettle: true,
    });
    await type(input(), "Data Engineer");
    await until(() => byTestId("term-create") !== null, "the create row");
    await retypeAndHoldReread("Data Engineer");
    const create = byTestId("term-create");
    expect(create?.textContent).toContain("Add Data Engineer as is");
    await act(async () => {
      create?.click();
    });
    expect(picked).toEqual(["Data Engineer"]);
    await release();
  });
});

describe("definitive server rejection of a suggestion query", () => {
  it("propagates 401 to the error boundary (AC9)", async () => {
    // What `serverLoader()` throws in the browser for a 401 answer.
    const unauthorized = await thrownRouteError({ error: "unauthorized" }, { status: 401 });
    await mount({ server: () => unauthorized });
    await type(input(), "ma");
    await until(() => byTestId("boundary") !== null, "the boundary");
    expect(byTestId("term-input")).toBeNull();
    expect(byTestId("term-read-failed-note")).toBeNull();
  });
});
