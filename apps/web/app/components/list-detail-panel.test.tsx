// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { listDetailPanelPausedPoint } from "@matchwire/edition";
import { act, useLayoutEffect, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import {
  createMemoryRouter,
  data,
  Link,
  RouterProvider,
  useFetcher,
  useFetchers,
  useLoaderData,
  useLocation,
  useSubmit,
} from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import {
  armDecisionAckRevalidation,
  isArmedPanelAckPass,
  shouldRevalidateIgnoringSelection,
  shouldRevalidateResidentRead,
} from "../lib/selection-revalidate";
import { shouldRevalidate as candidateDetailShouldRevalidate } from "../routes/candidate-detail";
import { shouldRevalidate as decisionDetailShouldRevalidate } from "../routes/decision-detail";
import { shouldRevalidate as jobReferenceShouldRevalidate } from "../routes/job-reference";
import type { CandidateRoomView } from "./candidate-room/types";
import {
  ASSESSMENT_AXES,
  ASSESSMENT_VERDICT_KEYS,
  assessmentAxisLabels,
  assessmentVerdictLabels,
} from "./assessment-labels";
import { byTestId } from "./kept-read.test-helper";
import { ListDetailPanel, walkTargets } from "./list-detail-panel";
import { NAV_PROGRESS_FOCUS_SINK_ATTR } from "./navigation-progress";
import { settleOverlayOpenFocus, settleReturnedFocus } from "./ui/overlay-open-focus.test-helper";
import { PANEL_LATENCY_BUDGET_MS } from "./panel-latency";
import { panelDoorTaken } from "../lib/panel-door";
import { panelOpenHref } from "./panel-params";
import { toast } from "./ui/toast";
import { unpressable } from "../testing/unpressable";

vi.mock("./ui/toast", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ui/toast")>();
  return { ...actual, toast: vi.fn() };
});

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const table = vi.hoisted(() => ({ components: {} as Record<string, unknown> }));
vi.mock("../edition-web-fragment-table", () => ({
  get editionWebFragmentComponents() {
    return table.components;
  },
}));

/** The props the fake fragment was handed, one entry per render. */
const handed: object[] = [];

/** A fake fragment at the paused point: records what the page handed it and stands as a paragraph. */
function PausedFragment(props: object) {
  handed.push(props);
  return <p data-testid="test-ee-fragment" />;
}

/** The table of a build made without a module: the file as it is. */
async function communityTable(): Promise<void> {
  const actual = await vi.importActual<typeof import("../edition-web-fragment-table")>(
    "../edition-web-fragment-table",
  );
  table.components = actual.editionWebFragmentComponents;
}

/** The organization's pools the room offers to add to (none by default). */
let panelPools: { id: string; name: string }[] = [];
/** The room's proposal picker rows (none by default). */
let panelProposal: CandidateRoomView["proposal"] = [];
/** A gate the next room write waits on before answering — holds the post fetcher in flight. */
let handGate: Promise<void> | null = null;
/** Every room write body the stub action received. */
let handBodies: Record<string, string>[] = [];
/** The stub server's watchlist: `star`/`unstar` flip it, and the read answers from it. */
let starred = new Set<string>();

const CAND_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CAND_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CAND_C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const GONE = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const JOB = "12345678-1234-4123-8123-123456789012";
const DEC_1 = "11111111-1111-4111-8111-111111111111";
const DEC_2 = "22222222-2222-4222-8222-222222222222";
const DEC_ACCEPTED = "33333333-3333-4333-8333-333333333333";
const DEC_REPLY = "44444444-4444-4444-8444-444444444444";
/** An evaluation request waiting on someone other than the reader. */
const DEC_EVALUATE = "66666666-6666-4666-8666-666666666666";
/** A third applied decision — the walks that need a row past DEC_2 list it. */
const DEC_4 = "55555555-5555-4555-8555-555555555555";

const ASSESSMENT = {
  occupation: "match",
  location: "inside",
  salary: "outside",
  workstyle: "no_condition",
  employment: "match",
} as const;

function candidateView(personId: string, name: string): CandidateRoomView {
  return {
    personId,
    kind: "identified",
    name,
    avatarUrl: null,
    work: [],
    skills: [],
    intent: { mobility: "actively_looking" },
    preferences: { desiredOccupations: [], desiredSalaryRows: [] },
    poolContext: { watchlist: starred.has(personId) ? [personId] : [], pools: [...panelPools] },
    evaluation: null,
    itemEvaluations: [],
    verification: { canVerify: false, claims: [], badges: {} },
    isStaff: false,
    isSelf: false,
    job: {
      jobId: JOB,
      title: "SRE Lead",
      assessment: ASSESSMENT,
      reading: "even",
      conditions: { occupations: [], anywhere: false },
      interest: { interested: false, mutual: false, formed: true },
      // A stored fit report — the header band's second line reads it.
      fit: {
        kind: "ready",
        fit: {
          reading: "even",
          supports: 2,
          unknown: 1,
          briefVersion: 1,
          profileVersion: 1,
          generatedAt: "2026-07-28T06:00:00.000Z",
          judgments: [
            {
              id: "meet-1",
              kind: "meet",
              text: "Can explain design decisions",
              verdict: "supports",
              evidence: "Provided.",
            },
          ],
        },
      },
    },
    jobOptions: [],
    proposal: [...panelProposal],
    proposalTerms: null,
    requestForm: { members: [], jobs: [] },
    openRequest: null,
    requested: false,
    materials: [],
  } as unknown as CandidateRoomView;
}

// Switching to another job must invalidate references to the first job.
const JOB_2 = "22222222-1234-4123-8123-123456789012";

const advanceDecision = (ref: string, candidateName: string, jobId: string = JOB) => ({
  kind: "advance" as const,
  ref,
  state: "applied" as const,
  waitingSince: new Date("2026-07-20T00:00:00Z"),
  subject: { candidateName, jobTitle: "SRE Lead", personId: CAND_A },
  jobId,
  addressees: [{ personId: CAND_A, name: "Hana Staff" }],
});

const ADVANCE_VERDICT = {
  assessment: ASSESSMENT,
  reading: "even" as const,
  fit: { kind: "pending" as const },
  profile: { label: null, work: [], skills: [] },
};

/** A subjectless reply thread — the jobId-null decision (no reference supply). */
const replyDecision = (ref: string) => ({
  kind: "reply" as const,
  ref,
  waitingSince: new Date("2026-07-20T00:00:00Z"),
  jobId: null,
  addressees: [{ personId: CAND_A, name: "Hana Staff" }],
  subject: { candidateName: "Taro Candidate", personId: null, jobTitle: null },
  latestMessageAt: new Date("2026-07-20T00:00:00Z"),
  preview: "I have just one question",
});

const evaluateDecision = (ref: string) => ({
  kind: "evaluate" as const,
  ref,
  waitingSince: new Date("2026-07-20T00:00:00Z"),
  jobId: null,
  addressees: [{ personId: CAND_B, name: "Jiro Reviewer" }],
  subject: { candidateName: "Taro Candidate", personId: CAND_A, jobTitle: null },
  itemCount: 1,
  evaluatedCount: 0,
});

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;

/** Deferred candidate loads, keyed by personId — resolve to finish a read. */
const pending = new Map<string, (view: CandidateRoomView | null) => void>();
let referenceLoadCount = 0;
/** Candidate-read log in load order — the prefetch-order and re-load pins. */
let candidateLoads: string[] = [];
/** While set, the decision queue's own loader stays open — a held post-ack refresh. */
let hostListGate: Promise<void> | null = null;
/** How many times the decision queue's own loader started. */
let hostListLoads = 0;
/** While set, a decision read (of the refs in `detailGateRefs`; null = every ref) stays open. */
let detailGate: Promise<void> | null = null;
let detailGateRefs: readonly string[] | null = null;
/** While set, the job reference read stays open. */
let referenceGate: Promise<void> | null = null;
/** While set, the resident window's read stays open. */
let windowGate: Promise<void> | null = null;
/** Refs whose decision read answers as a read that never arrived (the route's `clientLoader` shape). */
let detailFailRefs: readonly string[] = [];
/** Whether the decision host accepts a candidate selection too — a card's person door then steps the panel over. */
let hostAcceptsCandidate = false;
/** Decision-read log in load order — the ref each read asked for. */
let decisionLoads: string[] = [];
let windowLoadCount = 0;
/** Refs the harness action settled: their read answers the fold from then on, as the real loader does. */
let settledRefs = new Set<string>();
/**
 * The decision list's rows when the host reads them from its loader — the
 * action drops the decided row, as the real queue does. null keeps the static
 * two-row list.
 */
let liveRows: string[] | null = null;
/** Whether the decision host keeps a window a decision can change resident (the chat window's shape). */
let hostWindow = false;
/** While set, the decision write's answer stays out. */
let decideGate: Promise<void> | null = null;
let refuseDecisions = false;
/** Whether the router runs with a dataStrategy, as framework mode installs one. */
let frameworkDataStrategy = false;
/** An urgent re-render of the decision host, outside any router update. */
let bumpHost: () => void = () => {};
/** Runs in the decision host's layout effect: after a commit is drawn, before the kernel's effects. */
let onHostCommit: (() => void) | null = null;
/** Starts the resident window's read from outside any press. */
let loadWindow: () => void = () => {};
/** Sends a row's own write from outside any press. */
let writeRow: () => void = () => {};
/** The fetchers each render of the decision host saw, as `method:state` joined by commas. */
const hostRenders: string[] = [];
/** Whether the decision read answers as an evaluator's (D-191): the settled fold then has no history door. */
let evaluatorRead = false;
/** Whether the candidate read answers the zero-credit fold instead of the room. */
let pausedRead = false;

function CandidateListHost() {
  const location = useLocation();
  const search = new URLSearchParams(location.search);
  const rows = [CAND_A, CAND_B, CAND_C];
  return (
    <main>
      <ul data-testid="host-list">
        {rows.map((id) => (
          <li key={id}>
            <Link
              to={panelOpenHref(location.pathname, search, id)}
              preventScrollReset
              data-testid={`door-${id}`}
            >
              {id}
            </Link>
          </li>
        ))}
      </ul>
      <ListDetailPanel accept={["candidate"]} rows={{ candidate: rows }} candidateJobId={JOB} />
    </main>
  );
}

/** A job-less pool list: no `?job=` context — the panel gets no reference supply. */
function PoolPlainHost() {
  const location = useLocation();
  const search = new URLSearchParams(location.search);
  const rows = [CAND_A, CAND_B];
  return (
    <main>
      <ul data-testid="host-list">
        {rows.map((id) => (
          <li key={id}>
            <Link
              to={panelOpenHref(location.pathname, search, id)}
              preventScrollReset
              data-testid={`door-${id}`}
            >
              {id}
            </Link>
          </li>
        ))}
      </ul>
      <ListDetailPanel accept={["candidate"]} rows={{ candidate: rows }} />
    </main>
  );
}

/** A reply-only decision list: the jobId-null arm (no reference supply). */
function DecisionReplyHost() {
  const location = useLocation();
  const search = new URLSearchParams(location.search);
  return (
    <main>
      <ListDetailPanel accept={["decision"]} rows={{ decision: [`reply:${DEC_REPLY}`] }} />
      <Link
        to={panelOpenHref(location.pathname, search, `reply:${DEC_REPLY}`)}
        preventScrollReset
        data-testid={`door-reply:${DEC_REPLY}`}
      >
        reply
      </Link>
    </main>
  );
}

/** A window a decision can change, kept resident OUTSIDE the kernel (the chat window's shape). */
function ResidentWindow() {
  const fetcher = useFetcher<{ n: number }>({ key: "resident:window" });
  loadWindow = () => void fetcher.load("/messages/t/window");
  return (
    <button
      type="button"
      data-testid="window-load"
      onClick={() => fetcher.load("/messages/t/window")}
    >
      {String(fetcher.data?.n ?? "-")}
    </button>
  );
}

/**
 * A write made on the list itself, outside the panel: a row's own hand through
 * a fetcher (a card's answer, a quick rating) and a page form.
 */
function RowWrites() {
  const fetcher = useFetcher();
  const submit = useSubmit();
  const body = { candidacyId: DEC_1 };
  writeRow = () => void fetcher.submit(body, { method: "post", action: "/org/decisions" });
  return (
    <>
      <button
        type="button"
        data-testid="row-write"
        onClick={() => fetcher.submit(body, { method: "post", action: "/org/decisions" })}
      >
        row write
      </button>
      <button
        type="button"
        data-testid="row-form-write"
        onClick={() => submit(body, { method: "post", preventScrollReset: true })}
      >
        row form write
      </button>
    </>
  );
}

function DecisionListHost() {
  const location = useLocation();
  const search = new URLSearchParams(location.search);
  const loaded = useLoaderData() as { rows: string[] } | null;
  const rows = loaded?.rows ?? [`advance:${DEC_1}`, `advance:${DEC_2}`];
  const [, setTick] = useState(0);
  bumpHost = () => setTick((tick) => tick + 1);
  hostRenders.push(
    useFetchers()
      .map((f) => `${f.formMethod ?? "read"}:${f.state}`)
      .join(","),
  );
  useLayoutEffect(() => {
    onHostCommit?.();
  });
  return (
    <main>
      <ul data-testid="host-list">
        {rows.map((value) => (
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
      {hostWindow ? <ResidentWindow /> : null}
      <RowWrites />
      <ListDetailPanel
        accept={hostAcceptsCandidate ? ["decision", "candidate"] : ["decision"]}
        rows={hostAcceptsCandidate ? { decision: rows, candidate: [CAND_A] } : { decision: rows }}
        advanceVerdicts={{
          [DEC_1]: ADVANCE_VERDICT,
          [DEC_2]: ADVANCE_VERDICT,
          [DEC_4]: ADVANCE_VERDICT,
        }}
      />
    </main>
  );
}

const NAMES: Record<string, string> = {
  [CAND_A]: "Taro Candidate",
  [CAND_B]: "Jiro Candidate",
  [CAND_C]: "Saburo Candidate",
};

function resolveContextJob(request: Request, view: CandidateRoomView) {
  const contextJob = new URL(request.url).searchParams.get("job");
  if (contextJob === null) {
    (view as { job: unknown }).job = null;
  }
}

async function mount(initialEntry: string, options: { deferred?: boolean } = {}): Promise<void> {
  router = createMemoryRouter(
    [
      { path: "/pools/:poolId", Component: CandidateListHost },
      { path: "/pool-plain", Component: PoolPlainHost },
      {
        // The shell above the list re-reads on every answered submission,
        // a refused one too (`layouts/staff-shell.tsx`).
        id: "shell",
        loader: async () => ({ at: Symbol("shell") }),
        shouldRevalidate: ({ actionResult, defaultShouldRevalidate }) =>
          actionResult !== undefined || defaultShouldRevalidate,
        children: [
          {
            // One route for every `/org/<queue>`: a move between two of them is a
            // move to another PAGE that keeps this host, and its kernel, mounted.
            path: "/org/:queue",
            Component: DecisionListHost,
            action: async ({ request }) => {
              // The decided row leaves the queue, and its read answers the fold.
              const ref = String((await request.formData()).get("candidacyId") ?? "");
              if (decideGate !== null) await decideGate;
              if (refuseDecisions) return data({ ok: false }, { status: 400 });
              settledRefs.add(ref);
              if (liveRows !== null) liveRows = liveRows.filter((row) => row !== `advance:${ref}`);
              return { ok: true };
            },
            loader: async () => {
              hostListLoads += 1;
              if (hostListGate !== null) await hostListGate;
              return liveRows === null ? null : { rows: [...liveRows] };
            },
            shouldRevalidate: shouldRevalidateIgnoringSelection,
          },
        ],
      },
      {
        path: "/messages/:threadId/window",
        shouldRevalidate: shouldRevalidateResidentRead,
        loader: async () => {
          windowLoadCount += 1;
          if (windowGate !== null) await windowGate;
          return { n: windowLoadCount };
        },
      },
      { path: "/decisions-reply", Component: DecisionReplyHost },
      {
        path: "/candidates/:personId",
        // The shipped route's predicate, composed as it ships (resident read
        // over the settings veto): the harness measures the product's consult.
        shouldRevalidate: candidateDetailShouldRevalidate,
        action: async ({ request, params }) => {
          const form = await request.formData();
          const body: Record<string, string> = {};
          for (const [name, value] of form.entries()) {
            if (typeof value === "string") body[name] = value;
          }
          handBodies.push(body);
          if (handGate !== null) {
            const gate = handGate;
            handGate = null;
            await gate;
          }
          // The real action echoes the completed hand (the toast's material)
          // and flips the server's watchlist, which the next read answers from.
          if (body._action === "star" || body._action === "unstar") {
            const personId = params.personId as string;
            if (body._action === "star") starred.add(personId);
            else starred.delete(personId);
            return { ok: true, hand: { verb: body._action } };
          }
          if (body._action === "add-to-pool") {
            return { ok: true, hand: { verb: "add-to-pool", poolId: body.poolId } };
          }
          if (body._action === "propose") {
            return { ok: true, proposed: [{ jobId: body.jobIds, state: "waiting" }] };
          }
          return { ok: true };
        },
        loader: async ({ params, request }) => {
          const personId = params.personId as string;
          candidateLoads.push(personId);
          if (options.deferred === true) {
            const view = await new Promise<CandidateRoomView | null>((resolve) => {
              pending.set(personId, resolve);
            });
            return { metaTitle: "x", view };
          }
          if (pausedRead) return { metaTitle: "x", view: { kind: "paused", job: null } };
          const name = NAMES[personId];
          if (name === undefined) return { metaTitle: "x", view: null };
          const view = candidateView(personId, name);
          // Without a job in the query string, the room has no reference to show.
          resolveContextJob(request, view);
          return { metaTitle: "x", view };
        },
      },
      {
        path: "/jobs/:jobId/reference",
        shouldRevalidate: jobReferenceShouldRevalidate,
        loader: async () => {
          referenceLoadCount += 1;
          if (referenceGate !== null) await referenceGate;
          return { view: null };
        },
      },
      {
        path: "/org/decisions/:kind/:ref",
        shouldRevalidate: decisionDetailShouldRevalidate,
        loader: async ({ params }) => {
          const ref = params.ref as string;
          decisionLoads.push(ref);
          if (detailGate !== null && (detailGateRefs === null || detailGateRefs.includes(ref))) {
            await detailGate;
          }
          if (detailFailRefs.includes(ref)) return { readFailed: true };
          return decisionAnswer(ref);
        },
      },
    ],
    {
      initialEntries: [initialEntry],
      // Framework mode installs a dataStrategy, which takes every navigation
      // off the router's no-loader short cut — the landing then aborts the
      // older loads, as it does in the shipped app.
      ...(frameworkDataStrategy && {
        dataStrategy: async ({ matches }) => {
          const loading = matches.filter((match) => match.shouldLoad);
          const entries = await Promise.all(
            loading.map(async (match) => [match.route.id, await match.resolve()] as const),
          );
          return Object.fromEntries(entries);
        },
      }),
    },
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

/** The decision read's answer: the settled fold for a ref the action decided, the card otherwise. */
function decisionAnswer(ref: string) {
  return {
    realm: "staff",
    metaTitle: "x",
    isAddressee: ref !== DEC_EVALUATE,
    isEvaluator: evaluatorRead,
    timeZone: null,
    view: settledRefs.has(ref)
      ? {
          kind: "fold",
          fold: {
            kind: "fold",
            decisionKind: "advance",
            title: "Taro Candidate",
            subtitle: null,
            state: { family: "candidacy", state: "screening_passed", lastTransition: null },
            room: null,
          },
        }
      : ref === DEC_1 || ref === DEC_2 || ref === DEC_4
        ? {
            kind: "advance",
            decision: advanceDecision(ref, "Taro Candidate", ref === DEC_2 ? JOB_2 : JOB),
            transitions: [{ occurredAt: "2026-07-20T00:00:00.000Z", toState: "applied" }],
            verdict: ADVANCE_VERDICT,
          }
        : ref === DEC_ACCEPTED
          ? {
              kind: "advance",
              decision: {
                ...advanceDecision(DEC_ACCEPTED, "Shiro Candidate"),
                state: "accepted" as const,
              },
              transitions: [{ occurredAt: "2026-07-20T00:00:00.000Z", toState: "accepted" }],
              verdict: ADVANCE_VERDICT,
            }
          : ref === DEC_REPLY
            ? { kind: "reply", decision: replyDecision(DEC_REPLY) }
            : ref === DEC_EVALUATE
              ? { kind: "evaluate", decision: evaluateDecision(DEC_EVALUATE) }
              : null,
  };
}

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  await settleReturnedFocus();
  pending.clear();
  referenceLoadCount = 0;
  candidateLoads = [];
  hostListGate = null;
  hostListLoads = 0;
  detailGate = null;
  detailGateRefs = null;
  detailFailRefs = [];
  hostAcceptsCandidate = false;
  referenceGate = null;
  windowGate = null;
  decisionLoads = [];
  windowLoadCount = 0;
  settledRefs = new Set();
  liveRows = null;
  hostWindow = false;
  decideGate = null;
  refuseDecisions = false;
  frameworkDataStrategy = false;
  hostRenders.length = 0;
  onHostCommit = null;
  evaluatorRead = false;
  pausedRead = false;
  table.components = {};
  handed.length = 0;
  panelPools = [];
  panelProposal = [];
  handGate = null;
  handBodies = [];
  starred = new Set();
  vi.mocked(toast).mockClear();
});

/** Tear the mounted tree down and mount anew with a clean load log. */
async function mountFresh(initialEntry: string): Promise<void> {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  candidateLoads = [];
  await mount(initialEntry);
}

async function click(el: HTMLElement | null): Promise<void> {
  if (el === null) throw new Error("click target missing");
  await act(async () => {
    el.click();
  });
}

async function key(target: HTMLElement, keyName: string): Promise<void> {
  await act(async () => {
    // cancelable: real keydown events are — Radix's escape suppression
    // (preventDefault) is a no-op on a non-cancelable synthetic event.
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key: keyName, bubbles: true, cancelable: true }),
    );
  });
}

