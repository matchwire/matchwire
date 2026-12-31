// @vitest-environment jsdom
import type { JobPosting } from "@matchwire/schema";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import type { JobFitViewState } from "../lib/job-fit-view";
import type { JobReferenceData, JobReferenceView } from "../lib/job-reference";
import { CriteriaList } from "./criteria-list";
import { JobReferenceTrigger, useJobReferenceOpener } from "./job-reference-env";
import { JobReferenceHost, JobReferenceListHost } from "./job-reference-panel";
import { byTestId } from "./kept-read.test-helper";
import { PANEL_LATENCY_BUDGET_MS } from "./panel-latency";
import { JobRefChip } from "./ui/ref-chip";
import { JOB_POSTING_VERSION } from "@matchwire/schema";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const JOB = "12345678-1234-4123-8123-123456789012";

const POSTING = {
  schemaVersion: JOB_POSTING_VERSION,
  title: "SRE Lead",
  description: "Keep the service reliable",
} as unknown as JobPosting;

function fullView(): JobReferenceView {
  return {
    posting: POSTING,
    organizationName: "Hiring Company",
    companyIntro: "A quiet company",
    brief: {
      meetCriteria: "Experience operating distributed systems",
      declineCriteria: "We can only offer overnight work on site",
      salaryLatitude: null,
      talkingPoints: null,
    },
    briefVersion: 3,
  };
}

/** A ready fit with one meet and one decline judgment (the jump's rows). */
const FIT_READY = {
  kind: "ready",
  fit: {
    reading: "even",
    supports: 1,
    unknown: 1,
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
      {
        id: "dec-1",
        kind: "decline",
        text: "Overnight on site",
        verdict: "unknown",
        evidence: null,
      },
    ],
  },
} as JobFitViewState;

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;

/** Deferred reference loads, keyed by jobId — resolve to finish a read. */
const pending = new Map<string, (data: JobReferenceData) => void>();
let referenceLoadCount = 0;

function Host({
  jobId,
  withCriteria,
  prefetch,
}: {
  jobId: string | null;
  withCriteria?: boolean;
  prefetch?: boolean;
}) {
  const location = useLocation();
  return (
    <main>
      <span data-testid="host-path">{`${location.pathname}${location.search}`}</span>
      <input data-testid="host-input" defaultValue="Draft" />
      <JobReferenceHost jobId={jobId} prefetch={prefetch}>
        <JobReferenceTrigger />
        {withCriteria === true ? <CriteriaList state={FIT_READY} /> : null}
      </JobReferenceHost>
    </main>
  );
}

/** A list card's job ref-chip: the list host's job-agnostic opener, aimed at one job. */
function ListChip() {
  const open = useJobReferenceOpener();
  return <JobRefChip title="SRE Lead" onClick={() => open?.(JOB)} />;
}

async function mount(
  jobId: string | null,
  options: { withCriteria?: boolean; prefetch?: boolean } = {},
): Promise<void> {
  await mountWith(
    <Host jobId={jobId} withCriteria={options.withCriteria} prefetch={options.prefetch} />,
  );
}

async function mountWith(element: ReactElement): Promise<void> {
  router = createMemoryRouter(
    [
      {
        path: "/",
        Component: () => element,
      },
      {
        path: "/jobs/:jobId/reference",
        loader: async ({ params }) => {
          referenceLoadCount += 1;
          return await new Promise<JobReferenceData>((resolve) => {
            pending.set(params.jobId as string, resolve);
          });
        },
      },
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
  pending.clear();
  referenceLoadCount = 0;
});

async function click(el: HTMLElement | null): Promise<void> {
  if (el === null) throw new Error("click target missing");
  await act(async () => {
    el.click();
  });
}

async function key(target: HTMLElement, keyName: string): Promise<void> {
  await act(async () => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key: keyName, bubbles: true, cancelable: true }),
    );
  });
}

async function resolveReference(jobId: string, data: JobReferenceData): Promise<void> {
  const resolve = pending.get(jobId);
  if (resolve === undefined) throw new Error("no pending reference load");
  await act(async () => {
    resolve(data);
  });
}

/** The shared open-focus deferral: one animation frame, then one task (D-245). */
async function openFocusTick(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
  });
}

async function openPanel(): Promise<void> {
  const trigger = byTestId("job-reference-open");
  if (trigger === null) throw new Error("trigger missing");
  // Keyboard-first: focus the trigger so the close's focus return has its
  // real anchor (mouse clicks never focus buttons in jsdom).
  await act(async () => {
    trigger.focus();
  });
  await click(trigger);
}

