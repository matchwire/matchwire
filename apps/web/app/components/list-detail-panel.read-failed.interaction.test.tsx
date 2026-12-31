// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, Link, RouterProvider, useLocation } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { guardRead, isReadFailed } from "../lib/transport-failure";
import { setInputValue as setValue } from "../testing/ime-interaction-test-utils";
import { CANDIDATE_DECISIONS_PANEL_HOST } from "./candidate-decision-panel-host";
import { decisionKindLabels } from "./candidate-journey-labels";
import { employerDecisionKindLabels } from "./employer-journey-labels";
import { byTestId } from "./kept-read.test-helper";
import {
  ListDetailPanel,
  type ListDetailPanelHost,
  type PanelAnswer,
  STAFF_PANEL_HOST,
} from "./list-detail-panel";
import { timedPass, whileTimedPassRuns } from "../lib/timed-pass.test-helper";
import { PANEL_LATENCY_BUDGET_MS } from "./panel-latency";
import { isPanelRead, type PanelKind, panelOpenHref, STAFF_PANEL_GRAMMAR } from "./panel-params";
import { thrownRouteError } from "./shell/route-error-test-fixture";
import { settleOverlayOpenFocus } from "./ui/overlay-open-focus.test-helper";
import { SlideOverTitle } from "./ui/slide-over";
import { unpressable } from "../testing/unpressable";

/**
 * The list panel's reads, failing the way a dropped line does, through the
 * real (memory) router: each stubbed detail route answers as the real one's
 * `clientLoader` does — the read a panel marks goes through `guardRead`, any
 * other read is the page's and throws. The panel stays open over the page,
 * its body says the one sentence with the one hand that reads again, the
 * header's walk keeps working, a neighbour's failed prefetch says nothing,
 * content already shown stays under the Banner, and no host renderer is ever
 * handed the failure. A verdict (401) still reaches the page's boundary.
 *
 * The panel has a name in every scene, and over content already shown its
 * three red notices — a read again that failed, a send cut off, a refusal —
 * stand in the header band's notice seat, outside the scrolling body.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const READ_FAILED = "読み込めませんでした。通信を確認して、もう一度お試しください。";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const NAMES: Record<string, string> = {
  [A]: "Taro Candidate",
  [B]: "Jiro Candidate",
  [C]: "Saburo Candidate",
};

/** What the server does for a target's next read: an answer, a cut line (`"cut"`), or `{ thrown }` — a verdict to throw. */
type Server = (target: string) => unknown;

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
let server: Server;
/** Every read in arrival order, by target. */
let reads: string[] = [];
/** Reads of these targets wait until released, so the in-flight face can be seen. */
let held: Map<string, Array<() => void>> = new Map();
/** Everything the kernel handed a host renderer, in order. */
let handed: unknown[] = [];

const readsOf = (target: string) => reads.filter((read) => read === target).length;

async function serve(target: string): Promise<unknown> {
  reads.push(target);
  const gate = held.get(target);
  if (gate !== undefined) await new Promise<void>((release) => gate.push(release));
  const answer = server(target);
  if (answer === "cut") throw new TypeError("Failed to fetch");
  if (typeof answer === "object" && answer !== null && "thrown" in answer) throw answer.thrown;
  return answer;
}

/** The real detail routes' `clientLoader`, over the stub server. */
const detailLoader =
  (param: string) =>
  ({ request, params }: { request: Request; params: Record<string, string | undefined> }) => {
    const target = params[param] ?? "";
    return isPanelRead(request) ? guardRead(() => serve(target)) : serve(target);
  };

/** A host whose renderers pass what they are handed through `handed` first. */
function recording(host: ListDetailPanelHost): ListDetailPanelHost {
  return {
    ...host,
    renderHeader: (selection, answer, env) => {
      handed.push(answer);
      return host.renderHeader(selection, answer, env);
    },
    renderBody: (selection, answer, env) => {
      handed.push(answer);
      return host.renderBody(selection, answer, env);
    },
    referenceJobIdOf: (answer, jobId) => {
      handed.push(answer);
      return host.referenceJobIdOf(answer, jobId);
    },
    ...(host.renderAnnouncer !== undefined && {
      renderAnnouncer: (sentFor, env) => {
        handed.push(sentFor?.data);
        return host.renderAnnouncer?.(sentFor, env);
      },
    }),
  };
}

/** What the plain host calls a panel whose subject has not answered. */
const PLAIN_KIND = "プロフィール";
const REFUSED = "ひとことコメントは300文字以内にしてください。";
const SEND_FAILED = "送れませんでした。通信を確認して、もう一度お試しください。";