describe("opening with push, stepping with replace and closing with parameter removal (AC1)", () => {
  it("preserves the query on push, replaces on navigation and removes only panel on Escape", async () => {
    await mount("/pools/p-1?filter=evaluated&selected=a&selected=b");
    await click(byTestId(`door-${CAND_A}`));
    expect(router.state.historyAction).toBe("PUSH");
    let params = new URLSearchParams(router.state.location.search);
    expect(params.get("panel")).toBe(CAND_A);
    expect(params.get("filter")).toBe("evaluated");
    expect(params.getAll("selected")).toEqual(["a", "b"]);

    await click(byTestId("panel-next"));
    expect(router.state.historyAction).toBe("REPLACE");
    params = new URLSearchParams(router.state.location.search);
    expect(params.get("panel")).toBe(CAND_B);
    expect(params.getAll("selected")).toEqual(["a", "b"]);

    const content = byTestId("list-detail-panel");
    if (content === null) throw new Error("panel missing");
    await key(content, "Escape");
    expect(router.state.historyAction).toBe("REPLACE");
    params = new URLSearchParams(router.state.location.search);
    expect(params.get("panel")).toBeNull();
    expect(params.get("filter")).toBe("evaluated");
    expect(params.getAll("selected")).toEqual(["a", "b"]);
    expect(byTestId("list-detail-panel")).toBeNull();
  });
});

function expectAvatarInitial() {
  expect(byTestId("candidate-avatar")).not.toBeNull();
  expect(byTestId("candidate-avatar-initial")?.textContent).toBe("T");
  expect(byTestId("candidate-avatar-image")).toBeNull();
}

function expectFitLineInBand(band: string) {
  expect(band).toContain("求人との適合");
  expect(band).toContain("合う根拠2・確認1");
  expect(byTestId("panel-band")?.querySelector('[data-testid="decision-fit-line"]')).not.toBeNull();
}

describe("candidate panel header (AC5)", () => {
  it("shows the name, room comparison terms, counter, navigation and standalone link", async () => {
    await mount(`/pools/p-1?panel=${CAND_A}`);
    // The panel title still contains only the name. A decorative identity chip
    // (ADR-0158) sits beside it and shows initials when no URL exists.
    expect(byTestId("panel-title")?.textContent).toBe("Taro Candidate");
    expectAvatarInitial();

    // The band's (axis, verdict) words are the shared module's — identical
    // to the room table's verdict cells rendered from the SAME fixture.
    const { t } = jaTestInstance();
    const axisLabels = assessmentAxisLabels(t);
    const verdictLabels = assessmentVerdictLabels(t);
    const band = byTestId("panel-band")?.textContent ?? "";
    for (const axis of ASSESSMENT_AXES) {
      const keyOfAxis = ASSESSMENT_VERDICT_KEYS[axis] as Record<string, keyof typeof verdictLabels>;
      const verdictKey = keyOfAxis[ASSESSMENT[axis]];
      const word = verdictLabels[verdictKey as keyof typeof verdictLabels];
      expect(band).toContain(axisLabels[axis]);
      expect(band).toContain(word);
      expect(byTestId(`match-verdict-${axis}`)?.textContent).toBe(word);
    }

    expectFitLineInBand(band);

    expect(byTestId("panel-position")?.textContent).toBe("1/3");
    expect(byTestId("panel-prev")?.textContent).toBe("前へ");
    expect(byTestId("panel-next")?.textContent).toBe("次へ");
    expect(unpressable(byTestId("panel-prev") as HTMLButtonElement)).toBe(true);
    expect(unpressable(byTestId("panel-next") as HTMLButtonElement)).toBe(false);
    expect(byTestId("slide-over-expand")?.textContent).toBe("広げる");
    expect(byTestId("slide-over-expand")?.getAttribute("href")).toBe(
      `/candidates/${CAND_A}?job=${JOB}`,
    );
    // The panel room carries no `?job=` picker — the surface decided (R3).
    expect(byTestId("job-prompt")).toBeNull();
  });

  it("silently omits the comparison when assessment is null", async () => {
    const view = candidateView(CAND_A, "Taro Candidate");
    (view.job as { assessment: unknown; reading: unknown }).assessment = null;
    (view.job as { assessment: unknown; reading: unknown }).reading = null;
    NAMES[CAND_A] = "Taro Candidate";
    router = createMemoryRouter(
      [
        { path: "/pools/:poolId", Component: CandidateListHost },
        {
          path: "/candidates/:personId",
          loader: () => ({ metaTitle: "x", view }),
        },
        // The neighbor prefetch reaches the reference route once warm.
        { path: "/jobs/:jobId/reference", loader: () => ({ view: null }) },
      ],
      { initialEntries: [`/pools/p-1?panel=${CAND_A}`] },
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
    expect(byTestId("panel-title")?.textContent).toBe("Taro Candidate");
    expect(byTestId("panel-band")).toBeNull();
    // The body explains through the room's own matchClosed line instead.
    expect(byTestId("match-closed-note")).not.toBeNull();
  });
});

describe("decision panel header (AC5)", () => {
  it("shows the target, transition ({from} → {next}) and comparison from the list advanceVerdict", async () => {
    await mount(`/org/decisions?panel=advance:${DEC_1}`);
    expect(byTestId("panel-title")?.textContent).toBe("Taro Candidate");
    expect(byTestId("panel-sentence")?.textContent).toBe("選考開始 → 書類通過の判断");
    const band = byTestId("panel-band")?.textContent ?? "";
    expect(band).not.toBe("");
    const { t } = jaTestInstance();
    expect(band).toContain(assessmentAxisLabels(t).occupation);
    expect(byTestId("panel-position")?.textContent).toBe("1/2");
  });
});

describe("keyboard navigation and progress (AC6)", () => {
  it("replaces the URL on j and k and disables controls at both ends", async () => {
    await mount(`/pools/p-1?panel=${CAND_A}`);
    const content = () => byTestId("list-detail-panel") as HTMLElement;
    await key(content(), "j");
    expect(new URLSearchParams(router.state.location.search).get("panel")).toBe(CAND_B);
    await key(content(), "j");
    expect(new URLSearchParams(router.state.location.search).get("panel")).toBe(CAND_C);
    expect(unpressable(byTestId("panel-next") as HTMLButtonElement)).toBe(true);
    await key(content(), "j");
    expect(new URLSearchParams(router.state.location.search).get("panel")).toBe(CAND_C);
    await key(content(), "k");
    expect(new URLSearchParams(router.state.location.search).get("panel")).toBe(CAND_B);
  });

  it("keeps dimmed navigation focused at boundaries, reenables it on return and disables it on blur", async () => {
    await mount(`/pools/p-1?panel=${CAND_A}`);
    await settleOverlayOpenFocus();
    const panelOf = () => new URLSearchParams(router.state.location.search).get("panel");
    const next = () => byTestId("panel-next") as HTMLButtonElement;
    const prev = () => byTestId("panel-prev") as HTMLButtonElement;
    expect(document.activeElement).toBe(next());
    await click(next());
    await click(next());
    expect(panelOf()).toBe(CAND_C);
    expect(document.activeElement).toBe(next());
    expect(next().getAttribute("aria-disabled")).toBe("true");
    expect(next().hasAttribute("disabled")).toBe(false);
    // A press on the kept hand is discarded.
    await click(next());
    expect(panelOf()).toBe(CAND_C);

    // k from the kept hand walks back one: the hand is pressable again and
    // the focus stays on it.
    await key(next(), "k");
    expect(panelOf()).toBe(CAND_B);
    expect(document.activeElement).toBe(next());
    expect(next().hasAttribute("aria-disabled")).toBe(false);
    expect(next().disabled).toBe(false);
    await click(next());
    expect(panelOf()).toBe(CAND_C);
    expect(next().getAttribute("aria-disabled")).toBe("true");

    await act(async () => prev().focus());
    expect(document.activeElement).toBe(prev());
    expect(next().disabled).toBe(true);
    expect(next().hasAttribute("aria-disabled")).toBe(false);

    await click(prev());
    await click(prev());
    expect(panelOf()).toBe(CAND_A);
    expect(document.activeElement).toBe(prev());
    expect(prev().getAttribute("aria-disabled")).toBe("true");
    expect(prev().hasAttribute("disabled")).toBe(false);
    await act(async () => next().focus());
    expect(prev().disabled).toBe(true);
    expect(prev().hasAttribute("aria-disabled")).toBe(false);
  });

  it("ignores shortcuts while editing text", async () => {
    await mount(`/pools/p-1?panel=${CAND_A}`);
    const textarea = document.querySelector<HTMLTextAreaElement>(
      "[data-testid='list-detail-panel'] textarea",
    );
    if (textarea === null) throw new Error("editable target missing");
    await key(textarea, "j");
    expect(new URLSearchParams(router.state.location.search).get("panel")).toBe(CAND_A);
  });

  it("lets the open pool list handle j without closing or switching candidates", async () => {
    panelPools = [{ id: "66666666-6666-4666-8666-666666666666", name: "Prospect" }];
    await mount(`/pools/p-1?panel=${CAND_A}`);
    expect(await openPoolList(CAND_A)).toBe(true);
    const item = byTestId("pool-add-item-66666666-6666-4666-8666-666666666666");
    if (item === null) throw new Error("pool item missing");
    await key(item, "j");
    expect(new URLSearchParams(router.state.location.search).get("panel")).toBe(CAND_A);
    expect(byTestId("pool-add-item-66666666-6666-4666-8666-666666666666")).not.toBeNull();
  });
});

describe("delayed spinner when switching targets", () => {
  beforeEach(() => {
    // The grace machine is setTimeout-only; leave rAF/microtasks real so the
    // router and Radix settle inside `act` as usual.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts with blank busy content, delays panel-pending until timeout and clears it on arrival", async () => {
    await mount(`/pools/p-1?panel=${CAND_A}`, { deferred: true });
    const body = byTestId("panel-body");
    expect(body?.getAttribute("aria-busy")).toBe("true");
    expect(body?.getAttribute("data-latency-budget-ms")).toBe(String(PANEL_LATENCY_BUDGET_MS));
    expect(byTestId("panel-pending")).toBeNull();
    expect(body?.querySelector(".animate-spin")).toBeNull();
    expect(byTestId("hands-card")).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(PANEL_LATENCY_BUDGET_MS - 1);
    });
    expect(byTestId("panel-pending")).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(byTestId("panel-pending")).not.toBeNull();

    await act(async () => {
      pending.get(CAND_A)?.(candidateView(CAND_A, "Taro Candidate"));
    });
    expect(byTestId("panel-pending")).toBeNull();
    expect(byTestId("panel-body")?.getAttribute("aria-busy")).toBe("false");
    expect(byTestId("hands-card")).not.toBeNull();
  });

  it("hides the previous target and starts a fresh delay for each uncached target", async () => {
    await mount(`/pools/p-1?panel=${CAND_A}`, { deferred: true });
    await act(async () => {
      pending.get(CAND_A)?.(candidateView(CAND_A, "Taro Candidate"));
    });
    expect(byTestId("panel-title")?.textContent).toBe("Taro Candidate");

    // Step to the cold neighbor: nothing of A survives into B's wait.
    const content = byTestId("list-detail-panel") as HTMLElement;
    await key(content, "j");
    // Until B answers, the panel is named by the kind it opened.
    expect(byTestId("panel-title")?.textContent).toBe("プロフィール");
    expect(byTestId("hands-card")).toBeNull();
    expect(byTestId("panel-body")?.getAttribute("aria-busy")).toBe("true");
    expect(byTestId("panel-pending")).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(PANEL_LATENCY_BUDGET_MS - 1);
    });
    expect(byTestId("panel-pending")).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(byTestId("panel-pending")).not.toBeNull();

    await act(async () => {
      pending.get(CAND_B)?.(candidateView(CAND_B, "Jiro Candidate"));
    });
    expect(byTestId("panel-title")?.textContent).toBe("Jiro Candidate");
  });

  it("retains content with only aria-busy during post-write revalidation of the same target", async () => {
    await mount(`/pools/p-1?panel=${CAND_A}`, { deferred: true });
    await act(async () => {
      pending.get(CAND_A)?.(candidateView(CAND_A, "Taro Candidate"));
    });
    expect(byTestId("panel-body")?.getAttribute("aria-busy")).toBe("false");

    // A room hand posts through the panel's fetcher; the completed write
    // revalidates the read fetcher, which re-enters loading WITH its data.
    await click(byTestId(`watchlist-toggle-${CAND_A}`));
    expect(byTestId("panel-title")?.textContent).toBe("Taro Candidate");
    expect(byTestId("hands-card")).not.toBeNull();
    expect(byTestId("panel-body")?.getAttribute("aria-busy")).toBe("true");
    await act(async () => {
      vi.advanceTimersByTime(PANEL_LATENCY_BUDGET_MS * 2);
    });
    expect(byTestId("panel-pending")).toBeNull();

    await act(async () => {
      pending.get(CAND_A)?.(candidateView(CAND_A, "Taro Candidate"));
      pending.get(CAND_B)?.(candidateView(CAND_B, "Jiro Candidate"));
    });
    expect(byTestId("panel-body")?.getAttribute("aria-busy")).toBe("false");
  });
});

/** Let the router process a released answer and its revalidation before asserting. */
async function settleWrites(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** Hold the next room write's answer; returns the hand that releases it. */
function holdNextWrite(): () => void {
  let release!: () => void;
  handGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return release;
}

/** Open the pool button's list (pointerdown is the menu's open gesture); false when it stays shut. */
async function openPoolList(personId: string): Promise<boolean> {
  const trigger = byTestId(`pool-add-${personId}`);
  if (trigger === null) throw new Error("pool button missing");
  await act(async () => {
    trigger.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
  });
  return document.querySelector("[data-testid^='pool-add-item-']") !== null;
}

async function pressPool(personId: string, poolId: string): Promise<void> {
  expect(await openPoolList(personId)).toBe(true);
  await click(byTestId(`pool-add-item-${poolId}`));
}

const toastTitles = () =>
  vi.mocked(toast).mock.calls.map((call) => String((call[0] as { title: string }).title));

describe("pending and completed shortlist and pool actions", () => {
  const POOL = "66666666-6666-4666-8666-666666666666";

  it("submits one pool addition on name selection, disables both actions while busy and shows one success toast", async () => {
    panelPools = [{ id: POOL, name: "Prospect" }];
    await mount(`/pools/p-1?panel=${CAND_A}`);
    const poolAdd = byTestId(`pool-add-${CAND_A}`) as HTMLButtonElement;
    const toggle = byTestId(`watchlist-toggle-${CAND_A}`) as HTMLButtonElement;
    // Idle: neither attribute — the face VRT pins is untouched.
    expect(poolAdd.getAttribute("aria-busy")).toBeNull();
    expect(unpressable(poolAdd)).toBe(false);
    expect(unpressable(toggle)).toBe(false);
    let release!: () => void;
    handGate = new Promise<void>((resolve) => {
      release = resolve;
    });

    await pressPool(CAND_A, POOL);
    expect(handBodies).toHaveLength(1);
    expect(handBodies[0]).toMatchObject({ _action: "add-to-pool", poolId: POOL, _panel: "1" });
    expect(poolAdd.getAttribute("aria-busy")).toBe("true");
    expect(unpressable(poolAdd)).toBe(true);
    expect(toggle.getAttribute("aria-busy")).toBeNull();
    expect(unpressable(toggle)).toBe(true);
    // A disabled button does not open its list: nothing reaches the server.
    expect(await openPoolList(CAND_A)).toBe(false);
    expect(handBodies).toHaveLength(1);
    expect(vi.mocked(toast)).not.toHaveBeenCalled();

    await act(async () => {
      release();
    });
    await settleWrites();
    expect(
      (byTestId(`pool-add-${CAND_A}`) as HTMLButtonElement).getAttribute("aria-busy"),
    ).toBeNull();
    expect(unpressable(byTestId(`pool-add-${CAND_A}`) as HTMLButtonElement)).toBe(false);
    expect(unpressable(byTestId(`watchlist-toggle-${CAND_A}`) as HTMLButtonElement)).toBe(false);
    expect(vi.mocked(toast)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast)).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Taro Candidateさんを「Prospect」に追加しました",
        variant: "success",
      }),
    );
    // Revalidation re-renders the host with the same answer: no second toast.
    await settleWrites();
    expect(vi.mocked(toast)).toHaveBeenCalledTimes(1);
  });

  it("avoids repeating a shortlist toast when the next candidate body mounts", async () => {
    await mount(`/pools/p-1?panel=${CAND_A}`);
    await click(byTestId(`watchlist-toggle-${CAND_A}`));
    await settleWrites();
    expect(vi.mocked(toast)).toHaveBeenCalledTimes(1);
    // The fetcher's answer outlives the per-target body: the next subject's
    // body mounts with it already standing and says nothing in B's name.
    await key(byTestId("list-detail-panel") as HTMLElement, "j");
    await settleWrites();
    expect(byTestId("panel-title")?.textContent).toBe("Jiro Candidate");
    expect(vi.mocked(toast)).toHaveBeenCalledTimes(1);
  });

  it("confirms shortlisting by name once and skips toasts for unknown pool IDs", async () => {
    panelPools = [{ id: POOL, name: "Prospect" }];
    await mount(`/pools/p-1?panel=${CAND_A}`);
    await click(byTestId(`watchlist-toggle-${CAND_A}`));
    await settleWrites();
    expect(vi.mocked(toast)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast)).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Taro Candidateさんを手元に置きました" }),
    );

    // The pool vanishes between the send and the answer: the write stands,
    // the revalidated face says so, and the toast stays silent.
    vi.mocked(toast).mockClear();
    const gone = "77777777-7777-4777-8777-777777777777";
    const form = byTestId(`pool-add-${CAND_A}`)?.closest("form");
    const poolId = form?.querySelector<HTMLInputElement>("input[name='poolId']");
    if (form === null || form === undefined || poolId === null || poolId === undefined)
      throw new Error("pool form missing");
    poolId.value = gone;
    await act(async () => {
      form.requestSubmit();
    });
    await settleWrites();
    expect(handBodies.at(-1)).toMatchObject({ _action: "add-to-pool", poolId: gone });
    expect(vi.mocked(toast)).not.toHaveBeenCalled();
  });
});

