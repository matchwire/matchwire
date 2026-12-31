import type { CandidateSuggestion, CompletenessSectionId } from "@matchwire/schema";
import type { TFunction } from "i18next";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useFetcher } from "react-router";
import { formatDate } from "../lib/intl-format";
import { useDeviceTimeZone } from "../lib/use-device-time-zone";
import { useAnswerInPlace } from "./ui/answer-in-place-focus";
import { watchAnswerPressed } from "./ui/answer-leave-focus";
import { Banner } from "./ui/banner";
import { Button } from "./ui/button";
import { Chip } from "./ui/chip";
import { cn, FOCUS_RING, STANDALONE_LINK_CLASSES } from "./ui/cn";
import { Input } from "./ui/input";
import { focusIsStillOwed } from "./ui/overlay-close-focus";
import { OVERLAY_OPEN_FOCUS_DELAY } from "./ui/overlay-open-focus-delay";

/**
 * UI labels for completeness-weight rows. Logic remains in
 * `@matchwire/schema`, whose engine feeds these request cards and MCP
 * (ADR-0084). Suggestion cards are the only UI consumer. Explicit `profile:`
 * keys let any translator resolve values from that catalog.
 */
export function sectionLabels(t: TFunction): Record<CompletenessSectionId, string> {
  return {
    basics: t("profile:completeness.section.basics"),
    work: t("profile:completeness.section.work"),
    education: t("profile:completeness.section.education"),
    skills: t("profile:completeness.section.skills"),
    proficiency: t("profile:completeness.section.proficiency"),
    languages: t("profile:completeness.section.languages"),
    desiredSalary: t("profile:completeness.section.desiredSalary"),
    mobility: t("profile:completeness.section.mobility"),
    desiredLocations: t("profile:completeness.section.desiredLocations"),
    certificates: t("profile:completeness.section.certificates"),
  } satisfies Record<CompletenessSectionId, string>;
}

/**
 * Candidate request parts. A suggestion renders as the `fact` decision card's
 * face on the home and the queue (`decision-card.tsx` — a request is
 * one decision among the others; `/reports` draws none). Catalog copy
 * derives from `ruleKey` and parameters; payloads carry no wording (ADR-0099).
 * Every request exposes its source and a one-click path. Yes, No, and Later are
 * neutral input actions, never amber.
 *
 * Every answer posts to the fact's own seat, `/decisions/fact/<ref>` — from the home, the
 * queue and the seat alike.
 * Revalidation reruns the engine, so No and Later disappear without
 * optimistic bookkeeping.
 */

/** The fact's seat — where its answers post (the ref URL-encoded: it may carry a colon or non-ASCII). */
function factSeatHref(suggestion: CandidateSuggestion): string {
  return `/decisions/fact/${encodeURIComponent(suggestion.sourceRef)}`;
}

/** Sections whose editor lives on /conditions rather than /profile. */
const CONDITIONS_SECTIONS = ["desiredSalary", "mobility", "desiredLocations"] as const;

/** The suggestion's one-click deep-link destination. */
export function suggestionHref(suggestion: CandidateSuggestion): string {
  const { sectionId } = suggestion.target;
  if ((CONDITIONS_SECTIONS as readonly string[]).includes(sectionId)) return "/conditions";
  return `/profile?focus=${sectionId}`;
}

/** Defensive character limit for one-line facts. Re-verify on the server. */
export const FACT_TEXT_MAX_CHARS = 200;

/** Section with an existing free-text field that permits inline append. */
export type InlineAppendSection = "work" | "basics";

/**
 * Purely selects fact requests eligible for inline append. Only existing free
 * text fields qualify: `work[0].summary` when work history exists, and
 * `basics.summary`. Structured sections, empty work history, and conditions
 * return null and keep their deep links.
 */
export function inlineAppendTarget(
  suggestion: CandidateSuggestion,
  hasWorkEntry: boolean,
): InlineAppendSection | null {
  if (suggestion.target.sectionId === "work") return hasWorkEntry ? "work" : null;
  if (suggestion.target.sectionId === "basics") return "basics";
  return null;
}

