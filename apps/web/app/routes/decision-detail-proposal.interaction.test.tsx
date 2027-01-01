// @vitest-environment jsdom
import type { CandidateProposalDecision } from "@matchwire/schema";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider, useLoaderData } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toast } from "../components/ui/toast";
import { jaTestInstance } from "../i18n/test-instance";
import type { Route } from "./+types/decision-detail";
import DecisionDetailPage, { shouldRevalidate } from "./decision-detail";

vi.mock("../components/ui/toast", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../components/ui/toast")>();
  return { ...actual, toast: vi.fn() };
});

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

type LoaderData = Route.ComponentProps["loaderData"];

const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER_ORG = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const TERMS_ID = "abababab-abab-4bab-8bab-abababababab";
const NEXT_TERMS_ID = "cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd";
const THREAD = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const READ_THREAD = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const SEAT_HREF = `/decisions/proposal/${ORG}`;
const t = jaTestInstance().t;

const openProposal = (ref: string): CandidateProposalDecision => ({
  kind: "proposal",
  ref,
  waitingSince: new Date("2026-07-01T00:00:00.000Z"),
  subject: { companyName: ref === ORG ? "Acme Ltd." : "Beta Ltd.", jobTitle: null },
  terms: { agreementId: TERMS_ID, offeredAt: new Date("2026-07-01T00:00:00.000Z"), answer: null },
});

/**
 * The loader's view for one company: open with the hands (on the seeded row,
 * or on a fresh `agreementId` — the company's next proposal after a pass), or
 * the read that carries the answer.
 */
type SeatView = { open: true; agreementId?: string } | { open: false; threadId: string };

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
let seatReadCount: number;
/** What the seat's loader returns per company on its next run. */
let seatViews: Record<string, SeatView>;
let received: Record<string, unknown> | null;
/** What `/decisions` answers the next decide POST with. */
let decideAnswer: Record<string, unknown>;

function loaderData(ref: string): LoaderData {
  seatReadCount += 1;
  const seat = seatViews[ref] ?? { open: true };
  const decision = openProposal(ref);
  return {
    realm: "candidate",
    metaTitle: "matchwire",
    view: {
      kind: "proposal",
      decision: seat.open
        ? seat.agreementId === undefined
          ? decision
          : { ...decision, terms: { ...decision.terms, agreementId: seat.agreementId } }
        : {
            ...decision,
            terms: {
              ...decision.terms,
              answer: {
                kind: "interested",
                at: new Date("2026-07-02T00:00:00.000Z"),
                threadId: seat.threadId,
              },
            },
          },
      open: seat.open,
      mutualOpensName: seat.open,
    },
  } as unknown as LoaderData;
}

function Host() {
  const data = useLoaderData() as LoaderData;
  return <DecisionDetailPage {...({ loaderData: data } as unknown as Route.ComponentProps)} />;
}

async function decideAction({ request }: { request: Request }) {
  received = Object.fromEntries((await request.formData()).entries());
  return decideAnswer;
}

/** Let the router and React drain. */
async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function mount(answer: Record<string, unknown>): Promise<void> {
  seatReadCount = 0;
  seatViews = {};
  received = null;
  decideAnswer = answer;
  vi.mocked(toast).mockClear();
  router = createMemoryRouter(
    [
      {
        path: "/decisions/:kind/:ref",
        loader: ({ params }) => loaderData(params.ref ?? ""),
        shouldRevalidate,
        HydrateFallback: () => null,
        Component: Host,
      },
      {
        path: "/decisions",
        action: decideAction,
        Component: () => <p data-testid="decisions-list" />,
      },
    ],
    { initialEntries: [SEAT_HREF] },
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <RouterProvider router={router} />
      </I18nextProvider>,
    );
  });
  await flush();
}

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

const byTestId = (id: string): HTMLElement | null =>
  document.querySelector<HTMLElement>(`[data-testid='${id}']`);
