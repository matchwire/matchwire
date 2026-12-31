// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider, useLoaderData, useParams } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import type { CandidateRoomView } from "../components/candidate-room/types";
import { byTestId } from "../components/kept-read.test-helper";
import { jaTestInstance } from "../i18n/test-instance";
import JobPipelinePage, { shouldRevalidate } from "./job-pipeline";
import type { Route } from "./+types/job-pipeline";
import { shouldRevalidate as jobReferenceShouldRevalidate } from "./job-reference";

/**
 * The selection tab's panel walk rows in a real (memory) router (D-235): the
 * mutual band draws a door on BOTH arms (the anonymous one carries a
 * personId too, ADR-0143), so the page passes both arms' values and the
 * anonymous row's door reads a position instead of —/N.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const JOB_ID = uuid(77);
const IDENTIFIED = uuid(60);
const ANONYMOUS = uuid(62);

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

const loaderData = {
  metaTitle: "Pipeline — matchwire",
  title: "SRE",
  published: true,
  requisitionState: "open",
  hasConvertedHire: false,
  entries: [],
  mutualBand: [
    {
      personToken: "tok-mutual-1",
      person: { kind: "identified", personId: IDENTIFIED, name: "Minori Candidate" },
      mutualAt: new Date("2026-07-10T00:00:00Z"),
      threadId: null,
      origin: { kind: "matched", at: new Date("2026-07-01T00:00:00Z") },
    },
    {
      personToken: "tok-mutual-2",
      person: { kind: "anonymous", personId: ANONYMOUS, handle: "K7F2" },
      mutualAt: new Date("2026-07-12T00:00:00Z"),
      threadId: null,
      origin: { kind: "expressed_interest", at: new Date("2026-07-03T00:00:00Z") },
    },
  ],
  pipelineMaterialStatuses: {},
  readings: { decisionNotes: {}, evalAnswers: {} },
  ended: { entries: [], total: 0, page: 1, pageSize: 20 },
} as unknown as Route.ComponentProps["loaderData"];

function PipelineHarness() {
  const data = useLoaderData() as Route.ComponentProps["loaderData"];
  const params = useParams() as Route.ComponentProps["params"];
  return <JobPipelinePage {...({ loaderData: data, params } as Route.ComponentProps)} />;
}

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;

async function mount(): Promise<void> {
  router = createMemoryRouter(
    [
      {
        path: "/jobs/:jobId/pipeline",
        Component: PipelineHarness,
        loader: () => loaderData,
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
    { initialEntries: [`/jobs/${JOB_ID}/pipeline`] },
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

async function click(id: string): Promise<void> {
  const element = byTestId(id);
  if (element === null) throw new Error(`no element ${id}`);
  await act(async () => {
    element.click();
  });
}

const position = () => byTestId("panel-position")?.textContent;
const panelValue = () => new URLSearchParams(router.state.location.search).get("panel");

describe("navigating mutual interest rows in selection (D-235)", () => {
  it("moves between anonymous row 2/2 and identified row 1/2 in either direction", async () => {
    await mount();
    await click("room-mutual-door-tok-mutual-2");
    expect(panelValue()).toBe(ANONYMOUS);
    expect(position()).toBe("2/2");
    expect((byTestId("panel-next") as HTMLButtonElement).disabled).toBe(true);
    await click("panel-prev");
    expect(panelValue()).toBe(IDENTIFIED);
    expect(position()).toBe("1/2");
    await click("room-mutual-door-tok-mutual-1");
    expect(position()).toBe("1/2");
    await click("panel-next");
    expect(panelValue()).toBe(ANONYMOUS);
    expect(position()).toBe("2/2");
  });
});
