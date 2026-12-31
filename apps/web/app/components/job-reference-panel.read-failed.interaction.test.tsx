// @vitest-environment jsdom
import { JOB_POSTING_VERSION, type JobPosting } from "@matchwire/schema";
import { act, type ReactElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import type { JobFitViewState } from "../lib/job-fit-view";
import type { JobReferenceData, JobReferenceView } from "../lib/job-reference";
import { CriteriaList } from "./criteria-list";
import { JobReferenceTrigger, useJobReferenceOpener } from "./job-reference-env";
import { JobReferenceHost, JobReferenceListHost } from "./job-reference-panel";
import {
  byTestId,
  CUT,
  press,
  pressEscape,
  type ReadWire,
  readWire,
  settle,
} from "./kept-read.test-helper";
import { PANEL_LATENCY_BUDGET_MS } from "./panel-latency";
import { thrownRouteError } from "./shell/route-error-test-fixture";
import { settleOverlayOpenFocus } from "./ui/overlay-open-focus.test-helper";
import { JobRefChip } from "./ui/ref-chip";
import { unpressable } from "../testing/unpressable";

/**
 * The job reference panel when its read fails the way a dropped line does,
 * through the real (memory) router and the wire's real guard (D-295): opened
 * with nothing to show, the panel stays open over the page and says the one
 * sentence where the brief goes, with the one hand that reads again; a read
 * nobody asked for — the warm-up before any open, the router's re-read while
 * closed — fails in silence and the next opening reads once; content that
 * arrived stays, without a word, when a later re-read fails. The job that is
 * not there is still said as not there, and a verdict (401) still reaches the
 * page's boundary.
 */

const READ_FAILED = "読み込めませんでした。通信を確認して、もう一度お試しください。";

const JOB = "12345678-1234-4123-8123-123456789012";
const OTHER_JOB = "87654321-4321-4321-8321-210987654321";

const viewOf = (title: string): JobReferenceData => ({
  view: {
    posting: {
      schemaVersion: JOB_POSTING_VERSION,
      title,
      description: "Keep the service reliable",
    } as unknown as JobPosting,
    organizationName: "Hiring Company",
    companyIntro: null,
    brief: {
      meetCriteria: "Experience operating distributed systems",
      declineCriteria: "We can only offer overnight work on site",
      salaryLatitude: null,
      talkingPoints: null,
    },
    briefVersion: 3,
  } satisfies JobReferenceView,
});

/** A ready fit with one meet judgment: the row whose handle names a section. */
const FIT_READY = {
  kind: "ready",
  fit: {
    reading: "even",
    supports: 1,
    unknown: 0,
    briefVersion: 3,
    profileVersion: 1,
    generatedAt: "2026-07-28T06:00:00.000Z",
    judgments: [
      {
        id: "meet-1",
        kind: "meet",
        text: "Operations experience",
        verdict: "supports",
        evidence: null,
      },
    ],
  },
} as JobFitViewState;

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
let wire: ReadWire;
/** Turns the single-job host's warm-up on, the way a panel's content arriving does. */
let setWarmUp: (next: boolean) => void = () => undefined;

/** The host that knows its job: the decision panel's kernel, the candidate page. */
function SingleJobPage({ warmUp }: { warmUp: boolean }) {
  const [prefetch, set] = useState(warmUp);
  setWarmUp = set;
  return (
    <main>
      <input data-testid="host-input" defaultValue="Draft" />
      <JobReferenceHost jobId={JOB} prefetch={prefetch}>
        <JobReferenceTrigger />
        <CriteriaList state={FIT_READY} />
      </JobReferenceHost>
    </main>
  );
}

function Chip({ jobId, testId }: { jobId: string; testId: string }) {
  const open = useJobReferenceOpener();
  return (
    <span data-testid={testId}>
      <JobRefChip title="Job" onClick={() => open?.(jobId)} />
    </span>
  );
}

/** The host whose cards name many jobs: home, the decisions list, the room. */
function ListPage() {
  return (
    <main>
      <input data-testid="host-input" defaultValue="Draft" />
      <JobReferenceListHost>
        <Chip jobId={JOB} testId="chip-one" />
        <Chip jobId={OTHER_JOB} testId="chip-other" />
      </JobReferenceListHost>
    </main>
  );
}

async function mount(page: ReactElement, first: unknown): Promise<void> {
  wire = readWire(first);
  router = createMemoryRouter(
    [
      {
        path: "/",
        element: page,
        errorElement: <p data-testid="page-boundary" />,
      },
      { path: "/jobs/:jobId/reference", loader: wire.loader },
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
  await settle();
}

const mountSingle = (first: unknown, options: { warmUp?: boolean } = {}) =>
  mount(<SingleJobPage warmUp={options.warmUp ?? false} />, first);

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

const trigger = () => byTestId("job-reference-open");
const openReference = () => press(trigger());
const closeReference = () => pressEscape(byTestId("job-reference-panel"));
const chip = (testId: string) => byTestId(testId)?.querySelector<HTMLElement>("button") ?? null;
const banner = () => byTestId("job-reference-read-failed");
const retryButton = () => byTestId("job-reference-read-failed-retry") as HTMLButtonElement | null;
const body = () => byTestId("job-reference-body");
const title = () => byTestId("job-reference-title")?.textContent;
/** What a screen reader says on entering the dialog: the text its `aria-labelledby` points at. */
const dialogName = () => {
  const id = byTestId("job-reference-panel")?.getAttribute("aria-labelledby");
  return id == null ? null : document.getElementById(id)?.textContent;
};
const hostInput = () => (byTestId("host-input") as HTMLInputElement).value;
const measures = () => performance.getEntriesByName("mw:reference:open", "measure").length;

async function revalidate(): Promise<void> {
  await act(async () => {
    await router.revalidate();
  });
  await settle();
}

async function pastTheLatencyBudget(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, PANEL_LATENCY_BUDGET_MS + 50));
  });
}