describe("one confirmation naming the submitted candidate even after navigation or closure", () => {
  const POOL = "66666666-6666-4666-8666-666666666666";

  it("AC1/AC5: navigates to a warm neighbor with j before completion and names the original candidate once", async () => {
    await mount(`/pools/p-1?panel=${CAND_A}`);
    expect(byTestId("panel-body")?.getAttribute("data-walk-warm")).toBe("true");
    const release = holdNextWrite();
    await click(byTestId(`watchlist-toggle-${CAND_A}`));
    expect(handBodies).toHaveLength(1);
    expect(unpressable(byTestId(`watchlist-toggle-${CAND_A}`) as HTMLButtonElement)).toBe(true);

    // The walk is not held by the send (R4): j lands on B, the pager stays live.
    await key(byTestId("list-detail-panel") as HTMLElement, "j");
    expect(byTestId("panel-title")?.textContent).toBe("Jiro Candidate");
    expect(new URLSearchParams(router.state.location.search).get("panel")).toBe(CAND_B);
    expect(unpressable(byTestId("panel-prev") as HTMLButtonElement)).toBe(false);
    expect(unpressable(byTestId("panel-next") as HTMLButtonElement)).toBe(false);
    expect(vi.mocked(toast)).not.toHaveBeenCalled();

    await act(async () => {
      release();
    });
    await settleWrites();
    expect(toastTitles()).toEqual(["Taro Candidateさんを手元に置きました"]);
    expect(toastTitles().some((title) => title.includes("Jiro Candidate"))).toBe(false);
    // Revalidation and the walk's re-renders: no second toast.
    await settleWrites();
    await key(byTestId("list-detail-panel") as HTMLElement, "k");
    await settleWrites();
    expect(vi.mocked(toast)).toHaveBeenCalledTimes(1);
  });

  it("AC2: shows one confirmation for the original candidate while B loads and none on arrival", async () => {
    await mount(`/pools/p-1?panel=${CAND_A}`, { deferred: true });
    await act(async () => {
      pending.get(CAND_A)?.(candidateView(CAND_A, "Taro Candidate"));
    });
    expect(byTestId("panel-title")?.textContent).toBe("Taro Candidate");
    const release = holdNextWrite();
    await click(byTestId(`watchlist-toggle-${CAND_A}`));
    expect(handBodies).toHaveLength(1);

    // The send cancelled B's in-flight prefetch (react-router interrupts
    // active fetcher loads on a submission), and until the answer nothing
    // reads it again but a move: the walk goes to the router at once, which
    // re-reads B and waits for it. The location stays on A meanwhile, and the
    // panel is already on B — the kind's name over a body still reading.
    await key(byTestId("list-detail-panel") as HTMLElement, "j");
    expect(router.state.navigation.state).toBe("loading");
    expect(router.state.navigation.location?.state).toEqual({ mwPanelHandMove: true });
    expect(new URLSearchParams(router.state.navigation.location?.search).get("panel")).toBe(CAND_B);
    expect(new URLSearchParams(router.state.location.search).get("panel")).toBe(CAND_A);
    expect(byTestId("panel-title")?.textContent).toBe("プロフィール");
    expect(byTestId("panel-position")?.textContent).toBe("2/3");
    expect(byTestId("panel-body")?.getAttribute("aria-busy")).toBe("true");
    expect(byTestId(`watchlist-toggle-${CAND_A}`)).toBeNull();

    await act(async () => {
      release();
    });
    await settleWrites();
    expect(toastTitles()).toEqual(["Taro Candidateさんを手元に置きました"]);

    // The answer's revalidation re-reads A as well; both land, the walk completes onto B.
    await act(async () => {
      pending.get(CAND_B)?.(candidateView(CAND_B, "Jiro Candidate"));
      pending.get(CAND_A)?.(candidateView(CAND_A, "Taro Candidate"));
    });
    await settleWrites();
    expect(byTestId("panel-title")?.textContent).toBe("Jiro Candidate");
    expect(vi.mocked(toast)).toHaveBeenCalledTimes(1);
  });

  it("AC2: names the original candidate once even when B finishes loading first", async () => {
    await mount(`/pools/p-1?panel=${CAND_A}`, { deferred: true });
    await act(async () => {
      pending.get(CAND_A)?.(candidateView(CAND_A, "Taro Candidate"));
    });
    const release = holdNextWrite();
    await click(byTestId(`watchlist-toggle-${CAND_A}`));
    await key(byTestId("list-detail-panel") as HTMLElement, "j");
    // The panel is on B; the router waits for the read the send cancelled.
    expect(byTestId("panel-position")?.textContent).toBe("2/3");
    expect(router.state.navigation.state).toBe("loading");
    expect(new URLSearchParams(router.state.location.search).get("panel")).toBe(CAND_A);

    // B's read lands first: the walk completes onto B with the hand still in flight.
    await act(async () => {
      pending.get(CAND_B)?.(candidateView(CAND_B, "Jiro Candidate"));
      pending.get(CAND_A)?.(candidateView(CAND_A, "Taro Candidate"));
    });
    await settleWrites();
    expect(router.state.navigation.state).toBe("idle");
    expect(byTestId("panel-title")?.textContent).toBe("Jiro Candidate");
    expect(vi.mocked(toast)).not.toHaveBeenCalled();

    await act(async () => {
      release();
    });
    await settleWrites();
    expect(toastTitles()).toEqual(["Taro Candidateさんを手元に置きました"]);
    await settleWrites();
    expect(vi.mocked(toast)).toHaveBeenCalledTimes(1);
  });

  it("AC3: shows one named confirmation after Escape without reopening the panel", async () => {
    panelPools = [{ id: POOL, name: "Prospect" }];
    await mount(`/pools/p-1?panel=${CAND_A}`);
    const release = holdNextWrite();
    await pressPool(CAND_A, POOL);
    expect(handBodies[0]).toMatchObject({ _action: "add-to-pool", poolId: POOL });

    await key(byTestId("list-detail-panel") as HTMLElement, "Escape");
    expect(byTestId("list-detail-panel")).toBeNull();
    expect(new URLSearchParams(router.state.location.search).get("panel")).toBeNull();
    expect(vi.mocked(toast)).not.toHaveBeenCalled();

    await act(async () => {
      release();
    });
    await settleWrites();
    expect(toastTitles()).toEqual(["Taro Candidateさんを「Prospect」に追加しました"]);
    expect(byTestId("list-detail-panel")).toBeNull();
    await settleWrites();
    expect(vi.mocked(toast)).toHaveBeenCalledTimes(1);
  });

  const PROPOSABLE_SRE = {
    jobId: JOB,
    title: "SRE Lead",
    proposable: true,
    current: null,
    facts: {
      title: "SRE Lead",
      summary: null,
      baseSalary: { currency: "JPY", unit: "YEAR" as const, min: 9_000_000, max: 12_000_000 },
      published: true,
    },
    assessment: ASSESSMENT,
  };

  it("AC4: confirms the original proposal by name once after navigating with j", async () => {
    panelProposal = [PROPOSABLE_SRE];
    await mount(`/pools/p-1?panel=${CAND_A}`);
    await click(byTestId(`room-propose-check-${JOB}`));
    const release = holdNextWrite();
    await click(byTestId("room-propose-submit"));
    expect(handBodies[0]).toMatchObject({ _action: "propose", jobIds: JOB });

    await key(byTestId("list-detail-panel") as HTMLElement, "j");
    expect(byTestId("panel-title")?.textContent).toBe("Jiro Candidate");
    expect(vi.mocked(toast)).not.toHaveBeenCalled();

    await act(async () => {
      release();
    });
    await settleWrites();
    expect(toastTitles()).toEqual([
      "SRE Leadを提案しました。Taro Candidateさんの決めることに届きます。",
    ]);
    await settleWrites();
    expect(vi.mocked(toast)).toHaveBeenCalledTimes(1);
  });

  it("R1: switches the pending target from A to B for a second proposal without idle and confirms only B", async () => {
    panelProposal = [PROPOSABLE_SRE];
    await mount(`/pools/p-1?panel=${CAND_A}`);
    const releaseStar = holdNextWrite();
    await click(byTestId(`watchlist-toggle-${CAND_A}`));
    await key(byTestId("list-detail-panel") as HTMLElement, "j");
    expect(byTestId("panel-title")?.textContent).toBe("Jiro Candidate");

    // The room's hands sit out a sibling's send, “Propose N selections”
    // included, so no press reaches a second send while A's star is in
    // flight. The announcer does not lean on that: a proposal form submitted
    // past its hand still fires, aborts the first (its answer never lands)
    // and is FOR B.
    await click(byTestId(`room-propose-check-${JOB}`));
    const releasePropose = holdNextWrite();
    expect(unpressable(byTestId("room-propose-submit"))).toBe(true);
    await act(async () => {
      (byTestId("room-propose-submit") as HTMLButtonElement).form?.requestSubmit();
    });
    expect(handBodies.map((body) => body._action)).toEqual(["star", "propose"]);

    await act(async () => {
      releaseStar();
      releasePropose();
    });
    await settleWrites();
    expect(toastTitles()).toEqual([
      "SRE Leadを提案しました。Jiro Candidateさんの決めることに届きます。",
    ]);
    await settleWrites();
    expect(vi.mocked(toast)).toHaveBeenCalledTimes(1);
  });
});

function expectWarmTargetRendered() {
  expect(byTestId("panel-title")?.textContent).toBe("Jiro Candidate");
  expect(byTestId("panel-body")?.getAttribute("aria-busy")).toBe("false");
  expect(byTestId("panel-pending")).toBeNull();
}

describe("refreshing the submitted candidate on response even after navigation", () => {
  /** The hand's face: pressed state and the verb the next press would send. */
  function handFace(personId: string) {
    const toggle = byTestId(`watchlist-toggle-${personId}`) as HTMLButtonElement;
    const verb = toggle.form?.querySelector<HTMLInputElement>("input[name='_action']")?.value;
    return { pressed: toggle.getAttribute("aria-pressed"), verb, label: toggle.textContent };
  }

  it("AC1: refreshes shortlisted A while viewing B so returning with k shows removal and aria-pressed=true", async () => {
    await mount(`/pools/p-1?panel=${CAND_A}`);
    expect(byTestId("panel-body")?.getAttribute("data-walk-warm")).toBe("true");
    const idleFace = handFace(CAND_A);
    expect(idleFace).toMatchObject({ pressed: "false", verb: "star" });
    const release = holdNextWrite();
    await click(byTestId(`watchlist-toggle-${CAND_A}`));
    expect(handBodies).toEqual([expect.objectContaining({ _action: "star" })]);

    await key(byTestId("list-detail-panel") as HTMLElement, "j");
    expect(byTestId("panel-title")?.textContent).toBe("Jiro Candidate");
    expect(router.state.navigation.state).toBe("idle");
    const loadsBeforeAnswer = candidateLoads.length;

    await act(async () => {
      release();
    });
    await settleWrites();
    expect(starred.has(CAND_A)).toBe(true);
    // The answer re-read the sender's resident read, though the walk had landed.
    expect(candidateLoads.slice(loadsBeforeAnswer)).toContain(CAND_A);
    expect(toastTitles()).toEqual(["Taro Candidateさんを手元に置きました"]);

    await key(byTestId("list-detail-panel") as HTMLElement, "k");
    await settleWrites();
    expect(byTestId("panel-title")?.textContent).toBe("Taro Candidate");
    const returnedFace = handFace(CAND_A);
    expect(returnedFace).toMatchObject({ pressed: "true", verb: "unstar" });
    expect(returnedFace.label).not.toBe(idleFace.label);
    expect(vi.mocked(toast)).toHaveBeenCalledTimes(1);
  });

  it("AC2: refreshes current and adjacent targets once each without navigation and shows one toast with toggled state", async () => {
    await mount(`/pools/p-1?panel=${CAND_A}`);
    expect(byTestId("panel-body")?.getAttribute("data-walk-warm")).toBe("true");
    const loadsBefore = candidateLoads.length;
    await click(byTestId(`watchlist-toggle-${CAND_A}`));
    await settleWrites();
    await settleWrites();
    const loadsAfter = candidateLoads.slice(loadsBefore);
    expect(loadsAfter.filter((id) => id === CAND_A)).toHaveLength(1);
    expect(loadsAfter.filter((id) => id === CAND_B)).toHaveLength(1);
    expect(loadsAfter).not.toContain(CAND_C);
    expect(handFace(CAND_A)).toMatchObject({ pressed: "true", verb: "unstar" });
    expect(toastTitles()).toEqual(["Taro Candidateさんを手元に置きました"]);
  });
});

describe("adjacent prefetch and keyed cache", () => {
  it("reuses B on A to B to C to B and reloads evicted neighbors outside the one-step window", async () => {
    await mount(`/pools/p-1?panel=${CAND_A}`);
    // Mount settles: A (current) then B (the next-neighbor prefetch).
    expect(candidateLoads).toEqual([CAND_A, CAND_B]);
    const content = () => byTestId("list-detail-panel") as HTMLElement;

    // A→B is warm: the new target renders in the same commit (no busy flash).
    await key(content(), "j");
    expectWarmTargetRendered();
    expect(candidateLoads).toEqual([CAND_A, CAND_B, CAND_C]);

    // B→C warm; A leaves the ±1 window and its key is discarded.
    await key(content(), "j");
    expect(byTestId("panel-title")?.textContent).toBe("Saburo Candidate");
    expect(candidateLoads).toEqual([CAND_A, CAND_B, CAND_C]);

    // C→B: the revisit renders from cache (no new B load); A re-warms as
    // B's prev — the bounded window's designed cost.
    await key(content(), "k");
    expect(byTestId("panel-title")?.textContent).toBe("Jiro Candidate");
    expect(byTestId("panel-body")?.getAttribute("aria-busy")).toBe("false");
    expect(candidateLoads).toEqual([CAND_A, CAND_B, CAND_C, CAND_A]);
    expect(candidateLoads.filter((id) => id === CAND_B)).toHaveLength(1);
    expect(candidateLoads.filter((id) => id === CAND_C)).toHaveLength(1);

    // Each walk input landed one plain-named step measure.
    expect(performance.getEntriesByName("mw:panel:step", "measure").length).toBeGreaterThanOrEqual(
      3,
    );
  });

  it("prefetches next then previous only after the current target is ready and never two steps away", async () => {
    await mount(`/pools/p-1?panel=${CAND_B}`);
    expect(candidateLoads).toEqual([CAND_B, CAND_C, CAND_A]);

    await mountFresh(`/pools/p-1?panel=${CAND_A}`);
    expect(candidateLoads).toEqual([CAND_A, CAND_B]);
    expect(candidateLoads).not.toContain(CAND_C);
  });

  it("does not set data-walk-warm while any neighbor is pending", async () => {
    await mount(`/pools/p-1?panel=${CAND_A}`, { deferred: true });
    await act(async () => {
      pending.get(CAND_A)?.(candidateView(CAND_A, "Taro Candidate"));
    });
    expect(byTestId("panel-body")?.getAttribute("data-walk-warm")).toBe("false");
    await act(async () => {
      pending.get(CAND_B)?.(candidateView(CAND_B, "Jiro Candidate"));
    });
    expect(byTestId("panel-body")?.getAttribute("data-walk-warm")).toBe("true");
  });
});

describe("panel-local missing states with the list intact (AC4)", () => {
  it("shows not found for view:null without removing the host list", async () => {
    await mount(`/pools/p-1?panel=${GONE}`);
    // The unknown id is outside the rows: the counter degrades, the body
    // shows the existing not-found wording, and the list is untouched.
    expect(byTestId("panel-not-found")?.textContent).toBe("候補者が見つかりません。");
    expect(byTestId("host-list")).not.toBeNull();
    expect(byTestId("panel-position")?.textContent).toBe("—/3");
  });

  it("explains invalid panel values and allows list recovery while normalizing only the URL via replace", async () => {
    await mount("/pools/p-1?filter=all&panel=not-a-uuid");
    expect(byTestId("list-detail-panel")).toBeNull();
    expect(byTestId("panel-invalid-recovery")?.textContent).toContain(
      "一覧から項目を選び直してください",
    );
    const params = new URLSearchParams(router.state.location.search);
    expect(params.get("filter")).toBe("all");
    expect(params.get("panel")).toBeNull();
    expect(router.state.historyAction).toBe("REPLACE");
  });

  it("keeps the panel closed for unsupported kinds such as decisions in a pool", async () => {
    await mount(`/pools/p-1?panel=advance:${DEC_1}`);
    expect(byTestId("list-detail-panel")).toBeNull();
    expect(new URLSearchParams(router.state.location.search).get("panel")).toBeNull();
    expect(byTestId("panel-invalid-recovery")).not.toBeNull();
  });
});

describe("decision panel body with card and R9 context", () => {
  it("shows progress and a candidate room link below the advance card", async () => {
    await mount(`/org/decisions?panel=advance:${DEC_1}`);
    // The card and the standalone page's evidence, side by side.
    expect(byTestId(`decision-card-advance-${DEC_1}`)).not.toBeNull();
    // The card carries no second door — the header's Expand is the
    // one standalone exit (detailHref omitted).
    expect(
      byTestId(`decision-card-advance-${DEC_1}`)?.querySelector(
        "[data-testid='decision-detail-link']",
      ) ?? null,
    ).toBeNull();
    expect(byTestId("advance-state")).not.toBeNull();
    expect(byTestId("advance-transitions")).not.toBeNull();
    expect(byTestId("advance-candidate-door")?.getAttribute("href")).toBe(
      `/candidates/${CAND_A}?job=${JOB}`,
    );
    expect(byTestId("advance-room-door")?.getAttribute("href")).toBe(
      `/jobs/${JOB}/pipeline/${DEC_1}`,
    );
    // The viewer IS an addressee here: no notMine banner.
    expect(byTestId("decision-not-mine")).toBeNull();
  });

  it("disables both evaluation actions outside the user's turn without providing evaluation or detail links", async () => {
    await mount(`/decisions-reply?panel=evaluate:${DEC_EVALUATE}`);
    expect(byTestId("decision-not-mine")).not.toBeNull();
    for (const testId of ["decision-evaluate-open", "decision-evaluate-door"]) {
      const verb = byTestId(testId);
      expect(verb?.tagName, testId).toBe("BUTTON");
      expect(unpressable(verb as HTMLButtonElement), testId).toBe(true);
      expect(verb?.textContent, testId).toBe("評価を書く");
    }
    const panel = byTestId("panel-body");
    expect(panel?.querySelector("[data-testid='decision-open']") ?? null).toBeNull();
    expect(panel?.querySelector("a[href*='/evaluation-requests/']") ?? null).toBeNull();
  });
});

