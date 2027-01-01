// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import {
  createMemoryRouter,
  data,
  isRouteErrorResponse,
  RouterProvider,
  useActionData,
  useLoaderData,
  useRouteError,
} from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { RouteErrorContent } from "../components/shell/route-error";
import { thrownRouteError } from "../components/shell/route-error-test-fixture";
import { overlayIsClosing } from "../components/ui/overlay-closing";
import { Toaster } from "../components/ui/toast";
import { jaTestInstance } from "../i18n/test-instance";
import { CANDIDATE_HOME_HREF } from "../lib/candidate-home";
import type { Route } from "./+types/conversation";
import ConversationPage, { clientAction } from "./conversation";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

type LoaderData = Route.ComponentProps["loaderData"];

const THREAD_ID = "44444444-4444-4444-8444-444444444444";
const JOB_ID = "77777777-7777-4777-8777-777777777777";
const EMPLOYER_ID = "11111111-1111-4111-8111-111111111111";

/** What the next loader run adds on top of the base room — the reply draft and whether the company's words are unanswered. */
let roomExtras: {
  replyDraft: string | null;
  awaitsReply: boolean;
  agreedTerms?: unknown[];
  /** Whether the person's consent to reply assistance stands; a room that does not say consents. */
  replyAssist?: boolean;
};

function loaderData(threadId: string = THREAD_ID): LoaderData {
  return {
    replyAssist: true,
    ...roomExtras,
    metaTitle: "Chat — matchwire",
    detail: {
      threadId,
      jobId: JOB_ID,
      jobTitle: "Founding Engineer",
      jobPublished: true,
      counterpartName: "Acme Recruiter",
      companyName: "Acme Ltd.",
      messageCount: 1,
      latestMessageAt: "2026-07-10T00:00:00Z",
      snippet: null,
      receivedAt: "2026-07-09T00:00:00Z",
      triage: { mine: {}, employerInterested: false, mutual: false },
      triageState: "none",
      // The room is open — the sharing-end clock has not closed it.
      closedAt: null,
      messages: [
        {
          id: "55555555-5555-4555-8555-000000000001",
          senderPersonId: EMPLOYER_ID,
          origin: "human" as const,
          body: "I reviewed your background.",
          createdAt: "2026-07-10T00:00:00Z",
          senderName: "Acme Recruiter",
          senderRole: "employer" as const,
        },
      ],
    },
    events: [],
    job: null,
    engagement: null,
    shareEndsAt: null,
    slotDecisionRef: null,
    confirmDecisionRef: null,
  } as unknown as LoaderData;
}

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
let received: Array<Record<string, unknown>>;
let responses: unknown[];
/** How many times the route's loader ran — the revalidation counter. */
let loaderRuns: number;

/**
 * What the candidate shell's `ErrorBoundary` draws for this route's throws
 * (the route has none of its own): the shared error face with the way home.
 */
function Boundary() {
  const error = useRouteError();
  return <RouteErrorContent error={error} homeHref={CANDIDATE_HOME_HREF} />;
}

function Host() {
  const data_ = useLoaderData() as LoaderData;
  const actionData = useActionData();
  return (
    <ConversationPage {...({ loaderData: data_, actionData } as unknown as Route.ComponentProps)} />
  );
}

/** A response the test resolves later, holding the fetcher in flight. */
function deferred(): { promise: Promise<unknown>; resolve: (value: unknown) => void } {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function mount(
  extras: typeof roomExtras = {
    replyDraft: null,
    awaitsReply: true,
  },
): Promise<void> {
  roomExtras = extras;
  received = [];
  responses = [];
  loaderRuns = 0;
  router = createMemoryRouter(
    [
      {
        path: "/conversations/:threadId",
        loader: ({ params }): LoaderData => {
          loaderRuns += 1;
          return loaderData(params.threadId);
        },
        // The framework's seat for `clientAction`: the route's real one, over
        // a `serverAction` that answers the next queued response — or throws
        // it, as the single-fetch layer throws a cut-off POST's `TypeError`
        // and a server-thrown route response alike.
        action: ({ request, params, context }) =>
          clientAction({
            request,
            params,
            context,
            serverAction: async () => {
              received.push(Object.fromEntries((await request.formData()).entries()));
              const next = responses.shift() ?? { ok: true };
              if (next instanceof Error || isRouteErrorResponse(next)) throw next;
              return next;
            },
          } as unknown as Route.ClientActionArgs),
        HydrateFallback: () => null,
        Component: Host,
        ErrorBoundary: Boundary,
      },
    ],
    { initialEntries: [`/conversations/${THREAD_ID}`] },
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <RouterProvider router={router} />
        <Toaster />
      </I18nextProvider>,
    );
  });
  // The initial loader resolves asynchronously; settle before interacting.
  await flush();
}

