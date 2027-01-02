// @vitest-environment jsdom
import type { CandidateDecisionsTop, EndedEngagement } from "@matchwire/schema";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { expect, it, onTestFinished, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import type { Route } from "./+types/home";
import Home from "./home";

/** The ended list of the candidate's home in a live React tree, where a repeated key is reported. */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const JOB_ID = "11111111-1111-4111-8111-111111111111";
const ended = (endState: EndedEngagement["endState"], endedAt: string): EndedEngagement => ({
  jobId: JOB_ID,
  agreementId: null,
  threadId: null,
  companyName: "Acme Ltd.",
  jobTitle: "Founding Engineer",
  endState,
  endedAt: new Date(endedAt),
});

it("shows both ends of one job: the withdrawal and the company's pass on the renewed interest", async () => {
  const reported = vi.spyOn(console, "error").mockImplementation(() => {});
  const emptyBucket = { entries: [], totalCount: 0 };
  const loaderData = {
    view: "candidate" as const,
    mutualOpensByOrganization: null,
    shell: { name: "Minato Aizawa" },
    top: {
      proposal: emptyBucket,
      agreement: emptyBucket,
      slot: emptyBucket,
      continue: emptyBucket,
      material: emptyBucket,
      match: emptyBucket,
      frame: emptyBucket,
      fact: emptyBucket,
    } satisfies CandidateDecisionsTop,
    engagements: [],
    endedEngagements: [
      ended("declined", "2026-07-06T00:00:00Z"),
      ended("withdrawn", "2026-07-05T00:00:00Z"),
    ],
    factSourceNames: {},
    hasProfileMaterial: true,
    hasDesiredLocations: true,
    hasWorkEntry: true,
    mobility: "actively_looking",
    intentOff: false,
    marketJobCount: 3,
    availabilitySlots: [],
    timeZone: null,
  };
  const Stub = createRoutesStub([
    {
      path: "/",
      Component: () => <Home {...({ loaderData } as unknown as Route.ComponentProps)} />,
    },
  ]);
  const container = document.createElement("div");
  const root = createRoot(container);
  onTestFinished(async () => {
    await act(async () => root.unmount());
    reported.mockRestore();
  });
  await act(async () =>
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/"]} />
      </I18nextProvider>,
    ),
  );

  expect(container.querySelectorAll(`[data-testid="home-ended-${JOB_ID}"]`)).toHaveLength(2);
  expect(reported.mock.calls.filter(([text]) => String(text).includes("same key"))).toEqual([]);
});