describe("Escape closes one confirmation layer first (AC9/AC10)", () => {
  it("closes the decline popover on first Escape and the panel on second Escape", async () => {
    await mount(`/org/decisions?panel=advance:${DEC_1}`);
    const panel = () => byTestId("list-detail-panel") as HTMLElement;
    // The decline face rides the Radix layer stack (portal — nothing inline
    // in the panel body, AC10), so Escape peels it before the dialog.
    await click(panel().querySelector<HTMLElement>("[data-testid='decision-advance-decline']"));
    expect(panel().querySelector("[data-confirm-armed]")).toBeNull();
    const face = () => document.querySelector("[data-confirm-popover]");
    expect(face()).not.toBeNull();
    await key(face() as HTMLElement, "Escape");
    expect(byTestId("list-detail-panel")).not.toBeNull();
    expect(face()).toBeNull();
    await key(panel(), "Escape");
    expect(byTestId("list-detail-panel")).toBeNull();
  });

  it("disarms inline hiring confirmation on first Escape before closing the panel", async () => {
    await mount(`/org/decisions?panel=advance:${DEC_ACCEPTED}`);
    const panel = () => byTestId("list-detail-panel") as HTMLElement;
    // Arm the hire Confirm inside the panel (content mounted AFTER the
    // dialog opened — the ordering trap the kernel's onEscapeKeyDown fixes).
    await click(panel().querySelector<HTMLElement>("[data-testid='decision-advance-hire-open']"));
    expect(panel().querySelector("[data-confirm-armed]")).not.toBeNull();
    await key(panel(), "Escape");
    expect(byTestId("list-detail-panel")).not.toBeNull();
    expect(document.querySelector("[data-confirm-armed]")).toBeNull();
    await key(panel(), "Escape");
    expect(byTestId("list-detail-panel")).toBeNull();
  });
});

describe("automatic advance after a panel decision (R4/R6)", () => {
  it("advances on confirmation and closes after the final decision", async () => {
    await mount(`/org/decisions?panel=advance:${DEC_1}`);
    await click(byTestId("decision-advance-pass"));
    expect(new URLSearchParams(router.state.location.search).get("panel")).toBe(`advance:${DEC_2}`);
    await click(byTestId("decision-advance-pass"));
    expect(new URLSearchParams(router.state.location.search).get("panel")).toBeNull();
    expect(byTestId("list-detail-panel")).toBeNull();
  });

  it("renders the prefetched successor synchronously on acknowledgement and records mw:panel:advance", async () => {
    performance.clearMeasures();
    await mount(`/org/decisions?panel=advance:${DEC_1}`);
    expect(byTestId("panel-body")?.getAttribute("data-walk-warm")).toBe("true");

    await click(byTestId("decision-advance-pass"));
    // The next subject landed in the SAME settled pass — no pending face.
    expect(new URLSearchParams(router.state.location.search).get("panel")).toBe(`advance:${DEC_2}`);
    expect(byTestId("panel-body")?.getAttribute("aria-busy")).toBe("false");
    expect(byTestId("panel-pending")).toBeNull();
    expect(byTestId(`decision-card-advance-${DEC_2}`)).not.toBeNull();
    const advances = performance.getEntriesByName("mw:panel:advance", "measure");
    expect(advances.length).toBe(1);
  });

  it("delays data-walk-warm until the decision refresh finishes even with warm neighbors", async () => {
    await mount(`/org/decisions?panel=advance:${DEC_1}`);
    let releaseHostList: () => void = () => {};
    hostListGate = new Promise<void>((resolve) => {
      releaseHostList = resolve;
    });
    await click(byTestId("decision-advance-pass"));
    // The ack landed on the next row and its content is up; the post-ack
    // refresh is still reading the list.
    expect(new URLSearchParams(router.state.location.search).get("panel")).toBe(`advance:${DEC_2}`);
    expect(byTestId(`decision-card-advance-${DEC_2}`)).not.toBeNull();
    expect(router.state.navigation.state).toBe("idle");
    expect(router.state.revalidation).toBe("loading");
    expect(byTestId("panel-body")?.getAttribute("data-walk-warm")).toBe("false");
    hostListGate = null;
    await act(async () => {
      releaseHostList();
    });
    expect(router.state.revalidation).toBe("idle");
    expect(byTestId("panel-body")?.getAttribute("data-walk-warm")).toBe("true");
  });

  it("advances identically after confirming a reasoned decline in the popover (R6)", async () => {
    await mount(`/org/decisions?panel=advance:${DEC_1}`);
    await click(byTestId("decision-advance-decline"));
    await click(byTestId("decision-decline-kind-requirements_unmet"));
    await click(byTestId("decision-advance-decline-confirm"));
    // The face closed before the send; the confirm walked to the next row.
    expect(document.querySelector("[data-confirm-popover]")).toBeNull();
    expect(new URLSearchParams(router.state.location.search).get("panel")).toBe(`advance:${DEC_2}`);
    expect(byTestId("list-detail-panel")).not.toBeNull();
  });
});

/**
 * The ack's move and a read still in flight. The router re-reads
 * a cancelled or mid-load fetcher on the next navigation without consulting
 * any predicate (`selection-revalidate.race.test.tsx`), so a read in flight
 * at the ack would ride the auto-advance and hold the navigation past the
 * scrim's grace. The kernel therefore holds the move until no read is in
 * flight — the write's revalidation settles every read it re-read in one
 * pass — and a settled ack moves at once, as before. "The navigation waited"
 * is read off `router.state.navigation.state`, never off a clock; the reads
 * are held open by gates, the router's own hands.
 */
describe("waiting for pending reads before advancing after a panel decision", () => {
  const panelParam = (): string | null =>
    new URLSearchParams(router.state.location.search).get("panel");
  const held = (): string | null | undefined =>
    byTestId("panel-body")?.getAttribute("data-advance-held");
  const walkWarm = (): string | null | undefined =>
    byTestId("panel-body")?.getAttribute("data-walk-warm");
  const threeRows = () => [`advance:${DEC_1}`, `advance:${DEC_2}`, `advance:${DEC_4}`];

  function gate(): { promise: Promise<void>; open: () => void } {
    let open: () => void = () => {};
    const promise = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { promise, open };
  }

  /** Counts the commits in which the hold stood — zero proves the held branch never ran. */
  function watchHeld(): () => number {
    const body = byTestId("panel-body");
    if (body === null) throw new Error("panel body missing");
    let heldCommitCount = 0;
    const count = (records: MutationRecord[]) => {
      for (const record of records) {
        if ((record.target as HTMLElement).getAttribute("data-advance-held") === "true") {
          heldCommitCount += 1;
        }
      }
    };
    const observer = new MutationObserver(count);
    observer.observe(body, { attributes: true, attributeFilter: ["data-advance-held"] });
    return () => {
      count(observer.takeRecords());
      return heldCommitCount;
    };
  }

  it("waits for the preceding decision refresh and advances once without another read (case 2, AC1)", async () => {
    performance.clearMeasures();
    liveRows = threeRows();
    await mount(`/org/decisions?panel=advance:${DEC_1}`);
    expect(walkWarm()).toBe("true");
    const heldCommits = watchHeld();

    // 1. A settled decision moves at once (as before); its armed refresh then
    //    re-reads the residents — held open here.
    const refresh = gate();
    detailGate = refresh.promise;
    referenceGate = refresh.promise;
    await click(byTestId("decision-advance-pass"));
    expect(panelParam()).toBe(`advance:${DEC_2}`);
    expect(heldCommits()).toBe(0);
    expect(router.state.navigation.state).toBe("idle");
    expect(router.state.revalidation).toBe("loading");
    expect(byTestId(`decision-card-advance-${DEC_2}`)).not.toBeNull();
    const readsBefore = decisionLoads.length;

    // 2. The next decision, pressed while that refresh's reads are in flight:
    //    the ack's sign shows now, the move waits.
    vi.mocked(toast).mockClear();
    await click(byTestId("decision-advance-pass"));
    expect(vi.mocked(toast)).toHaveBeenCalledTimes(1);
    expect(panelParam()).toBe(`advance:${DEC_2}`);
    expect(held()).toBe("true");
    expect(router.state.navigation.state).toBe("idle");
    // The write re-read the reads it cancelled, unasked — the router's road.
    expect(decisionLoads.slice(readsBefore)).toContain(DEC_2);

    // 3. The reads return: the write settles and the move fires. The next
    //    armed refresh is held on a second gate, so a navigation that had
    //    carried a read would still be `loading` here.
    const nextRefresh = gate();
    detailGate = nextRefresh.promise;
    referenceGate = nextRefresh.promise;
    await act(async () => {
      refresh.open();
    });
    expect(panelParam()).toBe(`advance:${DEC_4}`);
    expect(held()).toBe("false");
    expect(router.state.navigation.state).toBe("idle");
    expect(byTestId(`decision-card-advance-${DEC_4}`)).not.toBeNull();
    expect(byTestId("panel-pending")).toBeNull();
    expect(vi.mocked(toast)).toHaveBeenCalledTimes(1);
    expect(router.state.revalidation).toBe("loading");
    expect(walkWarm()).toBe("false");
    // Both moves were measured; the hold sat outside the second measure's
    // clock (it starts at the move).
    expect(performance.getEntriesByName("mw:panel:advance", "measure").length).toBe(2);

    detailGate = null;
    referenceGate = null;
    await act(async () => {
      nextRefresh.open();
    });
    expect(router.state.revalidation).toBe("idle");
    expect(walkWarm()).toBe("true");
  });

  it("waits for pending prefetch and advances without a progress indicator (case 1, AC2)", async () => {
    liveRows = threeRows();
    const prefetch = gate();
    detailGate = prefetch.promise;
    detailGateRefs = [DEC_2];
    await mount(`/org/decisions?panel=advance:${DEC_1}`);
    expect(byTestId(`decision-card-advance-${DEC_1}`)).not.toBeNull();
    expect(walkWarm()).toBe("false");
    expect(decisionLoads.filter((ref) => ref === DEC_2)).toHaveLength(1);

    await click(byTestId("decision-advance-pass"));
    expect(vi.mocked(toast)).toHaveBeenCalledTimes(1);
    expect(panelParam()).toBe(`advance:${DEC_1}`);
    expect(held()).toBe("true");
    // The write cancelled the prefetch and re-read it unasked.
    expect(decisionLoads.filter((ref) => ref === DEC_2)).toHaveLength(2);

    const nextRefresh = gate();
    detailGate = nextRefresh.promise;
    detailGateRefs = null;
    referenceGate = nextRefresh.promise;
    await act(async () => {
      prefetch.open();
    });
    expect(panelParam()).toBe(`advance:${DEC_2}`);
    expect(held()).toBe("false");
    expect(router.state.navigation.state).toBe("idle");
    expect(byTestId(`decision-card-advance-${DEC_2}`)).not.toBeNull();
    expect(byTestId("panel-pending")).toBeNull();

    detailGate = null;
    referenceGate = null;
    await act(async () => {
      nextRefresh.open();
    });
    expect(walkWarm()).toBe("true");
  });

  it("defers navigation even if the response renders before the router read it triggered", async () => {
    // The last card of a same-job queue: no neighbor left to warm, no new
    // job reference — nothing reads but the armed refresh, which the router
    // does not show on the fetchers.
    liveRows = [`advance:${DEC_1}`, `advance:${DEC_4}`];
    await mount(`/org/decisions?panel=advance:${DEC_1}`);
    expect(walkWarm()).toBe("true");
    const refresh = gate();
    detailGate = refresh.promise;
    detailGateRefs = [DEC_4];
    await click(byTestId("decision-advance-pass"));
    await settleWrites();
    expect(panelParam()).toBe(`advance:${DEC_4}`);
    expect(router.state.revalidation).toBe("loading");
    expect([...router.state.fetchers.values()].filter((f) => f.state !== "idle")).toEqual([]);

    // The next decision's answer is held, then released OUTSIDE act: the
    // router's update reaches React as a transition, and an urgent re-render
    // of the host lands before that transition commits — the card reads the
    // answer off the router's store in a render that still shows the
    // fetchers of the commit before it.
    const answer = gate();
    decideGate = answer.promise;
    vi.mocked(toast).mockClear();
    await click(byTestId("decision-advance-pass"));
    expect(vi.mocked(toast)).toHaveBeenCalledTimes(0);
    let gap: { rendered: string[]; routerReads: number; toasts: number } | null = null;
    let seen = false;
    const unsubscribe = router.subscribe((state) => {
      if (seen) return;
      const fetchers = [...state.fetchers.values()];
      if (!fetchers.some((f) => f.formMethod !== undefined && f.state === "loading")) return;
      seen = true;
      const before = hostRenders.length;
      flushSync(() => bumpHost());
      gap = {
        rendered: hostRenders.slice(before),
        routerReads: fetchers.filter((f) => f.formMethod === undefined && f.state !== "idle")
          .length,
        toasts: vi.mocked(toast).mock.calls.length,
      };
    });
    globalThis.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      answer.open();
      for (let turn = 0; turn < 5; turn += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    } finally {
      globalThis.IS_REACT_ACT_ENVIRONMENT = true;
      unsubscribe();
    }
    await act(async () => {});
    // The gap was real: the router showed the reads the write re-read, the
    // urgent render showed none, and the card heard its answer in it (the
    // toast is the ack's own sign).
    expect(gap).toEqual({ rendered: ["POST:submitting"], routerReads: 2, toasts: 1 });
    // The reads are still out, so the move waits and carries none.
    expect(router.state.navigation.state).toBe("idle");
    expect(panelParam()).toBe(`advance:${DEC_4}`);
    expect(held()).toBe("true");

    detailGate = null;
    detailGateRefs = null;
    await act(async () => {
      refresh.open();
    });
    await settleWrites();
    expect(panelParam()).toBeNull();
    expect(router.state.navigation.state).toBe("idle");
    expect(router.state.revalidation).toBe("idle");
  });

  it.each(["refresh", "pending write"] as const)(
    "waits for a new read and %s despite delayed rendering before navigating without another read",
    async (flag) => {
      liveRows = threeRows();
      hostWindow = true;
      await mount(`/org/decisions?panel=advance:${DEC_1}`);
      expect(walkWarm()).toBe("true");
      const refresh = gate();
      detailGate = refresh.promise;
      referenceGate = refresh.promise;
      await click(byTestId("decision-advance-pass"));
      expect(panelParam()).toBe(`advance:${DEC_2}`);
      await click(byTestId("decision-advance-pass"));
      expect(held()).toBe("true");

      // The commit that draws every read back is the one that would release
      // the hold. Between that commit and the kernel's effects, a resident
      // window starts a read and a pass goes out — or a row's own write is
      // sent: the router shows the read, the render the kernel judges on does
      // not.
      const late = gate();
      detailGate = late.promise;
      referenceGate = late.promise;
      windowGate = late.promise;
      decideGate = late.promise;
      let gap: { rendered: string | undefined; routerReads: number } | null = null;
      onHostCommit = () => {
        if (gap !== null || held() !== "true") return;
        const live = router.state;
        if (live.navigation.state !== "idle" || live.revalidation !== "idle") return;
        if ([...live.fetchers.values()].some((f) => f.state !== "idle")) return;
        const rendered = hostRenders.at(-1);
        if (rendered === undefined || /submitting|loading/.test(rendered)) return;
        loadWindow();
        if (flag === "refresh") {
          armDecisionAckRevalidation("poll");
          void router.revalidate();
        } else {
          writeRow();
        }
        gap = {
          rendered,
          routerReads: [...router.state.fetchers.values()].filter(
            (f) => f.formMethod === undefined && f.state !== "idle",
          ).length,
        };
      };
      await act(async () => {
        refresh.open();
      });
      onHostCommit = null;
      expect(gap).toEqual({ rendered: "", routerReads: 1 });
      // The move did not go: a move sent in that beat carries the window's read
      // and stays pending until it returns.
      expect(router.state.navigation.state).toBe("idle");
      expect(panelParam()).toBe(`advance:${DEC_2}`);
      expect(held()).toBe("true");

      // The reads return: the hold releases and the move lands at once. The
      // refresh the move owes is held on a further gate, so a move that had
      // carried a read would still be pending here.
      // (The write's answer re-reads the residents itself, so that arm's reads
      // are let through.)
      const owed = gate();
      decideGate = null;
      detailGate = flag === "refresh" ? owed.promise : null;
      referenceGate = detailGate;
      windowGate = detailGate;
      await act(async () => {
        late.open();
      });
      await act(async () => {});
      if (flag !== "refresh") await settleWrites();
      expect(panelParam()).toBe(`advance:${DEC_4}`);
      expect(held()).toBe("false");
      expect(router.state.navigation.state).toBe("idle");
      expect(byTestId(`decision-card-advance-${DEC_4}`)).not.toBeNull();

      detailGate = null;
      referenceGate = null;
      windowGate = null;
      await act(async () => {
        owed.open();
      });
      await act(async () => {});
      expect(router.state.revalidation).toBe("idle");
    },
  );

  it("continues deferring while a persistent window read remains visible after writes and revalidation finish", async () => {
    liveRows = threeRows();
    hostWindow = true;
    await mount(`/org/decisions?panel=advance:${DEC_1}`);
    expect(walkWarm()).toBe("true");
    const refresh = gate();
    detailGate = refresh.promise;
    referenceGate = refresh.promise;
    await click(byTestId("decision-advance-pass"));
    expect(panelParam()).toBe(`advance:${DEC_2}`);
    await click(byTestId("decision-advance-pass"));
    expect(held()).toBe("true");

    // A window's read of its own, started during the hold and still out when
    // everything the write re-read is back.
    const slow = gate();
    windowGate = slow.promise;
    await act(async () => {
      loadWindow();
    });
    detailGate = null;
    referenceGate = null;
    await act(async () => {
      refresh.open();
    });
    await settleWrites();
    const reads = [...router.state.fetchers.values()].filter((f) => f.state !== "idle");
    expect(reads.map((f) => `${f.formMethod ?? "read"}:${f.state}`)).toEqual(["read:loading"]);
    expect(router.state.revalidation).toBe("idle");
    expect(panelParam()).toBe(`advance:${DEC_2}`);
    expect(held()).toBe("true");

    windowGate = null;
    await act(async () => {
      slow.open();
    });
    await settleWrites();
    expect(panelParam()).toBe(`advance:${DEC_4}`);
    expect(held()).toBe("false");
    expect(router.state.navigation.state).toBe("idle");
  });

  it("yields to pending user navigation when the deferral ends", async () => {
    liveRows = threeRows();
    await mount(`/org/decisions?panel=advance:${DEC_1}`);
    expect(walkWarm()).toBe("true");
    const refresh = gate();
    detailGate = refresh.promise;
    referenceGate = refresh.promise;
    await click(byTestId("decision-advance-pass"));
    expect(panelParam()).toBe(`advance:${DEC_2}`);
    await click(byTestId("decision-advance-pass"));
    expect(held()).toBe("true");

    // The move to another page starts between the commit that draws every
    // read back and the kernel's effects, and waits on that page's own read.
    const page = gate();
    let moved = false;
    onHostCommit = () => {
      if (moved || held() !== "true") return;
      const live = router.state;
      if (live.navigation.state !== "idle" || live.revalidation !== "idle") return;
      if ([...live.fetchers.values()].some((f) => f.state !== "idle")) return;
      const rendered = hostRenders.at(-1);
      if (rendered === undefined || /submitting|loading/.test(rendered)) return;
      moved = true;
      hostListGate = page.promise;
      void router.navigate("/org/elsewhere");
    };
    detailGate = null;
    referenceGate = null;
    await act(async () => {
      refresh.open();
    });
    onHostCommit = null;
    expect(moved).toBe(true);
    expect(router.state.navigation.location?.pathname).toBe("/org/elsewhere");

    hostListGate = null;
    await act(async () => {
      page.open();
    });
    await settleWrites();
    expect(router.state.location.pathname).toBe("/org/elsewhere");
    expect(router.state.location.search).toBe("");
    expect(router.state.navigation.state).toBe("idle");
  });

  it("does not override user navigation committed by the router but not yet rendered", async () => {
    liveRows = threeRows();
    await mount(`/org/decisions?panel=advance:${DEC_1}`);
    expect(walkWarm()).toBe("true");
    const refresh = gate();
    detailGate = refresh.promise;
    referenceGate = refresh.promise;
    await click(byTestId("decision-advance-pass"));
    expect(panelParam()).toBe(`advance:${DEC_2}`);
    await click(byTestId("decision-advance-pass"));
    expect(held()).toBe("true");
    const page = gate();
    let moved = false;
    onHostCommit = () => {
      if (moved || held() !== "true") return;
      const live = router.state;
      if (live.navigation.state !== "idle" || live.revalidation !== "idle") return;
      if ([...live.fetchers.values()].some((f) => f.state !== "idle")) return;
      const rendered = hostRenders.at(-1);
      if (rendered === undefined || /submitting|loading/.test(rendered)) return;
      moved = true;
      hostListGate = page.promise;
      void router.navigate("/org/elsewhere");
    };
    detailGate = null;
    referenceGate = null;
    await act(async () => {
      refresh.open();
    });
    onHostCommit = null;
    expect(moved).toBe(true);
    expect(held()).toBe("true");

    // The move lands OUTSIDE act: the router's update reaches React as a
    // transition, and an urgent re-render of the host commits before it —
    // a render that still shows the move pending at the old location while
    // the router is already at rest on the new page.
    let landedUndrawn = false;
    const unsubscribe = router.subscribe((state) => {
      if (landedUndrawn) return;
      if (state.navigation.state !== "idle" || state.location.pathname !== "/org/elsewhere") return;
      landedUndrawn = true;
      flushSync(() => bumpHost());
    });
    globalThis.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      hostListGate = null;
      page.open();
      for (let turn = 0; turn < 5; turn += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    } finally {
      globalThis.IS_REACT_ACT_ENVIRONMENT = true;
      unsubscribe();
    }
    await act(async () => {});
    await settleWrites();
    expect(landedUndrawn).toBe(true);
    expect(router.state.location.pathname).toBe("/org/elsewhere");
    expect(router.state.location.search).toBe("");
    expect(router.state.navigation.state).toBe("idle");
  });

  it("advances settled decisions in the same act without deferral (AC3)", async () => {
    await mount(`/org/decisions?panel=advance:${DEC_1}`);
    expect(walkWarm()).toBe("true");
    const heldCommits = watchHeld();
    await click(byTestId("decision-advance-pass"));
    expect(panelParam()).toBe(`advance:${DEC_2}`);
    expect(heldCommits()).toBe(0);
    expect(held()).toBe("false");
  });

  it("discards deferred advancement on Escape and stays closed after reads finish (AC4)", async () => {
    liveRows = threeRows();
    const prefetch = gate();
    detailGate = prefetch.promise;
    detailGateRefs = [DEC_2];
    await mount(`/org/decisions?panel=advance:${DEC_1}`);
    await click(byTestId("decision-advance-pass"));
    expect(held()).toBe("true");
    const content = byTestId("list-detail-panel");
    if (content === null) throw new Error("panel missing");
    await key(content, "Escape");
    // The close is the person's navigation; the router carries the cancelled
    // read on it (its own road, outside this unit), so it lands with the read.
    detailGate = null;
    await act(async () => {
      prefetch.open();
    });
    expect(panelParam()).toBeNull();
    expect(byTestId("list-detail-panel")).toBeNull();
    await act(async () => {});
    expect(panelParam()).toBeNull();
    expect(router.state.navigation.state).toBe("idle");
  });

  it("discards deferred advancement on Next and stays at the chosen target (AC4)", async () => {
    liveRows = threeRows();
    const prefetch = gate();
    detailGate = prefetch.promise;
    detailGateRefs = [DEC_2];
    await mount(`/org/decisions?panel=advance:${DEC_1}`);
    await click(byTestId("decision-advance-pass"));
    expect(held()).toBe("true");
    await click(byTestId("panel-next"));
    detailGate = null;
    await act(async () => {
      prefetch.open();
    });
    expect(panelParam()).toBe(`advance:${DEC_2}`);
    expect(held()).toBe("false");
    await act(async () => {});
    // The person's landing stands — no advance to the row after it.
    expect(panelParam()).toBe(`advance:${DEC_2}`);
    expect(router.state.navigation.state).toBe("idle");
    expect(router.state.revalidation).toBe("idle");
  });

  it("binds deferral to the answered selection so Previous prevents later advancement", async () => {
    liveRows = threeRows();
    const prefetch = gate();
    detailGate = prefetch.promise;
    detailGateRefs = [DEC_4];
    await mount(`/org/decisions?panel=advance:${DEC_2}`);
    await click(byTestId("decision-advance-pass"));
    expect(held()).toBe("true");
    // Choose “Previous” to distinguish manual navigation from auto-advance,
    // which would have moved to the next row.
    await click(byTestId("panel-prev"));
    expect(byTestId(`decision-card-advance-${DEC_1}`)).not.toBeNull();
    expect(held()).toBe("false");
    detailGate = null;
    await act(async () => {
      prefetch.open();
    });
    await act(async () => {});
    await settleWrites();
    expect(panelParam()).toBe(`advance:${DEC_1}`);
    expect(byTestId(`decision-card-advance-${DEC_1}`)).not.toBeNull();
    expect(held()).toBe("false");
    expect(router.state.navigation.state).toBe("idle");
  });

  it("binds deferral to the originating page even when navigation preserves the selection", async () => {
    liveRows = threeRows();
    const prefetch = gate();
    detailGate = prefetch.promise;
    detailGateRefs = [DEC_2];
    await mount(`/org/decisions?panel=advance:${DEC_1}`);
    await click(byTestId("decision-advance-pass"));
    expect(held()).toBe("true");
    // The same route, so the kernel stays mounted across the move, and the
    // same `?panel=`, so only the page tells the two places apart.
    await act(async () => {
      void router.navigate(`/org/elsewhere?panel=advance:${DEC_1}`);
    });
    detailGate = null;
    await act(async () => {
      prefetch.open();
    });
    await act(async () => {});
    await settleWrites();
    expect(router.state.location.pathname).toBe("/org/elsewhere");
    expect(panelParam()).toBe(`advance:${DEC_1}`);
    expect(held()).toBe("false");
    expect(router.state.navigation.state).toBe("idle");
  });

  it("shows one toast and advances when a decision during refresh immediately returns a collapsed card (AC5)", async () => {
    liveRows = threeRows();
    await mount(`/org/decisions?panel=advance:${DEC_1}`);
    const refresh = gate();
    detailGate = refresh.promise;
    referenceGate = refresh.promise;
    await click(byTestId("decision-advance-pass"));
    expect(panelParam()).toBe(`advance:${DEC_2}`);
    expect(router.state.revalidation).toBe("loading");
    vi.mocked(toast).mockClear();
    // The answer's commit: the card (still mounted, hidden by its own fold)
    // consumes it; the fold read is in flight.
    await click(byTestId("decision-advance-pass"));
    expect(vi.mocked(toast)).toHaveBeenCalledTimes(1);
    expect(held()).toBe("true");
    expect(byTestId("decision-fold")).toBeNull();
    // The next commit: the fold lands with the other reads, and the move fires.
    detailGate = null;
    referenceGate = null;
    await act(async () => {
      refresh.open();
    });
    expect(vi.mocked(toast)).toHaveBeenCalledTimes(1);
    expect(panelParam()).toBe(`advance:${DEC_4}`);
    expect(held()).toBe("false");
    expect(byTestId(`decision-card-advance-${DEC_4}`)).not.toBeNull();
    await act(async () => {});
    expect(router.state.revalidation).toBe("idle");
  });

  it("waits for the persistent window to refresh after a decision and advances without rereading it (case 3, AC6)", async () => {
    hostWindow = true;
    liveRows = threeRows();
    await mount(`/org/decisions?panel=advance:${DEC_1}`);
    await click(byTestId("window-load"));
    expect(windowLoadCount).toBe(1);
    expect(walkWarm()).toBe("true");

    const window = gate();
    windowGate = window.promise;
    await click(byTestId("decision-advance-pass"));
    // The window re-reads on the write (its predicate keeps the default on a
    // submission) — in flight at the ack, so the move waits.
    expect(windowLoadCount).toBe(2);
    expect(held()).toBe("true");
    expect(panelParam()).toBe(`advance:${DEC_1}`);
    expect(vi.mocked(toast)).toHaveBeenCalledTimes(1);

    const nextRefresh = gate();
    detailGate = nextRefresh.promise;
    referenceGate = nextRefresh.promise;
    windowGate = nextRefresh.promise;
    await act(async () => {
      window.open();
    });
    expect(panelParam()).toBe(`advance:${DEC_2}`);
    expect(held()).toBe("false");
    expect(router.state.navigation.state).toBe("idle");
    // The move consulted the window's predicate, which declined; the one read
    // since is the armed refresh's, held on the second gate.
    expect(windowLoadCount).toBe(3);
    expect(router.state.revalidation).toBe("loading");

    detailGate = null;
    referenceGate = null;
    windowGate = null;
    await act(async () => {
      nextRefresh.open();
    });
    expect(router.state.revalidation).toBe("idle");
    expect(windowLoadCount).toBe(3);
  });
});

