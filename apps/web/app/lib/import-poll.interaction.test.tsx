// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  createMemoryRouter,
  Link,
  Outlet,
  RouterProvider,
  useFetcher,
  useLoaderData,
  useRevalidator,
} from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { shouldRevalidate as candidateShellShouldRevalidate } from "../layouts/candidate-shell";
import { IMPORT_POLL_INTERVAL_MS, useImportPoll } from "./import-poll";
import { shouldRevalidateIgnoringSettings } from "./settings-revalidate";
import { endTimedReread, isTimedRereadMarked, keepThroughTimedReread } from "./timed-reread";

/**
 * A page left open through the 5-second re-read that runs while a source it
 * was handed is processing, when that re-read never reaches the server: real
 * (memory) router, the real clock hook on the page, the page wired the way
 * its route module is (its read through `keepThroughTimedReread`, the
 * routes' own `shouldRevalidate`), inside a shell that carries the candidate
 * shell's own predicate. The page's read is held at a gate, so the order
 * things land in is fixed by the test. The page staying is read off the DOM
 * itself — the same elements, what was typed still in the field — and the
 * boundary's absence.
 */

vi.mock("@sentry/react-router", () => ({ captureException: vi.fn() }));

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

interface Tray {
  rows: readonly { id: string; status: "queued" | "drafted" }[];
}

const PAGE = "/profile";
const PAGE_ID = "routes/profile";
const queued: Tray = { rows: [{ id: "s1", status: "queued" }] };
const drafted: Tray = { rows: [{ id: "s1", status: "drafted" }] };

let tray: Tray;
let readsHeld: boolean;
let readGates: { land: (next: Tray) => void; fail: () => void }[];
/** The request signal of every read the page's loader ran, in order. */
let pageReads: AbortSignal[];
let shellReads: number;
let failNextElsewhereRead: boolean;
let root: Root | null = null;
let container: HTMLElement | null = null;

function Shell() {
  return (
    <div>
      <nav data-testid="nav">
        <Link to="/elsewhere" data-testid="to-elsewhere">
          elsewhere
        </Link>
      </nav>
      <Outlet />
    </div>
  );
}

/** The page: its rows, a field that holds what was typed in the DOM alone, a write, and a re-read no clock started. */
function Page() {
  const data = useLoaderData() as Tray;
  const revalidator = useRevalidator();
  const save = useFetcher();
  useImportPoll(data.rows.some((row) => row.status === "queued"));
  return (
    <main data-testid="page">
      <ul>
        {data.rows.map((row) => (
          <li key={row.id} data-testid={`row-${row.id}`} data-status={row.status} />
        ))}
      </ul>
      <textarea data-testid="draft" />
      <button
        type="button"
        data-testid="save"
        onClick={() => void save.submit({ intent: "save" }, { method: "post", action: PAGE })}
      />
      <button type="button" data-testid="reread" onClick={() => void revalidator.revalidate()} />
    </main>
  );
}

function mount(initial: Tray, at: string = PAGE): void {
  tray = initial;
  const router = createMemoryRouter(
    [
      {
        id: "layouts/candidate-shell",
        element: <Shell />,
        errorElement: <p data-testid="boundary" />,
        shouldRevalidate: candidateShellShouldRevalidate,
        loader: () => {
          shellReads += 1;
          return { name: "HanaSmith" };
        },
        children: [
          {
            id: PAGE_ID,
            path: PAGE,
            element: <Page />,
            shouldRevalidate: shouldRevalidateIgnoringSettings,
            loader: ({ request }: { request: Request }) => {
              pageReads.push(request.signal);
              const read = async (): Promise<Tray> =>
                readsHeld
                  ? new Promise<Tray>((resolve, reject) => {
                      readGates.push({
                        land: resolve,
                        fail: () => reject(new TypeError("Failed to fetch")),
                      });
                    })
                  : tray;
              return keepThroughTimedReread([PAGE_ID], request, read);
            },
            action: async () => ({ ok: true }),
          },
          {
            path: "/elsewhere",
            element: <p data-testid="elsewhere" />,
            loader: () => {
              if (failNextElsewhereRead) throw new TypeError("Failed to fetch");
              return null;
            },
          },
        ],
      },
    ],
    { initialEntries: [at] },
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const mounted = root;
  act(() => {
    mounted.render(<RouterProvider router={router} />);
  });
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function tick(): Promise<void> {
  act(() => {
    vi.advanceTimersByTime(IMPORT_POLL_INTERVAL_MS);
  });
  await flush();
}

async function failRead(): Promise<void> {
  const gate = readGates.shift();
  if (gate === undefined) throw new Error("no read is waiting at the gate");
  gate.fail();
  await flush();
}

async function landRead(next: Tray): Promise<void> {
  const gate = readGates.shift();
  if (gate === undefined) throw new Error("no read is waiting at the gate");
  gate.land(next);
  await flush();
}

const node = (testId: string): HTMLElement | null =>
  document.querySelector<HTMLElement>(`[data-testid='${testId}']`);
const boundary = (): boolean => node("boundary") !== null;
const statusOf = (id: string): string | undefined => node(`row-${id}`)?.dataset.status;

function type(text: string): void {
  const field = node("draft");
  if (!(field instanceof HTMLTextAreaElement)) throw new Error("the field is not mounted");
  field.value = text;
}
const typed = (): string | undefined => {
  const field = node("draft");
  return field instanceof HTMLTextAreaElement ? field.value : undefined;
};

async function press(testId: string): Promise<void> {
  act(() => {
    node(testId)?.click();
  });
  await flush();
}

beforeEach(() => {
  readsHeld = false;
  readGates = [];
  pageReads = [];
  shellReads = 0;
  failNextElsewhereRead = false;
  // Only the poll's clock is faked: the router and React settle on real timers.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
});

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  container?.remove();
  root = null;
  container = null;
  endTimedReread();
  vi.useRealTimers();
});