/** What the hand's route answers next: a refusal, or a send cut off before the verdict. */
let handAnswer: { error: string } | { transportFailed: true } = { transportFailed: true };
/** Hands wait here until released, so a walk can pass the answer. */
let heldHands: Array<() => void> | null = null;

async function handAction(): Promise<unknown> {
  const gate = heldHands;
  if (gate !== null) await new Promise<void>((release) => gate.push(release));
  return handAnswer;
}

/**
 * A plain host: the answer's name as the title (the kind until it answers),
 * and a body that holds a draft and one hand sent through the panel's own
 * fetcher.
 */
const PLAIN_HOST: ListDetailPanelHost = recording({
  grammar: STAFF_PANEL_GRAMMAR,
  renderHeader: (_selection, answer) => (
    <SlideOverTitle data-testid="panel-title">
      {(answer as { name?: string } | undefined)?.name ?? PLAIN_KIND}
    </SlideOverTitle>
  ),
  renderBody: (_selection, answer, env) => (
    <>
      <p data-testid="body-name">{(answer as { name: string }).name}</p>
      <input data-testid="body-draft" defaultValue="" />
      <env.postFetcher.Form method="post" action="/hand">
        <button type="submit" data-testid="body-hand">
          Save
        </button>
      </env.postFetcher.Form>
    </>
  ),
  referenceJobIdOf: () => null,
});

function ListHost({
  host,
  accept,
  rows,
}: {
  host: ListDetailPanelHost;
  accept: PanelKind;
  rows: readonly string[];
}) {
  const location = useLocation();
  const search = new URLSearchParams(location.search);
  return (
    <main>
      <input data-testid="page-draft" defaultValue="" />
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
      <ListDetailPanel accept={[accept]} rows={{ [accept]: rows }} host={host} />
    </main>
  );
}

async function mount(
  first: Server,
  list: { host?: ListDetailPanelHost; accept?: PanelKind; rows?: readonly string[] } = {},
): Promise<void> {
  server = first;
  handAnswer = { transportFailed: true };
  heldHands = null;
  reads = [];
  held = new Map();
  handed = [];
  const host = list.host ?? PLAIN_HOST;
  const accept = list.accept ?? "candidate";
  const rows = list.rows ?? [A, B, C];
  router = createMemoryRouter(
    [
      {
        path: "/list",
        Component: () => <ListHost host={host} accept={accept} rows={rows} />,
        ErrorBoundary: () => <p data-testid="boundary">Page failed to load</p>,
      },
      { path: "/candidates/:personId", loader: detailLoader("personId") },
      { path: "/org/decisions/:kind/:ref", loader: detailLoader("ref") },
      { path: "/decisions/:kind/:ref", loader: detailLoader("ref") },
      { path: "/search/:jobId", loader: detailLoader("jobId") },
      { path: "/hand", action: handAction },
    ],
    { initialEntries: ["/list"] },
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
  // Whatever the walk was, no renderer was handed a failure as its answer.
  expect(handed.filter((answer) => isReadFailed(answer))).toEqual([]);
});

function must<T extends HTMLElement = HTMLElement>(testId: string): T {
  const element = byTestId(testId);
  if (element === null) throw new Error(`${testId} missing`);
  return element as T;
}

async function until(seen: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!seen()) {
    if (Date.now() > deadline) throw new Error(`${what} never happened`);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
}

async function wait(ms: number): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function click(testId: string): Promise<void> {
  await act(async () => {
    must(testId).click();
  });
}

async function open(value: string): Promise<void> {
  await click(`door-${value}`);
  await settleOverlayOpenFocus();
}

async function release(target: string): Promise<void> {
  const gate = held.get(target) ?? [];
  held.delete(target);
  await act(async () => {
    for (const go of gate) go();
  });
}