describe("retrying interrupted list refresh after navigation without interference from panel actions", () => {
  const panelParam = (): string | null =>
    new URLSearchParams(router.state.location.search).get("panel");
  const walkWarm = (): string | null | undefined =>
    byTestId("panel-body")?.getAttribute("data-walk-warm");
  const threeRows = () => [`advance:${DEC_1}`, `advance:${DEC_2}`, `advance:${DEC_4}`];
  const door = (ref: string): HTMLElement | null => byTestId(`door-advance:${ref}`);

  function gate(): { promise: Promise<void>; open: () => void } {
    let open: () => void = () => {};
    const promise = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { promise, open };
  }

  /** Every navigation state the router passes through from here on, other than idle. */
  function watchNavigation(): () => string[] {
    const seen: string[] = [];
    const stop = router.subscribe((state) => {
      if (state.navigation.state !== "idle") seen.push(state.navigation.state);
    });
    return () => {
      stop();
      return seen;
    };
  }

  /**
   * Counts the times the walk said it was warm. A record carries the value
   * the attribute LEFT, so a warm commit followed by a cold one in the same
   * batch is still counted; the value standing at the end is read once.
   */
  function watchWarm(): () => number {
    const body = byTestId("panel-body");
    if (body === null) throw new Error("panel body missing");
    let warmCommitCount = 0;
    const count = (records: MutationRecord[]) => {
      for (const record of records) {
        if (record.oldValue === "true") warmCommitCount += 1;
      }
    };
    const observer = new MutationObserver(count);
    observer.observe(body, {
      attributes: true,
      attributeFilter: ["data-walk-warm"],
      attributeOldValue: true,
    });
    return () => {
      count(observer.takeRecords());
      observer.disconnect();
      return warmCommitCount + (body.getAttribute("data-walk-warm") === "true" ? 1 : 0);
    };
  }

  /**
   * A selection move that reaches the router at once, as back and forward do.
   * A row's door no longer does while reads are on their way back (D-390).
   */
  async function routerMove(ref: string): Promise<void> {
    await act(async () => {
      void router.navigate(`/org/decisions?panel=advance:${ref}`, { preventScrollReset: true });
    });
  }

  /** Decide the first row with the list's own loader held open: the ack lands, its refresh is out. */
  async function decideWithTheRefreshHeld(
    rows: () => string[] = threeRows,
  ): Promise<{ open: () => void }> {
    liveRows = rows();
    await mount(`/org/decisions?panel=advance:${DEC_1}`);
    const refresh = gate();
    hostListGate = refresh.promise;
    await click(byTestId("decision-advance-pass"));
    expect(panelParam()).toBe(`advance:${DEC_2}`);
    expect(router.state.revalidation).toBe("loading");
    // The write is saved; the list on screen still shows the decided row.
    expect(liveRows).not.toContain(`advance:${DEC_1}`);
    expect(door(DEC_1)).not.toBeNull();
    return refresh;
  }

  it("opens another row immediately and pushes once after the uninterrupted refresh removes the answered row without extra loader calls", async () => {
    // The last row is cold: the row after the one the ack moved to was being
    // warmed when the refresh began, and the router re-reads that one with it.
    const refresh = await decideWithTheRefreshHeld(() => [
      ...threeRows(),
      `advance:${DEC_ACCEPTED}`,
    ]);
    const loadsBefore = hostListLoads;

    await click(door(DEC_ACCEPTED));
    // The row is drawn at the press and its own read brings its content, with
    // the list's read still out; the URL has not moved and the router was
    // handed nothing to wait on, so the refresh stands.
    expect(byTestId("panel-position")?.textContent).toBe("4/4");
    expect(byTestId(`decision-card-advance-${DEC_ACCEPTED}`)).not.toBeNull();
    expect(panelParam()).toBe(`advance:${DEC_2}`);
    expect(router.state.navigation.state).toBe("idle");
    expect(router.state.revalidation).toBe("loading");
    expect(hostListLoads).toBe(loadsBefore);

    hostListGate = null;
    await act(async () => {
      refresh.open();
    });
    await act(async () => {});
    expect(router.state.revalidation).toBe("idle");
    expect(router.state.navigation.state).toBe("idle");
    expect(panelParam()).toBe(`advance:${DEC_ACCEPTED}`);
    expect(router.state.historyAction).toBe("PUSH");
    expect(router.state.location.state).toBeNull();
    expect(byTestId("panel-position")?.textContent).toBe("3/3");
    expect(door(DEC_1)).toBeNull();
    await act(async () => {});
    expect(hostListLoads).toBe(loadsBefore);
  });

  it("retries once after immediate history navigation interrupts refresh and removes the answered row without further navigation", async () => {
    const refresh = await decideWithTheRefreshHeld();
    const loadsBefore = hostListLoads;

    await routerMove(DEC_4);
    // The move landed at once, over the refresh still held open.
    expect(panelParam()).toBe(`advance:${DEC_4}`);
    // The dropped refresh was asked again: one more read of the list, as an
    // uninterrupted pass.
    const navigationStates = watchNavigation();
    expect(hostListLoads).toBe(loadsBefore + 1);
    expect(router.state.revalidation).toBe("loading");
    expect(router.state.navigation.state).toBe("idle");
    // The pass asked again stays armed for as long as it is out: the commit
    // that asks is the commit that shows the dropped pass back at idle, and
    // the idle effects of that commit must not disarm it.
    const page = new URL("http://page.invalid/org/decisions");
    expect(isArmedPanelAckPass(page, page)).toBe(true);

    hostListGate = null;
    await act(async () => {
      refresh.open();
    });
    expect(router.state.revalidation).toBe("idle");
    expect(isArmedPanelAckPass(page, page)).toBe(false);
    expect(door(DEC_1)).toBeNull();
    expect(door(DEC_2)).not.toBeNull();
    await act(async () => {});
    expect(hostListLoads).toBe(loadsBefore + 1);
    expect(navigationStates()).toEqual([]);
  });

  it("closes immediately on Escape and updates the URL once the uninterrupted refresh removes the answered row", async () => {
    const refresh = await decideWithTheRefreshHeld();
    const loadsBefore = hostListLoads;
    const content = byTestId("list-detail-panel");
    if (content === null) throw new Error("panel missing");

    await key(content, "Escape");
    // The face closed at the press. The hand did not go to the router while
    // the refresh's reads are out, so the refresh was not dropped.
    expect(byTestId("list-detail-panel")).toBeNull();
    expect(panelParam()).toBe(`advance:${DEC_2}`);
    expect(router.state.navigation.state).toBe("idle");
    expect(router.state.revalidation).toBe("loading");
    expect(hostListLoads).toBe(loadsBefore);

    hostListGate = null;
    await act(async () => {
      refresh.open();
    });
    await act(async () => {});
    expect(router.state.revalidation).toBe("idle");
    expect(panelParam()).toBeNull();
    expect(byTestId("list-detail-panel")).toBeNull();
    expect(door(DEC_1)).toBeNull();
    expect(door(DEC_2)).not.toBeNull();
    expect(hostListLoads).toBe(loadsBefore);
  });

  it("advances immediately on j and updates progress after refresh without prematurely marking navigation warm", async () => {
    const refresh = await decideWithTheRefreshHeld();
    const loadsBefore = hostListLoads;
    expect(byTestId("panel-position")?.textContent).toBe("2/3");
    // Every commit from here to the release: the refresh is still owed.
    const warmCommits = watchWarm();

    await key(byTestId("list-detail-panel") as HTMLElement, "j");
    expect(byTestId("panel-position")?.textContent).toBe("3/3");
    expect(panelParam()).toBe(`advance:${DEC_2}`);
    expect(hostListLoads).toBe(loadsBefore);
    expect(router.state.revalidation).toBe("loading");
    expect(router.state.navigation.state).toBe("idle");
    expect(walkWarm()).toBe("false");
    expect(warmCommits()).toBe(0);

    hostListGate = null;
    await act(async () => {
      refresh.open();
    });
    await act(async () => {});
    expect(router.state.revalidation).toBe("idle");
    expect(panelParam()).toBe(`advance:${DEC_4}`);
    expect(door(DEC_1)).toBeNull();
    expect(byTestId("panel-position")?.textContent).toBe("2/2");
    expect(walkWarm()).toBe("true");
    await act(async () => {});
    expect(hostListLoads).toBe(loadsBefore);
  });

  it("sends Escape to the router immediately when no read is pending and retries the interrupted refresh once after landing", async () => {
    // Two rows of one job: after the answer the panel stands on the last one,
    // with no neighbor left to warm and no new job reference — the refresh is
    // out and no read is in flight.
    liveRows = [`advance:${DEC_1}`, `advance:${DEC_4}`];
    await mount(`/org/decisions?panel=advance:${DEC_1}`);
    const refresh = gate();
    hostListGate = refresh.promise;
    await click(byTestId("decision-advance-pass"));
    expect(panelParam()).toBe(`advance:${DEC_4}`);
    expect(router.state.revalidation).toBe("loading");
    expect(
      [...router.state.fetchers.values()].filter(
        (fetcher) => fetcher.state !== "idle" && fetcher.formMethod === undefined,
      ),
    ).toEqual([]);
    const loadsBefore = hostListLoads;

    await key(byTestId("list-detail-panel") as HTMLElement, "Escape");
    expect(panelParam()).toBeNull();
    expect(byTestId("list-detail-panel")).toBeNull();
    expect(hostListLoads).toBe(loadsBefore + 1);
    expect(router.state.revalidation).toBe("loading");

    hostListGate = null;
    await act(async () => {
      refresh.open();
    });
    expect(router.state.revalidation).toBe("idle");
    expect(door(DEC_1)).toBeNull();
    await act(async () => {});
    expect(hostListLoads).toBe(loadsBefore + 1);
  });

  it("retries once after each of two interruptions and eventually receives the result", async () => {
    const refresh = await decideWithTheRefreshHeld();
    const loadsBefore = hostListLoads;

    await routerMove(DEC_4);
    expect(hostListLoads).toBe(loadsBefore + 1);
    await routerMove(DEC_2);
    expect(panelParam()).toBe(`advance:${DEC_2}`);
    expect(hostListLoads).toBe(loadsBefore + 2);
    expect(router.state.revalidation).toBe("loading");

    hostListGate = null;
    await act(async () => {
      refresh.open();
    });
    expect(router.state.revalidation).toBe("idle");
    expect(door(DEC_1)).toBeNull();
    await act(async () => {});
    expect(hostListLoads).toBe(loadsBefore + 2);
  });

  it("preserves the next decision's pending refresh across the preceding response and reads once after advancement", async () => {
    hostWindow = true;
    // 1. The first decision: the ack lands and its refresh is out on the
    //    list's own loader.
    const refresh = await decideWithTheRefreshHeld();
    // 2. The second decision, answered while that refresh is out, with a
    //    resident window's re-read held: its move waits (D-128) and its own
    //    refresh is owed.
    await click(byTestId("window-load"));
    const window = gate();
    windowGate = window.promise;
    await click(byTestId("decision-advance-pass"));
    expect(byTestId("panel-body")?.getAttribute("data-advance-held")).toBe("true");
    expect(panelParam()).toBe(`advance:${DEC_2}`);
    // 3. The first refresh returns, uncut, while the second move still waits:
    //    settling it must not pay the second decision's debt.
    hostListGate = null;
    await act(async () => {
      refresh.open();
    });
    expect(panelParam()).toBe(`advance:${DEC_2}`);
    expect(walkWarm()).toBe("false");
    const loadsBefore = hostListLoads;
    // 4. The window returns: the move fires, and the refresh the second
    //    decision owes is asked once it has landed.
    windowGate = null;
    await act(async () => {
      window.open();
    });
    expect(panelParam()).toBe(`advance:${DEC_4}`);
    await act(async () => {});
    expect(hostListLoads).toBe(loadsBefore + 1);
    expect(router.state.revalidation).toBe("idle");
    expect(walkWarm()).toBe("true");
  });

  it("skips retry after another page loads its own list even when the host persists", async () => {
    const refresh = await decideWithTheRefreshHeld();
    // The move to the other page reads its own list at once.
    hostListGate = null;
    const loadsBefore = hostListLoads;
    await act(async () => {
      await router.navigate("/org/elsewhere");
    });
    expect(router.state.location.pathname).toBe("/org/elsewhere");
    // The same host, with the same kernel, is still on the page.
    expect(byTestId("host-list")).not.toBeNull();
    expect(hostListLoads).toBe(loadsBefore + 1);
    await act(async () => {
      refresh.open();
    });
    await act(async () => {});
    expect(hostListLoads).toBe(loadsBefore + 1);
    expect(router.state.revalidation).toBe("idle");
  });
});

