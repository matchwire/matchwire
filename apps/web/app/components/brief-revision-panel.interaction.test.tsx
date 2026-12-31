// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub, useLoaderData } from "react-router";
import { afterEach, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { BriefRevisionPanel, type BriefRevisionView } from "./brief-revision-panel";

/** The approve hand's own send, and where the focus goes once the panel is the banner. */

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const PENDING: BriefRevisionView = {
  proposalId: "7e3f2a10-6c5d-4b8e-8f2a-1d2e3f4a5b06",
  generationLocale: "ja",
  briefMoved: false,
  impact: { total: 4, positive: 1, even: 1, weak: 2 },
  items: [
    {
      id: "meet_add-1",
      kind: "meet_add",
      currentText: null,
      proposedText: "Meet candidates who have operated SaaS products.",
      rationale: "Repeated declines cite insufficient operations experience.",
      evidence: { declineCount: 2, evaluationCount: 0, missingCount: 0, entries: [] },
    },
  ],
};

let container: HTMLElement;
let root: Root;

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function mount(answer: Promise<Record<string, unknown>>): Promise<void> {
  let revision: BriefRevisionView | null = PENDING;
  function Host() {
    return (
      <BriefRevisionPanel revision={(useLoaderData() as { revision: typeof revision }).revision} />
    );
  }
  const Stub = createRoutesStub([
    {
      path: "/jobs/:jobId/brief",
      Component: Host,
      loader: () => ({ revision }),
      action: async () => {
        const settled = await answer;
        if ("ok" in settled) revision = null;
        return settled;
      },
    },
  ]);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/jobs/j1/brief"]} />
      </I18nextProvider>,
    );
  });
  await settle();
}

/** The router's turns, then one opening beat (`OVERLAY_OPEN_FOCUS_DELAY`). */
async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const hand = (id: string) =>
  container.querySelector<HTMLButtonElement>(`[data-testid='brief-revision-${id}']`);

async function pressApprove(): Promise<void> {
  hand("approve")?.focus();
  await act(async () => hand("approve")?.click());
}

it("keeps focus on spinning Approve and disables Skip before moving focus to the same section on completion", async () => {
  let release: (value: Record<string, unknown>) => void = () => {};
  await mount(new Promise((resolve) => (release = resolve)));
  const section = container.querySelector("section");
  await pressApprove();
  expect(hand("approve")?.getAttribute("aria-busy")).toBe("true");
  expect(hand("approve")?.disabled).toBe(false);
  expect(document.activeElement).toBe(hand("approve"));
  expect(hand("dismiss")?.disabled).toBe(true);
  await act(async () => release({ ok: true, revisionVersion: 2 }));
  await settle();
  expect(hand("approve")).toBeNull();
  expect(document.activeElement).toBe(section);
  expect(section?.getAttribute("aria-label")).toBe("ブリーフ改訂の提案");
  expect(section?.contains(hand("approved"))).toBe(true);
  // Goes in the pull request that supersedes D-216.
  expect(section?.textContent, "the version number in this band is retired (D-216)").toBe(
    "承認しました。",
  );
});

it("retains focus on the triggering control after refusal", async () => {
  await mount(Promise.resolve({ error: "Approval failed" }));
  await pressApprove();
  await settle();
  expect(document.activeElement).toBe(hand("approve"));
  expect(hand("approve")?.getAttribute("aria-busy")).toBeNull();
});
