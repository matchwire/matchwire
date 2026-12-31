import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Form, useNavigation } from "react-router";
import type { JobContinuation } from "../../auth/job-continuation.server";
import {
  type LegalRevisionRefusal,
  PRESENTED_FIELD,
  presentedValue,
} from "../../auth/legal-revision-presented";
import type { LegalRevisionViewData } from "../../auth/legal-revision-route.server";
import type { TransportFailed } from "../../lib/transport-failure";
import { Banner } from "../ui/banner";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { Checkbox } from "../ui/checkbox";
import { cn, FOCUS_RING } from "../ui/cn";
import { AlertIcon, CheckIcon, ExternalLinkIcon, FileIcon, ShieldCheckIcon } from "../ui/icons";
import { SendFailedBanner } from "../ui/send-failed-banner";
import { EntranceFrame } from "./entrance";
import { JobContinuationBackLink, JobContinuationContext } from "./job-continuation-context";

/**
 * The legal consent face (D-085), drawn with the entrance
 * primitives, shared by both realm routes inside `EntranceFrame`. One
 * grammar for every arm: the heading names the arm (first consent or a
 * revision), the account row says whose act this is (oauth-consent's row),
 * the documents are the protagonists — one ROW each, the whole row a door
 * to the operator's own text in a new tab with its host and path in view
 * (ADR-0201: the app holds URLs and identifiers, never the text); where the
 * row leaves the words less than 96px, its right edge moves to a second
 * line, still inside the one door — then
 * one box, one hand, and the quiet "do not agree" exit at the foot. No
 * explanatory sentence anywhere: the structure says what "required" said.
 * The box cannot be pressed until every presented row has been opened —
 * opened is browser-only state that takes effect after hydration, and the
 * opened row's right edge says so ("open ↗" becomes "opened ✓"). The
 * revision arm adds the operator's summary band and the effective
 * date lines (env-authored, VERBATIM — never catalog material); the
 * notice arm drops the box. Refusals draw where they belong: the empty
 * box gets an inline field error tied by `aria-describedby`, the
 * revised-while-open race gets an error Banner above the redrawn rows. A POST cut off before the server's verdict is neither refusal: the
 * route hands the card that answer, and the card draws the shared
 * `SendFailedBanner` for it in the revised Banner's seat (the two never
 * share one answer) with the opened rows and the box as they were — the
 * pressed button is the retry (D-248). Entrance pages carry no amber. The
 * candidate face may pass the job context its returnTo carries (D-082):
 * the banner above the card and the back link below it; the staff face
 * passes nothing.
 */