/**
 * Local settled state. Successful fetcher revalidation removes the suggestion
 * from loader data, so the host keeps Added or None confirmation only for the
 * current page visit. It is not persisted.
 */
export type SuggestionOutcome = { kind: "added"; section: InlineAppendSection } | { kind: "none" };

/**
 * The card title, from ruleKey + params (never from the payload). Every fact has its own line. A fact a
 * company asked for in a chat says WHO asked: the newest asking company by name (resolved by the loader
 * into `sourceNames`), how many other companies ask the same, and — when the name does not resolve — the
 * nameless line rather than a blank.
 */
export function suggestionTitle(
  t: TFunction,
  suggestion: CandidateSuggestion,
  sourceNames?: SuggestionSourceNames,
): string {
  const section = sectionLabels(t)[suggestion.target.sectionId];
  switch (suggestion.ruleKey) {
    // The skills section is empty, so no comparison with the posting's skills was made.
    case "skills_empty":
      return t("decisions:asks.rule.skills_empty");
    case "desired_salary_empty":
      return t("decisions:asks.rule.desired_salary_empty", { section });
    // The one fact with a name: the posting's spelling of the skill missing its level (the schema
    // pins factName non-null exactly here; the fallback only satisfies the type).
    case "skill_proficiency_missing":
      return t("decisions:asks.rule.skill_proficiency_missing", {
        skill: suggestion.factName ?? "",
      });
    case "languages_empty":
      return t("decisions:asks.rule.languages_empty", { section });
    case "education_empty":
      return t("decisions:asks.rule.education_empty", { section });
    case "certificates_empty":
      return t("decisions:asks.rule.certificates_empty", { section });
    case "question_unanswered": {
      const sourceKey = suggestionSourceKey(suggestion);
      const name = sourceKey === null ? undefined : sourceNames?.[sourceKey]?.companyName;
      if (name === undefined || name === "") {
        return t("decisions:asks.rule.question_unanswered_unnamed", { section });
      }
      const otherCount = suggestion.sourceEvent.count - 1;
      return otherCount > 0
        ? t("decisions:asks.rule.question_unanswered_others", { name, others: otherCount, section })
        : t("decisions:asks.rule.question_unanswered", { name, section });
    }
  }
}

/** One catalog-defined reason per fact; payloads remain copy-free (ADR-0099). */
export function suggestionReason(t: TFunction, suggestion: CandidateSuggestion): string {
  switch (suggestion.ruleKey) {
    case "skills_empty":
      return t("decisions:asks.reason.skills_empty");
    case "desired_salary_empty":
      return t("decisions:asks.reason.desired_salary_empty");
    case "skill_proficiency_missing":
      return t("decisions:asks.reason.skill_proficiency_missing");
    case "languages_empty":
      return t("decisions:asks.reason.languages_empty");
    case "education_empty":
      return t("decisions:asks.reason.education_empty");
    case "certificates_empty":
      return t("decisions:asks.reason.certificates_empty");
    // The one reason that names its section: it is true by construction — the card stands only while
    // the section is empty.
    case "question_unanswered":
      return t("decisions:asks.reason.question_unanswered", {
        section: sectionLabels(t)[suggestion.target.sectionId],
      });
  }
}

const DEEP_LINK_CLASSES = cn(
  "coarse-hit-target inline-flex items-center justify-center rounded-input border border-border bg-surface px-3 py-1 text-fg text-meta no-underline hover:bg-ink-tint",
  FOCUS_RING,
);

/**
 * A refused append's inline feedback: one generic failure line instead of
 * silence, whatever the reason. The append re-sends the stored basics (name
 * included), so no refusal can ask for the name. An error Banner, drawn only while the
 * form rests, so each refusal enters as a new alert (D-451, D-455).
 * Exported for static-render tests.
 */
export function InlineFactRefusal({ testId }: { testId: string }) {
  const { t } = useTranslation("decisions");
  return (
    <Banner variant="error" data-testid={`${testId}-refused`}>
      {t("asks.inlineError")}
    </Banner>
  );
}

