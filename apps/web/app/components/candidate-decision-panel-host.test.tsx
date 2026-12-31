// @vitest-environment jsdom
import { candidateDecisionDetailHref } from "../lib/candidate-home";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { JOB_POSTING_VERSION, jobPostingSchema, publicJobPostingView } from "@matchwire/schema";
import {
  createMemoryRouter,
  data,
  Link,
  Outlet,
  RouterProvider,
  useLocation,
  useLoaderData,
  useFetcher,
} from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { formatZonedShortDate } from "../lib/zoned-time";
import {
  armDecisionAckRevalidation,
  shouldRevalidateResidentRead,
} from "../lib/selection-revalidate";
import { shouldRevalidate as queueShouldRevalidate } from "../routes/decisions";
import { shouldRevalidate as detailShouldRevalidate } from "../routes/decision-detail";
import { decisionKindLabels } from "./candidate-journey-labels";
import {
  CANDIDATE_DECISIONS_PANEL_HOST,
  CANDIDATE_HOME_PANEL_HOST,
} from "./candidate-decision-panel-host";
import { DecisionUndoSender } from "./decision-undo-sender";
import { decideRefusalText } from "./decision-refusal-text";
import { byTestId } from "./kept-read.test-helper";
import { ListDetailPanel } from "./list-detail-panel";
import { panelOpenHref } from "./panel-params";
import { Toaster } from "./ui/toast";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const S1 = uuid(1);
const A1 = uuid(2);
const S2 = uuid(3);
const S3 = uuid(4);
const GONE = uuid(9);
const SLOT_OF: Record<string, string> = { [S1]: uuid(301), [S2]: uuid(303), [S3]: uuid(304) };
const JOB = uuid(101);
const JOB2 = uuid(102);

const jobFacts = () => ({
  title: "Backend Engineer",
  summary: null,
  occupations: [],
  published: true,
});

const slotView = (ref: string, jobTitle: string) => ({
  kind: "slot",
  decision: {
    kind: "slot",
    ref,
    waitingSince: "2026-07-20T00:00:00.000Z",
    subject: { companyName: "Scheduling Co.", jobTitle },
    agreementId: null,
    slots: [{ slotId: SLOT_OF[ref], startsAt: "2026-08-01T10:00:00.000Z", endsAt: null }],
  },
  jobTitle,
  job: jobFacts(),
  jobId: JOB,
  availabilitySlots: [],
  timeZone: "Asia/Tokyo",
  leadTime: null,
});

const continueView = (ref: string) => ({
  kind: "continue",
  decision: {
    kind: "continue",
    ref,
    waitingSince: "2026-07-19T00:00:00.000Z",
    subject: { companyName: "Interview Co.", jobTitle: "Backend Engineer" },
    jobId: JOB2,
    slotId: uuid(202),
  },
  job: jobFacts(),
  prefs: {},
});

const VIEWS: Record<string, unknown> = {
  [S1]: slotView(S1, "Schedule role A"),
  [A1]: continueView(A1),
  [S2]: slotView(S2, "Schedule role B"),
  [S3]: slotView(S3, "Schedule role C"),
};

const ROWS = [`slot:${S1}`, `continue:${A1}`, `slot:${S2}`];

const JOB_MATCH = uuid(201);
const JOB_PAUSED = uuid(202);
const MATCH_POSTING = publicJobPostingView(
  jobPostingSchema.parse({
    schemaVersion: JOB_POSTING_VERSION,
    title: "SRE",
    description: "Keep the weather data delivery service reliable.",
    hiringOrganization: { name: "Aoba Instruments Ltd." },
  }),
);
const MATCH_VIEW = {
  kind: "match",
  jobId: JOB_MATCH,
  title: "SRE",
  organizationName: "Aoba Instruments Ltd.",
  posting: MATCH_POSTING,
  companyIntro: "We build reliable observation data infrastructure.",
  otherJobs: [],
};
const PAUSED_VIEW = {
  kind: "match-face",
  face: "paused",
  title: "Paused job",
  organizationName: "Paused Co.",
};