export function LegalRevisionCard({
  data,
  error,
  cause = null,
  sendFailed = null,
  signOut,
  testIdPrefix,
  continuation = null,
}: {
  data: LegalRevisionViewData;
  /** The refusal's text, or null when the POST has not been refused. */
  error: string | null;
  /** Which refusal `error` is — decides where it draws. */
  cause?: LegalRevisionRefusal | null;
  /** The latest POST's answer when it was cut off before the server's verdict (D-248). */
  sendFailed?: TransportFailed | null;
  /** The realm's sign-out form ({@link LegalRevisionSignOutForm}). */
  signOut: ReactNode;
  testIdPrefix: string;
  /** The job the candidate came from, when the returnTo names a public one. */
  continuation?: JobContinuation | null;
}) {
  const { t } = useTranslation("auth");
  const navigation = useNavigation();
  const busy = navigation.state !== "idle";
  const revision = !data.firstConsent;
  const heading = useRef<HTMLHeadingElement>(null);
  // The heading is where the person lands (the interrupted navigation
  // resumes here): move focus to it once, the public-face posture (D-084).
  useEffect(() => heading.current?.focus(), []);
  const kickerId = useId();
  const wasRefused = error !== null;
  const unchecked = wasRefused && cause === "unchecked";
  const revised = wasRefused && cause === "revised";
  const [first] = data.name ?? data.email;
  return (
    <EntranceFrame policyLinks={false}>
      <JobContinuationContext continuation={continuation} />
      <Card padding="lg" className="w-full">
        <h1
          ref={heading}
          tabIndex={-1}
          className="m-0 font-bold text-fg text-section leading-snug outline-none"
          data-testid={`${testIdPrefix}-title`}
        >
          {data.firstConsent ? t("legalRevision.firstTitle") : t("legalRevision.title")}
        </h1>
        <div
          className="mt-3.5 flex items-center gap-2.5 rounded-slot bg-ink-tint px-3 py-2.5 text-meta"
          data-testid={`${testIdPrefix}-account`}
        >
          <span
            aria-hidden="true"
            className="flex size-7.5 flex-none items-center justify-center rounded-full bg-wire-tint font-bold text-meta text-wire-text"
          >
            {first ?? "?"}
          </span>
          <span className="min-w-0 flex-1 leading-snug">
            <span className="block font-semibold text-fg">{data.name ?? data.email}</span>
            {data.name === null ? null : (
              <span className="block break-all text-fg-muted text-sub">{data.email}</span>
            )}
          </span>
        </div>
        {data.summary !== null ? (
          <p
            className="mt-4 whitespace-pre-wrap rounded-slot bg-surface-2 px-3.5 py-3 text-fg text-meta"
            data-testid={`${testIdPrefix}-summary`}
          >
            {data.summary}
          </p>
        ) : null}
        {revised ? (
          <Banner variant="error" className="mt-3.5" data-testid={`${testIdPrefix}-revised`}>
            {error}
          </Banner>
        ) : null}
        {sendFailed !== null ? <SendFailedBanner failed={sendFailed} className="mt-3.5" /> : null}
        {revision ? (
          <p
            id={kickerId}
            className="mt-4 text-fg-faint text-sub tracking-wide"
            data-testid={`${testIdPrefix}-kicker`}
          >
            {t("legalRevision.revisedDocuments")}
          </p>
        ) : null}
        <LegalRevisionBody
          // A different presented set (the loader's fresh stale set after a
          // 409) starts the opened rows over; the same set redrawn (a 400)
          // keeps them.
          key={data.documents.map(presentedValue).join("\n")}
          data={data}
          refusal={unchecked ? error : null}
          kickerId={revision ? kickerId : null}
          busy={busy}
          testIdPrefix={testIdPrefix}
        />
        {signOut}
      </Card>
      <JobContinuationBackLink continuation={continuation} />
    </EntranceFrame>
  );
}

type LegalDocument = LegalRevisionViewData["documents"][number];

/**
 * The rows and the form, one component so the opened set lives with what
 * it governs. Opened is browser-only state — nothing rides to the server
 * or the ledger (ADR-0201/0202) — and the box's `disabled` is applied only
 * after hydration: the SSR markup keeps a plain box with no native
 * `required` (D-225, D-215 (c)), so a person without JavaScript still
 * consents and the server's 400 draws the same sentence in the same place.
 * Opening counts by click, Enter (a link's click) or middle click
 * (`auxclick`); the new tab opens as before. Pressing the hand before
 * every row is open submits nothing: the server's own inline error draws
 * under the box, the box is marked invalid, and focus moves to the first
 * unopened row — the structure says the next step, no new sentence. With
 * every row open, an empty box submits nothing either: the same inline
 * sentence draws in the screen's language (`noValidate` keeps the browser's
 * own off the screen, D-216 (g)) and focus moves to the box. The notice arm
 * has no box, so its rows never change their word.
 */
