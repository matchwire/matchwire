// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider } from "react-router";
import { timedPass, whileTimedPassRuns } from "../../lib/timed-pass.test-helper";
import { afterEach, describe, expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { guardRead } from "../../lib/transport-failure";
import { setInputValue as setValue } from "../../testing/ime-interaction-test-utils";
import { settleOverlayOpenFocus } from "../ui/overlay-open-focus.test-helper";
import { JobSwitcher } from "./job-switcher";
import { thrownRouteError } from "./route-error-test-fixture";
import { unpressable } from "../../testing/unpressable";

/**
 * The switcher's one read, failing the way a dropped line does, through the
 * real (memory) router: the stubbed route answers through the same
 * `guardRead` the real route's `clientLoader` does. The dialog stays open
 * over the page, the search field keeps what was typed and the focus, the
 * list's place says the one sentence with the one hand that reads again, and
 * neither empty face speaks for rows that did not arrive. A verdict (401)
 * still reaches the page's boundary.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const READ_FAILED = "読み込めませんでした。通信を確認して、もう一度お試しください。";

const ROWS = [
  {
    jobId: "job-1",
    title: "Backend Engineer",
    published: true,
    requisitionState: "open",
    hasPendingDecisions: true,
  },
  {
    jobId: "job-2",
    title: "Designer",
    published: true,
    requisitionState: "open",
    hasPendingDecisions: false,
  },
];

/** What the route's server does for the next read: answer rows, drop like a cut line, or throw a verdict. */
type Server = () => unknown;

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
let server: Server;
let reads = 0;
/** Reads held until released, so the in-flight face can be seen. */
let held: Array<() => void> | null = null;

async function mount(first: Server): Promise<void> {
  server = first;
  reads = 0;
  held = null;
  router = createMemoryRouter(
    [
      {
        path: "/",
        Component: () => (
          <main>
            <input data-testid="page-draft" defaultValue="" />
            <JobSwitcher />
          </main>
        ),
        ErrorBoundary: () => <p data-testid="boundary">Page failed to load</p>,
      },
      {
        path: "/api/job-switcher",
        loader: () =>
          guardRead(async () => {
            reads += 1;
            if (held !== null) await new Promise<void>((release) => held?.push(release));
            const answer = server();
            if (answer === "cut") throw new TypeError("Failed to fetch");
            if (!Array.isArray(answer)) throw answer;
            return { rows: answer };
          }),
      },
      { path: "/jobs", Component: () => <span data-testid="jobs-ledger" /> },
    ],
    { initialEntries: ["/"] },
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

async function open(): Promise<void> {
  await act(async () => {
    must("job-switcher-trigger").click();
  });
  await settleOverlayOpenFocus();
}

const input = () => must<HTMLInputElement>("job-switcher-input");
const banner = () => byTestId("job-switcher-read-failed");
const retry = () => must<HTMLButtonElement>("job-switcher-read-failed-retry");

describe("network failure in the job switcher (D-295)", () => {
  it("shows a banner instead of list heading or empty states while preserving the open dialog, page, input and focus", async () => {
    await mount(() => "cut");
    await setValue(must<HTMLInputElement>("page-draft"), "Text entered on a later page");
    await open();
    await until(() => banner() !== null, "the banner");

    expect(banner()?.getAttribute("role")).toBe("alert");
    expect(banner()?.textContent).toContain(READ_FAILED);
    expect(retry().textContent).toBe("もう一度読み込む");
    expect(byTestId("job-switcher-pending-heading")).toBeNull();
    expect(byTestId("job-switcher-pending-empty")).toBeNull();
    expect(byTestId("job-switcher-no-matches")).toBeNull();
    expect(input().getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(input());
    // The ledger door stays.
    expect(byTestId("job-switcher-all-jobs")).not.toBeNull();
    // The page behind is the page, not its boundary.
    expect(byTestId("boundary")).toBeNull();
    expect(must<HTMLInputElement>("page-draft").value).toBe("Text entered on a later page");
    expect(reads).toBe(1);

    // Typing a search does not turn "could not read" into "no such job".
    await setValue(input(), "Des");
    expect(input().value).toBe("Des");
    expect(banner()).not.toBeNull();
    expect(byTestId("job-switcher-no-matches")).toBeNull();
    expect(byTestId("job-switcher-pending-heading")).toBeNull();
    expect(reads).toBe(1);
  });

  it("retries once while busy and disabled and restores search focus with the original filter on success", async () => {
    await mount(() => "cut");
    await open();
    await until(() => banner() !== null, "the banner");
    await setValue(input(), "Des");

    server = () => ROWS;
    held = [];
    await act(async () => {
      retry().focus();
      retry().click();
    });
    await until(() => held?.length === 1, "the second read");
    expect(reads).toBe(2);
    expect(retry().getAttribute("aria-busy")).toBe("true");
    expect(unpressable(retry())).toBe(true);
    expect(banner()?.textContent).toContain(READ_FAILED);

    await act(async () => {
      for (const release of held ?? []) release();
    });
    await until(() => banner() === null, "the banner to go");
    expect(byTestId("job-switcher-option-job-2")).not.toBeNull();
    expect(byTestId("job-switcher-option-job-1")).toBeNull();
    expect(input().value).toBe("Des");
    expect(input().getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(input());
    expect(reads).toBe(2);
    expect(byTestId("boundary")).toBeNull();
  });

  it("replaces the banner and focuses the new action on another failure", async () => {
    await mount(() => "cut");
    await open();
    await until(() => banner() !== null, "the banner");
    const first = banner();
    await act(async () => {
      retry().focus();
      retry().click();
    });
    await until(() => reads === 2 && banner() !== first, "the second failure");
    expect(banner()?.getAttribute("role")).toBe("alert");
    expect(banner()?.textContent).toContain(READ_FAILED);
    expect(unpressable(retry())).toBe(false);
    expect(document.activeElement).toBe(retry());
    expect(byTestId("job-switcher-pending-empty")).toBeNull();
    expect(byTestId("boundary")).toBeNull();
  });

  it("shows the normal empty state without a banner for a successful empty result", async () => {
    await mount(() => []);
    await open();
    await until(() => byTestId("job-switcher-pending-empty") !== null, "the empty face");
    expect(banner()).toBeNull();
  });

  it("preserves existing rows silently on refresh failure", async () => {
    await mount(() => ROWS);
    await open();
    await until(() => byTestId("job-switcher-option-job-1") !== null, "the rows");
    expect(byTestId("job-switcher-pending-heading")).not.toBeNull();

    server = () => "cut";
    await act(async () => {
      await router.revalidate();
    });
    await until(() => reads === 2, "the later read");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(byTestId("job-switcher-option-job-1")).not.toBeNull();
    expect(byTestId("job-switcher-pending-heading")).not.toBeNull();
    expect(banner()).toBeNull();
    expect(byTestId("job-switcher-pending-empty")).toBeNull();
    expect(byTestId("boundary")).toBeNull();
  });

  it("preserves the banner on failed polls and restores rows automatically on success", async () => {
    await mount(() => "cut");
    await open();
    await until(() => banner() !== null, "the banner");
    const first = banner();

    await timedPass(router);
    await timedPass(router);
    expect(reads).toBe(3);
    expect(banner()).toBe(first);

    server = () => ROWS;
    await timedPass(router);
    await until(() => banner() === null, "the banner leaving");
    expect(byTestId("job-switcher-option-job-1")).not.toBeNull();
  });

  it("replaces the banner and focuses retry when a manual retry fails during polling", async () => {
    await mount(() => "cut");
    await open();
    await until(() => banner() !== null, "the banner");
    const first = banner();
    await whileTimedPassRuns(router, async () => {
      await act(async () => {
        retry().focus();
        retry().click();
      });
      await until(() => reads === 2 && banner() !== first, "the second failure");
    });
    expect(banner()?.textContent).toContain(READ_FAILED);
    expect(document.activeElement).toBe(retry());
  });

  it("forwards 401 reads to the error boundary", async () => {
    const unauthorized = await thrownRouteError({ error: "unauthorized" }, { status: 401 });
    await mount(() => unauthorized);
    await act(async () => {
      must("job-switcher-trigger").click();
    });
    await until(() => byTestId("boundary") !== null, "the boundary");
    expect(banner()).toBeNull();
  });
});