/**
 * Inline one-line fact form with add, cancel, and a profile-editor alternative.
 * Blank input never submits; server Zod repeats trimming and length validation.
 * Client validation is only the first layer. Exported for static-render tests.
 */
export function InlineFactForm({
  suggestion,
  section,
  testId,
  onCancel,
  onSent,
  onAdded,
}: {
  suggestion: CandidateSuggestion;
  section: InlineAppendSection;
  testId: string;
  onCancel: () => void;
  /** Called at the send, with the form whose hand or field sent it. */
  onSent?: (form: HTMLElement) => void;
  onAdded: () => void;
}) {
  const { t } = useTranslation("decisions");
  const fetcher = useFetcher<{ ok?: boolean; refused?: string }>();
  const [text, setText] = useState("");
  const busy = fetcher.state !== "idle";
  // The form took the place of the hand that opened it: its field takes the
  // focus one opening beat later (D-245), unless the person moved it first.
  const inputRef = useRef<HTMLInputElement | null>(null);
  useEffect(
    () =>
      OVERLAY_OPEN_FOCUS_DELAY(() => {
        if (focusIsStillOwed(inputRef.current)) inputRef.current?.focus();
      }),
    [],
  );
  // Resolve on DATA arrival, not on idle: a fetcher goes submitting →
  // loading (action data set, revalidation in flight) → idle, and the
  // revalidation removes this suggestion from the loader data — waiting for
  // idle would unmount the card (and this effect) before it ever fired.
  // Firing on data puts the resolved snapshot in
  // place BEFORE the revalidated render.
  useEffect(() => {
    if (fetcher.data?.ok === true) onAdded();
  }, [fetcher.data, onAdded]);
  return (
    <fetcher.Form
      method="post"
      action={factSeatHref(suggestion)}
      className="flex w-full flex-col gap-2"
      onSubmit={(event) => {
        if (text.trim() === "") event.preventDefault();
        else onSent?.(event.currentTarget);
      }}
      data-testid={`${testId}-form`}
    >
      <input type="hidden" name="_action" value="fact-append" />
      <input type="hidden" name="section" value={section} />
      <Input
        ref={inputRef}
        name="text"
        value={text}
        onChange={(event) => setText(event.target.value)}
        maxLength={FACT_TEXT_MAX_CHARS}
        placeholder={t("asks.inlinePlaceholder")}
        aria-label={t("asks.inlineLabel")}
        data-testid={`${testId}-input`}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="submit"
          size="sm"
          variant="solid"
          busy={busy}
          disabled={busy}
          data-testid={`${testId}-submit`}
        >
          {t("asks.inlineSubmit", { section: sectionLabels(t)[section] })}
        </Button>
        <Button size="sm" disabled={busy} onClick={onCancel} data-testid={`${testId}-cancel`}>
          {t("asks.inlineCancel")}
        </Button>
        <Link
          to={suggestionHref(suggestion)}
          className={cn(
            "coarse-hit-target inline-flex items-center rounded-input text-fg-muted text-sub underline",
            FOCUS_RING,
          )}
          data-testid={`${testId}-alt`}
        >
          {t("asks.inlineAlt")}
        </Link>
      </div>
      {!busy && fetcher.data?.refused !== undefined ? <InlineFactRefusal testId={testId} /> : null}
    </fetcher.Form>
  );
}

/**
 * Renders Yes/No/Later for fact requests, or the settled face. Added replaces
 * actions with confirmation and a deep link; None leaves one feedback line
 * instead of vanishing silently. Later has no feedback. The three hands ride
 * the `fact` decision card (`decision-card.tsx`).
 */