/**
 * The debt for a re-read the kernel did not ask for: a write
 * made anywhere on the page, its list re-read taken away by a selection move
 * the kernel did not make either — a host's door, back. The reads are held
 * open by gates and every count is the loader's own.
 */
describe("retrying post-write list refresh once after interrupted panel or history navigation", () => {
  const panelParam = (): string | null =>
    new URLSearchParams(router.state.location.search).get("panel");
  const threeRows = () => [`advance:${DEC_1}`, `advance:${DEC_2}`, `advance:${DEC_4}`];
  const door = (ref: string): HTMLElement | null => byTestId(`door-advance:${ref}`);
  const readsOut = (): string[] =>
    [...router.state.fetchers].filter(([, f]) => f.state !== "idle").map(([name]) => name);

  beforeEach(() => {
    frameworkDataStrategy = true;
  });

  function gate(): { promise: Promise<void>; open: () => void } {
    let open: () => void = () => {};
    const promise = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { promise, open };
  }

  /**
   * A selection move that reaches the router at once, as back and forward do.
   * A row's door no longer does while reads are on their way back (D-390).
   */
  async function routerMove(ref: string): Promise<void> {
    await act(async () => {
      void router.navigate(`/org/decisions?panel=advance:${ref}`, { preventScrollReset: true });
    });
  }

  /** Write on the list with the list's own loader held open: the answer is back, its re-read is out. */
  async function writeWithTheRereadHeld(
    entry: string,
    hand: "row-write" | "row-form-write" = "row-write",
  ): Promise<{ open: () => void; loadsBefore: number }> {
    liveRows = threeRows();
    await mount(entry);
    const loadsBefore = hostListLoads;
    const reread = gate();
    hostListGate = reread.promise;
    await click(byTestId(hand));
    expect(hostListLoads).toBe(loadsBefore + 1);
    expect(liveRows).not.toContain(`advance:${DEC_1}`);
    expect(door(DEC_1)).not.toBeNull();
    return { open: reread.open, loadsBefore };
  }

  async function release(open: () => void): Promise<void> {
    hostListGate = null;
    await act(async () => {
      open();
    });
    await act(async () => {});
  }

  it("opens another row immediately after a list write and refreshes the changed row once after landing without navigation", async () => {
    const { open, loadsBefore } = await writeWithTheRereadHeld("/org/decisions");

    await click(door(DEC_4));
    expect(panelParam()).toBe(`advance:${DEC_4}`);
    expect(hostListLoads).toBe(loadsBefore + 2);
    expect(router.state.revalidation).toBe("loading");
    expect(router.state.navigation.state).toBe("idle");

    await release(open);
    expect(router.state.revalidation).toBe("idle");
    expect(door(DEC_1)).toBeNull();
    expect(hostListLoads).toBe(loadsBefore + 2);
  });

  it("refreshes the changed row once after Back interrupts a list write refresh with the panel open", async () => {
    liveRows = threeRows();
    await mount("/org/decisions");
    await click(door(DEC_2));
    expect(panelParam()).toBe(`advance:${DEC_2}`);
    const loadsBefore = hostListLoads;
    const reread = gate();
    hostListGate = reread.promise;
    await click(byTestId("row-write"));
    expect(hostListLoads).toBe(loadsBefore + 1);

    await act(async () => {
      await router.navigate(-1);
    });
    expect(panelParam()).toBeNull();
    expect(hostListLoads).toBe(loadsBefore + 2);

    await release(reread.open);
    expect(door(DEC_1)).toBeNull();
    expect(hostListLoads).toBe(loadsBefore + 2);
  });

  it("refreshes once after opening a panel interrupts a page form refresh", async () => {
    const { open, loadsBefore } = await writeWithTheRereadHeld("/org/decisions", "row-form-write");
    expect(router.state.navigation.state).toBe("loading");

    await click(door(DEC_4));
    expect(panelParam()).toBe(`advance:${DEC_4}`);
    expect(hostListLoads).toBe(loadsBefore + 2);

    await release(open);
    expect(door(DEC_1)).toBeNull();
    expect(hostListLoads).toBe(loadsBefore + 2);
  });

  it("reads once for uninterrupted writes or opening during submission and never for navigation without writes", async () => {
    const waited = await writeWithTheRereadHeld("/org/decisions");
    await release(waited.open);
    expect(door(DEC_1)).toBeNull();
    expect(hostListLoads).toBe(waited.loadsBefore + 1);

    // The door pressed while the write is still going out lands before the
    // answer: the write's re-read starts after it and nothing cuts it.
    liveRows = threeRows();
    await mountFresh("/org/decisions");
    let loadsBefore = hostListLoads;
    const answer = gate();
    decideGate = answer.promise;
    await click(byTestId("row-write"));
    await click(door(DEC_4));
    expect(panelParam()).toBe(`advance:${DEC_4}`);
    decideGate = null;
    await act(async () => {
      answer.open();
    });
    await act(async () => {});
    expect(hostListLoads).toBe(loadsBefore + 1);

    liveRows = threeRows();
    await mountFresh("/org/decisions");
    loadsBefore = hostListLoads;
    await click(door(DEC_1));
    await click(door(DEC_2));
    await act(async () => {
      await router.navigate(-1);
    });
    expect(panelParam()).toBe(`advance:${DEC_1}`);
    await key(byTestId("list-detail-panel") as HTMLElement, "Escape");
    await act(async () => {});
    expect(panelParam()).toBeNull();
    expect(hostListLoads).toBe(loadsBefore);
  });

  it("recovers an interrupted history read once after the write refresh settles without leaving pending router reads", async () => {
    hostWindow = true;
    liveRows = threeRows();
    await mount("/org/decisions");
    await click(byTestId("window-load"));
    const loadsBefore = hostListLoads;
    const windowsBefore = windowLoadCount;
    const reread = gate();
    hostListGate = reread.promise;
    const window = gate();
    windowGate = window.promise;
    await click(byTestId("row-write"));
    // The first move takes the window's re-read with it and waits on it.
    await routerMove(DEC_2);
    expect(router.state.navigation.state).toBe("loading");
    // The write's own pass settles; the move still waits.
    hostListGate = null;
    await act(async () => {
      reread.open();
    });
    expect(router.state.navigation.state).toBe("loading");
    expect(door(DEC_1)).toBeNull();
    expect(hostListLoads).toBe(loadsBefore + 1);
    // The second move lands at once and leaves the window's read behind;
    // the kernel owes the one pass that picks it up again.
    const windowsAtTheCut = windowLoadCount;
    await routerMove(DEC_4);
    expect(panelParam()).toBe(`advance:${DEC_4}`);
    expect(router.state.navigation.state).toBe("idle");
    expect(windowLoadCount).toBe(windowsAtTheCut + 1);
    expect(windowsAtTheCut).toBeGreaterThan(windowsBefore);
    expect(hostListLoads).toBe(loadsBefore + 2);

    windowGate = null;
    await act(async () => {
      window.open();
    });
    await act(async () => {});
    expect(readsOut()).toEqual([]);
    expect(router.state.revalidation).toBe("idle");
    expect(hostListLoads).toBe(loadsBefore + 2);
  });

  it("avoids extra reads when consecutive openings or a form destination already reload the list", async () => {
    hostWindow = true;
    liveRows = threeRows();
    await mount("/org/decisions");
    // A clock pass is out and a cold read is in flight: no write anywhere.
    const window = gate();
    windowGate = window.promise;
    await click(byTestId("window-load"));
    let loadsBefore = hostListLoads;
    armDecisionAckRevalidation("poll");
    await act(async () => {
      void router.revalidate();
    });
    await click(door(DEC_2));
    await click(door(DEC_4));
    windowGate = null;
    await act(async () => {
      window.open();
    });
    await act(async () => {});
    expect(readsOut()).toEqual([]);
    expect(hostListLoads).toBe(loadsBefore + 1);

    // The write is still going out when the second door replaces the first.
    liveRows = threeRows();
    await mountFresh("/org/decisions");
    const cold = gate();
    windowGate = cold.promise;
    await click(byTestId("window-load"));
    const answer = gate();
    decideGate = answer.promise;
    loadsBefore = hostListLoads;
    await click(byTestId("row-write"));
    await click(door(DEC_2));
    await click(door(DEC_4));
    decideGate = null;
    windowGate = null;
    await act(async () => {
      answer.open();
      cold.open();
    });
    await act(async () => {});
    expect(readsOut()).toEqual([]);
    expect(door(DEC_1)).toBeNull();
    expect(hostListLoads).toBe(loadsBefore + 1);

    // A page form lands over a row write's re-read: its own read delivers.
    liveRows = threeRows();
    await mountFresh("/org/decisions");
    loadsBefore = hostListLoads;
    const reread = gate();
    hostListGate = reread.promise;
    await click(byTestId("row-write"));
    hostListGate = null;
    await click(byTestId("row-form-write"));
    expect(router.state.navigation.state).toBe("idle");
    await release(reread.open);
    expect(hostListLoads).toBe(loadsBefore + 2);
  });

  it("reloads the written row once after a rejected page form (400) interrupts refresh without reading the list", async () => {
    const { open, loadsBefore } = await writeWithTheRereadHeld("/org/decisions");
    refuseDecisions = true;
    hostListGate = null;

    await click(byTestId("row-form-write"));
    expect(router.state.navigation.state).toBe("idle");
    await release(open);
    expect(readsOut()).toEqual([]);
    expect(hostListLoads).toBe(loadsBefore + 2);
    expect(door(DEC_1)).toBeNull();
  });

  it("opens immediately during a persistent read and sends a single navigation after the original write refresh finishes", async () => {
    hostWindow = true;
    liveRows = threeRows();
    await mount("/org/decisions");
    await click(byTestId("window-load"));
    const loadsBefore = hostListLoads;
    const window = gate();
    windowGate = window.promise;
    await click(byTestId("row-write"));
    expect(readsOut().length).toBeGreaterThan(0);

    await click(door(DEC_2));
    expect(byTestId(`decision-card-advance-${DEC_2}`)).not.toBeNull();
    expect(panelParam()).toBeNull();
    expect(router.state.navigation.state).toBe("idle");

    windowGate = null;
    await act(async () => {
      window.open();
    });
    await act(async () => {});
    expect(panelParam()).toBe(`advance:${DEC_2}`);
    expect(router.state.historyAction).toBe("PUSH");
    expect(readsOut()).toEqual([]);
    expect(router.state.revalidation).toBe("idle");
    expect(door(DEC_1)).toBeNull();
    expect(hostListLoads).toBe(loadsBefore + 1);
    // Back closes: the door left one history step.
    await act(async () => {
      await router.navigate(-1);
    });
    expect(panelParam()).toBeNull();
    expect(byTestId("list-detail-panel")).toBeNull();
  });

  it("coalesces interrupted navigation and write refreshes into one post-navigation list read", async () => {
    hostWindow = true;
    liveRows = threeRows();
    await mount("/org/decisions");
    await click(byTestId("window-load"));
    const loadsBefore = hostListLoads;
    const reread = gate();
    hostListGate = reread.promise;
    const window = gate();
    windowGate = window.promise;
    await click(byTestId("row-write"));
    await routerMove(DEC_2);
    expect(router.state.navigation.state).toBe("loading");
    // The write's re-read is still out when the second move replaces the first.
    await routerMove(DEC_4);
    expect(hostListLoads).toBe(loadsBefore + 1);

    windowGate = null;
    await act(async () => {
      window.open();
    });
    await act(async () => {});
    expect(panelParam()).toBe(`advance:${DEC_4}`);
    expect(hostListLoads).toBe(loadsBefore + 2);

    await release(reread.open);
    expect(door(DEC_1)).toBeNull();
    expect(readsOut()).toEqual([]);
    expect(hostListLoads).toBe(loadsBefore + 2);
  });
});