describe("network failure on opening the job reference panel (D-295)", () => {
  it("AC5: ends opening measurement at the error banner without a spinner or missing-job state and focuses Close after recovery", async () => {
    await mountSingle(CUT);
    const measured = measures();
    await openReference();
    expect(wire.count()).toBe(1);
    expect(byTestId("job-reference-panel")).not.toBeNull();
    expect(byTestId("slide-over-expand")?.getAttribute("href")).toBe(`/jobs/${JOB}`);
    expect(byTestId("slide-over-close")).not.toBeNull();
    expect(banner()?.getAttribute("role")).toBe("alert");
    expect(banner()?.textContent).toContain(READ_FAILED);
    expect(retryButton()?.textContent).toBe("もう一度読み込む");
    expect(body()?.getAttribute("aria-busy")).toBe("false");
    expect(measures()).toBe(measured + 1);
    await pastTheLatencyBudget();
    expect(byTestId("panel-pending")).toBeNull();
    expect(byTestId("job-reference-not-found")).toBeNull();
    expect(byTestId("job-reference-brief")).toBeNull();
    // Not read: the panel says what it opened, as the dialog's name too.
    expect(title()).toBe("求人");
    expect(dialogName()).toBe("求人");
    expect(trigger()?.getAttribute("data-reference-warm")).toBe("false");
    expect(hostInput()).toBe("Draft");
    expect(byTestId("page-boundary")).toBeNull();
    // Standing still reads nothing.
    expect(wire.count()).toBe(1);

    await settleOverlayOpenFocus();
    wire.answer(viewOf("SRE Lead"));
    wire.hold();
    await press(retryButton());
    expect(unpressable(retryButton())).toBe(true);
    expect(retryButton()?.getAttribute("aria-busy")).toBe("true");
    expect(body()?.getAttribute("aria-busy")).toBe("false");
    await wire.release();
    expect(wire.count()).toBe(2);
    expect(banner()).toBeNull();
    expect(title()).toBe("SRE Lead");
    expect(byTestId("job-reference-section-meetCriteria")?.textContent).toContain(
      "Experience operating distributed systems",
    );
    expect(trigger()?.getAttribute("data-reference-warm")).toBe("true");
    expect(document.activeElement).toBe(byTestId("slide-over-close"));
  });

  it("AC5: repeats the alert after another failure and preserves user focus on recovery", async () => {
    await mountSingle(CUT);
    await openReference();
    await settleOverlayOpenFocus();
    const first = banner();
    await press(retryButton());
    expect(wire.count()).toBe(2);
    expect(banner()).not.toBe(first);
    expect(banner()?.textContent).toContain(READ_FAILED);
    expect(document.activeElement).toBe(retryButton());

    wire.answer(viewOf("SRE Lead"));
    wire.hold();
    await press(retryButton());
    const expand = byTestId("slide-over-expand");
    await act(async () => {
      expand?.focus();
    });
    await wire.release();
    expect(banner()).toBeNull();
    expect(document.activeElement).toBe(expand);
  });

  it("AC5: still reports a missing job after a previous failure", async () => {
    await mountSingle(CUT);
    await openReference();
    wire.answer({ view: null } satisfies JobReferenceData);
    await press(retryButton());
    expect(banner()).toBeNull();
    expect(byTestId("job-reference-not-found")?.textContent).toBe("求人が見つかりません。");
    // Not found: the panel keeps the name of what it opened.
    expect(title()).toBe("求人");
    expect(dialogName()).toBe("求人");
  });

  it("sends a definitive server error (401) to the page boundary", async () => {
    await mountSingle({ thrown: await thrownRouteError(null, { status: 401 }) });
    await openReference();
    expect(byTestId("page-boundary")).not.toBeNull();
    expect(banner()).toBeNull();
  });
});