export function SuggestionActions({
  suggestion,
  testId,
  inlineTarget = null,
  hasSummaryDraft = false,
  outcome = null,
  onResolve = () => {},
  onAnswered,
}: {
  suggestion: CandidateSuggestion;
  testId: string;
  inlineTarget?: InlineAppendSection | null;
  /** While an imported summary awaits review, link to the draft instead of asking the candidate to write a new summary here. */
  hasSummaryDraft?: boolean;
  outcome?: SuggestionOutcome | null;
  onResolve?: (suggestion: CandidateSuggestion, outcome: SuggestionOutcome) => void;
  /** Called once a No or Later answer is recorded (the seat returns to the queue on it). */
  onAnswered?: () => void;
}) {
  const { t } = useTranslation("decisions");
  const fetcher = useFetcher<{ ok?: boolean }>();
  const [phase, setPhase] = useState<"open" | "form">("open");
  // Preserve the submitted kind after formData clears. Only successful No
  // settles the card. Resolve when data arrives; waiting for idle loses the
  // component to revalidation first.
  const pendingKind = useRef<"none" | "later" | null>(null);
  // The pressed hand: it turns for the length of its send and keeps the
  // focus (§8), the others only stop taking presses.
  const [pressedKind, setPressedKind] = useState<"none" | "later" | null>(null);
  const busy = fetcher.state !== "idle";
  const answerInPlace = useAnswerInPlace();
  // The hand that opens the form comes back when the form is cancelled, and
  // takes the focus back one beat later (D-246).
  const formDoorRef = useRef<HTMLButtonElement | null>(null);
  const returnToDoor = useRef(false);
  useEffect(() => {
    if (phase !== "open" || !returnToDoor.current) return undefined;
    returnToDoor.current = false;
    return OVERLAY_OPEN_FOCUS_DELAY(() => {
      if (focusIsStillOwed(formDoorRef.current)) formDoorRef.current?.focus();
    });
  }, [phase]);
  useEffect(() => {
    if (fetcher.data?.ok !== true || pendingKind.current === null) return;
    const kind = pendingKind.current;
    pendingKind.current = null;
    if (kind === "none") onResolve(suggestion, { kind: "none" });
    onAnswered?.();
  }, [fetcher.data, onResolve, onAnswered, suggestion]);
  const dismiss = (kind: "none" | "later", hand: HTMLElement) => {
    pendingKind.current = kind;
    setPressedKind(kind);
    // A negative answer stays visible on the card. Deferring removes it.
    if (kind === "none") answerInPlace.pressed(hand);
    else watchAnswerPressed();
    fetcher.submit(
      {
        _action: kind === "none" ? "fact-none" : "fact-later",
        ruleKey: suggestion.ruleKey,
        sourceRef: suggestion.sourceRef,
      },
      { method: "post", action: factSeatHref(suggestion) },
    );
  };

  if (outcome !== null) {
    if (outcome.kind === "added") {
      return (
        <>
          <Chip
            tier={1}
            ref={answerInPlace.sentence}
            tabIndex={-1}
            className="outline-none"
            data-testid={`${testId}-added`}
          >
            {t("asks.added", { section: sectionLabels(t)[outcome.section] })}
          </Chip>
          <Link
            to={suggestionHref(suggestion)}
            className={cn(STANDALONE_LINK_CLASSES, "text-meta")}
            data-testid={`${testId}-view`}
          >
            {t("asks.viewProfile")}
          </Link>
        </>
      );
    }
    return (
      <p
        ref={answerInPlace.sentence}
        tabIndex={-1}
        className="m-0 text-body text-fg-muted outline-none"
        data-testid={`${testId}-none`}
      >
        {t("asks.noneRecorded")}
      </p>
    );
  }

  // A drafted self-introduction outranks writing one from scratch: the
  // review rail already holds the text, so the primary path is reviewing it.
  if (inlineTarget === "basics" && hasSummaryDraft) {
    return (
      <>
        <Link to="/profile" className={DEEP_LINK_CLASSES} data-testid={`${testId}-open-draft`}>
          {t("asks.actionOpenDraft")}
        </Link>
        <Button
          size="sm"
          busy={busy && pressedKind === "later"}
          disabled={busy}
          onClick={(event) => dismiss("later", event.currentTarget)}
          data-testid={`${testId}-later`}
        >
          {t("asks.actionLater")}
        </Button>
      </>
    );
  }
  if (inlineTarget !== null && phase === "form") {
    return (
      <InlineFactForm
        suggestion={suggestion}
        section={inlineTarget}
        testId={testId}
        onCancel={() => {
          returnToDoor.current = true;
          setPhase("open");
        }}
        onSent={answerInPlace.pressed}
        onAdded={() => onResolve(suggestion, { kind: "added", section: inlineTarget })}
      />
    );
  }
  return (
    <>
      {inlineTarget !== null ? (
        <Button
          size="sm"
          variant="solid"
          ref={formDoorRef}
          disabled={busy}
          onClick={() => setPhase("form")}
          data-testid={`${testId}-yes-inline`}
        >
          {t("asks.actionYesInline")}
        </Button>
      ) : (
        <Link
          to={suggestionHref(suggestion)}
          className={DEEP_LINK_CLASSES}
          data-testid={`${testId}-yes`}
        >
          {t("asks.actionYes")}
        </Link>
      )}
      <Button
        size="sm"
        busy={busy && pressedKind === "none"}
        disabled={busy}
        onClick={(event) => dismiss("none", event.currentTarget)}
        data-testid={`${testId}-no`}
      >
        {t("asks.actionNo")}
      </Button>
      <Button
        size="sm"
        busy={busy && pressedKind === "later"}
        disabled={busy}
        onClick={(event) => dismiss("later", event.currentTarget)}
        data-testid={`${testId}-later`}
      >
        {t("asks.actionLater")}
      </Button>
    </>
  );
}