describe("immediate manual panel navigation and closing during pending router reads", () => {
  const panelParam = (): string | null =>
    new URLSearchParams(router.state.location.search).get("panel");
  /** The `?panel=` of the move the router is still waiting on. */
  const pendingPanelParam = (): string | null | undefined =>
    router.state.navigation.location === undefined
      ? undefined
      : new URLSearchParams(router.state.navigation.location.search).get("panel");
  const position = (): string | null | undefined => byTestId("panel-position")?.textContent;
  const fourRows = () => [
    `advance:${DEC_1}`,
    `advance:${DEC_2}`,
    `advance:${DEC_4}`,
    `advance:${DEC_ACCEPTED}`,
  ];
  const door = (ref: string): HTMLElement | null => byTestId(`door-advance:${ref}`);
  /** The reads the router itself shows in flight — never what React has drawn. */
  const routerReadsInFlight = (): string[] =>
    [...router.state.fetchers]
      .filter(([, fetcher]) => fetcher.state !== "idle")
      .map(([fetcherKey]) => fetcherKey);

  function gate(): { promise: Promise<void>; open: () => void } {
    let open: () => void = () => {};
    const promise = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { promise, open };
  }

  /** Counts every time the panel, or the invalid-value notice, is ADDED to the page from here on. */
  function watchAppearances(): () => { panel: number; invalid: number } {
    const seen = { panel: 0, invalid: 0 };
    const count = (records: MutationRecord[]) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof HTMLElement)) continue;
          for (const [name, testId] of [
            ["panel", "list-detail-panel"],
            ["invalid", "panel-invalid-recovery"],
          ] as const) {
            const selector = `[data-testid='${testId}']`;
            if (node.matches(selector) || node.querySelector(selector) !== null) seen[name] += 1;
          }
        }
      }
    };
    const observer = new MutationObserver(count);
    observer.observe(document.body, { childList: true, subtree: true });
    return () => {
      count(observer.takeRecords());
      observer.disconnect();
      return seen;
    };
  }

  /**
   * Decide the first row while the panel's own reads are held open: the ack
   * moves to the second row at once (nothing was in flight), and its refresh
   * is out re-reading the residents — the state a hand pressed right after an
   * answer finds. A move started now waits on those reads.
   */
  async function decideWithThePanelReadsHeld(
    rows: () => string[] = fourRows,
  ): Promise<{ open: () => void }> {
    liveRows = rows();
    await mount(`/org/decisions?panel=advance:${DEC_1}`);
    const reads = gate();
    detailGate = reads.promise;
    referenceGate = reads.promise;
    await click(byTestId("decision-advance-pass"));
    expect(panelParam()).toBe(`advance:${DEC_2}`);
    expect(router.state.navigation.state).toBe("idle");
    expect(router.state.revalidation).toBe("loading");
    expect(routerReadsInFlight().length).toBeGreaterThan(0);
    return {
      open: () => {
        detailGate = null;
        referenceGate = null;
        reads.open();
      },
    };
  }

  /**
   * A pool walk right after a room hand: shortlist was answered, and the reads
   * its answer started — the room it was pressed in and the warm neighbors —
   * are out. Each keeps the content it had.
   */
  async function poolAfterAHand(start: string = CAND_A): Promise<void> {
    await mount(`/pools/p-1?panel=${start}`, { deferred: true });
    await answerPool();
    expect(byTestId("panel-body")?.getAttribute("data-walk-warm")).toBe("true");
    await click(byTestId(`watchlist-toggle-${start}`));
    await settleWrites();
    expect(toastTitles()).toEqual([`${NAMES[start]}さんを手元に置きました`]);
    expect(routerReadsInFlight().length).toBeGreaterThan(0);
  }

  /**
   * A pool walk under a pass nobody decided for (the page's clock): the pass
   * started while the next room's first read was still out.
   */
  async function poolWithAClockPassOut(): Promise<void> {
    await mount(`/pools/p-1?panel=${CAND_A}`, { deferred: true });
    await act(async () => {
      const resolve = pending.get(CAND_A);
      pending.delete(CAND_A);
      resolve?.(candidateView(CAND_A, "Taro Candidate"));
    });
    expect(byTestId("panel-title")?.textContent).toBe("Taro Candidate");
    expect(routerReadsInFlight().length).toBeGreaterThan(0);
    await act(async () => {
      void router.revalidate();
    });
    expect(router.state.revalidation).toBe("loading");
  }

  /** Answer every deferred candidate read, until none is asked. */
  async function answerPool(): Promise<void> {
    for (let turn = 0; turn < 4 && pending.size > 0; turn += 1) {
      await act(async () => {
        for (const [personId, resolve] of [...pending]) {
          pending.delete(personId);
          resolve(candidateView(personId, NAMES[personId] ?? "?"));
        }
      });
    }
    await settleWrites();
  }

  it.each([
    ["Esc", async () => key(byTestId("list-detail-panel") as HTMLElement, "Escape")],
    ["Close", async () => click(byTestId("slide-over-close"))],
  ] as const)(
    "%s closes in the same act before the URL catches up without interrupting refresh or leaving pending reads (AC2)",
    async (_name, press) => {
      const reads = await decideWithThePanelReadsHeld();
      const appearances = watchAppearances();

      await press();
      // The face moved at the press; the URL has not, and the router was not
      // handed a move to wait on.
      expect(byTestId("list-detail-panel")).toBeNull();
      expect(router.state.navigation.state).toBe("idle");
      expect(panelParam()).toBe(`advance:${DEC_2}`);
      expect(routerReadsInFlight().length).toBeGreaterThan(0);
      expect(byTestId("panel-invalid-recovery")).toBeNull();
      // More renders while the reads are out: an urgent one, and a turn of the loop.
      await act(async () => {
        bumpHost();
      });
      await settleWrites();
      expect(panelParam()).toBe(`advance:${DEC_2}`);
      expect(byTestId("list-detail-panel")).toBeNull();

      const loadsBefore = hostListLoads;
      await act(async () => {
        reads.open();
      });
      await settleWrites();
      expect(panelParam()).toBeNull();
      expect(router.state.navigation.state).toBe("idle");
      expect(router.state.revalidation).toBe("idle");
      expect(routerReadsInFlight()).toEqual([]);
      expect(byTestId("list-detail-panel")).toBeNull();
      expect(appearances()).toEqual({ panel: 0, invalid: 0 });
      expect(router.state.location.state).toEqual({ mwPanelHandMove: true });
      // The close cut nothing: the list was read no further.
      expect(hostListLoads).toBe(loadsBefore);
      expect(door(DEC_1)).toBeNull();
      await settleWrites();
      expect(hostListLoads).toBe(loadsBefore);
    },
  );

  it("opens another row immediately after closing, pushes only the new opening and preserves Back and automatic advancement", async () => {
    const reads = await decideWithThePanelReadsHeld();
    await key(byTestId("list-detail-panel") as HTMLElement, "Escape");
    expect(byTestId("list-detail-panel")).toBeNull();
    expect(routerReadsInFlight().length).toBeGreaterThan(0);
    // Every location the router lands on from here.
    const landings: string[] = [];
    let seenKey = router.state.location.key;
    const stop = router.subscribe((state) => {
      if (state.location.key === seenKey) return;
      seenKey = state.location.key;
      landings.push(`${state.historyAction} ${state.location.search}`);
    });

    // The door before the URL caught up with the close: the kernel draws the
    // row at the press and keeps the move here, like the hand before it.
    await click(door(DEC_4));
    expect(byTestId("list-detail-panel")).not.toBeNull();
    expect(position()).toBe("2/3");
    expect(router.state.navigation.state).toBe("idle");
    expect(panelParam()).toBe(`advance:${DEC_2}`);
    await act(async () => {
      bumpHost();
    });
    await settleWrites();
    expect(position()).toBe("2/3");
    expect(landings).toEqual([]);

    await act(async () => {
      reads.open();
    });
    await settleWrites();
    await settleWrites();
    stop();
    // One move reached the router: the door's push. The close never went out.
    expect(landings).toEqual([`PUSH ?panel=advance%3A${DEC_4}`]);
    expect(router.state.location.state).toBeNull();
    expect(panelParam()).toBe(`advance:${DEC_4}`);
    expect(router.state.navigation.state).toBe("idle");
    expect(router.state.revalidation).toBe("idle");
    expect(routerReadsInFlight()).toEqual([]);
    expect(byTestId(`decision-card-advance-${DEC_4}`)).not.toBeNull();
    expect(byTestId("panel-body")?.getAttribute("data-walk-warm")).toBe("true");

    // Back, once: the entry the door was pressed on.
    await act(async () => {
      await router.navigate(-1);
    });
    await settleWrites();
    expect(panelParam()).toBe(`advance:${DEC_2}`);
    await act(async () => {
      await router.navigate(1);
    });
    await settleWrites();
    expect(panelParam()).toBe(`advance:${DEC_4}`);

    // The next decision is not held by a read that never returns.
    await click(byTestId("decision-advance-pass"));
    await settleWrites();
    expect(byTestId("panel-body")?.getAttribute("data-advance-held")).toBe("false");
    expect(panelParam()).toBe(`advance:${DEC_ACCEPTED}`);
    expect(routerReadsInFlight()).toEqual([]);
  });

  it("closes immediately on Escape before URL synchronization and removes panel without pushing the opening", async () => {
    const reads = await decideWithThePanelReadsHeld();
    await key(byTestId("list-detail-panel") as HTMLElement, "Escape");
    await click(door(DEC_4));
    expect(position()).toBe("2/3");
    await key(byTestId("list-detail-panel") as HTMLElement, "Escape");
    expect(byTestId("list-detail-panel")).toBeNull();
    expect(panelParam()).toBe(`advance:${DEC_2}`);

    await act(async () => {
      reads.open();
    });
    await settleWrites();
    await settleWrites();
    expect(panelParam()).toBeNull();
    expect(router.state.historyAction).toBe("REPLACE");
    expect(byTestId("list-detail-panel")).toBeNull();
    expect(routerReadsInFlight()).toEqual([]);
  });

  it("advances immediately before URL synchronization and records the destination as a single opening", async () => {
    const reads = await decideWithThePanelReadsHeld();
    await key(byTestId("list-detail-panel") as HTMLElement, "Escape");
    await click(door(DEC_4));
    await click(byTestId("panel-next"));
    expect(position()).toBe("3/3");
    expect(panelParam()).toBe(`advance:${DEC_2}`);

    await act(async () => {
      reads.open();
    });
    await settleWrites();
    await settleWrites();
    expect(panelParam()).toBe(`advance:${DEC_ACCEPTED}`);
    expect(router.state.historyAction).toBe("PUSH");
    await act(async () => {
      await router.navigate(-1);
    });
    await settleWrites();
    expect(panelParam()).toBe(`advance:${DEC_2}`);
  });

  it("leaves modified clicks to native link handling even during pending reads", async () => {
    const reads = await decideWithThePanelReadsHeld();
    await key(byTestId("list-detail-panel") as HTMLElement, "Escape");
    expect(byTestId("list-detail-panel")).toBeNull();
    // jsdom would follow the link; the browser's own default is not under test.
    let leftToTheLink = false;
    const swallow = (event: MouseEvent) => {
      leftToTheLink = !event.defaultPrevented;
      event.preventDefault();
    };
    document.addEventListener("click", swallow, { once: true });
    await act(async () => {
      door(DEC_4)?.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true }),
      );
    });
    expect(leftToTheLink).toBe(true);
    expect(byTestId("list-detail-panel")).toBeNull();
    expect(panelParam()).toBe(`advance:${DEC_2}`);
    await act(async () => {
      reads.open();
    });
    await settleWrites();
    expect(panelParam()).toBeNull();
  });

  it("handles same-list person chip openings immediately during pending closure and ignores settled, external and unsupported targets", async () => {
    liveRows = fourRows();
    await mount("/org/decisions");
    const doorTo = (ref: string) => `/org/decisions?panel=advance:${ref}`;
    expect(panelDoorTaken(doorTo(DEC_2))).toBe(false);
    await act(async () => {
      root.unmount();
    });
    container.remove();

    const reads = await decideWithThePanelReadsHeld();
    await key(byTestId("list-detail-panel") as HTMLElement, "Escape");
    expect(byTestId("list-detail-panel")).toBeNull();
    expect(panelDoorTaken("/org/elsewhere?panel=advance:x")).toBe(false);
    expect(panelDoorTaken(`/org/decisions?panel=${CAND_A}`)).toBe(false);
    let taken = false;
    await act(async () => {
      taken = panelDoorTaken(doorTo(DEC_4));
    });
    expect(taken).toBe(true);
    expect(position()).toBe("2/3");
    expect(panelParam()).toBe(`advance:${DEC_2}`);
    await act(async () => {
      reads.open();
    });
    await settleWrites();
    await settleWrites();
    expect(panelParam()).toBe(`advance:${DEC_4}`);
    expect(router.state.historyAction).toBe("PUSH");
  });

  describe("host navigation between panel closure and URL synchronization", () => {
    it("preserves updated row selection without reopening a closed panel from a stale parameter", async () => {
      const reads = await decideWithThePanelReadsHeld();
      await key(byTestId("list-detail-panel") as HTMLElement, "Escape");
      expect(byTestId("list-detail-panel")).toBeNull();
      const appearances = watchAppearances();
      // The host rebuilds the search from the URL it sees — the panel the
      // hand just left is still in it.
      await act(async () => {
        void router.navigate(`/org/decisions?panel=advance:${DEC_2}&selected=x`, {
          replace: true,
          preventScrollReset: true,
        });
      });
      await act(async () => {
        reads.open();
      });
      await settleWrites();
      await settleWrites();
      expect(byTestId("list-detail-panel")).toBeNull();
      expect(appearances()).toEqual({ panel: 0, invalid: 0 });
      expect(router.state.location.search).toBe("?selected=x");
      expect(router.state.navigation.state).toBe("idle");
      expect(routerReadsInFlight()).toEqual([]);
    });

    it("keeps the panel closed across a same-URL form submission and removes the parameter when reads finish", async () => {
      const reads = await decideWithThePanelReadsHeld();
      await key(byTestId("list-detail-panel") as HTMLElement, "Escape");
      expect(byTestId("list-detail-panel")).toBeNull();
      const appearances = watchAppearances();
      // A form on the page, answered in place: its landing is the URL the
      // page is on, with the panel the hand just left still in it.
      const body = new FormData();
      body.set("candidacyId", "");
      await act(async () => {
        void router.navigate(`/org/decisions?panel=advance:${DEC_2}`, {
          formMethod: "post",
          formData: body,
          replace: true,
        });
      });
      await settleWrites();
      await act(async () => {
        reads.open();
      });
      await settleWrites();
      await settleWrites();
      expect(byTestId("list-detail-panel")).toBeNull();
      expect(appearances()).toEqual({ panel: 0, invalid: 0 });
      expect(panelParam()).toBeNull();
      expect(router.state.navigation.state).toBe("idle");
      expect(routerReadsInFlight()).toEqual([]);
    });

    it("reopens the just-closed row and discards the pending close", async () => {
      const reads = await decideWithThePanelReadsHeld();
      await key(byTestId("list-detail-panel") as HTMLElement, "Escape");
      expect(byTestId("list-detail-panel")).toBeNull();
      await click(door(DEC_2));
      await act(async () => {
        reads.open();
      });
      await settleWrites();
      await settleWrites();
      expect(panelParam()).toBe(`advance:${DEC_2}`);
      expect(byTestId(`decision-card-advance-${DEC_2}`)).not.toBeNull();
      expect(router.state.navigation.state).toBe("idle");
      expect(routerReadsInFlight()).toEqual([]);
    });
  });

  it("allows the next decision to advance after reopening without stale reads blocking it (R7)", async () => {
    const reads = await decideWithThePanelReadsHeld();
    await key(byTestId("list-detail-panel") as HTMLElement, "Escape");
    await act(async () => {
      reads.open();
    });
    await settleWrites();
    expect(panelParam()).toBeNull();
    expect(routerReadsInFlight()).toEqual([]);

    await click(door(DEC_2));
    await settleWrites();
    expect(byTestId(`decision-card-advance-${DEC_2}`)).not.toBeNull();
    await click(byTestId("decision-advance-pass"));
    await settleWrites();
    expect(byTestId("panel-body")?.getAttribute("data-advance-held")).toBe("false");
    expect(panelParam()).toBe(`advance:${DEC_4}`);
  });

  it.each([
    ["j", async () => key(byTestId("list-detail-panel") as HTMLElement, "j")],
    ["Next", async () => click(byTestId("panel-next"))],
  ] as const)(
    "%s shows content and progress immediately on consecutive steps and synchronizes the URL after reads finish (AC3)",
    async (_name, press) => {
      await poolAfterAHand();
      expect(byTestId("panel-title")?.textContent).toBe("Taro Candidate");

      await press();
      expect(byTestId("panel-title")?.textContent).toBe("Jiro Candidate");
      expect(position()).toBe("2/3");
      expect(byTestId(`watchlist-toggle-${CAND_B}`)).not.toBeNull();
      expect(router.state.navigation.state).toBe("idle");
      expect(panelParam()).toBe(CAND_A);

      // A second press counts from what is on screen, not from the URL.
      await press();
      expect(position()).toBe("3/3");
      expect(panelParam()).toBe(CAND_A);
      expect(router.state.navigation.state).toBe("idle");

      await answerPool();
      expect(panelParam()).toBe(CAND_C);
      expect(byTestId("panel-title")?.textContent).toBe("Saburo Candidate");
      expect(router.state.navigation.state).toBe("idle");
      expect(routerReadsInFlight()).toEqual([]);
      expect(router.state.location.state).toEqual({ mwPanelHandMove: true });
    },
  );

  it("returns to the original target without router navigation when reversing before synchronization", async () => {
    await poolAfterAHand();
    const keyBefore = router.state.location.key;
    const moves: string[] = [];
    const stop = router.subscribe((state) => {
      if (state.navigation.state !== "idle") moves.push(state.navigation.state);
    });
    await key(byTestId("list-detail-panel") as HTMLElement, "j");
    expect(byTestId("panel-title")?.textContent).toBe("Jiro Candidate");
    await key(byTestId("list-detail-panel") as HTMLElement, "k");
    expect(byTestId("panel-title")?.textContent).toBe("Taro Candidate");
    expect(position()).toBe("1/3");
    await answerPool();
    stop();
    // The URL was where the person ended up all along: no move was needed,
    // and a move to the URL the router is on would be a re-read of the page.
    expect(panelParam()).toBe(CAND_A);
    expect(router.state.location.key).toBe(keyBefore);
    expect(moves).toEqual([]);
    expect(routerReadsInFlight()).toEqual([]);
  });

  it("shows previous content and progress in the same act on k (AC3)", async () => {
    await poolAfterAHand(CAND_B);
    await key(byTestId("list-detail-panel") as HTMLElement, "k");
    expect(byTestId("panel-title")?.textContent).toBe("Taro Candidate");
    expect(position()).toBe("1/3");
    expect(panelParam()).toBe(CAND_B);
    await answerPool();
    expect(panelParam()).toBe(CAND_A);
    expect(routerReadsInFlight()).toEqual([]);
  });

  it("opens the candidate panel immediately from an internal person link and marks the navigation (AC3, R3)", async () => {
    hostAcceptsCandidate = true;
    const reads = await decideWithThePanelReadsHeld();
    const personDoor = byTestId("list-detail-panel")?.querySelector<HTMLElement>(
      "[data-testid='decision-open']",
    );
    await click(personDoor ?? null);
    expect(byTestId(`decision-card-advance-${DEC_2}`)).toBeNull();
    expect(byTestId("panel-title")?.textContent).toBe("Taro Candidate");
    expect(router.state.navigation.state).toBe("loading");
    expect(pendingPanelParam()).toBe(CAND_A);
    expect(router.state.navigation.location?.state).toEqual({ mwPanelHandMove: true });
    expect(panelParam()).toBe(`advance:${DEC_2}`);
    await act(async () => {
      reads.open();
    });
    await settleWrites();
    expect(panelParam()).toBe(CAND_A);
    expect(routerReadsInFlight()).toEqual([]);
  });

  describe("independent of the trigger (AC4)", () => {
    const starts = [
      [
        "Reload core data after a decision",
        async () => {
          const reads = await decideWithThePanelReadsHeld();
          return { from: `advance:${DEC_2}`, next: `advance:${DEC_4}`, settle: reads.open };
        },
      ],
      [
        "Reload after saving from the room",
        async () => {
          await poolAfterAHand();
          return { from: CAND_A, next: CAND_B, settle: () => {} };
        },
      ],
      [
        "Reload without a decision (page clock)",
        async () => {
          await poolWithAClockPassOut();
          return { from: CAND_A, next: CAND_B, settle: () => {} };
        },
      ],
    ] as const;

    it.each(starts)("%s handles Escape in the same act", async (_name, start) => {
      const { from, settle } = await start();
      await key(byTestId("list-detail-panel") as HTMLElement, "Escape");
      expect(byTestId("list-detail-panel")).toBeNull();
      expect(router.state.navigation.state).toBe("idle");
      expect(panelParam()).toBe(from);
      await act(async () => {
        settle();
      });
      await answerPool();
      expect(panelParam()).toBeNull();
      expect(router.state.navigation.state).toBe("idle");
      expect(routerReadsInFlight()).toEqual([]);
    });

    it.each(starts)("%s handles j in the same act", async (_name, start) => {
      const { from, next, settle } = await start();
      const before = position();
      await key(byTestId("list-detail-panel") as HTMLElement, "j");
      expect(position()).not.toBe(before);
      expect(router.state.navigation.state).toBe("idle");
      expect(panelParam()).toBe(from);
      await act(async () => {
        settle();
      });
      await answerPool();
      expect(panelParam()).toBe(next);
      expect(router.state.navigation.state).toBe("idle");
      expect(routerReadsInFlight()).toEqual([]);
    });
  });

  it("preserves automatic advancement, list refresh and one toast when answering before URL synchronization (AC5, R6)", async () => {
    // A pass nobody decided for is out on a resident window, so the step
    // waits here; the row walked to is warm and its card is up.
    hostWindow = true;
    liveRows = fourRows();
    await mount(`/org/decisions?panel=advance:${DEC_1}`);
    expect(byTestId("panel-body")?.getAttribute("data-walk-warm")).toBe("true");
    const window = gate();
    windowGate = window.promise;
    await click(byTestId("window-load"));
    await act(async () => {
      void router.revalidate();
    });
    expect(router.state.revalidation).toBe("loading");
    expect(routerReadsInFlight()).toEqual(["resident:window"]);

    await key(byTestId("list-detail-panel") as HTMLElement, "j");
    expect(byTestId(`decision-card-advance-${DEC_2}`)).not.toBeNull();
    expect(position()).toBe("2/4");
    expect(panelParam()).toBe(`advance:${DEC_1}`);

    await click(byTestId("decision-advance-pass"));
    await settleWrites();
    expect(vi.mocked(toast)).toHaveBeenCalledTimes(1);
    // The ack's move waits for the read still out, where the person stands.
    expect(byTestId("panel-body")?.getAttribute("data-advance-held")).toBe("true");
    expect(byTestId(`decision-card-advance-${DEC_4}`)).toBeNull();
    expect(panelParam()).toBe(`advance:${DEC_1}`);

    windowGate = null;
    await act(async () => {
      window.open();
    });
    await settleWrites();
    await settleWrites();
    // It moved on from the row that was answered, not from the URL's.
    expect(panelParam()).toBe(`advance:${DEC_4}`);
    expect(byTestId(`decision-card-advance-${DEC_4}`)).not.toBeNull();
    expect(router.state.navigation.state).toBe("idle");
    expect(router.state.revalidation).toBe("idle");
    expect(routerReadsInFlight()).toEqual([]);
    expect(byTestId("panel-body")?.getAttribute("data-advance-held")).toBe("false");
    // The answered row left the list: the refresh owed was delivered.
    expect(door(DEC_2)).toBeNull();
    expect(door(DEC_1)).not.toBeNull();
    expect(position()).toBe("2/3");
    expect(byTestId("panel-body")?.getAttribute("data-walk-warm")).toBe("true");
    expect(vi.mocked(toast)).toHaveBeenCalledTimes(1);
    const loadsAtRest = hostListLoads;
    await settleWrites();
    expect(hostListLoads).toBe(loadsAtRest);
  });

  it("keeps detached reads from blocking the next decision after closing and refreshing (R7)", async () => {
    // The next row's first read is still out when the panel is closed, and
    // the close takes its last holder away. A pass that interrupts the reads
    // in flight then (the page's clock) re-reads only what somebody holds.
    liveRows = fourRows();
    const prefetch = gate();
    detailGate = prefetch.promise;
    detailGateRefs = [DEC_2];
    await mount(`/org/decisions?panel=advance:${DEC_1}`);
    expect(routerReadsInFlight()).toEqual([`panel:advance:${DEC_2}`]);
    await key(byTestId("list-detail-panel") as HTMLElement, "Escape");
    expect(byTestId("list-detail-panel")).toBeNull();
    expect(panelParam()).toBeNull();
    await act(async () => {
      void router.revalidate();
    });
    detailGate = null;
    detailGateRefs = null;
    await act(async () => {
      prefetch.open();
    });
    await settleWrites();
    expect(router.state.revalidation).toBe("idle");
    expect(routerReadsInFlight()).toEqual([]);

    await click(door(DEC_1));
    await settleWrites();
    expect(byTestId("panel-body")?.getAttribute("data-walk-warm")).toBe("true");
    await click(byTestId("decision-advance-pass"));
    await settleWrites();
    expect(byTestId("panel-body")?.getAttribute("data-advance-held")).toBe("false");
    expect(panelParam()).toBe(`advance:${DEC_2}`);
  });

  describe("read failures after the view changes", () => {
    it("keeps the panel closed and synchronizes the URL silently on a late failure, retrying on reopening", async () => {
      const reads = await decideWithThePanelReadsHeld();
      await key(byTestId("list-detail-panel") as HTMLElement, "Escape");
      detailFailRefs = [DEC_1, DEC_2, DEC_4];
      await act(async () => {
        reads.open();
      });
      await settleWrites();
      expect(panelParam()).toBeNull();
      expect(router.state.navigation.state).toBe("idle");
      expect(routerReadsInFlight()).toEqual([]);
      expect(byTestId("list-detail-panel")).toBeNull();
      expect(byTestId("panel-read-failed")).toBeNull();
      expect(byTestId("host-list")).not.toBeNull();

      detailFailRefs = [];
      const readsBefore = decisionLoads.filter((ref) => ref === DEC_2).length;
      await click(door(DEC_2));
      await settleWrites();
      expect(decisionLoads.filter((ref) => ref === DEC_2).length).toBe(readsBefore + 1);
      expect(byTestId(`decision-card-advance-${DEC_2}`)).not.toBeNull();
      expect(byTestId("panel-read-failed")).toBeNull();
    });

    it("shows an error and retry action instead of a blank destination panel and synchronizes the URL", async () => {
      const reads = await decideWithThePanelReadsHeld();
      detailFailRefs = [DEC_4];
      await key(byTestId("list-detail-panel") as HTMLElement, "j");
      expect(position()).toBe("2/3");
      expect(panelParam()).toBe(`advance:${DEC_2}`);
      await act(async () => {
        reads.open();
      });
      await settleWrites();
      expect(panelParam()).toBe(`advance:${DEC_4}`);
      expect(router.state.navigation.state).toBe("idle");
      expect(routerReadsInFlight()).toEqual([]);
      expect(position()).toBe("2/3");
      expect(byTestId("panel-read-failed")).not.toBeNull();
      expect(byTestId("panel-body")?.getAttribute("aria-busy")).toBe("false");
      expect(byTestId("panel-pending")).toBeNull();

      // The one hand reads again, and the content arrives.
      detailFailRefs = [];
      await click(byTestId("panel-read-failed")?.querySelector("button") ?? null);
      await settleWrites();
      expect(byTestId("panel-read-failed")).toBeNull();
      expect(byTestId(`decision-card-advance-${DEC_4}`)).not.toBeNull();
    });
  });

  it("aligns displayed content with the URL after Back and Forward settle", async () => {
    liveRows = fourRows();
    await mount("/org/decisions");
    await click(door(DEC_1));
    await settleWrites();
    await key(byTestId("list-detail-panel") as HTMLElement, "j");
    expect(panelParam()).toBe(`advance:${DEC_2}`);

    await act(async () => {
      await router.navigate(-1);
    });
    await settleWrites();
    expect(panelParam()).toBeNull();
    expect(byTestId("list-detail-panel")).toBeNull();

    await act(async () => {
      await router.navigate(1);
    });
    await settleWrites();
    expect(panelParam()).toBe(`advance:${DEC_2}`);
    expect(position()).toBe("2/4");
    expect(byTestId(`decision-card-advance-${DEC_2}`)).not.toBeNull();
    expect(router.state.navigation.state).toBe("idle");
  });

  it("explains invalid direct links and corrects only the URL", async () => {
    await mount("/org/decisions?panel=not-a-value&tab=x");
    await settleWrites();
    expect(byTestId("panel-invalid-recovery")).not.toBeNull();
    expect(panelParam()).toBeNull();
    expect(new URLSearchParams(router.state.location.search).get("tab")).toBe("x");
  });
});