describe("network failure during job reference prefetch (D-295)", () => {
  it("AC6: stays silent and unready without repeated prefetch and loads once on open without a stale banner", async () => {
    await mountSingle(CUT, { warmUp: true });
    expect(wire.count()).toBe(1);
    expect(byTestId("job-reference-panel")).toBeNull();
    expect(banner()).toBeNull();
    expect(byTestId("page-boundary")).toBeNull();
    expect(trigger()?.getAttribute("data-reference-warm")).toBe("false");
    expect(hostInput()).toBe("Draft");
    // The warm-up is not made again: not by standing still, not by its flag being raised anew.
    await pastTheLatencyBudget();
    await act(async () => {
      setWarmUp(false);
    });
    await act(async () => {
      setWarmUp(true);
    });
    await settle();
    expect(wire.count()).toBe(1);

    wire.answer(viewOf("SRE Lead"));
    wire.hold();
    await openReference();
    expect(wire.count()).toBe(2);
    expect(banner()).toBeNull();
    expect(body()?.getAttribute("aria-busy")).toBe("true");
    await wire.release();
    expect(banner()).toBeNull();
    expect(body()?.getAttribute("aria-busy")).toBe("false");
    expect(title()).toBe("SRE Lead");
    expect(trigger()?.getAttribute("data-reference-warm")).toBe("true");
    expect(wire.count()).toBe(2);
  });

  it("AC6: shows a banner on failed opening retry and reaches the requested section after manual recovery", async () => {
    Element.prototype.scrollIntoView = vi.fn();
    await mountSingle(CUT, { warmUp: true });
    expect(wire.count()).toBe(1);
    await press(byTestId("job-reference-source-meet-1"));
    expect(wire.count()).toBe(2);
    expect(banner()?.textContent).toContain(READ_FAILED);
    expect(byTestId("panel-pending")).toBeNull();

    await settleOverlayOpenFocus();
    wire.answer(viewOf("SRE Lead"));
    await press(retryButton());
    expect(wire.count()).toBe(3);
    expect(banner()).toBeNull();
    expect(document.activeElement).toBe(byTestId("job-reference-section-meetCriteria"));
  });

  it("AC6: shows a banner without an extra read when an outstanding prefetch fails after opening", async () => {
    await mountSingle(CUT);
    wire.hold();
    await act(async () => {
      setWarmUp(true);
    });
    await settle();
    expect(wire.count()).toBe(1);
    await openReference();
    expect(wire.count()).toBe(1);
    expect(banner()).toBeNull();
    await wire.release();
    expect(wire.count()).toBe(1);
    expect(banner()?.textContent).toContain(READ_FAILED);
  });
});