/**
 * Display names for a suggestion's source, resolved by the loader and keyed by the source's id: a posting
 * (`sourceEvent.jobId`, through the bounded keyed fetch of ADR-0100) carries its title and company; a
 * chat (`sourceEvent.threadId`, when the fact's source is a company's ask and `jobId` is null) carries
 * its company alone.
 */
export type SuggestionSourceNames = Record<string, { title?: string; companyName: string }>;

/** The id a suggestion's source names resolve under: its posting, or — with no posting — its chat. */
function suggestionSourceKey(suggestion: CandidateSuggestion): string | null {
  return suggestion.sourceEvent.jobId ?? suggestion.sourceEvent.threadId;
}

/**
 * Source line containing the date and the source — the newest posting matchwire read with the fact
 * missing and, past one, how many others did; or, for a fact a company asked
 * for, the day its message was sent and "a chat message" — the title already names the company, so the
 * line does not say it twice, and the message's words are never rendered here. Unresolved posting names
 * degrade to the generic line. Shared with the `fact` decision card.
 */
export function SourceLine({
  suggestion,
  testId,
  timeZone,
  sourceNames,
}: {
  suggestion: CandidateSuggestion;
  testId: string;
  timeZone?: string;
  sourceNames?: SuggestionSourceNames;
}) {
  const { t, i18n } = useTranslation("decisions");
  const deviceTimeZone = useDeviceTimeZone();
  const date = formatDate(
    new Date(suggestion.sourceEvent.occurredAt),
    timeZone ?? deviceTimeZone,
    i18n.language,
  );
  const { count } = suggestion.sourceEvent;
  const sourceKey = suggestionSourceKey(suggestion);
  const resolved = sourceKey === null ? undefined : sourceNames?.[sourceKey];
  const postingTitle = resolved?.title;
  const line =
    suggestion.ruleKey === "question_unanswered"
      ? t("asks.sourceLine", { date, event: t("asks.source.question_unanswered") })
      : postingTitle !== undefined
        ? count > 1
          ? t("asks.sourceLinePostings", { date, name: postingTitle, others: count - 1 })
          : t("asks.sourceLinePosting", { date, name: postingTitle })
        : t("asks.sourceLine", { date, event: t("asks.source.posting_read") });
  return (
    <p className="m-0 text-fg-faint text-sub" data-testid={`${testId}-source`}>
      {line}
    </p>
  );
}