function LegalRevisionBody({
  data,
  refusal,
  kickerId,
  busy,
  testIdPrefix,
}: {
  data: LegalRevisionViewData;
  /** The server's unchecked-box refusal text, or null. */
  refusal: string | null;
  /** The revision arm's kicker id, which names the list; null on the first arm. */
  kickerId: string | null;
  busy: boolean;
  testIdPrefix: string;
}) {
  const { t } = useTranslation("auth");
  const consent = data.mode === "consent";
  const errorId = useId();
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set());
  const [blocked, setBlocked] = useState(false);
  // The client's own refusal of the empty box once every row is open.
  const [emptyBox, setEmptyBox] = useState(false);
  const box = useRef<HTMLInputElement>(null);
  const rows = useRef(new Map<LegalDocument["kind"], HTMLAnchorElement | null>());
  const names: Record<LegalDocument["kind"], string> = {
    terms: t("legalConsent.termsName"),
    privacy: t("legalConsent.privacyName"),
  };
  const effectiveDateOf = new Map(data.effectiveDates.map(({ kind, date }) => [kind, date]));
  const isOpened = (doc: LegalDocument) => consent && opened.has(presentedValue(doc));
  const allOpened = data.documents.every(isOpened);
  const markOpened = (doc: LegalDocument) => {
    if (!consent) return;
    const value = presentedValue(doc);
    setOpened((previous) => (previous.has(value) ? previous : new Set(previous).add(value)));
  };
  const invalid = refusal !== null || blocked || emptyBox;
  return (
    <>
      <ul
        className="m-0 mt-1.5 flex list-none flex-col gap-2 p-0"
        {...(kickerId !== null
          ? { "aria-labelledby": kickerId }
          : { "aria-label": t("legalRevision.documentsLabel") })}
      >
        {data.documents.map((doc) => (
          <li key={doc.kind}>
            <a
              ref={(node) => {
                rows.current.set(doc.kind, node);
              }}
              href={doc.url}
              target="_blank"
              rel="noreferrer"
              onClick={() => markOpened(doc)}
              onAuxClick={(event) => {
                if (event.button === 1) markOpened(doc);
              }}
              className={cn(
                "coarse-hit-target flex flex-wrap items-center gap-x-3 gap-y-1 rounded-slot border border-border bg-surface px-3.5 py-3 text-fg no-underline hover:bg-ink-tint",
                FOCUS_RING,
              )}
              data-testid={`${testIdPrefix}-doc-${doc.kind}-link`}
            >
              <span
                aria-hidden="true"
                className="flex size-8 flex-none items-center justify-center rounded-tile bg-wire-tint text-wire-text"
              >
                {doc.kind === "terms" ? <FileIcon /> : <ShieldCheckIcon />}
              </span>
              <span className="min-w-0 flex-1 basis-24 leading-snug">
                <span className="block wrap-break-word font-semibold">{names[doc.kind]}</span>
                <span className="block break-words text-fg-muted text-sub">
                  <DocumentLocation url={doc.url} />
                </span>
                {effectiveDateOf.has(doc.kind) ? (
                  <span
                    className="block text-fg-muted text-sub"
                    data-testid={`${testIdPrefix}-effective-${doc.kind}`}
                  >
                    <EffectiveDate date={effectiveDateOf.get(doc.kind) ?? ""} />
                  </span>
                ) : null}
              </span>
              <span
                className="ml-auto flex max-w-full flex-none items-center gap-1 text-meta text-wire-text"
                data-testid={`${testIdPrefix}-doc-${doc.kind}-state`}
                data-opened={isOpened(doc) ? "true" : undefined}
              >
                {isOpened(doc) ? (
                  <>
                    {t("legalRevision.opened")}
                    <CheckIcon className="size-3" />
                  </>
                ) : (
                  <>
                    {t("legalRevision.open")}
                    <ExternalLinkIcon className="size-3" />
                  </>
                )}
                <span className="sr-only">{t("legalRevision.opensNewTab")}</span>
              </span>
            </a>
          </li>
        ))}
      </ul>
      <Form
        method="post"
        className="mt-4 flex flex-col gap-3.5"
        noValidate
        onSubmit={(event) => {
          if (!consent) return;
          // Every row open: an empty box is the client's own refusal — the
          // same sentence under the box, focus on the box (D-216 (g)).
          if (allOpened) {
            setBlocked(false);
            if (box.current?.checked === true) return;
            event.preventDefault();
            setEmptyBox(true);
            box.current?.focus();
            return;
          }
          event.preventDefault();
          setBlocked(true);
          const next = data.documents.find((doc) => !isOpened(doc));
          if (next !== undefined) rows.current.get(next.kind)?.focus();
        }}
      >
        {data.documents.map((doc) => (
          <input key={doc.kind} type="hidden" name={PRESENTED_FIELD} value={presentedValue(doc)} />
        ))}
        {consent ? (
          <div>
            <Checkbox
              ref={box}
              name="legalConsent"
              disabled={hydrated && !allOpened}
              data-testid={`${testIdPrefix}-consent`}
              labelClassName="items-start gap-2.5"
              className="mt-1"
              aria-invalid={invalid ? "true" : undefined}
              aria-describedby={invalid ? errorId : undefined}
              onChange={() => setEmptyBox(false)}
            >
              <span>
                {data.documents.length === 2
                  ? t("legalConsent.agreeBoth", { terms: names.terms, privacy: names.privacy })
                  : t("legalConsent.agreeOne", {
                      document: names[data.documents[0]?.kind ?? "terms"],
                    })}
              </span>
            </Checkbox>
            {invalid ? (
              <p
                id={errorId}
                role="alert"
                className="mt-1.5 flex items-start gap-1.5 text-error-text text-meta"
                data-testid={`${testIdPrefix}-error`}
              >
                <AlertIcon className="mt-1 size-3.5" />
                <span>{refusal ?? t("legalRevision.consentRequired")}</span>
              </p>
            ) : null}
          </div>
        ) : null}
        <Button
          type="submit"
          variant="solid"
          className="w-full"
          busy={busy}
          data-testid={`${testIdPrefix}-submit`}
        >
          {consent ? t("legalRevision.consentButton") : t("legalRevision.confirmButton")}
        </Button>
      </Form>
    </>
  );
}

