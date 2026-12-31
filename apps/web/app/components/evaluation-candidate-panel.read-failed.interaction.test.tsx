// @vitest-environment jsdom
import { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import {
  createMemoryRouter,
  data,
  RouterProvider,
  type ShouldRevalidateFunction,
} from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EvaluationCandidateView } from "../evaluation-requests.server";
import { jaTestInstance } from "../i18n/test-instance";
import { guardTransport } from "../lib/transport-failure";
import * as candidateWire from "../routes/evaluation-request-candidate";
import { EvaluationCandidatePanel } from "./evaluation-candidate-panel";
import {
  byTestId,
  CUT,
  press,
  pressEscape,
  type ReadWire,
  readWire,
  settle,
} from "./kept-read.test-helper";
import { thrownRouteError } from "./shell/route-error-test-fixture";
import { settleOverlayOpenFocus } from "./ui/overlay-open-focus.test-helper";
import { toast } from "./ui/toast";
import { unpressable } from "../testing/unpressable";

vi.mock("./ui/toast", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ui/toast")>();
  return { ...actual, toast: vi.fn() };
});

/**
 * The evaluation page's “Details” panel when its read fails the way a
 * dropped line does, through the real (memory) router and the wire's real
 * guard (D-295): the panel stays open over the page under the title the page
 * already knows and says the one sentence where the content goes, with the
 * one hand that reads again; the read lives only while the panel is open —
 * every opening reads once, a closed panel is never re-read, and another
 * person's opening shows nothing of the last; content already shown stays
 * under the Banner when the re-read behind a résumé ask fails. An ask that
 * went through is followed by one read of the open panel — the router's own,
 * behind the write — and a refused or cut-off ask by none. A verdict (401)
 * still reaches the page's boundary.
 */

const READ_FAILED = "読み込めませんでした。通信を確認して、もう一度お試しください。";