/** The rows the hosting list walks — the queue's by default; a test may seat a match card. */
let activeRows: readonly string[] = ROWS;

function QueueHost() {
  const location = useLocation();
  const loaded = useLoaderData() as { rows: readonly string[] };
  const window = useFetcher({ key: "candidate-window" });
  const search = new URLSearchParams(location.search);
  return (
    <main>
      <ul data-testid="host-list">
        {loaded.rows.map((value) => (
          <li key={value}>
            <Link
              to={panelOpenHref(location.pathname, search, value)}
              preventScrollReset
              data-testid={`door-${value}`}
            >
              {value}
            </Link>
          </li>
        ))}
      </ul>
      <button type="button" data-testid="window-load" onClick={() => window.load("/window")}>
        Read
      </button>
      <ListDetailPanel
        accept={["decision"]}
        rows={{ decision: loaded.rows }}
        host={CANDIDATE_DECISIONS_PANEL_HOST}
      />
    </main>
  );
}

function HomeHost() {
  return (
    <main>
      <ul data-testid="home-list">
        <li>{`match:${JOB_MATCH}`}</li>
      </ul>
      <ListDetailPanel
        accept={["decision"]}
        rows={{ decision: [`match:${JOB_MATCH}`] }}
        host={CANDIDATE_HOME_PANEL_HOST}
      />
    </main>
  );
}

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
let received: Record<string, unknown>[];
// A realm redirect during a panel read would navigate the entire page.
let panelReads: URLSearchParams[];
/** The pathname of every job page read — the match panel's target. */
let panelReadPaths: string[];
let refuseNext: boolean;
let answerGate: Promise<void> | null = null;
let windowGate: Promise<void> | null = null;
let listGate: Promise<void> | null = null;
let detailGate: Promise<void> | null = null;

