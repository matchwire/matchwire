// @vitest-environment jsdom
import type { EmployerDecision } from "@matchwire/schema";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider, useLoaderData, useParams } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CandidateRoomView } from "../components/candidate-room/types";
import { byTestId } from "../components/kept-read.test-helper";
import { overlayIsClosing } from "../components/ui/overlay-closing";
import { jaTestInstance } from "../i18n/test-instance";
import type { RoomMatchedRow } from "../jobs.server";
import JobRoomPage, { shouldRevalidate } from "./job-room";
import type { Route } from "./+types/job-room";
import { shouldRevalidate as jobReferenceShouldRevalidate } from "./job-reference";

/**
 * The room's panel walk rows in a real (memory) router (D-235): the page
 * passes EVERY person door it draws — the decision cards' subjects, then
 * the band's rows — so a door opened from either reads a position, the
 * walk steps through them in display order, and a subject who is also a
 * band row counts once.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const VIEWER = { personId: uuid(1), name: "Hajime Hoshino" };
const JOB_ID = uuid(77);
/** The decision card's subject — in screening, so not a band row (D-066). */
const SUBJECT = uuid(30);
const BAND_A = uuid(70);
const BAND_B = uuid(71);

const advanceDecision = (subjectPersonId: string): EmployerDecision =>
  ({
    kind: "advance",
    ref: uuid(400),
    waitingSince: new Date("2026-10-20T00:00:00Z"),
    jobId: JOB_ID,
    addressees: [VIEWER],
    subject: { candidateName: "Taro Candidate", personId: subjectPersonId, jobTitle: "SRE" },
    state: "applied",
  }) as unknown as EmployerDecision;

/** One matched row of the band: the seam's company read as the band renders it. */
function matchedRow(personId: string, name: string): RoomMatchedRow {
  return {
    kind: "identified",
    ref: uuid(900),
    personId,
    personToken: `tok-${personId.slice(-2)}`,
    name,
    origin: { kind: "matched", at: new Date("2026-07-01T00:00:00Z") },
    interestArrivedAt: null,
    note: null,
    fit: { salary: "fit", workstyle: "near", occupation: "out", location: "none" },
  } as unknown as RoomMatchedRow;
}

/** The candidate detail loader's answer, structurally — the panel body's material. */
function candidateView(personId: string): CandidateRoomView {
  return {
    personId,
    kind: "identified",
    name: `Candidate ${personId.slice(-2)}`,
    avatarUrl: null,
    work: [],
    skills: [],
    intent: { mobility: "actively_looking" },
    preferences: { desiredOccupations: [], desiredSalaryRows: [] },
    poolContext: { watchlist: [], pools: [] },
    evaluation: null,
    itemEvaluations: [],
    verification: { canVerify: false, claims: [], badges: {} },
    isStaff: false,
    isSelf: false,
    job: null,
    jobOptions: [],
    proposal: [],
    proposalTerms: null,
    requestForm: { members: [], jobs: [] },
    openRequest: null,
    requested: false,
    materials: [],
  } as unknown as CandidateRoomView;
}

function loaderData(decisions: EmployerDecision[]): Route.ComponentProps["loaderData"] {
  return {
    metaTitle: "Job overview — matchwire",
    title: "SRE",
    published: true,
    requisitionState: "open",
    rawRequisitionState: "open",
    hasConvertedHire: false,
    canRepublish: false,
    decisions,
    decisionsCount: decisions.length,
    advanceVerdicts: {},
    pipelineSummary: [],
    converted: [],
    market: { fit: 12, new7d: 3 },
    week: { considered: null, interested: 0, replied: 0 },
    roomMatches: [matchedRow(BAND_A, "Candidate Alpha"), matchedRow(BAND_B, "Candidate Beta")],
    matchExclusions: null,
    matchEvaluations: {},
    matchStaffPersonIds: [],
    matchReturnNotes: {},
    roomKnown: [],
    roomOrigins: {},
    roomProposals: {},
    viewerIsOwner: false,
    matchingPaused: false,
    jobRefused: false,
    readiness: { ready: true, items: [] },
    viewer: { ...VIEWER, isAdmin: false },
  } as unknown as Route.ComponentProps["loaderData"];
}

function RoomHarness() {
  const data = useLoaderData() as Route.ComponentProps["loaderData"];
  const params = useParams() as Route.ComponentProps["params"];
  return <JobRoomPage {...({ loaderData: data, params } as Route.ComponentProps)} />;
}

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;

/**
 * With `republish`, the room starts closed and an accepted republish reopens
 * it; a function answers each press anew.
 */
async function mount(
  decisions: EmployerDecision[],
  republish?: Promise<Record<string, unknown>> | (() => Promise<Record<string, unknown>>),
): Promise<void> {
  let closed = republish !== undefined;
  router = createMemoryRouter(
    [
      {
        path: "/jobs/:jobId",
        Component: RoomHarness,
        loader: () =>
          closed
            ? { ...loaderData(decisions), requisitionState: "closed", canRepublish: true }
            : loaderData(decisions),
        action: async () => {
          const settled = (await (typeof republish === "function" ? republish() : republish)) ?? {};
          if ("ok" in settled) closed = false;
          return settled;
        },
        shouldRevalidate,
      },
      {
        path: "/candidates/:personId",
        loader: ({ params }) => ({
          metaTitle: "x",
          view: candidateView(params.personId as string),
        }),
      },
      {
        path: "/jobs/:jobId/reference",
        shouldRevalidate: jobReferenceShouldRevalidate,
        loader: () => ({ view: null }),
      },
    ],
    { initialEntries: [`/jobs/${JOB_ID}`] },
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
  // A panel taken down with the page starts a closing interval; the next
  // case's refusal would enter in its beat (D-442).
  await act(() => vi.waitFor(() => expect(overlayIsClosing()).toBe(false)));
});