describe("trigger and loading container", () => {
  it("preserves the URL on opening and shows only aria-busy until the spinner delay expires", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await mount(JOB);
      await openPanel();

      expect(byTestId("job-reference-panel")).not.toBeNull();
      const body = byTestId("job-reference-body");
      // Before the job answers the dialog already has its name.
      expect(byTestId("job-reference-title")?.textContent).toBe("求人");
      expect(body?.getAttribute("aria-busy")).toBe("true");
      expect(byTestId("panel-pending")).toBeNull();
      expect(body?.querySelector(".animate-spin")).toBeNull();
      expect(byTestId("host-path")?.textContent).toBe("/");

      await act(async () => {
        vi.advanceTimersByTime(PANEL_LATENCY_BUDGET_MS - 1);
      });
      expect(byTestId("panel-pending")).toBeNull();
      await act(async () => {
        vi.advanceTimersByTime(1);
      });
      expect(byTestId("panel-pending")).not.toBeNull();

      await resolveReference(JOB, { view: fullView() });
      expect(byTestId("panel-pending")).toBeNull();
      expect(byTestId("job-reference-body")?.getAttribute("aria-busy")).toBe("false");
    } finally {
      vi.useRealTimers();
    }
  });

  it("omits trigger and panel without a jobId", async () => {
    await mount(null);

    expect(byTestId("job-reference-open")).toBeNull();
    expect(byTestId("job-reference-panel")).toBeNull();
  });

  it("prefetches without opening and renders warm content synchronously without a pending state", async () => {
    await mount(JOB, { prefetch: true });
    // The read warmed with the panel still closed — one request, no more.
    expect(referenceLoadCount).toBe(1);
    expect(byTestId("job-reference-panel")).toBeNull();
    expect(byTestId("job-reference-open")?.getAttribute("data-reference-warm")).toBe("false");
    await resolveReference(JOB, { view: fullView() });
    expect(byTestId("job-reference-open")?.getAttribute("data-reference-warm")).toBe("true");

    const measuresBefore = performance.getEntriesByName("mw:reference:open", "measure").length;
    await openPanel();
    const body = byTestId("job-reference-body");
    expect(body?.getAttribute("aria-busy")).toBe("false");
    expect(byTestId("panel-pending")).toBeNull();
    expect(byTestId("job-reference-title")?.textContent).toBe("SRE Lead");
    expect(referenceLoadCount).toBe(1);
    expect(performance.getEntriesByName("mw:reference:open", "measure").length).toBe(
      measuresBefore + 1,
    );
  });
});