describe("walkTargets preserves the index of removed targets (R4)", () => {
  it("returns neighbors for present targets and undefined at boundaries", () => {
    expect(walkTargets(["a", "b", "c"], "a", 0)).toEqual({
      liveIndex: 0,
      prevValue: undefined,
      nextValue: "b",
    });
    expect(walkTargets(["a", "b", "c"], "c", 2)).toEqual({
      liveIndex: 2,
      prevValue: "b",
      nextValue: undefined,
    });
  });

  it("uses the last known index for Next and its predecessor for Previous after removal", () => {
    // b (index 1) vanished; the row now at slot 1 is the former next (c).
    expect(walkTargets(["a", "c"], "b", 1)).toEqual({
      liveIndex: -1,
      prevValue: "a",
      nextValue: "c",
    });
    // The last row vanished: nothing next.
    expect(walkTargets(["a", "b"], "c", 2)).toEqual({
      liveIndex: -1,
      prevValue: "b",
      nextValue: undefined,
    });
  });
});

describe("presentation-only behavior without amber (AC14)", () => {
  const HERE = dirname(fileURLToPath(import.meta.url));
  it("keeps folds, predicates and amber tokens out of the kernel", () => {
    for (const file of ["list-detail-panel.tsx", "panel-params.ts", "panel-latency.ts"]) {
      const source = readFileSync(join(HERE, file), "utf-8");
      for (const banned of [
        "assessCandidateAgainstPosting",
        "assessmentReading(",
        "matchesCandidateSearchFacets",
        "amber",
      ]) {
        expect(source, `${file} must not contain ${banned}`).not.toContain(banned);
      }
    }
  });
});

describe("providing and toggling job references", () => {
  it("opens job references from the candidate comparison card without changing the URL", async () => {
    await mount(`/pools/p1?panel=${CAND_A}`);

    const trigger = byTestId("job-reference-open");
    expect(trigger).not.toBeNull();
    expect(byTestId("match-card")?.contains(trigger)).toBe(true);

    const before = router.state.location;
    await click(trigger);
    expect(byTestId("job-reference-panel")).not.toBeNull();
    expect(router.state.location.pathname).toBe(before.pathname);
    expect(router.state.location.search).toBe(before.search);
    // The FIRST panel stays open behind the reference.
    expect(byTestId("list-detail-panel")).not.toBeNull();
  });

  it("omits the trigger in pool panels without job context", async () => {
    await mount(`/pool-plain?panel=${CAND_A}`);

    expect(byTestId("panel-body")).not.toBeNull();
    expect(byTestId("job-reference-open")).toBeNull();
  });

  it("opens job references from the start of advance context when jobId resolves", async () => {
    await mount(`/org/decisions?panel=advance:${DEC_1}`);

    const trigger = byTestId("job-reference-open");
    expect(trigger).not.toBeNull();
    await click(trigger);
    expect(byTestId("job-reference-panel")).not.toBeNull();
  });

  it("omits the trigger on replies with null jobId", async () => {
    await mount(`/decisions-reply?panel=reply:${DEC_REPLY}`);

    expect(byTestId("panel-body")).not.toBeNull();
    expect(byTestId("job-reference-open")).toBeNull();
  });
});

describe("reference panel layers, preservation and navigation", () => {
  it("shows candidate verdict source controls only with a provider and opens the reference panel (AC4)", async () => {
    await mount(`/pools/p1?panel=${CAND_A}`);

    const handle = byTestId("job-reference-source-meet-1");
    expect(handle).not.toBeNull();
    expect(byTestId("match-row-meet-1")?.contains(handle)).toBe(true);

    await click(handle);
    expect(byTestId("job-reference-panel")).not.toBeNull();
  });

  it("handles Escape one layer at a time starting with references before armed confirmation (AC5)", async () => {
    // DEC_ACCEPTED carries the inline hire Confirm — the armed face.
    await mount(`/org/decisions?panel=advance:${DEC_ACCEPTED}`);
    // Arm the inline hire Confirm in the FIRST panel…
    await click(byTestId("decision-advance-hire-open"));
    expect(document.querySelector("[data-confirm-armed]")).not.toBeNull();
    // …then stack the reference above it.
    await click(byTestId("job-reference-open"));
    const face = byTestId("job-reference-panel");
    expect(face).not.toBeNull();

    // Esc 1: the reference alone closes — the panel stays, armed stays armed.
    await key(face as HTMLElement, "Escape");
    expect(byTestId("job-reference-panel")).toBeNull();
    expect(byTestId("list-detail-panel")).not.toBeNull();
    expect(document.querySelector("[data-confirm-armed]")).not.toBeNull();

    // Esc 2: the armed Confirm disarms (the existing bypass) — panel still open.
    await key(byTestId("list-detail-panel") as HTMLElement, "Escape");
    expect(document.querySelector("[data-confirm-armed]")).toBeNull();
    expect(byTestId("list-detail-panel")).not.toBeNull();

    // Esc 3: now the panel itself closes.
    await key(byTestId("list-detail-panel") as HTMLElement, "Escape");
    expect(byTestId("list-detail-panel")).toBeNull();
  });

  it("preserves the first panel's disclosure state while toggling references (AC6)", async () => {
    await mount(`/org/decisions?panel=advance:${DEC_1}`);
    await click(byTestId("decision-evidence-toggle"));
    expect(byTestId("decision-evidence-toggle")?.getAttribute("aria-expanded")).toBe("true");

    await click(byTestId("job-reference-open"));
    await key(byTestId("job-reference-panel") as HTMLElement, "Escape");

    expect(byTestId("decision-evidence-toggle")?.getAttribute("aria-expanded")).toBe("true");
  });

  it("preserves form values and DOM nodes in the first panel while toggling references (AC6)", async () => {
    await mount(`/pools/p1?panel=${CAND_A}`);
    const textarea = document.querySelector<HTMLTextAreaElement>(
      "[data-testid='list-detail-panel'] textarea",
    );
    expect(textarea).not.toBeNull();
    if (textarea === null) throw new Error("unreachable");
    await act(async () => {
      textarea.value = "Draft evaluation";
    });

    await click(byTestId("job-reference-open"));
    await key(byTestId("job-reference-panel") as HTMLElement, "Escape");

    const after = document.querySelector<HTMLTextAreaElement>(
      "[data-testid='list-detail-panel'] textarea",
    );
    expect(after?.isSameNode(textarea)).toBe(true);
    expect(after?.value).toBe("Draft evaluation");
  });

  it("keeps references open without reloading across targets for the same job (AC6)", async () => {
    await mount(`/pools/p1?panel=${CAND_A}`);
    await click(byTestId("job-reference-open"));
    expect(byTestId("job-reference-panel")).not.toBeNull();
    expect(referenceLoadCount).toBe(1);

    await click(byTestId("panel-next"));

    expect(byTestId("panel-title")?.textContent).toContain("Jiro Candidate");
    expect(byTestId("job-reference-panel")).not.toBeNull();
    expect(referenceLoadCount).toBe(1);
  });

  it("prefetches references once before opening when navigation is warm", async () => {
    await mount(`/pools/p1?panel=${CAND_A}`);
    // Mount settled ⇒ walk warm ⇒ the reference read already happened
    // (once per jobId) — the panel itself never opened.
    expect(byTestId("panel-body")?.getAttribute("data-walk-warm")).toBe("true");
    expect(referenceLoadCount).toBe(1);
    expect(byTestId("job-reference-panel")).toBeNull();
    expect(byTestId("job-reference-open")?.getAttribute("data-reference-warm")).toBe("true");

    // The warm open renders synchronously and issues no new request.
    await click(byTestId("job-reference-open"));
    expect(byTestId("job-reference-panel")).not.toBeNull();
    expect(byTestId("job-reference-body")?.getAttribute("aria-busy")).toBe("false");
    expect(referenceLoadCount).toBe(1);
  });

  it("closes the reference panel and provides new data when queue navigation changes jobs (AC6)", async () => {
    await mount(`/org/decisions?panel=advance:${DEC_1}`);
    await click(byTestId("job-reference-open"));
    expect(byTestId("job-reference-panel")).not.toBeNull();

    await click(byTestId("panel-next"));

    expect(byTestId("job-reference-panel")).toBeNull();
    expect(byTestId("job-reference-open")).not.toBeNull();
  });
});

describe("history link for a resolved decision (D-191)", () => {
  it("hides history for reviewers and links members to /org/decisions?tab=log", async () => {
    settledRefs.add(DEC_1);
    evaluatorRead = true;
    await mount(`/org/decisions?panel=advance:${DEC_1}`);
    expect(byTestId("decision-fold")).not.toBeNull();
    expect(byTestId("fold-log-door")).toBeNull();

    evaluatorRead = false;
    await mountFresh(`/org/decisions?panel=advance:${DEC_1}`);
    expect(byTestId("decision-fold")).not.toBeNull();
    expect(byTestId("fold-log-door")?.getAttribute("href")).toBe("/org/decisions?tab=log");
  });
});

describe("list-detail-panel.paused extension point for candidate panels without slots", () => {
  it("renders the registered component with only testId panel-matched-paused and the profile title when paused", async () => {
    pausedRead = true;
    table.components = { [listDetailPanelPausedPoint.id]: PausedFragment };
    await mount(`/pools/p-1?panel=${CAND_A}`);
    expect(byTestId("list-detail-panel")).not.toBeNull();
    expect(byTestId("test-ee-fragment")).not.toBeNull();
    expect(handed.length).toBeGreaterThan(0);
    for (const props of handed) expect(props).toStrictEqual({ testId: "panel-matched-paused" });
    expect(byTestId("panel-title")?.textContent).toBe("プロフィール");
    expect(byTestId("panel-band")).toBeNull();
    expect(byTestId("panel-not-found")).toBeNull();
    expect(byTestId("host-list")).not.toBeNull();
  });

  it("leaves the paused body empty with the title and list intact without a registered component", async () => {
    pausedRead = true;
    await communityTable();
    await mount(`/pools/p-1?panel=${CAND_A}`);
    expect(byTestId("list-detail-panel")).not.toBeNull();
    expect(byTestId("test-ee-fragment")).toBeNull();
    expect(byTestId("panel-title")?.textContent).toBe("プロフィール");
    expect(byTestId("panel-band")).toBeNull();
    expect(byTestId("panel-not-found")).toBeNull();
    expect(byTestId("host-list")).not.toBeNull();
    expect(handed).toStrictEqual([]);
  });

  it("renders the candidate room instead of the registered component when active", async () => {
    table.components = { [listDetailPanelPausedPoint.id]: PausedFragment };
    await mount(`/pools/p-1?panel=${CAND_A}`);
    expect(byTestId("test-ee-fragment")).toBeNull();
    expect(byTestId("panel-title")?.textContent).toBe("Taro Candidate");
    expect(byTestId("panel-band")).not.toBeNull();
    expect(handed).toStrictEqual([]);
  });
});

/** The band's two summary lines are a wide-shape child of the header's container. */
function expectBandWideOnly() {
  const bands = document.querySelectorAll<HTMLElement>('[data-testid="panel-band"]');
  expect(bands).toHaveLength(1);
  const band = bands[0];
  if (band === undefined) throw new Error("unreachable");
  // One class says when it is drawn: only in the wide shape of a panel that
  // is not low (`slide-over-band-wide-only` in app.css).
  expect(band.className.split(/\s+/)).toEqual(["slide-over-band-wide-only"]);
  // The width it answers to is the pinned band's, not the panel's or the page's.
  expect(band.closest(".slide-over-band")).toBe(
    byTestId("slide-over-close")?.closest("div.slide-over-band"),
  );
}

describe("omitting both summaries in narrow headers", () => {
  it("renders a single panel-band only in the wide candidate room header", async () => {
    await mount(`/pools/p-1?panel=${CAND_A}`);
    expectBandWideOnly();
    expectFitLineInBand(byTestId("panel-band")?.textContent ?? "");
  });

  it("renders a single panel-band only in the wide decision header", async () => {
    await mount(`/org/decisions?panel=advance:${DEC_1}`);
    expectBandWideOnly();
    expect(byTestId("panel-band")?.textContent).not.toBe("");
  });
});

describe("header tab order and initial focus", () => {
  const headerStops = () =>
    [
      ...(byTestId("slide-over-close")
        ?.closest("div.slide-over-band")
        ?.querySelectorAll("a[href], button") ?? []),
    ].map((element) => element.getAttribute("data-testid"));

  it("orders Expand, Close, Previous and Next in the DOM with a second Expand location after the name", async () => {
    await mount(`/pools/p-1?panel=${CAND_B}`);
    // CSS displays one of the two Expand controls per layout (D-385).
    expect(headerStops()).toEqual([
      "slide-over-expand",
      "slide-over-close",
      "panel-prev",
      "panel-next",
      "slide-over-flow-expand",
    ]);
  });

  it("focuses Previous when enabled", async () => {
    await mount(`/pools/p-1?panel=${CAND_B}`);
    await settleOverlayOpenFocus();
    expect(unpressable(byTestId("panel-prev") as HTMLButtonElement)).toBe(false);
    expect(document.activeElement).toBe(byTestId("panel-prev"));
  });

  it("focuses Next when Previous is disabled and Next is enabled", async () => {
    await mount(`/pools/p-1?panel=${CAND_A}`);
    await settleOverlayOpenFocus();
    expect(unpressable(byTestId("panel-prev") as HTMLButtonElement)).toBe(true);
    expect(unpressable(byTestId("panel-next") as HTMLButtonElement)).toBe(false);
    expect(document.activeElement).toBe(byTestId("panel-next"));
  });

  it("focuses Close when neither direction is available", async () => {
    await mount(`/decisions-reply?panel=reply:${DEC_REPLY}`);
    await settleOverlayOpenFocus();
    expect(unpressable(byTestId("panel-prev") as HTMLButtonElement)).toBe(true);
    expect(unpressable(byTestId("panel-next") as HTMLButtonElement)).toBe(true);
    expect(document.activeElement).toBe(byTestId("slide-over-close"));
  });
});

// A link that arrives with the panel open: the move was slow enough for the
// navigation scrim to hold focus when the panel appeared. The scrim is not a
// door — handed the close, it would swallow the next Tab.
describe("excluding navigation overlays from focus restoration", () => {
  it("does not restore focus to the overlay that held focus when the panel opened", async () => {
    const scrim = document.createElement("div");
    scrim.tabIndex = -1;
    scrim.setAttribute(NAV_PROGRESS_FOCUS_SINK_ATTR, "");
    document.body.appendChild(scrim);
    try {
      await mount("/pools/p-1");
      scrim.focus();
      await click(byTestId(`door-${CAND_A}`));
      await settleOverlayOpenFocus();
      expect(byTestId("list-detail-panel")?.contains(document.activeElement)).toBe(true);
      await key(document.activeElement as HTMLElement, "Escape");
      await settleOverlayOpenFocus();
      expect(byTestId("list-detail-panel")).toBeNull();
      expect(document.activeElement).toBe(document.body);
    } finally {
      scrim.remove();
    }
  });
});