async function click(id: string): Promise<void> {
  const element = byTestId(id);
  if (element === null) throw new Error(`no element ${id}`);
  await act(async () => {
    element.click();
  });
}

const position = () => byTestId("panel-position")?.textContent;
const panelValue = () => new URLSearchParams(router.state.location.search).get("panel");

describe("job room candidate panel traversal (D-235)", () => {
  it("orders the decision chip and two candidate rows as 1/3, 2/3 and 3/3", async () => {
    await mount([advanceDecision(SUBJECT)]);
    await click("person-ref-chip");
    expect(panelValue()).toBe(SUBJECT);
    expect(position()).toBe("1/3");
    await click(`room-match-door-${BAND_A}`);
    expect(panelValue()).toBe(BAND_A);
    expect(position()).toBe("2/3");
    await click(`room-match-door-${BAND_B}`);
    expect(panelValue()).toBe(BAND_B);
    expect(position()).toBe("3/3");
  });

  it("deduplicates candidates shared by decisions and list rows", async () => {
    await mount([advanceDecision(BAND_A)]);
    await click("person-ref-chip");
    expect(panelValue()).toBe(BAND_A);
    expect(position()).toBe("1/2");
    await click(`room-match-door-${BAND_B}`);
    expect(position()).toBe("2/2");
  });

  it("retains focus on disabled next at the final row and allows backward traversal", async () => {
    await mount([advanceDecision(SUBJECT)]);
    await click("person-ref-chip");
    expect(position()).toBe("1/3");
    expect((byTestId("panel-prev") as HTMLButtonElement).disabled).toBe(true);
    // The opening focus lands on Next, and every press below is made on it.
    expect(document.activeElement).toBe(byTestId("panel-next"));
    await click("panel-next");
    expect(panelValue()).toBe(BAND_A);
    expect(position()).toBe("2/3");
    await click("panel-next");
    expect(panelValue()).toBe(BAND_B);
    expect(position()).toBe("3/3");
    // Pressed into the end with the focus on it, Next keeps the focus in its
    // unavailable face: no native disabled, aria-disabled instead.
    const next = byTestId("panel-next") as HTMLButtonElement;
    expect(document.activeElement).toBe(next);
    expect(next.getAttribute("aria-disabled")).toBe("true");
    expect(next.disabled).toBe(false);
    await click("panel-prev");
    expect(panelValue()).toBe(BAND_A);
    expect(position()).toBe("2/3");
  });
});

describe("reopening a closed job by republishing", () => {
  /** The router's turns, then one opening beat (`OVERLAY_OPEN_FOCUS_DELAY`). */
  async function settle(): Promise<void> {
    await act(async () => {
      for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  const REFUSAL = "Listing requirements are not met";
  const hand = () => byTestId("room-republish") as HTMLButtonElement | null;
  async function pressRepublish(): Promise<void> {
    hand()?.focus();
    await click("room-republish");
  }

  it("retains focus during submission and focuses the page heading on reopening", async () => {
    let release: (value: Record<string, unknown>) => void = () => {};
    await mount([], new Promise((resolve) => (release = resolve)));
    await pressRepublish();
    expect(hand()?.getAttribute("aria-busy")).toBe("true");
    expect(hand()?.disabled).toBe(false);
    expect(document.activeElement).toBe(hand());
    await act(async () => release({ ok: true }));
    await settle();
    expect(byTestId("room-closed")).toBeNull();
    expect(document.activeElement).toBe(document.querySelector("h1"));
  });

  it("retains focus on the triggering control after refusal", async () => {
    await mount([], Promise.resolve({ error: REFUSAL }));
    await pressRepublish();
    await settle();
    expect(byTestId("room-republish-error")).not.toBeNull();
    expect(byTestId("room-republish-error")?.getAttribute("role")).toBe("alert");
    expect(byTestId("room-republish-error")?.textContent).toBe(REFUSAL);
    expect(document.activeElement).toBe(hand());
  });

  it("replaces repeated identical refusal banners after each submission (D-451)", async () => {
    const answers: Array<(value: Record<string, unknown>) => void> = [];
    await mount([], () => new Promise((resolve) => answers.push(resolve)));
    await pressRepublish();
    await act(async () => answers[0]?.({ error: REFUSAL }));
    await settle();
    const first = byTestId("room-republish-error");
    expect(first).not.toBeNull();
    await pressRepublish();
    expect(answers).toHaveLength(2);
    expect(byTestId("room-republish-error")).toBeNull();
    await act(async () => answers[1]?.({ error: REFUSAL }));
    await settle();
    const second = byTestId("room-republish-error");
    expect(second?.getAttribute("role")).toBe("alert");
    expect(second?.textContent).toBe(REFUSAL);
    expect(second).not.toBe(first);
    expect(document.activeElement).toBe(hand());
  });
});