describe("body order and terminology", () => {
  it("orders four brief sections before public content with tell labels, IDs, tabIndex, v{n}, two scope messages and persistent headings", async () => {
    await mount(JOB);
    await openPanel();
    await resolveReference(JOB, { view: fullView() });

    const body = byTestId("job-reference-body");
    expect(body?.getAttribute("aria-busy")).toBe("false");
    // Header: the job title + the standalone-page door.
    expect(byTestId("job-reference-title")?.textContent).toBe("SRE Lead");
    expect(byTestId("slide-over-expand")?.getAttribute("href")).toBe(`/jobs/${JOB}`);
    // The four sections in the tell editor's order, each a landing container.
    const sections = ["meetCriteria", "declineCriteria", "salaryLatitude", "talkingPoints"].map(
      (field) => byTestId(`job-reference-section-${field}`),
    );
    for (const section of sections) {
      expect(section).not.toBeNull();
      expect(section?.tabIndex).toBe(-1);
      expect(section?.id).not.toBe("");
      expect(section?.querySelector("h3")?.textContent).not.toBe("");
    }
    expect(sections[0]?.querySelector("h3")?.textContent).toContain("会う基準");
    expect(sections[0]?.textContent).toContain("Experience operating distributed systems");
    // Empty fields keep their heading and show the one-liner (landing survives).
    expect(sections[2]?.textContent).toContain("未記入");
    expect(sections[3]?.textContent).toContain("未記入");
    // Version + the two scope sentences.
    expect(byTestId("job-reference-brief-version")?.textContent).toBe("v3");
    expect(byTestId("job-reference-brief")?.textContent).toContain(
      "候補者には見えない非公開のメモ",
    );
    expect(byTestId("job-reference-posting")?.textContent).toContain("候補者に公開されている内容");
    // Brief before posting; the posting section reuses JobPostingPreview.
    const brief = byTestId("job-reference-brief");
    const posting = byTestId("job-reference-posting");
    expect(
      brief !== null &&
        posting !== null &&
        (brief.compareDocumentPosition(posting) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
    ).toBe(true);
    expect(posting?.querySelector("[data-testid='posting-preview']")).not.toBeNull();
  });

  it("shows only an empty message and tell link without sections or version when the brief is absent", async () => {
    await mount(JOB);
    await openPanel();
    await resolveReference(JOB, {
      view: { ...fullView(), brief: null, briefVersion: null },
    });

    expect(byTestId("job-reference-no-brief")?.textContent).toContain("未記入");
    expect(byTestId("job-reference-tell-door")?.getAttribute("href")).toBe(`/jobs/${JOB}/tell`);
    expect(byTestId("job-reference-brief-version")).toBeNull();
    expect(byTestId("job-reference-section-meetCriteria")).toBeNull();
  });

  it("shows a panel-local 404 and preserves the host and trigger", async () => {
    await mount(JOB);
    await openPanel();
    await resolveReference(JOB, { view: null });

    expect(byTestId("job-reference-not-found")).not.toBeNull();
    expect(byTestId("host-input")).not.toBeNull();
    expect(byTestId("job-reference-open")).not.toBeNull();
  });
});

describe("closing to return without another read", () => {
  it("closes only the reference panel on Escape and reopens without refetching", async () => {
    await mount(JOB);
    await openPanel();
    await resolveReference(JOB, { view: fullView() });
    expect(referenceLoadCount).toBe(1);

    const face = byTestId("job-reference-panel");
    if (face === null) throw new Error("panel missing");
    await key(face, "Escape");

    // The reference alone closes; the host (trigger included) is intact.
    // Focus return to the opener is Radix's restore + onCloseAutoFocus —
    // not reproducible under jsdom (the repo asserts it in e2e only), so
    // the walkthrough e2e carries that assertion (AC7).
    expect(byTestId("job-reference-panel")).toBeNull();
    expect(byTestId("job-reference-open")).not.toBeNull();

    // Reopen: the keyed fetcher still holds the answer — no second read,
    // content is immediately ready.
    await openPanel();
    expect(referenceLoadCount).toBe(1);
    expect(byTestId("job-reference-body")?.getAttribute("aria-busy")).toBe("false");
    expect(byTestId("job-reference-section-meetCriteria")).not.toBeNull();
  });
});

describe("JobReferenceListHost in list views", () => {
  it("loads /jobs/:id/reference once on chip activation, restores chip focus on Escape and reopens without refetching", async () => {
    await mountWith(
      <main>
        <input data-testid="host-input" defaultValue="Draft" />
        <JobReferenceListHost>
          <ListChip />
        </JobReferenceListHost>
      </main>,
    );
    // No single-job env on the list: the trigger has no supply, the chip is the door.
    expect(byTestId("job-reference-open")).toBeNull();
    const chip = byTestId("job-ref-chip");
    expect(chip).not.toBeNull();
    await act(async () => {
      chip?.focus();
    });
    await click(chip);
    expect(referenceLoadCount).toBe(1);
    expect(byTestId("job-reference-panel")).not.toBeNull();
    expect(byTestId("job-reference-body")?.getAttribute("aria-busy")).toBe("true");
    await resolveReference(JOB, { view: fullView() });
    expect(byTestId("job-reference-title")?.textContent).toBe("SRE Lead");
    expect(byTestId("job-reference-body")?.getAttribute("aria-busy")).toBe("false");

    const face = byTestId("job-reference-panel");
    if (face === null) throw new Error("panel missing");
    await key(face, "Escape");
    expect(byTestId("job-reference-panel")).toBeNull();
    // The host captured the chip as the opener; the close hands focus back
    // to it — Radix's FocusScope restores on a macrotask after unmount, so
    // the assertion waits one tick.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.activeElement).toBe(chip);
    expect(byTestId("host-input")).not.toBeNull();

    // Reopen: the keyed read is still held — no second request, content ready.
    await click(chip);
    expect(referenceLoadCount).toBe(1);
    expect(byTestId("job-reference-body")?.getAttribute("aria-busy")).toBe("false");
    expect(byTestId("job-reference-section-meetCriteria")).not.toBeNull();
  });
});

describe("jumping from a criterion row", () => {
  it("scrolls and focuses the meet or decline section without reopening an open panel", async () => {
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;
    await mount(JOB, { withCriteria: true });

    // Handles ride the criteria rows' action seat under the supply.
    const meetHandle = byTestId("job-reference-source-meet-1");
    expect(meetHandle).not.toBeNull();
    expect(byTestId("match-row-meet-1")?.contains(meetHandle)).toBe(true);

    await act(async () => {
      meetHandle?.focus();
    });
    await click(meetHandle);
    await resolveReference(JOB, { view: fullView() });

    expect(byTestId("job-reference-panel")).not.toBeNull();
    expect(document.activeElement).toBe(byTestId("job-reference-section-meetCriteria"));
    expect(scrollSpy).toHaveBeenCalled();

    // Already open: the DECLINE handle re-lands without a reopen or re-read.
    await click(byTestId("job-reference-source-dec-1"));
    expect(referenceLoadCount).toBe(1);
    expect(document.activeElement).toBe(byTestId("job-reference-section-declineCriteria"));
  });

  it("scrolls immediately with prefetched data and focuses the section on the next frame without stopping on Close", async () => {
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;
    await mount(JOB, { withCriteria: true, prefetch: true });
    await resolveReference(JOB, { view: fullView() });
    expect(byTestId("job-reference-open")?.getAttribute("data-reference-warm")).toBe("true");

    const meetHandle = byTestId("job-reference-source-meet-1");
    await act(async () => {
      meetHandle?.focus();
    });
    const focused: (EventTarget | null)[] = [];
    const record = (event: FocusEvent) => focused.push(event.target);
    document.addEventListener("focusin", record);
    await click(meetHandle);

    // The opening's own commit: the section is already scrolled to, and the
    // focus has not left the pressed handle.
    const section = byTestId("job-reference-section-meetCriteria");
    expect(section).not.toBeNull();
    expect(scrollSpy.mock.contexts).toContain(section);
    expect(document.activeElement).toBe(meetHandle);

    await openFocusTick();
    document.removeEventListener("focusin", record);
    expect(document.activeElement).toBe(section);
    expect(focused).toEqual([section]);
  });

  it("focuses Close on reopening from the trigger without scrolling back to a previous prefetched jump", async () => {
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;
    await mount(JOB, { withCriteria: true, prefetch: true });
    await resolveReference(JOB, { view: fullView() });

    await click(byTestId("job-reference-source-dec-1"));
    await openFocusTick();
    expect(document.activeElement).toBe(byTestId("job-reference-section-declineCriteria"));
    const landings = scrollSpy.mock.calls.length;
    expect(landings).toBeGreaterThan(0);

    await key(byTestId("job-reference-panel") as HTMLElement, "Escape");
    expect(byTestId("job-reference-panel")).toBeNull();

    await openPanel();
    await openFocusTick();
    expect(document.activeElement).toBe(byTestId("slide-over-close"));
    expect(scrollSpy.mock.calls.length).toBe(landings);
  });

  it("focuses Close with an inline missing-job message when a prefetched source is unavailable", async () => {
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;
    await mount(JOB, { withCriteria: true, prefetch: true });
    await resolveReference(JOB, { view: null });

    await click(byTestId("job-reference-source-meet-1"));
    await openFocusTick();

    expect(byTestId("job-reference-not-found")).not.toBeNull();
    expect(document.activeElement).toBe(byTestId("slide-over-close"));
    expect(scrollSpy).not.toHaveBeenCalled();
  });

  it("uses buttons with their own coarse pointer targets for section jumps", async () => {
    await mount(JOB, { withCriteria: true });

    for (const id of ["job-reference-source-meet-1", "job-reference-source-dec-1"]) {
      const handle = byTestId(id);
      expect(handle?.tagName).toBe("BUTTON");
      // The box is the element's own class, not a wrapper's.
      expect(handle?.classList.contains("coarse-hit-target")).toBe(true);
    }
  });

  it("reaches empty sections through persistent headings", async () => {
    Element.prototype.scrollIntoView = vi.fn();
    await mount(JOB, { withCriteria: true });

    await click(byTestId("job-reference-source-dec-1"));
    // declineCriteria is FILLED in fullView; empty the target instead.
    await resolveReference(JOB, {
      view: {
        ...fullView(),
        brief: {
          meetCriteria: "Experience operating distributed systems",
          declineCriteria: null,
          salaryLatitude: null,
          talkingPoints: null,
        },
      },
    });

    const section = byTestId("job-reference-section-declineCriteria");
    expect(section).not.toBeNull();
    expect(section?.textContent).toContain("未記入");
    expect(document.activeElement).toBe(section);
  });
});
