// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { timedPass, whileTimedPassRuns } from "../lib/timed-pass.test-helper";
import { MatchedHands } from "./employer-decision-card";
import { byTestId, CUT, press, type ReadWire, readWire, settle } from "./kept-read.test-helper";
import { thrownRouteError } from "./shell/route-error-test-fixture";
import { overlayIsClosing } from "./ui/overlay-closing";
import { settleOverlayOpenFocus } from "./ui/overlay-open-focus.test-helper";
import { SlideOver, SlideOverContent, SlideOverTitle } from "./ui/slide-over";
import { toast } from "./ui/toast";
import { unpressable } from "../testing/unpressable";

vi.mock("./ui/toast", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ui/toast")>();
  return { ...actual, toast: vi.fn() };
});

/**
 * The matched pair's proposal picker when its read fails the way a dropped
 * line does, through the real (memory) router and the resource's real guard
 * (D-295): the picker stays open under its card — or under the job room's
 * band row, the same part — and says the one sentence where the rows go,
 * with the one hand that reads again; rows already shown stay, with what was
 * checked, when a later re-read fails; the toast after a send still names
 * the job; a failure while closed says nothing and the next opening reads
 * once. A verdict (401) still reaches the page's boundary.
 */

const READ_FAILED = "読み込めませんでした。通信を確認して、もう一度お試しください。";

const PERSON = "99999999-9999-4999-8999-999999999999";
const MATCHED_JOB = "88888888-8888-4888-8888-888888888888";
const OTHER_JOB = "66666666-6666-4666-8666-666666666666";
const THIRD_JOB = "77777777-7777-4777-8777-777777777777";

const row = (jobId: string, title: string) => ({
  jobId,
  title,
  proposable: true,
  current: null,
  facts: {},
  assessment: null,
});
const ROWS = {
  options: [row(MATCHED_JOB, "Founding Engineer"), row(OTHER_JOB, "Staff Designer")],
  terms: null,
};

const hands = (suffix: string) => (
  <MatchedHands
    matchedRef="55555555-5555-4555-8555-555555555555"
    personId={PERSON}
    jobId={MATCHED_JOB}
    candidateName="Taro Candidate"
    decide={vi.fn()}
    testIdSuffix={suffix}
  />
);

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
let wire: ReadWire;

/**
 * The decision panel's posture: the card drawn inside an open panel that traps
 * the focus. A panel's opening focus arrives a frame and a task after it is
 * drawn, so `mount` waits for it; otherwise it would land in the middle of a case.
 */
function InPanel({ children }: { children: ReactNode }) {
  return (
    <SlideOver open>
      <SlideOverContent aria-describedby={undefined} data-testid="outer-panel">
        <SlideOverTitle>Decision</SlideOverTitle>
        {children}
      </SlideOverContent>
    </SlideOver>
  );
}

async function mount(first: unknown, suffix = "", inPanel = false): Promise<void> {
  vi.mocked(toast).mockClear();
  wire = readWire(first);
  router = createMemoryRouter(
    [
      {
        path: "/org/decisions",
        element: (
          <main>
            <input data-testid="host-input" defaultValue="Draft" />
            {inPanel ? <InPanel>{hands(suffix)}</InPanel> : hands(suffix)}
          </main>
        ),
        errorElement: <p data-testid="page-boundary" />,
      },
      { path: "/candidates/:personId/proposal-options", loader: wire.loader },
      {
        path: "/candidates/:personId",
        action: () => ({ ok: true, proposed: [{ jobId: MATCHED_JOB, state: "waiting" }] }),
      },
    ],
    { initialEntries: ["/org/decisions"] },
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
  if (inPanel) await settleOverlayOpenFocus();
}

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  // A panel taken down with the page starts a closing interval; the next
  // case's band would enter in its beat (D-442).
  await act(() => vi.waitFor(() => expect(overlayIsClosing()).toBe(false)));
});

const door = (suffix = "") => byTestId(`decision-matched-propose${suffix}`);
const picker = (suffix = "") => byTestId(`decision-matched-picker${suffix}`);
const banner = (suffix = "") => byTestId(`decision-matched-read-failed${suffix}`);
const retryButton = (suffix = "") =>
  byTestId(`decision-matched-read-failed${suffix}-retry`) as HTMLButtonElement | null;
const check = (jobId: string) => byTestId(`room-propose-check-${jobId}`) as HTMLInputElement | null;
const LOADING = "提案する求人を読み込んでいます。";

async function revalidate(): Promise<void> {
  await act(async () => {
    await router.revalidate();
  });
  await settle();
}

