import {
  type CandidacyState,
  MESSAGE_BODY_MAX_LENGTH,
  REPLY_ASSIST_NOTICE_VERSION,
} from "@matchwire/schema";
import { type CSSProperties, type FormEvent, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { data, Form, Link, useLocation } from "react-router";
import { engagementEntryNote, engagementEntryText } from "../components/engagement-timeline-labels";
import { applicationRefusalLabel } from "../components/candidacy-labels";
import { interestVerbLabel } from "../components/intent-labels";
import { JobFactsCard } from "../components/job-facts-card";
import { DraftOrPolishButton, useRedraft } from "../components/match-note-box";
import { MaterialRoomSection } from "../components/material-room-section";
import { ReplyAssistConsentDialog } from "../components/reply-assist-consent-dialog";
import { candidateMessageActorLabel, jobGoneLabel } from "../components/message-labels";
import { RewriteButton, useRewriteField } from "../components/rewrite-parts";
import { TopicRow } from "../components/thread-topic-row";
import { AgentRunFold, MessageBubble, SystemRow } from "../components/message-bubbles";
import {
  counterpartErasedLabel,
  conversationRefusalLabel,
  triageLabel,
} from "../components/conversation-labels";
import { Banner } from "../components/ui/banner";
import { Button } from "../components/ui/button";
import { Chip } from "../components/ui/chip";
import { Confirm } from "../components/ui/confirm";
import { StateChip } from "../components/ui/state-chip";
import { cn, FOCUS_RING, STANDALONE_LINK_CLASSES } from "../components/ui/cn";
import { PageHeader } from "../components/ui/page-header";
import { SendFailedBanner } from "../components/ui/send-failed-banner";
import { useSendAnnouncer } from "../components/ui/send-status";
import { Textarea } from "../components/ui/input";
import { listOwnDecisionsPage, loadDecisionJobFacts } from "../decisions.server";
import { loadEngagementTimeline, loadPairShareEndsAt } from "../engagements.server";
import { getInstance } from "../i18n/i18next.server";
import {
  CANDIDATE_HOME_HREF,
  candidateDecisionDetailHref,
  candidateDecisionsHref,
} from "../lib/candidate-home";
import { formatDate } from "../lib/intl-format";
import { pageRailHeight } from "../lib/page-rail-height";
import { guardTransport, isTransportFailed, type TransportFailed } from "../lib/transport-failure";
import {
  deriveConversationRoomEvents,
  interleaveConversationRoom,
  type ConversationRoomSysEvent,
} from "../lib/conversation-room-events";
import { useDeviceTimeZone } from "../lib/use-device-time-zone";
import { useInPageSave, usePressedHand } from "../lib/use-in-page-save";
import { formatZonedDateTime, formatZonedShortDate } from "../lib/zoned-time";
import {
  endAgreedTermsFromConversation,
  loadAgreedTermsSelections,
  loadConversationAgentActivity,
  loadConversation,
  loadConversationReplyDraft,
  loadOpenAgreement,
  redraftConversationReply,
  replyToConversation,
  requestProposalFromConversation,
} from "../conversations.server";
import { loadMaterialRoomView } from "../material-room.server";
import { handleRewriteField } from "../rewrite-action.server";
import { loadReplyAssistConsent } from "../reply-assist.server";
import { requireCandidateSession } from "../session.server";
import type { Route } from "./+types/conversation";

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

/**
 * Conversation room using shared actor bubbles, folded agent runs, factual system events,
 * and a job-context rail. Decisions happen elsewhere: pending rooms link to the
 * decision detail, and decided rooms link to the record. Replies pass unchanged
 * through `replyToConversation`; passed rooms remain readable without a composer. The
 * reply box opens holding matchwire's standing draft of the reply (D-096) — the person
 * edits it, replaces it or sends it as it is; reading the room generates nothing. The URL
 * shares the same thread coordinate as the MCP `get_conversation` tool.
 */
export async function loader({ request, params, context }: Route.LoaderArgs) {
  const session = await requireCandidateSession(request);
  const { t } = getInstance(context);

  const detail = await loadConversation({
    personId: session.personId,
    threadId: params.conversationId,
  });
  if (detail === null) {
    throw data(t("interestRoom:thread.notFound"), { status: 404 });
  }
  // Everything below anchors on the THREAD's own employer: the
  // room may belong to any company in conversation with this person.
  const threadContext = { organizationId: detail.organizationId };
  // A topicless chat has no job axis: the job-keyed reads are skipped whole
  // and the rail says there is no posting record (one chat per company —
  // the chat is the pair's, whatever it is about).
  const jobId = detail.jobId;
  const hasNoJobAxis = jobId === null;
  const [
    timeline,
    pairShareEndsAt,
    agentEvents,
    job,
    decisions,
    materialRoom,
    openAgreement,
    replyDraft,
    agreedTerms,
    replyAssist,
  ] = await Promise.all([
    hasNoJobAxis ? null : loadEngagementTimeline({ personId: session.personId, jobId }),
    // A chat without a job (agreed terms, or no topic) has no timeline to
    // carry the pair's clock, so it reads the clock itself.
    hasNoJobAxis
      ? loadPairShareEndsAt({
          personId: session.personId,
          organizationId: detail.organizationId,
        })
      : null,
    hasNoJobAxis
      ? []
      : loadConversationAgentActivity(threadContext, { personId: session.personId, jobId }),
    hasNoJobAxis ? null : loadDecisionJobFacts(request, jobId),
    // Reuse the candidate decision read instead of adding a thread-specific query.
    listOwnDecisionsPage(request, { limit: 100 }),
    // The pair's material view — null hides the section whole.
    hasNoJobAxis ? null : loadMaterialRoomView(request, { jobId }),
    // The company's agreement record awaiting this person's answer: the room rings Decisions,
    // never duplicates the decision (D-057).
    loadOpenAgreement({ personId: session.personId, threadId: detail.threadId }),
    // matchwire's standing draft of the reply — null unless the company's
    // newest message is still unanswered (the read decides; nothing is generated).
    loadConversationReplyDraft({ personId: session.personId, threadId: detail.threadId }),
    // The chat's agreed terms, the current topic and earlier ones alike, each
    // with whether its selection still runs: the rail's withdrawal and its end.
    loadAgreedTermsSelections({ personId: session.personId, threadId: detail.threadId }),
    loadReplyAssistConsent(session.personId),
  ]);
  // Offer to draft a reply only when the chat's
  // newest message is the company's (the composer itself hides on a closed
  // or passed room).
  const newest = detail.messages[detail.messages.length - 1];
  const awaitsReply = newest !== undefined && newest.senderPersonId !== session.personId;
  const events = deriveConversationRoomEvents({
    receivedAt: detail.receivedAt,
    mine: detail.triage.mine,
    openedByMutualAt: detail.openedByMutualAt,
    timeline,
    agentEvents,
    topics: [...(detail.topic === null ? [] : [detail.topic]), ...detail.earlierTopics],
    birthTopic: detail.birthTopic,
    // The company's proposals after the chat opened: one row each,
    // ringing Decisions while a row waits — the answer never renders here (D-057).
    proposals: detail.proposals,
    // The person's own requests for another job: one row each,
    // closed ones included — the proposal that closed one is its own row.
    proposalRequests: detail.proposalRequests,
  });
  // The chat's slot decision: the job engagement's record on a job topic; on
  // the agreed terms, the decision whose slots refer to that agreement (ADR-0229).
  const agreementTopicId = detail.topic?.kind === "agreement" ? detail.topic.agreementId : null;
  const slotDecisionRef =
    agreementTopicId !== null
      ? (decisions.entries.find(
          (entry) => entry.kind === "slot" && entry.agreementId === agreementTopicId,
        )?.ref ?? null)
      : timeline?.candidacyId == null
        ? null
        : (decisions.entries.find(
            (entry) => entry.kind === "slot" && entry.ref === timeline.candidacyId,
          )?.ref ?? null);
  // The chat's continue/withdraw decision after the interview, found the
  // same two-armed way: the room rings Decisions and never places the hand
  // itself (D-057, D-060). Answering removes the entry, so the ring follows.
  const continueDecisionRef =
    agreementTopicId !== null
      ? (decisions.entries.find(
          (entry) => entry.kind === "continue" && entry.agreementId === agreementTopicId,
        )?.ref ?? null)
      : timeline?.candidacyId == null
        ? null
        : (decisions.entries.find(
            (entry) => entry.kind === "continue" && entry.ref === timeline.candidacyId,
          )?.ref ?? null);
  // The sharing clock's date line — present only when the WHOLE pair
  // ended; the room says it in the same words as the ended engagement
  // screen, on a job and on agreed terms alike. Serve-time, and the SAME
  // judgement the ended screen and the ② row make: the grace is running only
  // while its end is ahead. The instant survives the closure, so a bare
  // non-null would promise a date that already passed.
  const shareEndsAt = timeline === null ? pairShareEndsAt : timeline.shareEndsAt;
  return {
    metaTitle: t("interestRoom:thread.metaTitle"),
    detail,
    events,
    job,
    // The job's record; null on a chat without a job, which has no such page.
    engagement: timeline === null ? null : { ended: timeline.ended },
    shareEndsAt:
      shareEndsAt !== null && shareEndsAt.getTime() > Date.now() ? shareEndsAt.toISOString() : null,
    slotDecisionRef,
    continueDecisionRef,
    materialRoom,
    replyDraft,
    awaitsReply,
    // Whether the person's consent to reply assistance stands: without it
    // Create draft shows the notice first (ADR-0281).
    replyAssist,
    openAgreement:
      openAgreement === null
        ? null
        : { id: openAgreement.id, recordedAt: openAgreement.recordedAt.toISOString() },
    agreedTerms: agreedTerms.map((terms) => ({
      agreementId: terms.agreementId,
      agreedAt: terms.agreedAt.toISOString(),
      state: terms.state,
      running: terms.running,
    })),
  };
}

export async function action({ request, params, context: routerContext }: Route.ActionArgs) {
  const session = await requireCandidateSession(request);
  const { t } = getInstance(routerContext);

  const form = await request.formData();

  // Candidates can polish replies with the same action used on profiles.
  if (form.get("_action") === "rewrite-field") {
    return handleRewriteField(form, { rateLimitKey: `candidate:${session.personId}`, t });
  }

  // The reply box's Create draft: matchwire's draft of the reply from the
  // chat as it stands now. It sends nothing — the answer is the box's text.
  if (form.get("_action") === "redraft") {
    // `consent` is the notice version the person agreed to in this press;
    // without a standing consent nothing is sent to the model (ADR-0281).
    const consent = form.get("consent");
    const result = await redraftConversationReply(session, {
      threadId: params.conversationId,
      ...(typeof consent === "string" && { consent }),
    });
    if ("refused" in result) {
      if (result.refused === "rate_limited") {
        return data({ error: t("rewrite:rateLimited") }, { status: 429 });
      }
      if (result.refused === "consent_required") {
        return data(
          { error: t("interestRoom:thread.draftNeedsConsent"), consentRequired: true as const },
          { status: 403 },
        );
      }
      return data({ error: t("interestRoom:thread.draftRefused") }, { status: 400 });
    }
    return { ok: true as const, draft: result.draft };
  }

  if (form.get("_action") === "reply") {
    const body = form.get("body");
    // A form submission carries a textarea's line breaks as CRLF. The message
    // keeps the text's own LF, so a draft sent as it is arrives character for
    // character as it was drafted — and as the same reply sent over MCP would.
    const trimmed = typeof body === "string" ? body.replace(/\r\n?/g, "\n").trim() : "";
    if (trimmed === "") {
      return data({ error: t("interestRoom:thread.replyRequired") }, { status: 400 });
    }
    if (trimmed.length > MESSAGE_BODY_MAX_LENGTH) {
      // Same ceiling as the MCP reply tool (ADR-0153) — reject, never truncate.
      return data(
        { error: t("interestRoom:thread.replyTooLong", { max: MESSAGE_BODY_MAX_LENGTH }) },
        { status: 400 },
      );
    }
    let result: Awaited<ReturnType<typeof replyToConversation>>;
    try {
      result = await replyToConversation({
        personId: session.personId,
        threadId: params.conversationId,
        body: trimmed,
      });
    } catch {
      // Transport/storage failures are recoverable on this face. Returning a
      // typed response keeps the controlled draft mounted for retry instead
      // of escalating to the route error boundary.
      return data({ error: t("interestRoom:thread.replyUnavailable") }, { status: 503 });
    }
    if ("refused" in result) {
      return data({ error: conversationRefusalLabel(t, result.refused) }, { status: 400 });
    }
    // The ok leg echoes its verb (additive — the page rail picks the
    // verb-specific completion behavior; errors and status stay unchanged).
    return { ok: true as const, intent: "reply" as const };
  }

  // The room's other verb: the person asks the company for another job
  // (product canon §3 6.) — a move on the pair, not a message; the
  // seam gates it (own open chat, one open request) and writes nothing on a
  // refusal, which lands as a form-level 400 in the room's own words.
  if (form.get("_action") === "request-proposal") {
    const result = await requestProposalFromConversation({
      personId: session.personId,
      threadId: params.conversationId,
    });
    if ("refused" in result) {
      // Literal keys: the extraction tool cannot discover a templated key.
      return data(
        {
          error:
            result.refused === "already_requested"
              ? t("interestRoom:thread.requestRefused.already_requested")
              : t("interestRoom:thread.requestRefused.no_open_thread"),
        },
        { status: 400 },
      );
    }
    return { ok: true as const, intent: "request-proposal" as const };
  }

  // The person ends the selection on agreed terms of this chat, also before
  // any interview: terminal and never undone. The seam takes only the chat's
  // own terms; any other id is one refusal that writes nothing.
  if (form.get("_action") === "end-agreed-terms") {
    const agreementId = form.get("agreementId");
    const result = await endAgreedTermsFromConversation({
      personId: session.personId,
      threadId: params.conversationId,
      agreementId: typeof agreementId === "string" ? agreementId : "",
    });
    if ("refused" in result) {
      // The shared sentence for unavailable terms speaks to staff of "the
      // candidate", so the person reads the general one.
      const error =
        result.refused === "agreement_not_available"
          ? t("common:error.invalidSubmission")
          : applicationRefusalLabel(t, result.refused);
      return data({ error }, { status: 400 });
    }
    return { ok: true as const, intent: "end-agreed-terms" as const };
  }

  // Replies, the proposal request and the end of agreed terms are the room's
  // verbs: differences in terms are talked out in the chat itself (docs/product-canon.md §3-6).
  return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
}

/** The face of a link inside a sentence of the record — it wraps with its sentence. */
const LINK_CLASSES = cn("inline-link rounded-input", FOCUS_RING);

/** Full-width row styling for related-record links. */
const RING_LINK_CLASSES = cn(
  "inline-flex min-h-11 w-full items-center justify-start rounded-input border border-border bg-surface px-4 py-2 text-fg text-meta no-underline hover:bg-ink-tint",
  FOCUS_RING,
);

/**
 * The action's response shapes — the room's one fetcher rail is typed on
 * them, plus the `clientAction`'s answer when a send never reached a verdict.
 */
type SaveData =
  | { error: string }
  | { ok: true; intent: "reply" | "request-proposal" | "end-agreed-terms" }
  | TransportFailed;

/** One serialized room message (loader dates → ISO strings). */
interface RoomMessage {
  id: string;
  senderPersonId: string;
  origin: "human" | "agent";
  body: string;
  createdAt: string | Date;
  senderName: string | null;
  senderRole: "candidate" | "employer" | null;
}

/**
 * The reply composer — the D-087 note box's shape on the chat (D-096, D-121):
 * a labelled box that OPENS holding matchwire's draft of the reply and ONE
 * pill under it. While the company's words are unanswered it is the note
 * box's {@link DraftOrPolishButton} — Create draft on an empty box,
 * Polish once the box holds any text. With nothing to
 * reply to, show only Polish and disable it for an empty box. The
 * box never invites a draft the server would refuse. The draft seeds the box
 * ONCE, at mount: a revalidation never overwrites what the person typed, and
 * after a send the box stays empty.
 * Controlled so a 400 — and a send cut off before the server's verdict — keeps
 * the body, cleared only when its own reply succeeded (no toast: the sender's
 * own bubble appearing right below IS the completion surface, and a clean
 * composer is the sent signal — the message-thread reply stance). The rail's
 * response identity is the trigger;
 * the no-JS post reloads the page, so it needs no effect.
 */
function ReplyComposer({
  saveData,
  busy,
  sending,
  onSubmit,
  draft,
  awaitsReply,
  replyAssist,
}: {
  saveData: SaveData | undefined;
  /** The rail is busy with any send: the body closed to edits and the button refusing. */
  busy: boolean;
  /** The rail is busy with a reply THIS box's button sent: the spinner. */
  sending: boolean;
  onSubmit: (event: FormEvent<HTMLFormElement>) => boolean;
  /** matchwire's standing draft of the reply — the box's initial text; null = an empty box. */
  draft: string | null;
  /** Whether there are words to reply to (the chat's newest message is the company's) — the only state that offers Create draft. */
  awaitsReply: boolean;
  /** Whether the person's consent to reply assistance stands; without it Create draft opens the notice first. */
  replyAssist: boolean;
}) {
  const { t } = useTranslation("interestRoom");
  const bodyId = useId();
  // Both tools post to the room's own route (the candidate gate holds them).
  const action = useLocation().pathname;
  const [body, setBody] = useState(draft ?? "");
  const polish = useRewriteField({
    field: "conversation.reply",
    value: body,
    onReplace: setBody,
    action,
  });
  const regenerate = useRedraft({
    fields: {},
    value: body,
    setValue: setBody,
    action,
    toasts: { redrafted: t("thread.draftMade"), empty: t("thread.draftEmpty") },
  });
  // The same request carrying the notice version the person agreed to: the
  // route records the consent first, then drafts (ADR-0281). The loader's
  // revalidation after it turns `replyAssist` on, so the next press is plain.
  const agreeAndDraft = useRedraft({
    fields: { consent: REPLY_ASSIST_NOTICE_VERSION },
    value: body,
    setValue: setBody,
    action,
    toasts: { redrafted: t("thread.draftMade"), empty: t("thread.draftEmpty") },
  });
  const [noticeOpen, setNoticeOpen] = useState(false);
  const draftControl = replyAssist
    ? regenerate
    : { busy: agreeAndDraft.busy, run: () => setNoticeOpen(true) };
  const toolBusy = polish.busy || regenerate.busy || agreeAndDraft.busy;
  const replied = saveData !== undefined && "ok" in saveData && saveData.intent === "reply";
  // The rail's response outlives this box: the page keeps it while the room
  // turns to another chat, and the keyed box mounts again with that chat's
  // draft. A response that was already there at mount is some earlier box's
  // send — it must not empty this one.
  const mountedWith = useRef(saveData);
  // The ear's copy of the gesture-point change (D-247, the message-thread
  // stance): "sending" at submission, "sent" on the reply's
  // own success; any other answer empties the region and the Banner's
  // `role="alert"` does the telling.
  const { announce, clear, region: statusRegion } = useSendAnnouncer("reply-status");
  // biome-ignore lint/correctness/useExhaustiveDependencies: saveData identity IS the trigger (the message-thread stance).
  useEffect(() => {
    if (saveData === mountedWith.current) return;
    if (replied) {
      setBody("");
      announce(t("thread.replySentNote"));
    } else clear();
  }, [saveData]);
  return (
    <>
      <Form
        method="post"
        className="flex flex-col gap-3 rounded-card border border-border-soft bg-surface p-5 shadow-card"
        onSubmit={(event) => {
          if (onSubmit(event)) announce(t("thread.replySending"));
        }}
      >
        <input type="hidden" name="_action" value="reply" />
        <div>
          <label htmlFor={bodyId} className="mb-1 block text-fg-muted text-sub">
            {t("thread.replyLabel")}
          </label>
          <Textarea
            id={bodyId}
            name="body"
            data-testid="reply-body"
            rows={3}
            required
            disabled={busy}
            readOnly={toolBusy}
            value={body}
            onChange={(event) => setBody(event.target.value)}
            placeholder={t("thread.replyPlaceholder")}
          />
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {awaitsReply ? (
              <DraftOrPolishButton
                value={body}
                polish={polish}
                draft={draftControl}
                draftLabel={t("thread.makeDraft")}
                draftAriaLabel={t("thread.makeDraftAria")}
                testId="reply-polish"
              />
            ) : (
              <RewriteButton control={polish} testId="reply-polish" />
            )}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="submit"
            variant="solid"
            busy={sending}
            disabled={busy || toolBusy}
            data-testid="reply-submit"
          >
            {t("thread.replySubmit")}
          </Button>
          <p className="m-0 text-fg-faint text-sub">{t("thread.replyNote")}</p>
          {statusRegion}
        </div>
      </Form>
      {/* Outside the form: nothing in the notice is a field of the reply (ADR-0281, D-489). */}
      <ReplyAssistConsentDialog
        open={noticeOpen}
        onOpenChange={setNoticeOpen}
        onAgree={() => {
          setNoticeOpen(false);
          agreeAndDraft.run();
        }}
      />
    </>
  );
}

/** One agreed terms of the chat as the loader serializes it. */
interface AgreedTermsEntry {
  agreementId: string;
  agreedAt: string | Date;
  state: CandidacyState | null;
  running: boolean;
}

/**
 * The end of one agreed terms, under its line in the rail. While the
 * selection on the terms runs — with or without an interview — the person's
 * withdrawal: a danger hand confirmed in two steps, because it is terminal
 * and the terms never reopen. Once it has ended, the state stands in
 * place of the hand. A closed chat draws no hand: the record stays.
 */
function AgreedTermsEnd({
  terms,
  companyName,
  closed,
  dateLabel,
  busy,
  pressed,
  submitHand,
}: {
  terms: AgreedTermsEntry;
  companyName: string;
  closed: boolean;
  dateLabel: (value: string | Date) => string;
  busy: boolean;
  pressed: string | null;
  submitHand: (hand: string) => (event: FormEvent<HTMLFormElement>) => boolean;
}) {
  const { t } = useTranslation("interestRoom");
  const [confirming, setConfirming] = useState(false);
  const hand = `end-agreed-terms:${terms.agreementId}`;
  if (!terms.running) {
    if (terms.state === null) return null;
    return (
      <div className="mt-3 space-y-2" data-testid={`agreed-terms-ended-${terms.agreementId}`}>
        <StateChip state={terms.state} />
        <p className="text-fg-muted text-meta">{t("engagements:ended.banner")}</p>
      </div>
    );
  }
  if (closed) return null;
  return (
    <div className="mt-3">
      <Confirm
        variant="danger"
        armed={confirming}
        onArmedChange={setConfirming}
        trigger={
          <Button
            className="min-h-11 w-full justify-start"
            variant="danger"
            disabled={busy}
            data-testid={`agreed-terms-withdraw-open-${terms.agreementId}`}
          >
            {t("engagements:rail.withdraw")}
          </Button>
        }
        question={
          <span data-testid={`agreed-terms-withdraw-question-${terms.agreementId}`}>
            {t("thread.rail.endTermsQuestion", {
              companyName,
              date: dateLabel(terms.agreedAt),
            })}
          </span>
        }
      >
        <Form
          method="post"
          onSubmit={(event) => {
            const accepted = submitHand(hand)(event);
            if (accepted) setConfirming(false);
            return accepted;
          }}
        >
          <input type="hidden" name="_action" value="end-agreed-terms" />
          <input type="hidden" name="agreementId" value={terms.agreementId} />
          <Button
            type="submit"
            variant="danger"
            busy={pressed === hand}
            disabled={busy}
            data-testid={`agreed-terms-withdraw-confirm-${terms.agreementId}`}
          >
            {t("engagements:rail.withdrawConfirm")}
          </Button>
        </Form>
      </Confirm>
    </div>
  );
}

export default function ConversationPage({ loaderData, actionData }: Route.ComponentProps) {
  const { t, i18n } = useTranslation("interestRoom");
  const { detail, events, job, engagement, shareEndsAt, slotDecisionRef, materialRoom } =
    loaderData;
  // `?? null` on purpose: a payload predating the field must not ring a record that is not there.
  const openAgreement = loaderData.openAgreement ?? null;
  const continueDecisionRef = loaderData.continueDecisionRef ?? null;
  // The agreed terms as the chat's topic (ADR-0229): the rail names it and
  // repeats history's one sentence; the job essentials have no job to show.
  const agreementTopic = detail.topic?.kind === "agreement" ? detail.topic : null;
  // `?? []` on purpose: a payload predating the field draws no hand.
  const agreedTerms: AgreedTermsEntry[] = loaderData.agreedTerms ?? [];
  const topicTerms =
    agreementTopic === null
      ? null
      : (agreedTerms.find((terms) => terms.agreementId === agreementTopic.agreementId) ?? null);
  // Agreed terms that are no longer the chat's topic keep their own card:
  // their selection runs until one side ends it.
  const earlierTerms = agreedTerms.filter((terms) => terms.agreementId !== topicTerms?.agreementId);
  // With JS the room's page-embedded reply form submits on the page's ONE
  // fetcher rail (§1-6): no navigation, no scrim, and the router's default
  // revalidation refreshes the room. Reply is the verb whose result appears
  // at the gesture point — the sender's own bubble — so it fires NO toast
  // (the composer clears instead). The plain form post stays as the no-JS
  // leg (whose responses arrive through actionData).
  // A toast confirms the proposal request because a chip replaces the
  // button on revalidation (D-065).
  const {
    data: saveData,
    busy: saveBusy,
    submitSave,
    retry,
  } = useInPageSave<SaveData>((saved) => {
    if (!("ok" in saved)) return null;
    if (saved.intent === "request-proposal") {
      return {
        title: t("thread.requestToast", {
          company: detail.companyName ?? counterpartErasedLabel(t),
        }),
        dedupeKey: `request-proposal:${detail.threadId}`,
      };
    }
    // The end of agreed terms shows at the gesture point (the card turns into
    // the state) and says once more that the record stays — the engagement
    // page's words for the same act.
    if (saved.intent === "end-agreed-terms") {
      return {
        title: t("engagements:toast.recordNote"),
        dedupeKey: `end-agreed-terms:${detail.threadId}`,
      };
    }
    return null;
  });
  // The fetcher response outranks actionData in BOTH directions: a later
  // rail save must clear a banner left by an earlier no-JS post.
  const source = saveData ?? actionData;
  const errored = source !== undefined && "error" in source;
  // A send cut off before the server's verdict (the `clientAction` below):
  // the face stays, the Banner says so, and its hand resends the same send
  // as one more hand on the rail (D-360).
  const sendFailed = isTransportFailed(source);
  // The button's key keeps other buttons from spinning. Clearing it when a save
  // finishes keeps the retry spinner on the banner (README §8).
  const { pressed, press } = usePressedHand(saveBusy);
  const submitHand = (hand: string) => (event: FormEvent<HTMLFormElement>) => {
    const accepted = submitSave(event);
    if (accepted) press(hand);
    return accepted;
  };
  const timeZone = useDeviceTimeZone();
  const dateLabel = (value: string | Date) => formatDate(new Date(value), timeZone, i18n.language);
  // Device-only is intentional: the whole room already reads in the
  // device zone (`engagementEntryText` above); one screen = one effective zone.
  const dateTimeLabel = (value: string | Date) =>
    formatZonedDateTime(new Date(value), timeZone, i18n.language);
  // Identify the counterpart by company; this candidate-facing room never
  // renders the individual employer's `counterpartName`.
  const counterpartLabel = detail.companyName ?? counterpartErasedLabel(t);
  const passed = detail.triageState === "passed";
  // The clock's room closure: serialized over the loader wire.
  // `!= null` on purpose — an ABSENT field is not a closure, so a payload
  // that predates the column can never render a live room as closed.
  const closed = detail.closedAt != null;

  /** Extends ledger event copy with the sources unique to this room. */
  const sysText = (event: ConversationRoomSysEvent): string => {
    switch (event.type) {
      case "arrival":
        return t("thread.sys.arrival");
      case "mutualOpened":
        // The conversation born from the mutual completion (ADR-0142): the
        // opening IS the mutual fact — the room needs no inbound send.
        return t("thread.sys.mutualOpened");
      case "topicChanged":
        // A later mutual on another job of the same company turns the chat
        // to that job (one chat per company, jobs as topics).
        return t("thread.sys.topicChanged", { title: event.title ?? jobGoneLabel(t) });
      case "agreementReached":
        // The one sentence history keeps of an agreement (ADR-0229).
        return t("thread.sys.agreementReached");
      case "agreedTermsOpened":
        // The chat born on the agreed terms: the opening IS the
        // one sentence history keeps of a jobless agreement.
        return t("thread.sys.agreedTermsOpened");
      case "proposed":
        // One proposal, one sentence (D-046): the titles in the order the
        // read model gives them, the terms row as its noun (the picker's
        // checkbox describes proposing terms independent of a job).
        return t("thread.sys.proposed", {
          titles: [
            ...event.jobs.map((job) => job.title ?? jobGoneLabel(t)),
            ...(event.terms ? [t("thread.sys.proposedTerms")] : []),
          ].join(t("thread.topic.joiner")),
        });
      case "proposalRequested":
        // The person's own request for another job: history keeps
        // the request; the proposal that closed it is its own row (D-065).
        return t("thread.sys.proposalRequested");
      case "agentActivity":
        return event.kind === "frame_matched"
          ? t("thread.sys.frameMatched")
          : t("thread.sys.considered");
      case "timeline":
        return engagementEntryText(t, event.entry, timeZone, i18n.language);
      default: {
        // Every kind the room can hold has its sentence above; a new kind
        // fails here at compile time instead of rendering "" (the employer
        // room's gate).
        event satisfies never;
        return "";
      }
    }
  };

  const messageBubble = (message: RoomMessage) => (
    <MessageBubble
      key={message.id}
      message={message}
      viewerRole="candidate"
      senderLabel={candidateMessageActorLabel(t, message)}
      meta={t("thread.messageMeta", { dateTime: dateTimeLabel(message.createdAt) })}
    />
  );

  const segments = interleaveConversationRoom(
    detail.messages as RoomMessage[],
    events as ConversationRoomSysEvent[],
  );

  return (
    <main className="mx-auto w-full max-w-shell p-6">
      <div className="mx-auto w-full max-w-shell space-y-5">
        <PageHeader
          breadcrumbs={[
            {
              label: t("shell:candidateNav.home"),
              href: CANDIDATE_HOME_HREF,
              testId: "back-to-home",
            },
            { label: counterpartLabel },
          ]}
          title={<span data-testid="conversation-counterpart">{counterpartLabel}</span>}
        />
        {/* The job is the chat's topic under the heading (D-057): a block row
            beside the header — never its <p> description, which cannot hold
            a block without a hydration mismatch. */}
        <TopicRow ns="interestRoom" entry={detail} testIdPrefix="conversation" />
        {sendFailed ? (
          // The shared face, whose hand is one more hand on the rail. A reply
          // refused for its size is not offered again as it is: the box keeps
          // it, and the send button sends the shortened one (the face draws
          // no hand for it).
          <SendFailedBanner
            failed={source}
            retry={{ send: retry, busy: saveBusy }}
            data-testid="conversation-error"
          />
        ) : errored ? (
          <Banner variant="error" data-testid="conversation-error">
            {(source as { error: string }).error}
          </Banner>
        ) : null}

        <div
          className="grid grid-cols-1 items-start gap-5 min-[901px]:grid-cols-(--thread-cols)"
          style={{ "--thread-cols": "minmax(0,1fr) 360px" } as CSSProperties}
        >
          <section aria-label={t("thread.messagesHeading")} className="min-w-0 space-y-4">
            {detail.triageState !== "none" || detail.triage.mutual ? (
              <p className="flex flex-wrap items-center gap-1.5">
                {detail.triageState !== "none" ? (
                  <Chip tier={2} data-testid="conversation-triage-state">
                    {triageLabel(t, detail.triageState)}
                  </Chip>
                ) : null}
                {detail.triage.mutual ? (
                  <Chip tier={1} data-testid="conversation-mutual">
                    {t("thread.mutual")}
                  </Chip>
                ) : null}
              </p>
            ) : null}

            {/* An undecided room says nothing here: the line is the
                sentence of a verb, and a room without one — the agreed-terms
                chat — already carries its topic line and its record. */}
            {detail.triageState === "none" ? null : (
              <div
                className="flex flex-wrap items-center gap-x-3 gap-y-1 border-border border-l-2 py-1 pl-4"
                data-testid="conversation-decided-note"
              >
                <span className="text-body text-fg">
                  {t("thread.decidedNote", {
                    verb:
                      detail.triage.mine.strong !== undefined
                        ? interestVerbLabel(t, detail.triage.mine.strong)
                        : "",
                  })}
                </span>
                <Link
                  to={candidateDecisionsHref({ tab: "log" })}
                  className={cn(STANDALONE_LINK_CLASSES, "text-meta")}
                  data-testid="conversation-decided-log-link"
                >
                  {t("thread.decidedLog")}
                </Link>
              </div>
            )}

            <ol className="flex list-none flex-col gap-2.5 p-0" data-testid="conversation-messages">
              {segments.map((segment) => {
                if (segment.kind === "sys") {
                  const event = segment.event;
                  return (
                    <SystemRow key={event.id} testId={`sys-${event.id}`}>
                      {sysText(event)}
                      {/* The candidate's own words under the cancellation row
                          (D-139): material for the next proposal, quoted. */}
                      {event.type === "timeline" && engagementEntryNote(t, event.entry) !== null ? (
                        <span className="block" data-testid="sys-availability-note">
                          {engagementEntryNote(t, event.entry)}
                        </span>
                      ) : null}
                      {/* The ring to Decisions while a row of the proposal
                          still waits: waiting terms are answered on
                          the company's one seat (D-057), a waiting job on the
                          person's match card (ADR-0235 §2) — the ring opens
                          the face that holds the answer. */}
                      {event.type === "proposed" && event.open ? (
                        <>
                          {" "}
                          <Link
                            to={
                              event.termsOpen
                                ? candidateDecisionDetailHref("proposal", detail.organizationId)
                                : candidateDecisionsHref({ tab: "match" })
                            }
                            // The ring ends the record's sentence — an inline
                            // link that wraps with it, never a row or a box.
                            className={cn(LINK_CLASSES, "text-meta")}
                            data-testid="sys-proposed-ring"
                          >
                            {t("thread.sys.proposedRing")}
                          </Link>
                        </>
                      ) : null}
                    </SystemRow>
                  );
                }
                if (segment.kind === "message") {
                  return messageBubble(segment.message);
                }
                // Key uncontrolled details by the run's first ID so revalidation
                // preserves their open state.
                return (
                  <AgentRunFold
                    key={segment.run[0]?.id}
                    runId={segment.run[0]?.id ?? ""}
                    summary={t("messages:thread.agentRunSummary", {
                      runCount: String(segment.run.length),
                    })}
                  >
                    {segment.run.map(messageBubble)}
                  </AgentRunFold>
                );
              })}
            </ol>

            {/* The sharing clock speaks in the room too: the
              same date sentence as the ended engagement screen, while the
              grace runs. */}
            {!closed && shareEndsAt != null ? (
              <p className="text-fg-muted text-meta" data-testid="conversation-share-ends">
                {t("thread.shareEnds", {
                  date: formatZonedShortDate(new Date(shareEndsAt), timeZone, i18n.language),
                })}
              </p>
            ) : null}
            {/* A record awaiting the answer: one line and the
              ring to Decisions — the decision itself is never duplicated in
              the chat (D-057, D-041). */}
            {!closed && openAgreement !== null ? (
              <p className="text-body" data-testid="conversation-agreement-note">
                {t("thread.agreementNote")}{" "}
                <Link
                  to={candidateDecisionDetailHref("agreement", openAgreement.id)}
                  className={cn(LINK_CLASSES, "text-meta")}
                  data-testid="conversation-agreement-open"
                >
                  {t("thread.agreementOpen")}
                </Link>
              </p>
            ) : null}
            {closed ? (
              // A clock-closed room: a read-only record on both realms — the input surface disappears whole.
              <p className="text-fg-muted text-meta" data-testid="conversation-closed-note">
                {t("thread.closedNote")}
              </p>
            ) : passed ? (
              // Passed rooms remain readable records but cannot receive replies.
              <p className="text-fg-muted text-meta" data-testid="conversation-passed-note">
                {t("thread.passedNote", {
                  date:
                    detail.triage.mine.strongOccurredAt !== undefined
                      ? dateLabel(detail.triage.mine.strongOccurredAt)
                      : "",
                })}
              </p>
            ) : (
              // Keyed by the chat: another chat's draft never lands in a box
              // that still holds this one's text.
              <ReplyComposer
                key={detail.threadId}
                saveData={saveData}
                busy={saveBusy}
                sending={pressed === "reply"}
                onSubmit={submitHand("reply")}
                draft={loaderData.replyDraft ?? null}
                awaitsReply={loaderData.awaitsReply === true}
                replyAssist={loaderData.replyAssist === true}
              />
            )}

            {/* The pair's materials — hidden whole when empty.
              On a clock-closed room the RECORD stays and the share verbs go
             : the clock just withdrew these shares, so a grant made
              here would be re-closed by the next sweep within the hour. */}
            <MaterialRoomSection
              view={materialRoom}
              subject={{ companyName: detail.companyName ?? "", jobTitle: detail.jobTitle ?? null }}
              roomClosed={closed}
            />
          </section>

          <aside
            ref={pageRailHeight}
            className="space-y-4 min-[901px]:page-rail"
            aria-label={
              agreementTopic !== null
                ? t("thread.rail.agreedTermsHeading")
                : t("thread.rail.jobHeading")
            }
            data-testid="conversation-rail"
          >
            <section className="rounded-card border border-border-soft bg-surface p-5 shadow-card">
              <p className="m-0 mb-2 text-fg-faint text-sub">
                {agreementTopic !== null
                  ? t("thread.rail.agreedTermsHeading")
                  : t("thread.rail.jobHeading")}
              </p>
              {agreementTopic !== null ? (
                // History's one sentence again (D-046): the agreement is
                // independent of any posting — nothing of the terms.
                <p className="m-0 mt-2 text-body" data-testid="conversation-agreement-line">
                  {t("thread.rail.agreementLine", { date: dateLabel(agreementTopic.openedAt) })}
                </p>
              ) : null}
              {job?.published ? (
                <>
                  <JobFactsCard job={job} companyName={detail.companyName} />
                  <p className="m-0 mt-3">
                    <Link
                      to={`/search/${detail.jobId}?from=thread&t=${detail.threadId}`}
                      className={cn(STANDALONE_LINK_CLASSES, "text-meta")}
                      data-testid="conversation-job-link"
                    >
                      {t("thread.rail.viewPosting")}
                    </Link>
                  </p>
                </>
              ) : (
                // Do not invent job facts when the posting is absent or no longer visible.
                <p className="m-0 text-fg-muted text-meta" data-testid="conversation-no-posting">
                  {t("thread.rail.noPosting")}
                </p>
              )}
              {topicTerms !== null ? (
                <AgreedTermsEnd
                  terms={topicTerms}
                  companyName={counterpartLabel}
                  closed={closed}
                  dateLabel={dateLabel}
                  busy={saveBusy}
                  pressed={pressed}
                  submitHand={submitHand}
                />
              ) : null}
            </section>

            {earlierTerms.map((terms) => (
              <section
                key={terms.agreementId}
                className="rounded-card border border-border-soft bg-surface p-5 shadow-card"
                data-testid={`conversation-earlier-terms-${terms.agreementId}`}
              >
                <p className="m-0 mb-2 text-fg-faint text-sub">{t("thread.topicAgreedTerms")}</p>
                <p className="m-0 mt-2 text-body">
                  {t("thread.rail.agreementLine", { date: dateLabel(terms.agreedAt) })}
                </p>
                <AgreedTermsEnd
                  terms={terms}
                  companyName={counterpartLabel}
                  closed={closed}
                  dateLabel={dateLabel}
                  busy={saveBusy}
                  pressed={pressed}
                  submitHand={submitHand}
                />
              </section>
            ))}

            {/* The person's one move on the pair from the chat (D-065):
                ask the company for another job — whatever the topic, while the
                chat is open. A request, not a decision: outline, never amber
                (D-058); while one is open the card is the chip. */}
            {!closed ? (
              <section
                className="rounded-card border border-border-soft bg-surface p-5 shadow-card"
                data-testid="conversation-other-job"
              >
                <p className="m-0 mb-2 text-fg-faint text-sub">
                  {t("thread.rail.otherJobHeading")}
                </p>
                {detail.proposalRequest != null ? (
                  <Chip tier={2} wrap data-testid="conversation-proposal-requested">
                    {t("thread.rail.requested", {
                      date: dateLabel(detail.proposalRequest.requestedAt),
                    })}
                  </Chip>
                ) : (
                  <Form method="post" onSubmit={submitHand("request-proposal")}>
                    <input type="hidden" name="_action" value="request-proposal" />
                    <Button
                      type="submit"
                      busy={pressed === "request-proposal"}
                      disabled={saveBusy}
                      data-testid="request-proposal"
                    >
                      {t("thread.rail.requestProposal")}
                    </Button>
                  </Form>
                )}
              </section>
            ) : null}

            <section className="rounded-card border border-border-soft bg-surface p-5 shadow-card">
              <p className="m-0 mb-2 text-fg-faint text-sub">{t("thread.rail.ringHeading")}</p>
              <div className="flex flex-col gap-2" data-testid="conversation-ring">
                {engagement !== null ? (
                  <Link
                    to={`/engagements/${detail.jobId}`}
                    className={RING_LINK_CLASSES}
                    data-testid="ring-engagement"
                  >
                    {engagement.ended
                      ? t("thread.ring.engagementEnded")
                      : t("thread.ring.engagement")}
                  </Link>
                ) : null}
                {slotDecisionRef !== null ? (
                  <Link
                    to={candidateDecisionDetailHref("slot", slotDecisionRef)}
                    className={RING_LINK_CLASSES}
                    data-testid="ring-slot"
                  >
                    {t("thread.ring.slot")}
                  </Link>
                ) : null}
                {continueDecisionRef !== null ? (
                  <Link
                    to={candidateDecisionDetailHref("continue", continueDecisionRef)}
                    className={RING_LINK_CLASSES}
                    data-testid="ring-continue"
                  >
                    {t("thread.ring.continue")}
                  </Link>
                ) : null}
                <Link
                  to={candidateDecisionsHref({ tab: "log" })}
                  className={RING_LINK_CLASSES}
                  data-testid="ring-log"
                >
                  {t("thread.ring.log")}
                </Link>
              </div>
            </section>
          </aside>
        </div>
      </div>
    </main>
  );
}

/**
 * The sends' client-side seat (design README §8): a write whose transport
 * failed — the POST cut off, a 5xx, an undecodable body — answers
 * `{ transportFailed: true }` instead of reaching the candidate shell's
 * boundary, so the chat and the reply box's draft stay mounted and the Banner
 * offers the same send again. Draft tools report these errors in their
 * own toasts. A send refused for its size (a thrown
 * 413) comes back the same way, marked `tooLarge`: the Banner says so and
 * offers no resend. The server's verdicts (`{ ok }`, `{ error }`, a redirect,
 * any other thrown 4xx) pass through untouched; the no-JS post never comes
 * this way.
 */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}

// The settings modal opens over this route: a `?settings=`-only URL move
// (open/close/tab switch) re-runs no loader here.
export { shouldRevalidateIgnoringSettings as shouldRevalidate } from "../lib/settings-revalidate";