describe("failed five-second refresh during document processing", () => {
  it("AC6: preserves the DOM and edits without a boundary or layout reload until the next successful update", async () => {
    mount(queued);
    await flush();
    type("Draft achievement");
    const pageBefore = node("page");
    const fieldBefore = node("draft");
    const navBefore = node("nav");
    expect(shellReads).toBe(1);
    readsHeld = true;

    for (const beat of [1, 2, 3]) {
      await tick();
      expect(readGates.length, `beat ${beat}`).toBe(1);
      await failRead();
      expect(boundary(), `beat ${beat}`).toBe(false);
      expect(node("page"), `beat ${beat}`).toBe(pageBefore);
      expect(node("draft"), `beat ${beat}`).toBe(fieldBefore);
      expect(node("nav"), `beat ${beat}`).toBe(navBefore);
      expect(typed(), `beat ${beat}`).toBe("Draft achievement");
      expect(statusOf("s1"), `beat ${beat}`).toBe("queued");
    }

    await tick();
    await landRead(drafted);
    expect(boundary()).toBe(false);
    expect(statusOf("s1")).toBe("drafted");
    expect(node("page")).toBe(pageBefore);
    expect(node("draft")).toBe(fieldBefore);
    expect(typed()).toBe("Draft achievement");
    // Every beat read the page once, the router dropped none, and no beat read the shell.
    expect(pageReads.map((signal) => signal.aborted)).toEqual([false, false, false, false, false]);
    expect(shellReads).toBe(1);
  });

  it("AC8: routes non-timer failures to the boundary even after a failed timer clears its flag", async () => {
    mount(queued);
    await flush();
    readsHeld = true;
    await tick();
    await failRead();
    expect(boundary()).toBe(false);

    await press("reread");
    expect(readGates.length).toBe(1);
    // A pass nobody marked reads the shell too, as before.
    expect(shellReads).toBe(2);
    await failRead();
    expect(boundary()).toBe(true);
    expect(node("page")).toBeNull();
  });

  it("AC8: routes failed post-write refreshes to the boundary without an active timer refresh", async () => {
    mount(queued);
    await flush();
    readsHeld = true;

    await press("save");
    // The write answered; its own re-read is the only read out, and the shell is read with it.
    expect(readGates.length).toBe(1);
    expect(shellReads).toBe(2);
    await failRead();
    expect(boundary()).toBe(true);
  });

  it("AC8: shows the boundary instead of cached data on failed navigation during refresh", async () => {
    mount(queued);
    await flush();
    readsHeld = true;
    await tick();
    expect(readGates.length).toBe(1);

    failNextElsewhereRead = true;
    await press("to-elsewhere");
    // The move dropped the clock's read.
    expect(pageReads.map((signal) => signal.aborted)).toEqual([false, true]);
    expect(boundary()).toBe(true);
    expect(node("page")).toBeNull();
    expect(node("elsewhere")).toBeNull();
  });

  it("AC9: avoids overlapping refreshes and stops the timer without a flag when all rows finish", async () => {
    mount(queued);
    await flush();
    readsHeld = true;

    await tick();
    expect(readGates.length).toBe(1);
    // Two more beats come while that read is still out: neither starts another.
    await tick();
    await tick();
    expect(readGates.length).toBe(1);
    expect(pageReads).toHaveLength(2);

    await landRead(drafted);
    expect(statusOf("s1")).toBe("drafted");
    // Nothing is pending: the clock is gone.
    await tick();
    await tick();
    expect(readGates.length).toBe(0);
    expect(pageReads).toHaveLength(2);

    // No mark is left behind: a read asked for now is nobody's timed re-read.
    await press("reread");
    await failRead();
    expect(boundary()).toBe(true);
  });

  it("AC9: skips refresh after five seconds without pending rows on a new job", async () => {
    mount(drafted);
    await flush();
    readsHeld = true;
    for (let beat = 0; beat < 4; beat += 1) await tick();
    expect(pageReads).toHaveLength(1);
    expect(readGates.length).toBe(0);
    expect(shellReads).toBe(1);
  });

  it("clears the refresh flag on navigation away", async () => {
    mount(queued);
    await flush();
    readsHeld = true;
    await tick();
    expect(readGates.length).toBe(1);
    expect(isTimedRereadMarked()).toBe(true);
    await press("to-elsewhere");
    expect(node("elsewhere")).not.toBeNull();
    // The pass settled with the move, and its mark came down with it.
    expect(isTimedRereadMarked()).toBe(false);

    const failure = new TypeError("Failed to fetch");
    await expect(
      keepThroughTimedReread([PAGE_ID], new Request("http://app.test/elsewhere"), async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
  });
});