describe("network failures while selecting jobs to propose (D-295)", () => {
  it.each([
    ["inside a card", ""],
    ["job room banner row", "-band"],
  ])(
    "AC8 (%s): keeps the page and picker open with an error instead of loading and focuses the first checkbox on recovery",
    async (_where, suffix) => {
      await mount(CUT, suffix);
      await press(door(suffix));
      expect(wire.count()).toBe(1);
      expect(banner(suffix)?.getAttribute("role")).toBe("alert");
      expect(banner(suffix)?.textContent).toContain(READ_FAILED);
      expect(retryButton(suffix)?.textContent).toBe("もう一度読み込む");
      expect(picker(suffix)?.contains(banner(suffix))).toBe(true);
      expect(picker(suffix)?.textContent).not.toContain(LOADING);
      expect(picker(suffix)?.querySelector("[aria-busy='true']")).toBeNull();
      expect(byTestId("room-propose")).toBeNull();
      expect((byTestId("host-input") as HTMLInputElement).value).toBe("Draft");
      expect(byTestId("page-boundary")).toBeNull();

      wire.answer(ROWS);
      wire.hold();
      await press(retryButton(suffix));
      expect(unpressable(retryButton(suffix))).toBe(true);
      expect(picker(suffix)?.textContent).not.toContain(LOADING);
      await wire.release();
      expect(wire.count()).toBe(2);
      expect(banner(suffix)).toBeNull();
      expect(check(MATCHED_JOB)?.checked).toBe(true);
      expect(byTestId(`room-propose-matched-${MATCHED_JOB}`)).not.toBeNull();
      expect(document.activeElement).toBe(check(MATCHED_JOB));
    },
  );

  it("AC8: replaces the banner and focuses retry on another failure or Propose on an empty result", async () => {
    await mount(CUT);
    await press(door());
    const first = banner();
    await press(retryButton());
    expect(wire.count()).toBe(2);
    expect(banner()).not.toBe(first);
    expect(banner()?.textContent).toContain(READ_FAILED);
    expect(document.activeElement).toBe(retryButton());

    wire.answer({ options: [], terms: null });
    await press(retryButton());
    expect(banner()).toBeNull();
    expect(byTestId("room-propose-none")).not.toBeNull();
    expect(document.activeElement).toBe(door());
  });

  it("AC8: preserves user-selected focus on recovery", async () => {
    await mount(CUT);
    await press(door());
    wire.answer(ROWS);
    wire.hold();
    await press(retryButton());
    const elsewhere = byTestId("host-input");
    await act(async () => {
      elsewhere?.focus();
    });
    await wire.release();
    expect(check(MATCHED_JOB)).not.toBeNull();
    expect(document.activeElement).toBe(elsewhere);
  });

  it("AC8: focuses the first checkbox in a decision panel when removing retry left focus on the panel container", async () => {
    await mount(CUT, "", true);
    // Where a person starts: the panel is open and its opening focus has landed on “Propose”, this bare panel's first tabbable.
    expect(document.activeElement).toBe(door());
    await press(door());
    wire.answer(ROWS);
    wire.hold();
    await press(retryButton());
    // What a focus trap does once the pressed button is gone: the focus is parked on the panel's own box.
    const outer = byTestId("outer-panel");
    await act(async () => {
      outer?.focus();
    });
    expect(document.activeElement).toBe(outer);
    await wire.release();
    expect(banner()).toBeNull();
    expect(document.activeElement).toBe(check(MATCHED_JOB));
  });

  it("AC8: preserves focus placed by the page on a non-dialog container around the picker", async () => {
    await mount(CUT);
    await press(door());
    wire.answer(ROWS);
    wire.hold();
    await press(retryButton());
    // The decisions page puts the focus on its tab panel when a card leaves it.
    const region = document.querySelector<HTMLElement>("main");
    await act(async () => {
      region?.setAttribute("tabindex", "-1");
      region?.focus();
    });
    expect(document.activeElement).toBe(region);
    await wire.release();
    expect(check(MATCHED_JOB)).not.toBeNull();
    expect(document.activeElement).toBe(region);
  });

  it("AC8: keeps checked rows below a refresh error and still names the selected job on submission", async () => {
    await mount(ROWS);
    await press(door());
    expect(picker()?.textContent).not.toContain(LOADING);
    const other = check(OTHER_JOB);
    if (other === null) throw new Error("no second row");
    await act(async () => {
      other.click();
    });
    expect(other.checked).toBe(true);

    wire.answer(CUT);
    await revalidate();
    expect(wire.count()).toBe(2);
    expect(banner()?.textContent).toContain(READ_FAILED);
    expect(check(OTHER_JOB)).toBe(other);
    expect(other.checked).toBe(true);
    expect(check(MATCHED_JOB)?.checked).toBe(true);
    expect(banner()?.nextElementSibling).toBe(byTestId("room-propose"));

    await press(byTestId("room-propose-submit"));
    expect(byTestId("page-boundary")).toBeNull();
    const told = vi.mocked(toast).mock.calls.map(([options]) => options.title);
    expect(told).toEqual([
      "Founding Engineerを提案しました。Taro Candidateさんの決めることに届きます。",
    ]);

    wire.answer(ROWS);
    await revalidate();
    expect(banner()).toBeNull();
    expect(check(OTHER_JOB)).toBe(other);
    expect(other.checked).toBe(true);
  });

  it("AC9: ignores errors while closed and reads once without stale errors on reopening", async () => {
    await mount(ROWS);
    await press(door());
    await press(door());
    expect(picker()).toBeNull();
    wire.answer(CUT);
    await revalidate();
    expect(wire.count()).toBe(2);
    expect(byTestId("page-boundary")).toBeNull();
    expect(banner()).toBeNull();

    wire.hold();
    await press(door());
    expect(wire.count()).toBe(3);
    expect(banner()).toBeNull();
    expect(check(MATCHED_JOB)).not.toBeNull();
    await wire.release();
    expect(banner()?.textContent).toContain(READ_FAILED);
    expect(check(MATCHED_JOB)).not.toBeNull();
    await settle();
    expect(wire.count()).toBe(3);

    await press(door());
    wire.answer(ROWS);
    await press(door());
    expect(wire.count()).toBe(4);
    expect(banner()).toBeNull();
    // Rows that arrived are not re-read by an opening.
    await press(door());
    await press(door());
    expect(wire.count()).toBe(4);
  });

  it("AC9: shows loading without an old banner when reopening a failed empty picker", async () => {
    await mount(CUT);
    await press(door());
    expect(banner()).not.toBeNull();
    await press(door());
    wire.answer(ROWS);
    wire.hold();
    await press(door());
    expect(wire.count()).toBe(2);
    expect(banner()).toBeNull();
    expect(picker()?.textContent).toContain(LOADING);
    await wire.release();
    expect(picker()?.textContent).not.toContain(LOADING);
    expect(check(MATCHED_JOB)?.checked).toBe(true);
  });

  it("silently preserves rows and checkbox elements on failed polls and updates them on success", async () => {
    await mount(ROWS);
    await press(door());
    const other = check(OTHER_JOB);
    if (other === null) throw new Error("no second row");
    await act(async () => {
      other.click();
    });

    wire.answer(CUT);
    await timedPass(router);
    await timedPass(router);
    expect(wire.count()).toBe(3);
    expect(banner()).toBeNull();
    expect(document.querySelector("[role='alert']")).toBeNull();
    expect(picker()?.textContent).not.toContain(LOADING);
    expect(check(OTHER_JOB)).toBe(other);
    expect(other.checked).toBe(true);

    wire.answer({ options: [...ROWS.options, row(THIRD_JOB, "Data Engineer")], terms: null });
    await timedPass(router);
    expect(banner()).toBeNull();
    expect(check(THIRD_JOB)).not.toBeNull();
    expect(check(OTHER_JOB)).toBe(other);
    expect(other.checked).toBe(true);
    expect(byTestId("page-boundary")).toBeNull();
  });

  it("announces manual refresh failures without replacing or clearing their banner on failed polls", async () => {
    await mount(ROWS);
    await press(door());
    wire.answer(CUT);
    await revalidate();
    const first = banner();
    expect(first?.textContent).toContain(READ_FAILED);

    await timedPass(router);
    await timedPass(router);
    expect(banner()).toBe(first);
    expect(check(MATCHED_JOB)?.checked).toBe(true);
  });

  it("announces missing rows once across failed polls and automatically replaces the banner with rows on success", async () => {
    await mount(CUT);
    await whileTimedPassRuns(router, async () => {
      await press(door());
    });
    const first = banner();
    expect(first?.getAttribute("role")).toBe("alert");
    expect(first?.textContent).toContain(READ_FAILED);

    await timedPass(router);
    await timedPass(router);
    expect(banner()).toBe(first);

    wire.answer(ROWS);
    await timedPass(router);
    expect(banner()).toBeNull();
    expect(check(MATCHED_JOB)?.checked).toBe(true);
  });

  it("replaces the banner and focuses retry when a manual retry fails during polling", async () => {
    await mount(CUT);
    await press(door());
    const first = banner();
    await whileTimedPassRuns(router, async () => {
      await press(retryButton());
    });
    expect(wire.count()).toBe(2);
    expect(banner()).not.toBe(first);
    expect(banner()?.textContent).toContain(READ_FAILED);
    expect(document.activeElement).toBe(retryButton());
  });

  it("treats retry on a populated banner during polling as a manual refresh on failure", async () => {
    await mount(ROWS);
    await press(door());
    wire.answer(CUT);
    await revalidate();
    const first = banner();
    await whileTimedPassRuns(router, async () => {
      await press(retryButton());
    });
    expect(banner()).not.toBe(first);
    expect(banner()?.textContent).toContain(READ_FAILED);
    expect(document.activeElement).toBe(retryButton());
  });

  it("ignores failed polls while closed and reads once without a banner on reopening", async () => {
    await mount(ROWS);
    await press(door());
    await press(door());
    expect(picker()).toBeNull();
    wire.answer(CUT);
    await timedPass(router);
    expect(banner()).toBeNull();

    wire.answer(ROWS);
    wire.hold();
    await press(door());
    expect(wire.count()).toBe(3);
    expect(banner()).toBeNull();
    expect(check(MATCHED_JOB)).not.toBeNull();
    await wire.release();
    expect(banner()).toBeNull();
  });

  it("sends a definitive server error (401) to the page boundary", async () => {
    await mount({ thrown: await thrownRouteError(null, { status: 401 }) });
    await press(door());
    expect(byTestId("page-boundary")).not.toBeNull();
    expect(banner()).toBeNull();
  });
});