const REQUEST_ID = "44444444-4444-4444-8444-444444444444";
const FIRST = { personId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", name: "Ichiro Reviewee" };
const SECOND = { personId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", name: "Jiro Reviewee" };

const viewOf = (
  summary: string,
  resumeRequest: EvaluationCandidateView["resumeRequest"] = { state: "none", requestedAt: null },
) =>
  ({
    name: "Ichiro Reviewee",
    avatarUrl: null,
    summary,
    skills: [],
    work: [],
    materials: [],
    resumeRequest,
    resumeAsk: resumeRequest.state === "none" ? "available" : "not_now",
  }) as unknown as EvaluationCandidateView;

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
let wire: ReadWire;
const REFUSED = "refused" as const;
const ALREADY_ASKED = "Already requested.";
/** What the résumé ask's send meets: the server's answer, its refusal (400), or a cut line. */
let ask: "ok" | typeof REFUSED | typeof CUT = "ok";
let asks = 0;
/** When set, the ask's send waits until released, so the panel can be closed under it. */
let holdAsk = false;
let releaseAsk: (() => void) | null = null;

function Page() {
  // The page's `?open=`, as the evaluation page hands it down.
  const [open, set] = useState<typeof FIRST | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  return (
    <main>
      <textarea data-testid="host-note" defaultValue="Draft feedback" />
      <button
        type="button"
        data-testid="open-first"
        onClick={(event) => {
          opener.current = event.currentTarget;
          set(FIRST);
        }}
      />
      <button
        type="button"
        data-testid="open-second"
        onClick={(event) => {
          opener.current = event.currentTarget;
          set(SECOND);
        }}
      />
      <EvaluationCandidatePanel
        requestId={REQUEST_ID}
        openPersonId={open?.personId ?? null}
        openName={open?.name ?? null}
        onClose={() => set(null)}
        returnFocusTo={opener}
      />
    </main>
  );
}

async function mount(first: unknown): Promise<void> {
  wire = readWire(first);
  router = createMemoryRouter(
    [
      {
        path: "/evaluation-requests/:requestId",
        element: <Page />,
        errorElement: <p data-testid="page-boundary" />,
      },
      {
        path: "/evaluation-requests/:requestId/candidates/:personId",
        loader: wire.loader,
        // The wire's own say over a re-read, if it ever takes one: the read
        // behind the ask is the router's, so the route decides whether it runs.
        shouldRevalidate: (candidateWire as { shouldRevalidate?: ShouldRevalidateFunction })
          .shouldRevalidate,
        // The wire's own `clientAction` shape: the real guard over a stub server.
        action: () =>
          guardTransport(async () => {
            asks += 1;
            if (holdAsk) {
              await new Promise<void>((release) => {
                releaseAsk = release;
              });
            }
            if (ask === CUT) throw new TypeError("Failed to fetch");
            if (ask === REFUSED) return data({ error: ALREADY_ASKED }, { status: 400 });
            return { ok: true as const, autoAnswered: false };
          }),
      },
    ],
    { initialEntries: [`/evaluation-requests/${REQUEST_ID}`] },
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
  ask = "ok";
  asks = 0;
  holdAsk = false;
  releaseAsk = null;
  vi.mocked(toast).mockClear();
});

const openFirst = () => press(byTestId("open-first"));
const openSecond = () => press(byTestId("open-second"));
const closePanel = () => pressEscape(byTestId("evaluation-candidate-panel"));
const banner = () => byTestId("evaluation-candidate-read-failed");
const retryButton = () =>
  byTestId("evaluation-candidate-read-failed-retry") as HTMLButtonElement | null;
const title = () => byTestId("evaluation-candidate-title")?.textContent;
const summary = () => byTestId("evaluation-candidate-summary");
const hostNote = () => (byTestId("host-note") as HTMLTextAreaElement).value;
const told = () => vi.mocked(toast).mock.calls.map(([options]) => options.variant ?? "done");
const toldTitles = () => vi.mocked(toast).mock.calls.map(([options]) => options.title);

async function revalidate(): Promise<void> {
  await act(async () => {
    await router.revalidate();
  });
  await settle();
}

describe("network failure while opening the details panel (D-295)", () => {
  it("AC8: keeps the page and panel open with a banner below the known name instead of loading and focuses Close after recovery", async () => {
    await mount(CUT);
    await openFirst();
    expect(wire.count()).toBe(1);
    expect(byTestId("evaluation-candidate-panel")).not.toBeNull();
    expect(title()).toBe("Ichiro Revieweeさんのくわしい情報");
    expect(byTestId("slide-over-close")).not.toBeNull();
    expect(banner()?.getAttribute("role")).toBe("alert");
    expect(banner()?.textContent).toContain(READ_FAILED);
    expect(retryButton()?.textContent).toBe("もう一度読み込む");
    // Nothing is shown yet, so the Banner stands where the content goes, not in the pinned band.
    expect(byTestId("slide-over-notice")).toBeNull();
    expect(byTestId("evaluation-candidate-loading")).toBeNull();
    expect(summary()).toBeNull();
    expect(hostNote()).toBe("Draft feedback");
    expect(byTestId("page-boundary")).toBeNull();

    await settleOverlayOpenFocus();
    wire.answer(viewOf("Five years in SRE."));
    wire.hold();
    await press(retryButton());
    expect(unpressable(retryButton())).toBe(true);
    expect(retryButton()?.getAttribute("aria-busy")).toBe("true");
    expect(byTestId("evaluation-candidate-loading")).toBeNull();
    await wire.release();
    expect(wire.count()).toBe(2);
    expect(banner()).toBeNull();
    expect(summary()?.textContent).toBe("Five years in SRE.");
    expect(document.activeElement).toBe(byTestId("slide-over-close"));
  });

  it("AC8: repeats the alert on another failure and preserves user-selected focus on recovery", async () => {
    await mount(CUT);
    await openFirst();
    await settleOverlayOpenFocus();
    const first = banner();
    await press(retryButton());
    expect(wire.count()).toBe(2);
    expect(banner()).not.toBe(first);
    expect(banner()?.textContent).toContain(READ_FAILED);
    expect(document.activeElement).toBe(retryButton());

    wire.answer(viewOf("Five years in SRE."));
    wire.hold();
    await press(retryButton());
    const close = byTestId("slide-over-close");
    const elsewhere = byTestId("evaluation-candidate-title");
    elsewhere?.setAttribute("tabindex", "-1");
    await act(async () => {
      elsewhere?.focus();
    });
    await wire.release();
    expect(banner()).toBeNull();
    expect(document.activeElement).toBe(elsewhere);
    expect(document.activeElement).not.toBe(close);
  });

  it("sends a definitive server error (401) to the page boundary", async () => {
    await mount({ thrown: await thrownRouteError(null, { status: 401 }) });
    await openFirst();
    expect(byTestId("page-boundary")).not.toBeNull();
    expect(banner()).toBeNull();
  });
});

describe("reading details only while the panel is open (ADR-0072)", () => {
  it("AC9: reads once on each opening even for the same person and ignores router refreshes while closed", async () => {
    await mount(viewOf("Five years in SRE."));
    await openFirst();
    expect(wire.count()).toBe(1);
    expect(summary()?.textContent).toBe("Five years in SRE.");
    await closePanel();
    expect(byTestId("evaluation-candidate-panel")).toBeNull();

    wire.answer(CUT);
    await revalidate();
    await revalidate();
    expect(wire.count()).toBe(1);
    expect(byTestId("page-boundary")).toBeNull();
    expect(hostNote()).toBe("Draft feedback");

    // The same person again: a read of its own, and nothing of the last opening meanwhile.
    wire.answer(viewOf("Six years as an SRE."));
    wire.hold();
    await openFirst();
    expect(wire.count()).toBe(2);
    expect(summary()).toBeNull();
    expect(byTestId("evaluation-candidate-loading")).not.toBeNull();
    await wire.release();
    expect(summary()?.textContent).toBe("Six years as an SRE.");
  });

  it("AC9: starts one new read after closing mid-request and reopening without showing the previous response", async () => {
    await mount(viewOf("Five years in SRE."));
    wire.hold();
    await openFirst();
    expect(wire.count()).toBe(1);
    await closePanel();
    await openFirst();
    expect(wire.count()).toBe(2);
    expect(summary()).toBeNull();
    await wire.release();
    expect(summary()?.textContent).toBe("Five years in SRE.");
    expect(banner()).toBeNull();
  });

  it("AC9: clears the prior name and content immediately on switching people and reports errors under the new title", async () => {
    await mount(viewOf("Ichiro summary."));
    await openFirst();
    expect(title()).toBe("Ichiro Revieweeさんのくわしい情報");
    await closePanel();

    wire.answer(CUT);
    wire.hold();
    await openSecond();
    expect(wire.count()).toBe(2);
    expect(title()).toBe("Jiro Revieweeさんのくわしい情報");
    expect(summary()).toBeNull();
    expect(byTestId("evaluation-candidate-loading")).not.toBeNull();
    expect(banner()).toBeNull();
    await wire.release();
    expect(title()).toBe("Jiro Revieweeさんのくわしい情報");
    expect(banner()?.textContent).toContain(READ_FAILED);
    expect(summary()).toBeNull();
    expect(byTestId("evaluation-candidate-loading")).toBeNull();
  });
});

const requestResume = () => press(byTestId("evaluation-candidate-request-resume"));

describe("one details refresh after requesting a resume (ADR-0072)", () => {
  it("refreshes the open panel once, announces success once and marks the resume requested", async () => {
    await mount(viewOf("Five years in SRE."));
    await openFirst();
    expect(wire.count()).toBe(1);

    wire.answer(
      viewOf("Five years in SRE.", { state: "open", requestedAt: "2026-08-01T10:00:00.000Z" }),
    );
    await requestResume();
    await settle();
    expect(asks).toBe(1);
    expect(wire.count()).toBe(2);
    expect(toldTitles()).toEqual(["経歴書をリクエストしました。"]);
    expect(told()).toEqual(["success"]);
    expect(banner()).toBeNull();
    expect(byTestId("evaluation-candidate-request-resume")).toBeNull();
    expect(byTestId("evaluation-candidate-resume-state")?.textContent).toContain("リクエスト済み");
  });

  it("keeps focus on the spinning resume request action during submission", async () => {
    await mount(viewOf("Five years in SRE."));
    await openFirst();
    holdAsk = true;
    const hand = byTestId("evaluation-candidate-request-resume") as HTMLButtonElement;
    hand.focus();
    await requestResume();
    expect(hand.getAttribute("aria-busy")).toBe("true");
    expect(hand.disabled).toBe(false);
    expect(document.activeElement).toBe(hand);
    await act(async () => releaseAsk?.());
    await settle();
  });

  it("reports a 400 refusal once without refreshing or replacing the request button", async () => {
    await mount(viewOf("Five years in SRE."));
    await openFirst();
    ask = REFUSED;
    await requestResume();
    await settle();
    expect(asks).toBe(1);
    expect(wire.count()).toBe(1);
    expect(toldTitles()).toEqual([ALREADY_ASKED]);
    expect(told()).toEqual(["error"]);
    expect(banner()).toBeNull();
    expect(byTestId("evaluation-candidate-send-failed")).toBeNull();
    expect(byTestId("evaluation-candidate-request-resume")).not.toBeNull();
  });
});

describe("details refresh network failures after requesting a resume (D-295)", () => {
  it("AC10: retains mounted content and success feedback under a sticky error and marks the resume requested on successful retry", async () => {
    await mount(viewOf("Five years in SRE."));
    await openFirst();
    const shown = summary();
    const materials = byTestId("evaluation-candidate-materials");
    expect(shown).not.toBeNull();

    wire.answer(CUT);
    await requestResume();
    await settle();
    expect(asks).toBe(1);
    // The opening's read, and the one read behind the ask — the one that failed.
    expect(wire.count()).toBe(2);
    expect(told()).toEqual(["success"]);
    expect(byTestId("page-boundary")).toBeNull();
    expect(banner()?.textContent).toContain(READ_FAILED);
    expect(summary()).toBe(shown);
    expect(byTestId("evaluation-candidate-materials")).toBe(materials);
    // In the header's notice seat, pinned with Close (D-334) — the ask was pressed at the foot of the panel.
    expect(byTestId("slide-over-notice")?.contains(banner())).toBe(true);
    expect(byTestId("evaluation-candidate-loading")).toBeNull();
    // The row still offers the ask: it has not heard that the ask went through.
    expect(byTestId("evaluation-candidate-request-resume")).not.toBeNull();
    expect(byTestId("evaluation-candidate-send-failed")).toBeNull();

    await settleOverlayOpenFocus();
    wire.answer(
      viewOf("Five years in SRE.", { state: "open", requestedAt: "2026-08-01T10:00:00.000Z" }),
    );
    await press(retryButton());
    expect(wire.count()).toBe(3);
    expect(banner()).toBeNull();
    expect(summary()).toBe(shown);
    expect(byTestId("evaluation-candidate-request-resume")).toBeNull();
    expect(byTestId("evaluation-candidate-resume-state")?.textContent).toContain("リクエスト済み");
    expect(document.activeElement).toBe(byTestId("slide-over-close"));
    expect(told()).toEqual(["success"]);
  });

  it("AC10: shows only a submission error without refreshing when the request itself fails", async () => {
    await mount(viewOf("Five years in SRE."));
    await openFirst();
    ask = CUT;
    await requestResume();
    await settle();
    expect(asks).toBe(1);
    expect(wire.count()).toBe(1);
    expect(told()).toEqual([]);
    expect(byTestId("evaluation-candidate-send-failed")).not.toBeNull();
    expect(banner()).toBeNull();
    expect(summary()?.textContent).toBe("Five years in SRE.");
  });

  it("AC10: announces success without refreshing a panel closed before the response", async () => {
    await mount(viewOf("Five years in SRE."));
    await openFirst();
    holdAsk = true;
    await requestResume();
    expect(releaseAsk).not.toBeNull();
    await closePanel();
    expect(byTestId("evaluation-candidate-panel")).toBeNull();
    await act(async () => {
      releaseAsk?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await settle();
    expect(told()).toEqual(["success"]);
    expect(wire.count()).toBe(1);
    expect(byTestId("page-boundary")).toBeNull();
  });
});
