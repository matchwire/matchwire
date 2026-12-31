// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { EvaluationCandidatePanel } from "./evaluation-candidate-panel";
import { settleOverlayOpenFocus } from "./ui/overlay-open-focus.test-helper";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const REQUEST_ID = "44444444-4444-4444-8444-444444444444";
const PERSON = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
let closed = 0;
let wireHitCount = 0;

const view = {
  name: "Ichiro Candidate",
  avatarUrl: null,
  summary: "Five years in SRE.",
  skills: [{ name: "Kubernetes", proficiencyLevel: 7 }, { name: "Terraform" }],
  work: [
    {
      name: "Former Employer Ltd.",
      position: "SRE",
      startDate: "2021-04",
      summary: "Incident response.",
    },
  ],
  materials: [],
  resumeRequest: { state: "none", requestedAt: null },
  resumeAsk: "available",
};

type CandidateMaterial = {
  id: string;
  label: string;
  openHref: string | null;
  downloadHref: string | null;
};

function ClosingPanel({
  openPersonId,
  closes,
  returnFocusTo,
}: {
  openPersonId: string | null;
  closes: boolean;
  returnFocusTo: { current: HTMLElement | null };
}) {
  // A host that hands the URL back: closing really closes the panel.
  const [open, setOpen] = useState(openPersonId);
  return (
    <EvaluationCandidatePanel
      requestId={REQUEST_ID}
      openPersonId={open}
      openName="Ichiro Candidate"
      onClose={() => {
        closed += 1;
        if (closes) setOpen(null);
      }}
      returnFocusTo={returnFocusTo}
    />
  );
}

async function mount(
  openPersonId: string | null,
  materials: CandidateMaterial[] = view.materials,
  {
    closes = false,
    door = true,
    resumeAsk = view.resumeAsk,
  }: { closes?: boolean; door?: boolean; resumeAsk?: string } = {},
): Promise<void> {
  const heading = document.createElement("h1");
  heading.tabIndex = -1;
  heading.setAttribute("data-testid", "page-heading");
  document.body.appendChild(heading);
  const opener = document.createElement("button");
  opener.setAttribute("data-testid", "opener");
  document.body.appendChild(opener);
  // With no door the page was reached with the panel already open: nothing
  // holds focus and the host has no opener to hand back.
  if (door) opener.focus();
  const returnFocusTo = { current: door ? (opener as HTMLElement) : null };
  router = createMemoryRouter(
    [
      {
        path: "/evaluation-requests/:requestId",
        Component: () => (
          <ClosingPanel openPersonId={openPersonId} closes={closes} returnFocusTo={returnFocusTo} />
        ),
      },
      {
        path: "/evaluation-requests/:requestId/candidates/:personId",
        loader: () => {
          wireHitCount += 1;
          return { ...view, materials, resumeAsk };
        },
      },
    ],
    { initialEntries: [`/evaluation-requests/${REQUEST_ID}?open=${openPersonId ?? ""}`] },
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
  // Let the fetcher's load settle.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  document.body.innerHTML = "";
  closed = 0;
  wireHitCount = 0;
});

const byTestId = (id: string) => document.querySelector<HTMLElement>(`[data-testid='${id}']`);

function expectTierInSkillChip() {
  const skills = byTestId("evaluation-candidate-skills");
  expect(skills?.textContent).toContain("Kubernetes");
  expect(skills?.textContent).toContain("5 — 推進・指導");
  expect(skills?.textContent).toMatch(/Kubernetes5 — 推進・指導Terraform$/);
}