describe("network failure on refreshing visible job reference content (D-295)", () => {
  it("AC7: retains the open panel content without a banner", async () => {
    await mountSingle(viewOf("SRE Lead"));
    await openReference();
    const brief = byTestId("job-reference-brief");
    expect(brief).not.toBeNull();

    wire.answer(CUT);
    await revalidate();
    expect(wire.count()).toBe(2);
    expect(banner()).toBeNull();
    expect(byTestId("page-boundary")).toBeNull();
    expect(byTestId("job-reference-brief")).toBe(brief);
    expect(title()).toBe("SRE Lead");
    expect(body()?.getAttribute("aria-busy")).toBe("false");
    expect(trigger()?.getAttribute("data-reference-warm")).toBe("true");
  });

  it("AC7: silently ignores closed-panel failures and reads once on reopening while keeping content on further failure", async () => {
    await mountSingle(viewOf("SRE Lead"));
    await openReference();
    await closeReference();
    expect(byTestId("job-reference-panel")).toBeNull();

    wire.answer(CUT);
    await revalidate();
    expect(wire.count()).toBe(2);
    expect(byTestId("page-boundary")).toBeNull();
    expect(hostInput()).toBe("Draft");
    await pastTheLatencyBudget();
    expect(wire.count()).toBe(2);

    await openReference();
    expect(wire.count()).toBe(3);
    expect(banner()).toBeNull();
    expect(title()).toBe("SRE Lead");
    expect(body()?.getAttribute("aria-busy")).toBe("false");
    await pastTheLatencyBudget();
    expect(wire.count()).toBe(3);

    // The line is back: the next opening's one read brings what the job says now.
    await closeReference();
    wire.answer(viewOf("SRE Manager"));
    await openReference();
    expect(wire.count()).toBe(4);
    expect(title()).toBe("SRE Manager");
    // Content that arrived is not re-read by an opening.
    await closeReference();
    await openReference();
    expect(wire.count()).toBe(4);
  });

  it("AC7: clears previous content and banners when a chip opens a different job", async () => {
    await mount(<ListPage />, viewOf("SRE Lead"));
    expect(wire.count()).toBe(0);
    await press(chip("chip-one"));
    expect(wire.count()).toBe(1);
    expect(title()).toBe("SRE Lead");
    await closeReference();

    // The other job's read fails: the Banner alone, never the first job's brief.
    wire.answer(CUT);
    await press(chip("chip-other"));
    expect(wire.count()).toBe(2);
    expect(banner()?.textContent).toContain(READ_FAILED);
    expect(title()).toBe("求人");
    expect(byTestId("job-reference-brief")).toBeNull();
    expect(byTestId("slide-over-expand")?.getAttribute("href")).toBe(`/jobs/${OTHER_JOB}`);
    await closeReference();

    // Back on the first job: a read of its own, and nothing of the other's failure.
    wire.answer(viewOf("SRE Lead"));
    wire.hold();
    await press(chip("chip-one"));
    expect(wire.count()).toBe(3);
    expect(banner()).toBeNull();
    expect(body()?.getAttribute("aria-busy")).toBe("true");
    await wire.release();
    expect(title()).toBe("SRE Lead");
    expect(byTestId("slide-over-expand")?.getAttribute("href")).toBe(`/jobs/${JOB}`);
  });
});