const banner = () => byTestId("panel-read-failed");
/** The header band's notice seat: pinned with the band, outside the scrolling body. */
const noticeSeat = () => byTestId("slide-over-notice");
/** What a screen reader says on entering the dialog: the text its `aria-labelledby` points at. */
const dialogName = () => {
  const id = must("list-detail-panel").getAttribute("aria-labelledby");
  return id === null ? null : document.getElementById(id)?.textContent;
};
const follows = (first: HTMLElement, second: HTMLElement) =>
  (first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
const retry = () => must<HTMLButtonElement>("panel-read-failed-retry");
const body = () => must("panel-body");
const answerOf = (target: string) => ({ name: NAMES[target] ?? target });
const panelParam = () => new URLSearchParams(router.state.location.search).get("panel");

describe("network failure when loading an open target (D-295)", () => {
  it("keeps panel navigation, underlying page and typed text intact with a banner instead of body or spinner", async () => {
    await mount(() => "cut");
    await setValue(must<HTMLInputElement>("page-draft"), "Reply entered on a later page");
    await open(A);
    await until(() => banner() !== null, "the banner");

    expect(banner()?.getAttribute("role")).toBe("alert");
    expect(banner()?.textContent).toContain(READ_FAILED);
    expect(retry().textContent).toBe("もう一度読み込む");
    // Nothing to show yet: the Banner stands where the content would be.
    expect(body().contains(banner())).toBe(true);
    expect(noticeSeat()).toBeNull();
    // Not pending: no Spinner now, and none once the latency budget has passed.
    expect(body().getAttribute("aria-busy")).toBe("false");
    await wait(PANEL_LATENCY_BUDGET_MS + 100);
    expect(byTestId("panel-pending")).toBeNull();
    expect(byTestId("body-name")).toBeNull();
    // The header as while loading: the kind names the panel, the walk as it was.
    expect(must("panel-title").textContent).toBe(PLAIN_KIND);
    expect(must("panel-position").textContent).toBe("1/3");
    expect(unpressable(must<HTMLButtonElement>("panel-prev"))).toBe(true);
    expect(unpressable(must<HTMLButtonElement>("panel-next"))).toBe(false);
    expect(byTestId("slide-over-expand")).not.toBeNull();
    expect(byTestId("slide-over-close")).not.toBeNull();
    // The page behind is the page, not its boundary.
    expect(byTestId("boundary")).toBeNull();
    expect(must<HTMLInputElement>("page-draft").value).toBe("Reply entered on a later page");
    // One read for the one opening, and no neighbour read before the target answered.
    expect(reads).toEqual([A]);
  });

  it("retries once with a disabled busy control and focuses Next after restoring the name and body", async () => {
    await mount(() => "cut");
    await open(A);
    await until(() => banner() !== null, "the banner");

    server = answerOf;
    held.set(A, []);
    await act(async () => {
      retry().focus();
      retry().click();
    });
    await until(() => held.get(A)?.length === 1, "the second read");
    expect(readsOf(A)).toBe(2);
    expect(retry().getAttribute("aria-busy")).toBe("true");
    expect(unpressable(retry())).toBe(true);
    expect(banner()?.textContent).toContain(READ_FAILED);
    expect(body().getAttribute("aria-busy")).toBe("false");
    expect(byTestId("panel-pending")).toBeNull();

    await release(A);
    await until(() => banner() === null, "the banner leaving");
    expect(must("panel-title").textContent).toBe("Taro Candidate");
    expect(must("body-name").textContent).toBe("Taro Candidate");
    // Previous cannot be pressed on the first row: Next takes the focus (D-293).
    expect(document.activeElement).toBe(must("panel-next"));
    expect(readsOf(A)).toBe(2);
  });

  it("preserves user focus on successful retry", async () => {
    await mount(() => "cut");
    await open(A);
    await until(() => banner() !== null, "the banner");

    server = answerOf;
    held.set(A, []);
    await act(async () => {
      retry().focus();
      retry().click();
    });
    await until(() => held.get(A)?.length === 1, "the second read");
    await act(async () => {
      must("slide-over-close").focus();
    });
    await release(A);
    await until(() => banner() === null, "the banner leaving");
    expect(must("body-name").textContent).toBe("Taro Candidate");
    expect(document.activeElement).toBe(must("slide-over-close"));
  });

  it("repeats the alert and focuses the replacement button on another failure", async () => {
    await mount(() => "cut");
    await open(A);
    await until(() => banner() !== null, "the banner");
    const first = banner();

    held.set(A, []);
    await act(async () => {
      retry().focus();
      retry().click();
    });
    await until(() => held.get(A)?.length === 1, "the second read");
    // Still the first Banner while the read is on its way.
    expect(banner()).toBe(first);
    await release(A);
    await until(() => banner() !== null && banner() !== first, "the Banner drawn anew");

    expect(banner()?.getAttribute("role")).toBe("alert");
    expect(banner()?.textContent).toContain(READ_FAILED);
    expect(unpressable(retry())).toBe(false);
    expect(document.activeElement).toBe(retry());
    expect(readsOf(A)).toBe(2);
    expect(byTestId("boundary")).toBeNull();
  });

  it("keeps Next, j, k and Close available during errors and shows each new target's content or banner", async () => {
    await mount((target) => (target === B ? answerOf(B) : "cut"));
    await open(A);
    await until(() => banner() !== null, "the banner");

    await click("panel-next");
    await until(() => byTestId("body-name")?.textContent === "Jiro Candidate", "B's content");
    expect(banner()).toBeNull();
    expect(must("panel-position").textContent).toBe("2/3");

    // j walks on to C, whose read fails too: C's own Banner, no content of B's left.
    await act(async () => {
      must("list-detail-panel").dispatchEvent(
        new KeyboardEvent("keydown", { key: "j", bubbles: true }),
      );
    });
    await until(() => panelParam() === C && banner() !== null, "C's banner");
    // The step measured nothing: its mark is gone, so no later content closes it.
    expect(performance.getEntriesByName("mw:panel:step:start", "mark")).toHaveLength(0);
    expect(byTestId("body-name")).toBeNull();
    expect(must("panel-title").textContent).toBe(PLAIN_KIND);
    expect(must("panel-position").textContent).toBe("3/3");

    // k walks back to B, still warm.
    await act(async () => {
      must("list-detail-panel").dispatchEvent(
        new KeyboardEvent("keydown", { key: "k", bubbles: true }),
      );
    });
    await until(() => byTestId("body-name")?.textContent === "Jiro Candidate", "B again");
    expect(banner()).toBeNull();

    await click("panel-prev");
    await until(() => panelParam() === A, "back on A");
    await click("slide-over-close");
    await until(() => byTestId("list-detail-panel") === null, "the panel closing");
    expect(panelParam()).toBeNull();
    expect(byTestId("boundary")).toBeNull();
  });

  it("reads a failed target once without a stale banner on return or reopening", async () => {
    await mount((target) => (target === A ? "cut" : answerOf(target)));
    await open(A);
    await until(() => banner() !== null, "the banner");
    expect(readsOf(A)).toBe(1);

    await click("panel-next");
    await until(() => byTestId("body-name")?.textContent === "Jiro Candidate", "B's content");
    // Back to A while its second read is held: no Banner for the failure already told.
    held.set(A, []);
    await click("panel-prev");
    await until(() => held.get(A)?.length === 1, "A's second read");
    expect(banner()).toBeNull();
    expect(byTestId("body-name")).toBeNull();
    expect(readsOf(A)).toBe(2);
    server = answerOf;
    await release(A);
    await until(() => byTestId("body-name")?.textContent === "Taro Candidate", "A's content");
    expect(banner()).toBeNull();
    expect(readsOf(A)).toBe(2);
  });

  it("reads the same target once more after closing and reopening", async () => {
    await mount(() => "cut");
    await open(A);
    await until(() => banner() !== null, "the banner");
    await click("slide-over-close");
    await until(() => byTestId("list-detail-panel") === null, "the panel closing");

    server = answerOf;
    await open(A);
    await until(() => byTestId("body-name")?.textContent === "Taro Candidate", "A's content");
    expect(banner()).toBeNull();
    expect(readsOf(A)).toBe(2);
  });

  it("forwards 401 responses to the page boundary", async () => {
    const refused = await thrownRouteError(null, { status: 401 });
    await mount(() => ({ thrown: refused }));
    await open(A);
    await until(() => byTestId("boundary") !== null, "the boundary");
    expect(banner()).toBeNull();
    expect(byTestId("host-list")).toBeNull();
  });
});

describe("network failure while refreshing an already visible target", () => {
  it("preserves the mounted draft and shows a header error outside the body until a successful refresh replaces the content", async () => {
    let name = "Taro Candidate";
    await mount((target) => (target === A ? { name } : answerOf(target)));
    await open(A);
    await until(() => byTestId("body-name") !== null, "A's content");
    const draft = must<HTMLInputElement>("body-draft");
    await setValue(draft, "Draft input");
    await until(() => readsOf(B) === 1, "the neighbour's prefetch");

    server = (target) => (target === A ? "cut" : answerOf(target));
    await act(async () => {
      await router.revalidate();
    });
    await until(() => banner() !== null, "the banner");

    expect(banner()?.textContent).toContain(READ_FAILED);
    // The same body, the same input, what was typed.
    expect(must("body-draft")).toBe(draft);
    expect(draft.value).toBe("Draft input");
    expect(must("body-name").textContent).toBe("Taro Candidate");
    expect(must("panel-title").textContent).toBe("Taro Candidate");
    // Pinned with the header band, outside the scrolling body; in the
    // document after the band's controls and before the content.
    expect(banner()?.getAttribute("role")).toBe("alert");
    expect(noticeSeat()?.contains(banner())).toBe(true);
    expect(body().contains(banner())).toBe(false);
    expect(follows(must("panel-next"), must("panel-read-failed-retry"))).toBe(true);
    expect(follows(must("panel-read-failed-retry"), must("body-draft"))).toBe(true);
    expect(byTestId("panel-pending")).toBeNull();
    expect(byTestId("boundary")).toBeNull();

    name = "Taro Candidate (revised)";
    server = (target) => (target === A ? { name } : answerOf(target));
    await click("panel-read-failed-retry");
    await until(() => banner() === null, "the banner leaving");
    expect(must("body-name").textContent).toBe("Taro Candidate (revised)");
    expect(must("body-draft")).toBe(draft);
    expect(draft.value).toBe("Draft input");
    expect(noticeSeat()).toBeNull();
  });
});

describe("scheduled refresh failures", () => {
  it("silently preserves visible content and draft input until the next successful poll", async () => {
    let name = "Taro Candidate";
    await mount((target) => (target === A ? { name } : answerOf(target)));
    await open(A);
    await until(() => byTestId("body-name") !== null, "A's content");
    const draft = must<HTMLInputElement>("body-draft");
    await setValue(draft, "Draft input");
    await until(() => readsOf(B) === 1, "the neighbour's prefetch");

    server = (target) => (target === A ? "cut" : answerOf(target));
    await timedPass(router);
    await timedPass(router);
    expect(readsOf(A)).toBe(3);
    expect(banner()).toBeNull();
    expect(noticeSeat()).toBeNull();
    expect(document.querySelector("[role='alert']")).toBeNull();
    expect(byTestId("panel-pending")).toBeNull();
    expect(must("body-draft")).toBe(draft);
    expect(draft.value).toBe("Draft input");
    expect(must("body-name").textContent).toBe("Taro Candidate");

    name = "Taro Candidate (revised)";
    server = (target) => (target === A ? { name } : answerOf(target));
    await timedPass(router);
    expect(banner()).toBeNull();
    expect(must("body-name").textContent).toBe("Taro Candidate (revised)");
    expect(must("body-draft")).toBe(draft);
    expect(byTestId("boundary")).toBeNull();
  });

  it("reports manual refresh failures without replacing or clearing the banner on a failed poll", async () => {
    await mount((target) => answerOf(target));
    await open(A);
    await until(() => byTestId("body-name") !== null, "A's content");
    server = (target) => (target === A ? "cut" : answerOf(target));
    await act(async () => {
      await router.revalidate();
    });
    await until(() => banner() !== null, "the banner");
    const first = banner();

    await timedPass(router);
    await timedPass(router);
    expect(banner()).toBe(first);
    expect(must("body-name").textContent).toBe("Taro Candidate");
  });

  it("announces missing content once across failed polls and replaces the banner automatically on recovery", async () => {
    await mount(() => "cut");
    await whileTimedPassRuns(router, async () => {
      await open(A);
      await until(() => banner() !== null, "the banner");
    });
    const first = banner();
    expect(first?.getAttribute("role")).toBe("alert");

    await timedPass(router);
    await timedPass(router);
    expect(banner()).toBe(first);

    server = (target) => answerOf(target);
    await timedPass(router);
    await until(() => banner() === null, "the banner leaving");
    expect(must("body-name").textContent).toBe("Taro Candidate");
  });

  it("replaces the banner and focuses the new retry button on manual failure during polling even with visible content", async () => {
    await mount((target) => answerOf(target));
    await open(A);
    await until(() => byTestId("body-name") !== null, "A's content");
    server = (target) => (target === A ? "cut" : answerOf(target));
    await act(async () => {
      await router.revalidate();
    });
    await until(() => banner() !== null, "the banner");
    const first = banner();

    await whileTimedPassRuns(router, async () => {
      await act(async () => {
        retry().focus();
        retry().click();
      });
      await until(() => banner() !== null && banner() !== first, "the Banner drawn anew");
    });
    expect(banner()?.textContent).toContain(READ_FAILED);
    expect(document.activeElement).toBe(retry());
  });
});

describe("network failures and refusals on actions for a visible target", () => {
  const sendFailed = () => byTestId("panel-send-failed");
  const refused = () => byTestId("panel-action-error");

  async function openWithDraft(): Promise<HTMLInputElement> {
    await mount(answerOf);
    await open(A);
    await until(() => byTestId("body-name") !== null, "A's content");
    await until(() => body().getAttribute("data-walk-warm") === "true", "the walk settling");
    const draft = must<HTMLInputElement>("body-draft");
    await setValue(draft, "Draft input");
    return draft;
  }

  it("reports send failure in the header outside the body while retaining draft and action", async () => {
    const draft = await openWithDraft();
    await click("body-hand");
    await until(() => sendFailed() !== null, "the send-failed Banner");

    expect(sendFailed()?.getAttribute("role")).toBe("alert");
    expect(sendFailed()?.textContent).toContain(SEND_FAILED);
    expect(noticeSeat()?.contains(sendFailed())).toBe(true);
    expect(body().contains(sendFailed())).toBe(false);
    expect(must("body-draft")).toBe(draft);
    expect(draft.value).toBe("Draft input");

    // A read again that fails as well: both stand in the seat, the hand's first.
    server = () => "cut";
    await act(async () => {
      await router.revalidate();
    });
    await until(() => banner() !== null, "the read-failed Banner");
    expect(noticeSeat()?.contains(banner())).toBe(true);
    expect(follows(must("panel-send-failed"), must("panel-read-failed"))).toBe(true);
    expect(must("body-draft")).toBe(draft);
    expect(draft.value).toBe("Draft input");
  });

  it("shows refusals without a specific field in the same slot and preserves the draft", async () => {
    const draft = await openWithDraft();
    handAnswer = { error: REFUSED };
    await click("body-hand");
    await until(() => refused() !== null, "the refusal");

    expect(refused()?.getAttribute("role")).toBe("alert");
    expect(refused()?.textContent).toContain(REFUSED);
    expect(noticeSeat()?.contains(refused())).toBe(true);
    expect(body().contains(refused())).toBe(false);
    expect(must("body-draft")).toBe(draft);
    expect(draft.value).toBe("Draft input");
  });

  for (const scene of [
    { name: "Could not send", answer: { transportFailed: true as const }, notice: sendFailed },
    { name: "Rejected", answer: { error: REFUSED }, notice: refused },
  ]) {
    it(`${scene.name} feedback clears on navigation and stays cleared on return until the next submission`, async () => {
      await openWithDraft();
      handAnswer = scene.answer;
      await click("body-hand");
      await until(() => scene.notice() !== null, "the notice");

      await click("panel-next");
      await until(() => byTestId("body-name")?.textContent === "Jiro Candidate", "B's content");
      expect(scene.notice()).toBeNull();
      expect(noticeSeat()).toBeNull();

      await click("panel-prev");
      await until(() => byTestId("body-name")?.textContent === "Taro Candidate", "A again");
      expect(scene.notice()).toBeNull();

      await click("body-hand");
      await until(() => scene.notice() !== null, "the next hand's notice");
      expect(noticeSeat()?.contains(scene.notice())).toBe(true);
    });
  }

  it("discards previous action notifications on reopening", async () => {
    await openWithDraft();
    await click("body-hand");
    await until(() => sendFailed() !== null, "the send-failed Banner");
    await click("slide-over-close");
    await until(() => byTestId("list-detail-panel") === null, "the panel closing");
    await open(A);
    await until(() => byTestId("body-name") !== null, "A's content");
    expect(sendFailed()).toBeNull();
  });

  for (const scene of [
    { name: "Could not send", answer: { transportFailed: true as const }, notice: sendFailed },
    { name: "Rejected", answer: { error: REFUSED }, notice: refused },
  ]) {
    it(`when an action completes after closing with ${scene.name} the notification appears on reopening and clears on navigation`, async () => {
      await openWithDraft();
      handAnswer = scene.answer;
      heldHands = [];
      await click("body-hand");
      await until(() => heldHands?.length === 1, "the hand in flight");
      await click("slide-over-close");
      await until(() => byTestId("list-detail-panel") === null, "the panel closing");
      const gate = heldHands ?? [];
      heldHands = null;
      await act(async () => {
        for (const go of gate) go();
      });
      await wait(100);

      await open(A);
      await until(() => scene.notice() !== null, "the notice on opening");
      expect(noticeSeat()?.contains(scene.notice())).toBe(true);

      await click("panel-next");
      await until(() => byTestId("body-name")?.textContent === "Jiro Candidate", "B's content");
      expect(scene.notice()).toBeNull();
    });
  }

  it("shows late action feedback above the current target after navigating before the response", async () => {
    await openWithDraft();
    heldHands = [];
    await click("body-hand");
    await until(() => heldHands?.length === 1, "the hand in flight");
    await click("panel-next");
    await until(() => byTestId("body-name")?.textContent === "Jiro Candidate", "B's content");
    expect(sendFailed()).toBeNull();

    const gate = heldHands ?? [];
    heldHands = null;
    await act(async () => {
      for (const go of gate) go();
    });
    await until(() => sendFailed() !== null, "the notice landing");
    expect(noticeSeat()?.contains(sendFailed())).toBe(true);
  });
});

describe("naming panels while loading, on failure and when the target is missing", () => {
  const REF = "11111111-1111-4111-8111-111111111111";
  // The kinds' words come from the label modules, as on the Decisions tabs.
  const staffKinds = employerDecisionKindLabels(jaTestInstance().t);
  const candidateKinds = decisionKindLabels(jaTestInstance().t);
  const staffFold = (title: string) => ({
    realm: "staff",
    isAddressee: true,
    view: {
      kind: "fold",
      fold: {
        kind: "fold",
        decisionKind: "advance",
        title,
        subtitle: null,
        state: { family: "thread", status: "resolved" },
        room: null,
      },
    },
  });
  const scenes: Array<{
    name: string;
    host: ListDetailPanelHost;
    accept: PanelKind;
    value: string;
    kind: string;
    missing: PanelAnswer;
    found: { answer: PanelAnswer; title: string } | null;
  }> = [
    {
      // The found name of a candidate is pinned beside the room's fixtures (`list-detail-panel.test.tsx`).
      name: "Employer candidate",
      host: STAFF_PANEL_HOST,
      accept: "candidate",
      value: A,
      kind: "プロフィール",
      missing: { metaTitle: "Candidate", view: null },
      found: null,
    },
    {
      name: "Employer advance decision",
      host: STAFF_PANEL_HOST,
      accept: "decision",
      value: `advance:${REF}`,
      kind: staffKinds.advance,
      missing: { realm: "staff", view: null },
      found: { answer: staffFold("Taro Candidate"), title: "Taro Candidate" },
    },
    {
      name: "Employer scheduling decision",
      host: STAFF_PANEL_HOST,
      accept: "decision",
      value: `schedule:${REF}`,
      kind: staffKinds.schedule,
      missing: { realm: "staff", view: null },
      found: { answer: staffFold("Jiro Candidate"), title: "Jiro Candidate" },
    },
    {
      name: "Candidate slot decision",
      host: CANDIDATE_DECISIONS_PANEL_HOST,
      accept: "decision",
      value: `slot:${REF}`,
      kind: candidateKinds.slot,
      missing: { realm: "candidate", view: null },
      found: {
        answer: {
          realm: "candidate",
          view: {
            kind: "fold",
            fold: {
              kind: "fold",
              decisionKind: "slot",
              title: "SRE Lead",
              subtitle: null,
              state: { family: "thread", status: "resolved" },
              room: null,
            },
          },
        },
        title: "SRE Lead",
      },
    },
    {
      name: "Candidate match decision",
      host: CANDIDATE_DECISIONS_PANEL_HOST,
      accept: "decision",
      value: `match:${REF}`,
      kind: candidateKinds.match,
      missing: { realm: "candidate", view: null },
      found: {
        answer: {
          realm: "candidate",
          view: {
            kind: "match-face",
            face: "closed",
            title: "SRE Lead",
            organizationName: "Example Co.",
          },
        },
        title: "SRE Lead",
      },
    },
  ];

  for (const scene of scenes) {
    it(`${scene.name}: uses the initial, failed and missing target label until the target name arrives`, async () => {
      const target = scene.value.includes(":")
        ? scene.value.slice(scene.value.indexOf(":") + 1)
        : scene.value;
      await mount(() => "cut", { host: scene.host, accept: scene.accept, rows: [scene.value] });
      held.set(target, []);
      await open(scene.value);
      // The first face, before any answer: the dialog already has its name.
      expect(byTestId("panel-read-failed")).toBeNull();
      expect(must("panel-title").textContent).toBe(scene.kind);
      expect(dialogName()).toBe(scene.kind);
      expect(byTestId("panel-sentence")).toBeNull();

      await release(target);
      await until(() => banner() !== null, "the banner");
      expect(must("panel-title").textContent).toBe(scene.kind);
      expect(dialogName()).toBe(scene.kind);

      server = () => scene.missing;
      await click("panel-read-failed-retry");
      await until(() => byTestId("panel-not-found") !== null, "the not-found sentence");
      expect(must("panel-title").textContent).toBe(scene.kind);
      expect(dialogName()).toBe(scene.kind);

      if (scene.found === null) return;
      const found = scene.found;
      server = () => found.answer;
      await act(async () => {
        await router.revalidate();
      });
      await until(() => must("panel-title").textContent === found.title, "the subject's name");
      expect(dialogName()).toBe(found.title);
    });
  }
});

describe("failed prefetches for adjacent targets", () => {
  it("silently treats failed prefetch as complete while stationary and retries once on navigation", async () => {
    await mount((target) => (target === B ? "cut" : answerOf(target)));
    await open(A);
    await until(() => byTestId("body-name") !== null, "A's content");
    await until(() => body().getAttribute("data-walk-warm") === "true", "the walk settling");

    expect(readsOf(B)).toBe(1);
    expect(banner()).toBeNull();
    expect(must("body-name").textContent).toBe("Taro Candidate");
    expect(byTestId("boundary")).toBeNull();
    await wait(PANEL_LATENCY_BUDGET_MS + 100);
    expect(readsOf(B)).toBe(1);
    expect(banner()).toBeNull();

    server = answerOf;
    await click("panel-next");
    await until(() => byTestId("body-name")?.textContent === "Jiro Candidate", "B's content");
    expect(banner()).toBeNull();
    expect(readsOf(B)).toBe(2);
  });

  it("shows a banner after just one additional failed read on navigation", async () => {
    await mount((target) => (target === B ? "cut" : answerOf(target)));
    await open(A);
    await until(() => body().getAttribute("data-walk-warm") === "true", "the walk settling");
    expect(readsOf(B)).toBe(1);

    await click("panel-next");
    await until(() => banner() !== null, "B's banner");
    expect(byTestId("body-name")).toBeNull();
    expect(must("panel-position").textContent).toBe("2/3");
    expect(readsOf(B)).toBe(2);
    await wait(PANEL_LATENCY_BUDGET_MS + 100);
    expect(readsOf(B)).toBe(2);
  });
});

describe("keeping failed read results out of renderers", () => {
  const REF_1 = "11111111-1111-4111-8111-111111111111";
  const REF_2 = "22222222-2222-4222-8222-222222222222";
  const fold = (decisionKind: string, title: string) => ({
    kind: "fold" as const,
    fold: {
      kind: "fold" as const,
      decisionKind,
      title,
      subtitle: null,
      state: { family: "thread" as const, status: "resolved" as const },
      room: null,
    },
  });

  const faces: Array<{
    name: string;
    host: ListDetailPanelHost;
    accept: PanelKind;
    rows: readonly string[];
    answer: (target: string) => PanelAnswer;
    shows: string;
  }> = [
    {
      name: "employer renderer with candidate data",
      host: STAFF_PANEL_HOST,
      accept: "candidate",
      rows: [A, B],
      answer: () => ({ metaTitle: "Candidate", view: null }),
      shows: "panel-not-found",
    },
    {
      name: "employer renderer with decision details",
      host: STAFF_PANEL_HOST,
      accept: "decision",
      rows: [`advance:${REF_1}`, `advance:${REF_2}`],
      answer: () => ({
        realm: "staff",
        isAddressee: true,
        view: fold("advance", "Taro Candidate"),
      }),
      shows: "decision-fold",
    },
    {
      name: "candidate renderer with decision details",
      host: CANDIDATE_DECISIONS_PANEL_HOST,
      accept: "decision",
      rows: [`slot:${REF_1}`, `slot:${REF_2}`],
      answer: () => ({ realm: "candidate", view: fold("slot", "SRE Lead") }),
      shows: "decision-fold",
    },
    {
      name: "candidate renderer with matched job data",
      host: CANDIDATE_DECISIONS_PANEL_HOST,
      accept: "decision",
      rows: [`match:${REF_1}`, `match:${REF_2}`],
      answer: () => ({
        realm: "candidate",
        view: {
          kind: "match-face",
          face: "closed",
          title: "SRE Lead",
          organizationName: "Example Co.",
        },
      }),
      shows: "panel-job-closed",
    },
  ];

  for (const face of faces) {
    it(`${face.name}: covers failed opening, successful retry, failed prefetch and later refresh failure`, async () => {
      const first = face.rows[0] ?? "";
      const firstRef = first.includes(":") ? first.slice(first.indexOf(":") + 1) : first;
      let down = true;
      await mount((target) => (down || target !== firstRef ? "cut" : face.answer(target)), {
        host: recording(face.host),
        accept: face.accept,
        rows: face.rows,
      });
      await open(first);
      await until(() => banner() !== null, "the banner");
      expect(byTestId(face.shows)).toBeNull();
      expect(byTestId("panel-not-found")).toBeNull();

      down = false;
      await click("panel-read-failed-retry");
      await until(() => banner() === null && byTestId(face.shows) !== null, "the content");
      // The neighbour's prefetch failed meanwhile, saying nothing.
      await until(() => reads.length >= 3, "the neighbour's prefetch");
      expect(banner()).toBeNull();

      down = true;
      await act(async () => {
        await router.revalidate();
      });
      await until(() => banner() !== null, "the banner over the content");
      expect(byTestId(face.shows)).not.toBeNull();

      expect(handed.length).toBeGreaterThan(4);
      expect(handed.filter((answer) => isReadFailed(answer))).toEqual([]);
      // What the renderers were handed is what the server answered, or nothing yet.
      expect(handed.some((answer) => answer !== undefined)).toBe(true);
      expect(byTestId("boundary")).toBeNull();
    });
  }
});