/**
 * The effective-date line with the date held together: the catalog sentence
 * keeps its own words, and the env-authored date moves to the next line whole
 * while the column can hold it, folding inside itself only in a column
 * narrower than the date. The date rides through
 * the template as a NUL fence and is split back out — the way an ICU slot
 * becomes markup in this repo, which renders no `<Trans>`: no markup inside
 * the catalog.
 */
function EffectiveDate({ date }: { date: string }) {
  const { t } = useTranslation("auth");
  const [before = "", after = ""] = t("legalRevision.effectiveDate", { date: "\u0000" }).split(
    "\u0000",
  );
  return (
    <>
      {before}
      <span className="inline-block max-w-full wrap-break-word">{date}</span>
      {after}
    </>
  );
}

/**
 * The document's location as the person reads it — host and path, no
 * scheme, no query — with a soft break after every slash so a long path
 * folds at a boundary and never inside a word (the mock's `<wbr>`). A
 * string that is not a URL renders as it is.
 */
function DocumentLocation({ url }: { url: string }) {
  let host: string;
  let path: string;
  try {
    const parsed = new URL(url);
    host = parsed.host;
    path = parsed.pathname === "/" ? "" : parsed.pathname;
  } catch {
    return url;
  }
  const segments = path.split("/").slice(1);
  return (
    <>
      {host}
      {segments.map((segment, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: positional segments of one fixed string
        <span key={index}>
          /<wbr />
          {segment}
        </span>
      ))}
    </>
  );
}

/**
 * Keep the refusal action outside the card's main form. Each route supplies its own
 * sign-out flow.
 */
export function LegalRevisionSignOutForm({
  action,
  testId,
  lead,
}: {
  action: string;
  testId: string;
  /** Draw the "if you do not agree" lead before the link (consent mode). */
  lead: boolean;
}) {
  const { t } = useTranslation("auth");
  return (
    <Form
      method="post"
      action={action}
      className="mt-4 border-border-soft border-t pt-3.5 text-center"
    >
      <p className="m-0 text-fg-faint text-sub">
        {lead ? `${t("legalRevision.signOutLead")} ` : null}
        <button
          type="submit"
          className={cn(
            "coarse-hit-target inline-flex items-center text-fg-muted underline underline-offset-2",
            FOCUS_RING,
          )}
          data-testid={testId}
        >
          {t("legalRevision.signOut")}
        </button>
      </p>
    </Form>
  );
}