const count = (id: string): number => document.querySelectorAll(`[data-testid='${id}']`).length;
const rail = (): string | undefined => byTestId("decision-proposal-rail")?.textContent ?? undefined;
const location = (): string => `${router.state.location.pathname}${router.state.location.search}`;

function press(id: "decision-proposal-interested-terms" | "decision-proposal-pass-terms"): void {
  const button = byTestId(id);
  if (button === null) throw new Error(`${id} not mounted`);
  act(() => {
    button.click();
  });
}

/** The open seat: both hands, the disclosure line, the rail waiting. */
function expectOpenSeat(): void {
  expect(count("decision-proposal-interested-terms")).toBe(1);
  expect(count("decision-proposal-pass-terms")).toBe(1);
  expect(count("decision-proposal-mutual-opens")).toBe(1);
  expect(count("decision-proposal-answered-terms")).toBe(0);
  expect(rail()).toBe(t("decisions:detail.proposalOpen"));
}

function expectAnswerDrawnAgain() {
  expect(seatReadCount).toBe(3);
  expect(byTestId("decision-detail-title")?.textContent).toBe("Acme Ltd.");
  expect(count("decision-proposal-answered-terms")).toBe(1);
  expect(byTestId("decision-proposal-answered-terms")?.textContent).toContain("に見送りました");
}