describe("EvaluationCandidatePanel", () => {
  it("opens named details with Close, no Expand and one read of summary, skills, work history and resume request", async () => {
    await mount(PERSON);
    expect(byTestId("evaluation-candidate-panel")).not.toBeNull();
    expect(byTestId("evaluation-candidate-title")?.textContent).toBe(
      "Ichiro Candidateさんのくわしい情報",
    );
    expect(byTestId("slide-over-close")).not.toBeNull();
    expect(byTestId("slide-over-expand")).toBeNull();
    // No trigger: the named opening focus is Close, one deferral after the paint (D-245, AC6).
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(byTestId("slide-over-close"));
    expect(wireHitCount).toBe(1);
    expect(byTestId("evaluation-candidate-summary")?.textContent).toBe("Five years in SRE.");
    // The candidate's own tier rides inside the skill chip in the viewer's
    // language; a tierless skill stays the bare name.
    expectTierInSkillChip();
    expect(byTestId("evaluation-candidate-work-entry")?.textContent).toContain(
      "Former Employer Ltd.",
    );
    expect(byTestId("evaluation-candidate-no-materials")?.textContent).toBe(
      "閲覧できる経歴書はありません。",
    );
    expect(byTestId("evaluation-candidate-request-resume")?.textContent).toBe("経歴書をリクエスト");
    expect(document.body.textContent).toContain("リクエストは候補者の代理人AIに届きます。");
  });

  it.each([
    ["not_you", "経歴書のリクエストは、評価を依頼した人が送れます。"],
    ["not_now", null],
  ])(
    "a viewer whose ask would not be filed (%s) gets no button: who can ask is said, or nothing",
    async (resumeAsk, line) => {
      await mount(PERSON, [], { resumeAsk });
      expect(byTestId("evaluation-candidate-no-materials")).not.toBeNull();
      expect(byTestId("evaluation-candidate-request-resume")).toBeNull();
      expect(byTestId("evaluation-candidate-request-by-requester")?.textContent ?? null).toBe(line);
      expect(document.body.textContent).not.toContain("リクエストは候補者の代理人AIに届きます。");
    },
  );

  it("re-opening the same candidate reads the wire again — one open, one read (ADR-0072)", async () => {
    await mount(PERSON);
    expect(wireHitCount).toBe(1);
    await act(async () => {
      root.unmount();
    });
    document.body.innerHTML = "";
    await mount(null);
    expect(wireHitCount).toBe(1);
    await act(async () => {
      root.unmount();
    });
    document.body.innerHTML = "";
    await mount(PERSON);
    expect(wireHitCount).toBe(2);
  });

  it("distinguishes open and download controls by document label in accessible names", async () => {
    const materials = ["Resume.pdf", "Portfolio.pdf"].map((label, index) => ({
      id: `${index + 1}0000000-0000-4000-8000-000000000000`,
      label,
      openHref: `/open/${index}`,
      downloadHref: `/download/${index}`,
    }));
    await mount(PERSON, materials);
    for (const material of materials) {
      expect(byTestId(`evaluation-candidate-material-open-${material.id}`)?.ariaLabel).toBe(
        `開く: ${material.label}`,
      );
      expect(byTestId(`evaluation-candidate-material-download-${material.id}`)?.ariaLabel).toBe(
        `ダウンロード: ${material.label}`,
      );
    }
  });

  it("separates two 44px open and download targets on one flex row with gap-x-3 (D-212)", async () => {
    const material = {
      id: "10000000-0000-4000-8000-000000000000",
      label: "Resume.pdf",
      openHref: "/open/0",
      downloadHref: "/download/0",
    };
    await mount(PERSON, [material]);
    const row = byTestId(`evaluation-candidate-material-${material.id}`);
    expect(row?.classList.contains("flex")).toBe(true);
    expect(row?.classList.contains("gap-x-3")).toBe(true);
    const links = Array.from(row?.querySelectorAll("a") ?? []);
    expect(links).toHaveLength(2);
    for (const link of links) {
      for (const cls of ["inline-link", "coarse-hit-target", "inline-flex", "text-meta"]) {
        expect(link.classList.contains(cls), cls).toBe(true);
      }
    }
  });

  it("renders nothing when closed and restores opener focus after Escape or Close calls onClose", async () => {
    await mount(null);
    expect(byTestId("evaluation-candidate-panel")).toBeNull();
    await act(async () => {
      root.unmount();
    });
    document.body.innerHTML = "";
    // Escape first, so the count says Escape itself closed the panel.
    await mount(PERSON, view.materials, { closes: true });
    await settleOverlayOpenFocus();
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    await settleOverlayOpenFocus();
    expect(closed).toBe(1);
    expect(byTestId("evaluation-candidate-panel")).toBeNull();
    expect(document.activeElement).toBe(byTestId("opener"));
    await act(async () => {
      root.unmount();
    });
    document.body.innerHTML = "";
    await mount(PERSON, view.materials, { closes: true });
    await settleOverlayOpenFocus();
    await act(async () => {
      byTestId("slide-over-close")?.click();
    });
    await settleOverlayOpenFocus();
    expect(closed).toBe(2);
    expect(byTestId("evaluation-candidate-panel")).toBeNull();
    expect(document.activeElement).toBe(byTestId("opener"));
  });

  it("opened with no door (a link or a URL landed with the panel open): the close is left to the shared default, which lands on the page heading", async () => {
    await mount(PERSON, view.materials, { closes: true, door: false });
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(byTestId("slide-over-close"));
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    await settleOverlayOpenFocus();
    expect(closed).toBe(1);
    expect(byTestId("evaluation-candidate-panel")).toBeNull();
    expect(document.activeElement).toBe(byTestId("page-heading"));
  });
});