async function mount(initialEntry: string, rows: readonly string[] = ROWS): Promise<void> {
  received = [];
  panelReads = [];
  panelReadPaths = [];
  refuseNext = false;
  answerGate = null;
  windowGate = null;
  listGate = null;
  detailGate = null;
  activeRows = rows;
  router = createMemoryRouter(
    [
      {
        path: "/",
        element: (
          <>
            <Outlet />
            <DecisionUndoSender />
            <Toaster />
          </>
        ),
        children: [
          {
            path: "decisions",
            Component: QueueHost,
            loader: async () => {
              if (listGate !== null) await listGate;
              return { rows: [...activeRows] };
            },
            shouldRevalidate: queueShouldRevalidate,
            action: async ({ request }) => {
              received.push(Object.fromEntries((await request.formData()).entries()));
              if (answerGate !== null) await answerGate;
              if (refuseNext) {
                refuseNext = false;
                return { refused: "slot_cancelled" };
              }
              return { ok: true };
            },
          },
          {
            path: "decisions/:kind/:ref",
            shouldRevalidate: detailShouldRevalidate,
            loader: async ({ params, request }) => {
              panelReads.push(new URL(request.url).searchParams);
              if (detailGate !== null) await detailGate;
              return {
                realm: "candidate",
                view:
                  params.kind === "continue" || params.kind === "slot"
                    ? (VIEWS[params.ref as string] ?? null)
                    : null,
              };
            },
          },
          {
            path: "window",
            shouldRevalidate: shouldRevalidateResidentRead,
            loader: async () => {
              if (windowGate !== null) await windowGate;
              return { ok: true };
            },
          },
          { index: true, Component: HomeHost },
          {
            path: "search/:jobId",
            loader: ({ params, request }) => {
              const url = new URL(request.url);
              panelReads.push(url.searchParams);
              panelReadPaths.push(url.pathname);
              if (params.jobId === JOB_MATCH) return { realm: "candidate", view: MATCH_VIEW };
              if (params.jobId === JOB_PAUSED) return { realm: "candidate", view: PAUSED_VIEW };
              return data({ realm: "candidate", view: null }, { status: 404 });
            },
          },
        ],
      },
    ],
    { initialEntries: [initialEntry] },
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

const panelParam = () => new URLSearchParams(router.state.location.search).get("panel");
// The kind sentences come from the shared label catalog — never literals here.
const KIND_LABELS = decisionKindLabels(jaTestInstance().t);

function expectCardDrawsView() {
  const card = byTestId(`decision-card-slot-${S1}`);
  expect(card?.textContent).toContain("Scheduling Co.");
  expect(card?.textContent).toContain(
    jaTestInstance().t("decisions:card.waitingSince", {
      date: formatZonedShortDate(new Date("2026-07-20T00:00:00.000Z"), "Asia/Tokyo", "ja"),
    }),
  );
}

describe("candidate panel body with queue card and context (AC4)", () => {
  it("shows the slot card without its opener, the job card, posting link and evidence while preserving the list", async () => {
    await mount("/decisions");
    await click(byTestId(`door-slot:${S1}`));
    const panel = byTestId("list-detail-panel");
    expect(panel).not.toBeNull();
    expect(byTestId(`decision-card-slot-${S1}`)).not.toBeNull();
    // The card's own detail door is removed — the header door is the one door.
    expect(panel?.querySelector("[data-testid='decision-detail-link']")).toBeNull();
    expect(byTestId(`decision-slot-choose-${SLOT_OF[S1]}`)).not.toBeNull();
    expect(byTestId("view-posting-link")?.getAttribute("href")).toBe(
      `/search/${JOB}?from=decide&d=slot/${S1}`,
    );
    expect(byTestId("job-facts")).not.toBeNull();
    expect(byTestId("host-list")).not.toBeNull();
    expectCardDrawsView();
  });

  it("shows the continue card alongside the job card and posting link", async () => {
    await mount(`/decisions?panel=continue:${A1}`);
    expect(byTestId(`decision-card-continue-${A1}`)).not.toBeNull();
    expect(byTestId("decision-continue-accept")).not.toBeNull();
    expect(byTestId("view-posting-link")?.getAttribute("href")).toBe(
      `/search/${JOB2}?from=decide&d=continue/${A1}`,
    );
  });

  it("shows not found inside the panel for a null view without disturbing the list", async () => {
    await mount(`/decisions?panel=slot:${GONE}`);
    expect(byTestId("panel-not-found")).not.toBeNull();
    expect(byTestId("host-list")).not.toBeNull();
    expect(byTestId("panel-title")?.textContent).toBe(KIND_LABELS.slot);
  });

  it("rejects bare UUIDs and employer kinds in candidate panel URLs", async () => {
    await mount(`/decisions?panel=${S1}`);
    expect(byTestId("list-detail-panel")).toBeNull();
    await act(async () => {
      root.unmount();
    });
    container.remove();
    await mount(`/decisions?panel=advance:${S1}`);
    expect(byTestId("list-detail-panel")).toBeNull();
  });

  it("shows the list without opening or fetching the retired ?panel=meet:<uuid>", async () => {
    await mount(`/decisions?panel=meet:${S1}`);
    expect(byTestId("list-detail-panel")).toBeNull();
    expect(byTestId("panel-not-found")).toBeNull();
    expect(byTestId("host-list")).not.toBeNull();
    expect(panelReads).toEqual([]);
  });
});

describe("candidate panel header and navigation (AC5)", () => {
  it("shows the target, kind, counter and canonical page link and disables navigation at the ends", async () => {
    await mount("/decisions");
    await click(byTestId(`door-slot:${S1}`));
    expect(byTestId("panel-title")?.textContent).toBe("Schedule role A");
    expect(byTestId("panel-sentence")?.textContent).toBe(KIND_LABELS.slot);
    expect(byTestId("panel-position")?.textContent).toBe("1/3");
    expect((byTestId("panel-prev") as HTMLButtonElement).disabled).toBe(true);
    expect((byTestId("panel-next") as HTMLButtonElement).disabled).toBe(false);
    expect(panelReads.length).toBeGreaterThan(0);
    for (const read of panelReads) {
      expect(Object.fromEntries(read)).toEqual({ _panel: "1" });
    }
    expect(byTestId("slide-over-expand")?.getAttribute("href")).toBe(
      candidateDecisionDetailHref("slot", S1),
    );
  });

  it("uses j/k to cross kinds in display order and replaces the URL", async () => {
    await mount("/decisions");
    await click(byTestId(`door-slot:${S1}`));
    const panel = byTestId("list-detail-panel");
    if (panel === null) throw new Error("panel missing");
    await key(panel, "j");
    expect(panelParam()).toBe(`continue:${A1}`);
    expect(byTestId(`decision-card-continue-${A1}`)).not.toBeNull();
    expect(byTestId("panel-sentence")?.textContent).toBe(KIND_LABELS.continue);
    await key(panel, "j");
    expect(panelParam()).toBe(`slot:${S2}`);
    expect(byTestId("panel-title")?.textContent).toBe("Schedule role B");
    await key(panel, "k");
    expect(panelParam()).toBe(`continue:${A1}`);
  });
});

describe("automatic advance and undo after a panel decision (AC6)", () => {
  it.each([false, true])(
    "returns to the first entry after answering a direct link outside the list (read held=%s)",
    async (held) => {
      await mount(`/decisions?panel=continue:${A1}`, [`slot:${S1}`, `slot:${S2}`]);
      expect(byTestId("panel-position")?.textContent).toBe("—/2");
      let release: () => void = () => {};
      if (held) {
        windowGate = new Promise<void>((resolve) => {
          release = resolve;
        });
        listGate = windowGate;
        await click(byTestId("window-load"));
      }
      await click(byTestId("decision-continue-accept"));
      if (held) {
        expect(byTestId("panel-body")?.getAttribute("data-advance-held")).toBe("true");
        activeRows = [`slot:${S2}`];
        windowGate = null;
        listGate = null;
        await act(async () => {
          release();
        });
      }
      expect(panelParam()).toBe(`slot:${held ? S2 : S1}`);
      expect(received).toHaveLength(1);
    },
  );

  it("displays a prefetched successor outside the adjacent navigation range without waiting for a cold read", async () => {
    await mount(`/decisions?panel=continue:${A1}`, [
      `slot:${S1}`,
      `slot:${S3}`,
      `continue:${A1}`,
      `slot:${S2}`,
    ]);
    expect(byTestId("panel-body")?.getAttribute("data-walk-warm")).toBe("true");
    let answer: () => void = () => {};
    answerGate = new Promise<void>((resolve) => {
      answer = resolve;
    });
    await click(byTestId("decision-continue-accept"));
    activeRows = [`slot:${S2}`];
    await act(async () => {
      armDecisionAckRevalidation("poll");
      await router.revalidate();
    });
    let read: () => void = () => {};
    detailGate = new Promise<void>((resolve) => {
      read = resolve;
    });
    await act(async () => {
      answer();
    });
    expect(panelParam()).toBe(`slot:${S2}`);
    const cardPresentBeforeRead = byTestId(`decision-card-slot-${S2}`) !== null;
    const positionBeforeRead = byTestId("panel-position")?.textContent;
    detailGate = null;
    await act(async () => {
      read();
    });
    expect(cardPresentBeforeRead).toBe(true);
    expect(positionBeforeRead).toBe("1/1");
  });

  it.each([false, true])(
    "advances once to C when an earlier refresh removes A and B before the answer (read held=%s)",
    async (held) => {
      performance.clearMeasures();
      await mount(`/decisions?panel=continue:${A1}`, [...ROWS, `slot:${S3}`]);
      expect(byTestId("panel-position")?.textContent).toBe("2/4");
      let answer: () => void = () => {};
      answerGate = new Promise<void>((resolve) => {
        answer = resolve;
      });
      await click(byTestId("decision-continue-accept"));
      expect(received).toHaveLength(1);
      activeRows = [`slot:${S2}`, `slot:${S3}`];
      await act(async () => {
        armDecisionAckRevalidation("poll");
        await router.revalidate();
      });
      expect(byTestId("host-list")?.children).toHaveLength(2);
      expect(panelParam()).toBe(`continue:${A1}`);
      expect(byTestId("panel-position")?.textContent).toBe("—/2");
      let release: () => void = () => {};
      if (held) {
        windowGate = new Promise<void>((resolve) => {
          release = resolve;
        });
        await click(byTestId("window-load"));
      }
      await act(async () => {
        answer();
      });
      if (held) {
        expect(byTestId("panel-body")?.getAttribute("data-advance-held")).toBe("true");
        expect(panelParam()).toBe(`continue:${A1}`);
        windowGate = null;
        await act(async () => {
          release();
        });
      }
      expect(panelParam()).toBe(`slot:${S2}`);
      expect(byTestId("panel-position")?.textContent).toBe("1/2");
      expect(byTestId("panel-pending")).toBeNull();
      await act(async () => {
        armDecisionAckRevalidation("poll");
        await router.revalidate();
      });
      expect(panelParam()).toBe(`slot:${S2}`);
      expect(received).toHaveLength(1);
      expect(performance.getEntriesByName("mw:panel:advance", "measure")).toHaveLength(1);
    },
  );

  it.each(["successor", "empty", "manual", "close", "last"] as const)(
    "preserves pending list refreshes and user navigation: %s",
    async (scenario) => {
      const last = scenario === "last";
      await mount(
        `/decisions?panel=continue:${A1}`,
        last ? [ROWS[0]!, ROWS[1]!] : [...ROWS, `slot:${S3}`],
      );
      let release: () => void = () => {};
      windowGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      listGate = windowGate;
      await click(byTestId("window-load"));
      await click(byTestId("decision-continue-accept"));
      expect(byTestId("panel-body")?.getAttribute("data-advance-held")).toBe("true");
      expect(panelParam()).toBe(`continue:${A1}`);
      if (scenario === "manual") await click(byTestId("panel-next"));
      if (scenario === "close") {
        await click(byTestId("slide-over-close"));
      }
      activeRows = scenario === "empty" || last ? [] : [`slot:${S3}`];
      windowGate = null;
      listGate = null;
      await act(async () => {
        release();
      });
      const expected =
        scenario === "manual" ? `slot:${S2}` : scenario === "successor" ? `slot:${S3}` : null;
      expect(panelParam()).toBe(expected);
      if (scenario === "successor") expect(byTestId("panel-position")?.textContent).toBe("1/1");
      await act(async () => {});
      expect(panelParam()).toBe(expected);
      expect(received).toHaveLength(1);
    },
  );

  it("advances on acknowledgement and closes the last panel, removing it from the URL", async () => {
    await mount("/decisions");
    await click(byTestId(`door-slot:${S1}`));
    await click(byTestId(`decision-slot-choose-${SLOT_OF[S1]}`));
    expect(panelParam()).toBe(`continue:${A1}`);
    await click(byTestId("decision-continue-accept"));
    expect(panelParam()).toBe(`slot:${S2}`);
    await click(byTestId(`decision-slot-choose-${SLOT_OF[S2]}`));
    expect(byTestId("list-detail-panel")).toBeNull();
    expect(panelParam()).toBeNull();
    expect(received.map((form) => form.chooseSlotId ?? form.verdict)).toEqual([
      SLOT_OF[S1],
      "continue",
      SLOT_OF[S2],
    ]);
  });

  it("restores the card on refusal without advancing to another target", async () => {
    await mount(`/decisions?panel=slot:${S1}`);
    refuseNext = true;
    await click(byTestId(`decision-slot-choose-${SLOT_OF[S1]}`));
    expect(panelParam()).toBe(`slot:${S1}`);
    expect(byTestId(`decision-card-slot-${S1}`)).not.toBeNull();
    const refusal = decideRefusalText(
      jaTestInstance().getFixedT(null, "decisions"),
      "slot_cancelled",
    );
    expect(document.body.textContent).toContain(refusal);
    await act(async () => {
      armDecisionAckRevalidation("poll");
      await router.revalidate();
    });
    expect(panelParam()).toBe(`slot:${S1}`);
    expect(document.body.textContent).toContain(refusal);
    expect(received).toHaveLength(1);
  });

  it("keeps the undo sender available after advancing and sends the inverse action", async () => {
    await mount(`/decisions?panel=slot:${S1}`);
    await click(byTestId(`decision-slot-choose-${SLOT_OF[S1]}`));
    expect(panelParam()).toBe(`continue:${A1}`);
    const undoButton = Array.from(document.querySelectorAll("button")).find(
      (button) => button.textContent === "取り消す",
    );
    expect(undoButton).not.toBeUndefined();
    await click(undoButton ?? null);
    const last = received.at(-1);
    expect(last).toMatchObject({
      _action: "decide",
      kind: "slot",
      slotOp: "respond",
      respondSlotId: SLOT_OF[S1],
      response: "declined",
    });
    // The walk is undisturbed by the delivery.
    expect(panelParam()).toBe(`continue:${A1}`);
  });
});

describe("read-only job posting in the match panel", () => {
  it("loads /search/<JOB>?_panel=1 for /decisions?panel=match:<JOB> with title, company, posting and expand link, preserving the list without card actions", async () => {
    await mount(`/decisions?panel=match:${JOB_MATCH}`, [`match:${JOB_MATCH}`, `slot:${S1}`]);
    const panel = byTestId("list-detail-panel");
    expect(panel).not.toBeNull();
    expect(panelReadPaths).toContain(`/search/${JOB_MATCH}`);
    for (const read of panelReads) {
      expect(Object.fromEntries(read)).toEqual({ _panel: "1" });
    }
    expect(byTestId("panel-title")?.textContent).toBe("SRE");
    expect(byTestId("panel-sentence")?.textContent).toBe("Aoba Instruments Ltd.");
    expect(panel?.querySelector("[data-testid='posting-description']")).not.toBeNull();
    expect(panel?.querySelector("[data-testid='posting-company-about']")).not.toBeNull();
    expect(panel?.querySelector("[data-testid^='decision-card-match-']")).toBeNull();
    expect(panel?.querySelector("[data-testid='decision-detail-link']")).toBeNull();
    expect(panel?.querySelector("[data-testid='decision-match-interest']")).toBeNull();
    expect(panel?.querySelector("[data-testid='decision-match-pass']")).toBeNull();
    expect(byTestId("slide-over-expand")?.getAttribute("href")).toBe(`/search/${JOB_MATCH}`);
    expect(byTestId("panel-position")?.textContent).toBe("1/2");
    expect(byTestId("host-list")).not.toBeNull();
  });

  it("shows the inactive job state from D-084 with its title and no actions", async () => {
    await mount(`/decisions?panel=match:${JOB_PAUSED}`, [`match:${JOB_PAUSED}`]);
    expect(byTestId("panel-job-paused")).not.toBeNull();
    expect(byTestId("search-job-face-browse")).toBeNull();
    expect(byTestId("panel-title")?.textContent).toBe("Paused job");
    expect(byTestId("panel-sentence")?.textContent).toBe("Paused Co.");
  });

  it("shows a panel-local 404 for a null view while preserving the list", async () => {
    await mount(`/decisions?panel=match:${GONE}`, [`match:${GONE}`]);
    expect(panelReadPaths).toEqual([`/search/${GONE}`]);
    expect(byTestId("panel-not-found")).not.toBeNull();
    expect(byTestId("panel-title")?.textContent).toBe(KIND_LABELS.match);
    expect(byTestId("host-list")).not.toBeNull();
  });

  it("opens home match panels without fetching or opening slot panels (AC5)", async () => {
    await mount(`/?panel=match:${JOB_MATCH}`);
    expect(byTestId("list-detail-panel")).not.toBeNull();
    expect(byTestId("panel-title")?.textContent).toBe("SRE");
    expect(byTestId("posting-description")).not.toBeNull();
    expect(byTestId("home-list")).not.toBeNull();
    await act(async () => {
      root.unmount();
    });
    container.remove();
    await mount(`/?panel=slot:${S1}`);
    expect(byTestId("list-detail-panel")).toBeNull();
    expect(byTestId("home-list")).not.toBeNull();
    expect(panelReads).toEqual([]);
  });
});