describe("switches standalone proposals to answered details immediately", () => {
  it("AC1: replaces actions and disclosure with chat and confirmation, updates the rail and toasts once without navigation or reload", async () => {
    await mount({ ok: true, threadId: THREAD });
    expect(seatReadCount).toBe(1);
    expectOpenSeat();

    press("decision-proposal-interested-terms");
    await flush();
    expect(received).toMatchObject({
      _action: "decide",
      kind: "proposal",
      organizationId: ORG,
      agreementId: TERMS_ID,
      answer: "interested",
    });
    expect(count("decision-proposal-answered-terms")).toBe(1);
    expect(byTestId("decision-proposal-answered-terms")?.textContent).toContain(
      "チャットの話題が「合意した条件」になりました",
    );
    expect(byTestId("decision-proposal-chat-terms")?.getAttribute("href")).toBe(
      `/conversations/${THREAD}`,
    );
    expect(count("decision-proposal-interested-terms")).toBe(0);
    expect(count("decision-proposal-pass-terms")).toBe(0);
    expect(count("decision-proposal-mutual-opens")).toBe(0);
    expect(count("decision-proposal-answered-all")).toBe(1);
    expect(rail()).toBe(t("decisions:card.proposalAnswered"));
    expect(seatReadCount).toBe(1);
    expect(location()).toBe(SEAT_HREF);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast).mock.calls[0]?.[0]).not.toMatchObject({ variant: "error" });
  });

  it("AC2: shows declined and answered status without actions, chat, reload or list navigation", async () => {
    await mount({ ok: true });
    expectOpenSeat();

    press("decision-proposal-pass-terms");
    await flush();
    expect(received).toMatchObject({ kind: "proposal", answer: "pass" });
    expect(count("decision-proposal-answered-terms")).toBe(1);
    expect(byTestId("decision-proposal-answered-terms")?.textContent).toContain("に見送りました");
    expect(count("decision-proposal-answered-all")).toBe(1);
    expect(count("decision-proposal-chat-terms")).toBe(0);
    expect(count("decision-proposal-interested-terms")).toBe(0);
    expect(count("decision-proposal-pass-terms")).toBe(0);
    expect(count("decision-proposal-mutual-opens")).toBe(0);
    expect(rail()).toBe(t("decisions:card.proposalAnswered"));
    expect(seatReadCount).toBe(1);
    expect(location()).toBe(SEAT_HREF);
    expect(count("decisions-list")).toBe(0);
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it("AC3: preserves actions, rail and location and shows one rejection toast", async () => {
    await mount({ refused: "no_open_proposal" });

    press("decision-proposal-interested-terms");
    await flush();
    expectOpenSeat();
    expect(toast).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast).mock.calls[0]?.[0]).toMatchObject({ variant: "error" });
    expect(seatReadCount).toBe(1);
    expect(location()).toBe(SEAT_HREF);
    // The hands are live again: a second press sends a second POST.
    decideAnswer = { ok: true, threadId: THREAD };
    press("decision-proposal-interested-terms");
    await flush();
    expect(byTestId("decision-proposal-chat-terms")?.getAttribute("href")).toBe(
      `/conversations/${THREAD}`,
    );
    expect(toast).toHaveBeenCalledTimes(2);
  });

  it("AC5: prefers subsequently loaded answered data over the local answer", async () => {
    await mount({ ok: true, threadId: THREAD });
    press("decision-proposal-interested-terms");
    await flush();
    expect(byTestId("decision-proposal-chat-terms")?.getAttribute("href")).toBe(
      `/conversations/${THREAD}`,
    );

    // A read that carries the answer — a different chat id tells the two apart.
    seatViews[ORG] = { open: false, threadId: READ_THREAD };
    await act(async () => {
      await router.navigate(`${SEAT_HREF}?read=answered`);
    });
    await flush();
    expect(seatReadCount).toBe(2);
    expect(byTestId("decision-proposal-chat-terms")?.getAttribute("href")).toBe(
      `/conversations/${READ_THREAD}`,
    );
    expect(count("decision-proposal-interested-terms")).toBe(0);
    expect(rail()).toBe(t("decisions:card.proposalAnswered"));
  });

  it("R1: clears prior answers and restores both actions when the same route switches companies", async () => {
    await mount({ ok: true });
    press("decision-proposal-pass-terms");
    await flush();
    expect(count("decision-proposal-answered-terms")).toBe(1);

    await act(async () => {
      await router.navigate(`/decisions/proposal/${OTHER_ORG}`);
    });
    await flush();
    expect(seatReadCount).toBe(2);
    expect(byTestId("decision-detail-title")?.textContent).toBe("Beta Ltd.");
    expectOpenSeat();

    // Back on the first company: the loader still says open (no re-read of
    // the answer happened), and this visit's answer for it is drawn again.
    await act(async () => {
      await router.navigate(SEAT_HREF);
    });
    await flush();
    expectAnswerDrawnAgain();
  });

  it("R1: enables both actions without spinners after expressing interest and switching companies", async () => {
    await mount({ ok: true, threadId: THREAD });
    press("decision-proposal-interested-terms");
    await flush();
    expect(count("decision-proposal-chat-terms")).toBe(1);

    // Another company's proposal is another row.
    seatViews[OTHER_ORG] = { open: true, agreementId: NEXT_TERMS_ID };
    await act(async () => {
      await router.navigate(`/decisions/proposal/${OTHER_ORG}`);
    });
    await flush();
    expectOpenSeat();
    for (const id of ["decision-proposal-interested-terms", "decision-proposal-pass-terms"]) {
      const hand = byTestId(id) as HTMLButtonElement;
      expect(hand.getAttribute("aria-busy")).toBeNull();
      expect(hand.getAttribute("aria-disabled")).toBeNull();
      expect(hand.disabled).toBe(false);
    }
  });

  it("R1: restores both actions when the same company sends a new proposal after a decline", async () => {
    await mount({ ok: true });
    press("decision-proposal-pass-terms");
    await flush();
    expect(byTestId("decision-proposal-answered-terms")?.textContent).toContain("に見送りました");

    // The company proposed again (the canon allows one after a pass): the
    // read carries a fresh open row under the same company.
    seatViews[ORG] = { open: true, agreementId: NEXT_TERMS_ID };
    await act(async () => {
      await router.navigate(`${SEAT_HREF}?read=next`);
    });
    await flush();
    expect(seatReadCount).toBe(2);
    expectOpenSeat();
  });
});