afterEach(async () => {
  // Drain the module-level toast store (close every live toast) so entries
  // never leak into the next test's fresh Toaster.
  for (const close of Array.from(
    container.querySelectorAll<HTMLElement>("[data-testid='toast'] > button"),
  )) {
    await act(async () => close.click());
  }
  act(() => {
    root.unmount();
  });
  container.remove();
  // The consent notice that a test closed starts a closing interval; the next
  // test's error banner would stay quiet inside it.
  await act(() => vi.waitFor(() => expect(overlayIsClosing()).toBe(false)));
});

/** Let the router process a response/revalidation before asserting. */
async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function byTestId(testId: string): HTMLElement {
  const element = container.querySelector<HTMLElement>(`[data-testid='${testId}']`);
  if (element === null) throw new Error(`${testId} missing`);
  return element;
}

async function click(testId: string): Promise<void> {
  await act(async () => {
    byTestId(testId).click();
  });
}

/** React needs the NATIVE value setter for controlled textareas. */
async function setTextareaValue(testId: string, value: string): Promise<void> {
  const textarea = container.querySelector<HTMLTextAreaElement>(`[data-testid='${testId}']`);
  if (textarea === null) throw new Error(`${testId} textarea missing`);
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("submits replies without navigation or toast and clears the composer (AC1)", async () => {
  await mount();
  const locationKey = router.state.location.key;

  const composer = container.querySelector<HTMLTextAreaElement>("[data-testid='reply-body']");
  if (composer === null) throw new Error("reply-body missing");
  await setTextareaValue("reply-body", "Can I work remotely?");
  responses.push({ ok: true, intent: "reply" });
  await click("reply-submit");
  await flush();

  // The payload is byte-identical to the native post: hidden _action + body.
  expect(received[0]).toEqual({ _action: "reply", body: "Can I work remotely?" });
  expect(router.state.navigation.state).toBe("idle");
  expect(router.state.location.key).toBe(locationKey);
  // The sender's own bubble is the completion surface: no toast, clean composer.
  expect(container.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
  expect(composer.value).toBe("");
});

it("blocks further input while pending and clears only submitted text on success", async () => {
  await mount();
  const pending = deferred();
  responses.push(pending.promise);

  // The ear's copy of the face: the standing sr-only status
  // region is empty before the send, reads the start at acceptance and the
  // completion on the reply's own success.
  const status = byTestId("reply-status");
  expect(status.getAttribute("role")).toBe("status");
  expect(status.getAttribute("aria-live")).toBe("polite");
  expect(status.classList.contains("sr-only")).toBe(true);
  expect(status.textContent).toBe("");

  await setTextareaValue("reply-body", "First reply");
  await click("reply-submit");
  const composer = container.querySelector<HTMLTextAreaElement>("[data-testid='reply-body']");
  expect(composer?.disabled).toBe(true);
  expect(composer?.value).toBe("First reply");
  expect(status.textContent).toBe("返信を送っています。");
  // The pressed hand spins; the rail's other hand only refuses (README §8).
  const request = byTestId("request-proposal") as HTMLButtonElement;
  expect(byTestId("reply-submit").getAttribute("aria-busy")).toBe("true");
  expect(request.disabled).toBe(true);
  expect(request.getAttribute("aria-busy")).toBeNull();

  pending.resolve({ ok: true, intent: "reply" });
  await flush();
  expect(composer?.disabled).toBe(false);
  expect(composer?.value).toBe("");
  expect(received).toHaveLength(1);
  expect(status.textContent).toBe("返信を送りました。");

  // A refusal empties the region; the Banner's alert reads the failure.
  await setTextareaValue("reply-body", "Overlong body");
  responses.push(data({ error: "Keep the message within 4000 characters." }, { status: 400 }));
  await click("reply-submit");
  await flush();
  expect(byTestId("conversation-error").textContent).toBe(
    "Keep the message within 4000 characters.",
  );
  expect(status.textContent).toBe("");

  // The other hand pressed: it spins alone, the reply button only refuses.
  const requested = deferred();
  responses.push(requested.promise);
  await click("request-proposal");
  expect(Array.from(container.querySelectorAll("[aria-busy='true']"))).toEqual([
    byTestId("request-proposal"),
  ]);
  expect((byTestId("reply-submit") as HTMLButtonElement).disabled).toBe(true);
  requested.resolve({ ok: true, intent: "request-proposal" });
  await flush();
});

const replyBox = (): HTMLTextAreaElement => byTestId("reply-body") as HTMLTextAreaElement;

it("labels the prefilled composer, sends its exact draft once and stays empty through revalidation (AC9, AC10)", async () => {
  const draft = "Thank you for reaching out.\nNext week works for me.";
  await mount({ replyDraft: draft, awaitsReply: true });
  expect(replyBox().value).toBe(draft);
  const label = container.querySelector<HTMLLabelElement>(`label[for='${replyBox().id}']`);
  expect(label?.textContent).toBe("返信");

  responses.push({ ok: true, intent: "reply" });
  await click("reply-submit");
  await flush();
  expect(received).toEqual([{ _action: "reply", body: draft }]);
  expect(replyBox().value).toBe("");
  // A revalidation that still carried a draft must not refill the box.
  await act(async () => {
    await router.revalidate();
  });
  await flush();
  expect(replyBox().value).toBe("");
  expect(received.map((entry) => entry._action)).toEqual(["reply"]);
});

it("sends the edited draft body (AC10)", async () => {
  await mount({ replyDraft: "Draft text", awaitsReply: true });
  await setTextareaValue("reply-body", "Manually revised text");
  responses.push({ ok: true, intent: "reply" });
  await click("reply-submit");
  await flush();
  expect(received).toEqual([{ _action: "reply", body: "Manually revised text" }]);
});

it("retains the placeholder without a draft and preserves typed text when a draft arrives (AC9)", async () => {
  await mount({ replyDraft: null, awaitsReply: true });
  expect(replyBox().value).toBe("");
  expect(replyBox().placeholder).toBe("先方への返信を入力");
  await setTextareaValue("reply-body", "Draft reply");
  roomExtras = { replyDraft: "Late draft", awaitsReply: true };
  await act(async () => {
    await router.revalidate();
  });
  await flush();
  expect(replyBox().value).toBe("Draft reply");
  expect(received).toEqual([]);
});

/** The one pill under the reply box (D-121): its mode and accessible name follow the box. */
const pill = (): HTMLButtonElement => byTestId("reply-polish") as HTMLButtonElement;

it("requests an undoable draft after a company message, reports empty results and toasts on 429 (D-121)", async () => {
  await mount({ replyDraft: "First draft", awaitsReply: true });
  // The same button switches from “Polish” to “Make a draft” when the field is cleared.
  expect(pill().dataset.mode).toBe("polish");
  expect(container.querySelectorAll("[data-testid='reply-polish']")).toHaveLength(1);
  await setTextareaValue("reply-body", "");
  expect(pill().dataset.mode).toBe("draft");
  expect(pill().textContent).toContain("下書きを作る");
  expect(pill().getAttribute("aria-label")).toBe("matchwireに返信の下書きを作ってもらう");
  expect(pill().disabled).toBe(false);
  expect(container.textContent).not.toContain("書き直");

  responses.push({ ok: true, draft: "Generated draft" });
  await click("reply-polish");
  await flush();
  expect(received[0]).toEqual({ _action: "redraft" });
  expect(replyBox().value).toBe("Generated draft");
  expect(pill().dataset.mode).toBe("polish");
  expect(pill().textContent).toContain("整える");
  expect(byTestId("toast").textContent).toContain("下書きを作りました。");
  await click("toast-action");
  expect(replyBox().value).toBe("");
  expect(pill().dataset.mode).toBe("draft");

  responses.push({ ok: true, draft: null });
  await click("reply-polish");
  await flush();
  expect(replyBox().value).toBe("");
  expect(pill().dataset.mode).toBe("draft");
  expect(container.textContent).toContain("下書きを作れませんでした。");

  responses.push(data({ error: "Try again later." }, { status: 429 }));
  await click("reply-polish");
  await flush();
  expect(replyBox().value).toBe("");
  expect(container.textContent).toContain("Try again later.");
  // None of it sent a reply, and none of it asked for a polish.
  expect(received.map((entry) => entry._action)).toEqual(["redraft", "redraft", "redraft"]);
});

/** The consent face is a portal on the body, outside the test's container. */
const notice = (): HTMLElement | null =>
  document.body.querySelector<HTMLElement>("[data-testid='reply-assist-consent']");

it("shows the notice instead of sending when the person has not consented, and agreeing sends the draft request with the notice version (ADR-0281)", async () => {
  await mount({ replyDraft: null, awaitsReply: true, replyAssist: false });
  expect(pill().dataset.mode).toBe("draft");
  expect(pill().textContent).toContain("下書きを作る");
  expect(notice()).toBeNull();

  await click("reply-polish");
  await flush();
  // Nothing left the page: the press opened the notice.
  expect(received).toEqual([]);
  const face = notice();
  expect(face?.getAttribute("role")).toBe("dialog");
  expect(face?.textContent).toContain("返信の下書きを用意する前に");
  expect(face?.textContent).toContain("AIモデルを提供するAnthropicへ送ります");
  expect(face?.textContent).toContain("氏名、連絡先、希望条件は含めません");
  expect(face?.textContent).toContain("企業から尋ねられたプロフィールの項目を見つけること");
  expect(face?.textContent).toContain("自分にだけ表示されます");
  expect(face?.textContent).toContain("設定の「AIコーディネーター」でいつでも止められます");

  // The route records the consent with this request; the revalidated room then says it stands.
  roomExtras = { ...roomExtras, replyAssist: true };
  responses.push({ ok: true, draft: "Generated draft" });
  await act(async () => {
    document.body.querySelector<HTMLElement>("[data-testid='reply-assist-agree']")?.click();
  });
  await flush();
  expect(received).toEqual([{ _action: "redraft", consent: "1" }]);
  expect(notice()).toBeNull();
  expect(replyBox().value).toBe("Generated draft");
  expect(byTestId("toast").textContent).toContain("下書きを作りました。");

  // Consent stands now: the next press on an empty box sends at once, with no notice and no version.
  await setTextareaValue("reply-body", "");
  responses.push({ ok: true, draft: "Second draft" });
  await click("reply-polish");
  await flush();
  expect(notice()).toBeNull();
  expect(received[1]).toEqual({ _action: "redraft" });
});

it.each([
  { reason: "the person stopped drafts in another tab", replyAssist: true },
  { reason: "the person agreed to an outdated notice", replyAssist: false },
])("asks the person to reload and read the notice when $reason", async ({ replyAssist }) => {
  await mount({ replyDraft: null, awaitsReply: true, replyAssist });
  const error = jaTestInstance().t("interestRoom:thread.draftNeedsConsent");
  responses.push(data({ error }, { status: 403 }));
  await click("reply-polish");
  if (!replyAssist) {
    await act(async () => {
      document.body.querySelector<HTMLElement>("[data-testid='reply-assist-agree']")?.click();
    });
  }
  await flush();

  expect(received).toEqual([
    replyAssist ? { _action: "redraft" } : { _action: "redraft", consent: "1" },
  ]);
  expect(loaderRuns).toBe(1);
  expect(notice()).toBeNull();
  expect(byTestId("toast").textContent).toContain("ページを読み込み直し、説明をご確認ください");
  expect(replyBox().value).toBe("");
  expect(replyBox().disabled).toBe(false);
  expect(replyBox().readOnly).toBe(false);
  await setTextareaValue("reply-body", "I can reply by hand.");
  expect(replyBox().value).toBe("I can reply by hand.");
});

it("closing the notice records nothing, sends nothing and leaves the reply box usable (ADR-0281)", async () => {
  await mount({ replyDraft: null, awaitsReply: true, replyAssist: false });
  await click("reply-polish");
  await flush();
  expect(notice()).not.toBeNull();
  await act(async () => {
    document.body.querySelector<HTMLElement>("[data-testid='dialog-close']")?.click();
  });
  await flush();
  expect(notice()).toBeNull();
  expect(received).toEqual([]);
  expect(pill().disabled).toBe(false);

  // Polishing the person's own text and sending a reply need no consent.
  await setTextareaValue("reply-body", "Best wishes");
  responses.push({ ok: true, text: "Best regards." });
  await click("reply-polish");
  await flush();
  expect(received).toEqual([
    {
      _action: "rewrite-field",
      kind: "beautify",
      field: "conversation.reply",
      text: "Best wishes",
    },
  ]);
  expect(notice()).toBeNull();
});

it("switches to rewrite-field with any input after a company message (D-121)", async () => {
  await mount({ replyDraft: null, awaitsReply: true });
  expect(pill().dataset.mode).toBe("draft");
  await setTextareaValue("reply-body", "A");
  expect(pill().dataset.mode).toBe("polish");
  expect(pill().getAttribute("aria-label")).toBe("matchwireに文章を整えてもらう");
  expect(pill().textContent).not.toContain("下書きを作る");
  responses.push({ ok: true, text: "A." });
  await click("reply-polish");
  await flush();
  expect(received).toEqual([
    { _action: "rewrite-field", kind: "beautify", field: "conversation.reply", text: "A" },
  ]);
  expect(replyBox().value).toBe("A.");
});

it("offers only rewrite after a personal message and disables it on empty input (D-121, AC11)", async () => {
  await mount({ replyDraft: null, awaitsReply: false });
  expect(container.querySelectorAll("[data-testid='reply-polish']")).toHaveLength(1);
  expect(pill().dataset.mode).toBeUndefined();
  expect(pill().disabled).toBe(true);
  expect(container.textContent).not.toContain("下書きを作る");
  expect(container.textContent).not.toContain("書き直");
  await setTextareaValue("reply-body", "Best wishes");
  expect(pill().disabled).toBe(false);
  expect(pill().dataset.mode).toBeUndefined();
  // Nothing was asked of the server on the way.
  expect(received).toEqual([]);
});

it("rewrites conversation.reply with undo (AC11)", async () => {
  await mount({ replyDraft: null, awaitsReply: true });
  await setTextareaValue("reply-body", "Best wishes");
  responses.push({ ok: true, text: "Best regards." });
  await click("reply-polish");
  await flush();
  expect(received[0]).toEqual({
    _action: "rewrite-field",
    kind: "beautify",
    field: "conversation.reply",
    text: "Best wishes",
  });
  expect(replyBox().value).toBe("Best regards.");
  await click("toast-action");
  expect(replyBox().value).toBe("Best wishes");
});

it("opens another chat with its own draft despite prior reply success (AC9)", async () => {
  await mount({ replyDraft: "Draft A", awaitsReply: true });
  responses.push({ ok: true, intent: "reply" });
  await click("reply-submit");
  await flush();
  expect(replyBox().value).toBe("");

  roomExtras = { replyDraft: "Draft B", awaitsReply: true };
  await act(async () => {
    await router.navigate("/conversations/99999999-9999-4999-8999-999999999999");
  });
  await flush();
  expect(replyBox().value).toBe("Draft B");
  // …and the new box still empties on ITS own send.
  responses.push({ ok: true, intent: "reply" });
  await click("reply-submit");
  await flush();
  expect(received.map((entry) => entry.body)).toEqual(["Draft A", "Draft B"]);
  expect(replyBox().value).toBe("");
});

const SEND_FAILED = "送れませんでした。通信を確認して、もう一度お試しください。";

it("retains bubbles and input after network failure, retries without a toast and clears the banner and composer on success", async () => {
  await mount();
  await setTextareaValue("reply-body", "Reply in progress.");

  // The POST never reaches the server's verdict: the fetch rejects.
  responses.push(new TypeError("Failed to fetch"));
  await click("reply-submit");
  await flush();
  expect(received).toEqual([{ _action: "reply", body: "Reply in progress." }]);
  // The face stayed: no boundary, the chat and the box intact, its text kept.
  expect(container.textContent).not.toContain("ホームへ戻る");
  expect(byTestId("conversation-messages")).toBeTruthy();
  expect(replyBox().value).toBe("Reply in progress.");
  const banner = byTestId("conversation-error");
  expect(banner.getAttribute("role")).toBe("alert");
  expect(banner.textContent).toContain(SEND_FAILED);
  expect(byTestId("conversation-error-retry").textContent).toBe("もう一度試す");
  expect(container.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
  // No verdict, no re-read: the loader did not run behind the failure (in an
  // outage that read would fail too and take the shell's boundary).
  expect(loaderRuns).toBe(1);

  // The retry resends the box as it stands on the same rail. While it is out
  // the Banner's hand is the one spinning (D-360), neither of the room's two.
  const pending = deferred();
  responses.push(pending.promise);
  await click("conversation-error-retry");
  expect(Array.from(container.querySelectorAll("[aria-busy='true']"))).toEqual([
    byTestId("conversation-error-retry"),
  ]);

  // The verdict clears the Banner and empties the box, still with no toast.
  pending.resolve({ ok: true, intent: "reply" });
  await flush();
  expect(received).toEqual([
    { _action: "reply", body: "Reply in progress." },
    { _action: "reply", body: "Reply in progress." },
  ]);
  expect(container.querySelector("[data-testid='conversation-error']")).toBeNull();
  expect(container.querySelector("[data-testid='conversation-error-retry']")).toBeNull();
  expect(replyBox().value).toBe("");
  expect(container.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
  expect(loaderRuns).toBe(2);
});

it("preserves oversized replies after 413 with no retry or boundary and clears the banner after successful editing", async () => {
  await mount();
  await setTextareaValue("reply-body", "A very long reply.");
  responses.push(await thrownRouteError(null, { status: 413 }));
  await click("reply-submit");
  await flush();
  expect(container.textContent).not.toContain("ホームへ戻る");
  expect(byTestId("conversation-messages")).toBeTruthy();
  expect(replyBox().value).toBe("A very long reply.");
  const banner = byTestId("conversation-error");
  expect(banner.getAttribute("role")).toBe("alert");
  expect(banner.textContent).toBe(
    "送った内容が大きすぎて受け付けられませんでした。内容を減らして、もう一度お試しください。",
  );
  expect(banner.textContent).not.toContain(SEND_FAILED);
  expect(container.querySelector("[data-testid='conversation-error-retry']")).toBeNull();
  expect(container.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
  // No verdict was reached: nothing re-reads behind the refusal.
  expect(loaderRuns).toBe(1);

  // The person shortens it and presses the face's own send button.
  await setTextareaValue("reply-body", "A short reply.");
  responses.push({ ok: true, intent: "reply" });
  await click("reply-submit");
  await flush();
  expect(received.map((entry) => entry.body)).toEqual(["A very long reply.", "A short reply."]);
  expect(container.querySelector("[data-testid='conversation-error']")).toBeNull();
  expect(replyBox().value).toBe("");
});

it("routes thrown 4xx to the boundary and shows returned errors inline with retained text and no retry or toast (AC1)", async () => {
  await mount();
  await setTextareaValue("reply-body", "Overlong body");
  responses.push(data({ error: "Keep the message within 4000 characters." }, { status: 400 }));
  await click("reply-submit");
  await flush();
  expect(byTestId("conversation-error").textContent).toBe(
    "Keep the message within 4000 characters.",
  );
  expect(container.querySelector("[data-testid='conversation-error-retry']")).toBeNull();
  expect(container.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
  expect(replyBox().value).toBe("Overlong body");

  // The thrown verdict passes through the guard to the boundary — the proof
  // that the "does not fall" above is not a guard swallowing everything.
  responses.push(await thrownRouteError("Access denied.", { status: 403 }));
  await click("reply-submit");
  await flush();
  expect(received).toHaveLength(2);
  expect(container.textContent).toContain("Access denied.");
  expect(container.textContent).toContain("ホームへ戻る");
  expect(container.querySelector("[data-testid='conversation-messages']")).toBeNull();
});

it("retries request-proposal from the network banner and toasts only on success", async () => {
  await mount();
  await setTextareaValue("reply-body", "Draft reply");
  responses.push(new TypeError("Failed to fetch"));
  await click("request-proposal");
  await flush();
  expect(received).toEqual([{ _action: "request-proposal" }]);
  expect(container.textContent).not.toContain("ホームへ戻る");
  expect(byTestId("conversation-error").textContent).toContain(SEND_FAILED);
  expect(byTestId("conversation-error-retry")).toBeTruthy();
  expect(container.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
  // The failure of the rail's other verb leaves the reply box alone.
  expect(replyBox().value).toBe("Draft reply");

  responses.push({ ok: true, intent: "request-proposal" });
  await click("conversation-error-retry");
  await flush();
  expect(received).toEqual([{ _action: "request-proposal" }, { _action: "request-proposal" }]);
  expect(container.querySelector("[data-testid='conversation-error']")).toBeNull();
  expect(byTestId("toast").textContent).toContain("別の求人の提案を");
  expect(replyBox().value).toBe("Draft reply");
});

it("toasts on network failures in either reply tool without changing text or showing a banner", async () => {
  await mount({ replyDraft: null, awaitsReply: true });
  // “Make a draft” on the empty box.
  responses.push(new TypeError("Failed to fetch"));
  await click("reply-polish");
  await flush();
  expect(received).toEqual([{ _action: "redraft" }]);
  expect(replyBox().value).toBe("");
  expect(byTestId("toast").textContent).toContain(SEND_FAILED);
  expect(container.querySelector("[data-testid='conversation-error']")).toBeNull();
  expect(container.textContent).not.toContain("ホームへ戻る");

  // “Polish” once the box holds text.
  await setTextareaValue("reply-body", "Best wishes");
  responses.push(new TypeError("Failed to fetch"));
  await click("reply-polish");
  await flush();
  expect(received[1]).toMatchObject({ _action: "rewrite-field", kind: "beautify" });
  expect(replyBox().value).toBe("Best wishes");
  expect(
    Array.from(container.querySelectorAll("[data-testid='toast']")).filter(
      (node) => node.textContent?.includes(SEND_FAILED) === true,
    ),
  ).toHaveLength(2);
  expect(container.querySelector("[data-testid='conversation-error']")).toBeNull();
});

const TERMS_ID = "99999999-9999-4999-8999-999999999999";
const runningTerms = {
  agreementId: TERMS_ID,
  agreedAt: "2026-07-20T03:00:00Z",
  state: null,
  running: true,
};

it("ends agreed terms only after the second step, posts the terms' id on the rail and toasts that the record stays", async () => {
  await mount({ replyDraft: null, awaitsReply: false, agreedTerms: [runningTerms] });
  const locationKey = router.state.location.key;
  // Idle: the danger hand alone — no question, no confirm, nothing posted.
  expect(
    container.querySelector(`[data-testid='agreed-terms-withdraw-confirm-${TERMS_ID}']`),
  ).toBeNull();
  await click(`agreed-terms-withdraw-open-${TERMS_ID}`);
  expect(received).toHaveLength(0);
  expect(byTestId(`agreed-terms-withdraw-question-${TERMS_ID}`).textContent).toBe(
    "2026/07/20に合意した条件でのAcme Ltd.との進行を終了します。この操作は取り消せません。",
  );

  const pending = deferred();
  responses.push(pending.promise);
  await click(`agreed-terms-withdraw-confirm-${TERMS_ID}`);
  // The other hands of the rail only refuse while the end is in flight.
  expect((byTestId("request-proposal") as HTMLButtonElement).disabled).toBe(true);
  pending.resolve({ ok: true, intent: "end-agreed-terms" });
  await flush();

  expect(received).toEqual([{ _action: "end-agreed-terms", agreementId: TERMS_ID }]);
  expect(router.state.location.key).toBe(locationKey);
  expect(
    Array.from(container.querySelectorAll("[data-testid='toast']")).map((el) => el.textContent),
  ).toEqual([expect.stringContaining("履歴")]);
});

it("shows a refused end in the chat's banner and keeps the hand", async () => {
  await mount({ replyDraft: null, awaitsReply: false, agreedTerms: [runningTerms] });
  await click(`agreed-terms-withdraw-open-${TERMS_ID}`);
  responses.push(data({ error: "この操作は実行できません。" }, { status: 400 }));
  await click(`agreed-terms-withdraw-confirm-${TERMS_ID}`);
  await flush();
  expect(byTestId("conversation-error").textContent).toBe("この操作は実行できません。");
  expect(container.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
  expect(byTestId(`agreed-terms-withdraw-open-${TERMS_ID}`)).toBeTruthy();
});
