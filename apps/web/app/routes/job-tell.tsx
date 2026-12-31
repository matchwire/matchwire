import {
  ASK_DECLINE_CLUSTER_MIN,
  declineClustersForJob,
  getDb,
  getEffectiveJobBriefRecord,
  getJobBriefRecord,
  getOrgBriefDefaults,
  getOrgBriefDefaultsAtVersion,
  JobBriefProhibitedError,
  JobBriefRefusedError,
  saveJobBrief,
  saveJobBriefOrgOverride,
} from "@matchwire/db";
import {
  type BriefGuideResult,
  declinePatternDraftText,
  displayRequisitionState,
  EMPTY_ORG_BRIEF_DEFAULTS,
  hasDeclinePatternDraft,
  isClosedRequisitionState,
  type JobBriefOrgOverride,
  orgBriefDefaultTargetField,
  requiredSkillNames,
  resolveOrgDefaultInheritance,
  type SupportedLocale,
} from "@matchwire/schema";
import type { TFunction } from "i18next";
import { type CSSProperties, type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { data, Form, Link, useFetcher, useFetchers } from "react-router";
import { checkBriefGuideRateLimit, runBriefGuide } from "../brief-guide.server";
import { BriefGuidePanel } from "../components/brief-guide-panel";
import { entryFormFrame, returnToEntryFormDoor } from "../components/entry-form-door";
import { officeFrequencyJobLabel, salaryLabel } from "../components/job-labels";
import { JobTabsHead } from "../components/job-tabs-head";
import {
  ProfileDirtyBoundary,
  useProfileDirtyState,
  useScopeSend,
} from "../components/profile-dirty-state";
import { jobLocationsLabel } from "../components/location-labels";
import { RewriteHands } from "../components/rewrite-parts";
import { Banner } from "../components/ui/banner";
import { Button } from "../components/ui/button";
import { Chip } from "../components/ui/chip";
import { cn, FOCUS_RING } from "../components/ui/cn";
import { Field } from "../components/ui/field";
import { Textarea } from "../components/ui/input";
import { toast } from "../components/ui/toast";
import { getInstance, getLocale } from "../i18n/i18next.server";
import { formatDate } from "../lib/intl-format";
import { useDeviceTimeZone } from "../lib/use-device-time-zone";
import { loadJobPosting } from "../jobs.server";
import { withOccupationNames } from "../occupation-names.server";
import { briefLintRefusalMessage } from "../lib/brief-lint-copy";
import { parseExpectedVersion } from "../lib/expected-version";
import { useSendFailed } from "../lib/use-send-failed";
import { useInPageSave, usePressedHand } from "../lib/use-in-page-save";
import { useResendTurn, useWriteTurn } from "../lib/write-turn";
import { requireFullStaff } from "../org.server";
import { loadPipelineSummaries } from "../pipeline.server";
import { handleRewriteField } from "../rewrite-action.server";
import type { Route } from "./+types/job-tell";
import { missingJobRedirect } from "../jobs-notice.server";
import { SendFailedBanner } from "../components/ui/send-failed-banner";
import {
  isTransportFailed,
  sendFailedText,
  type TransportFailed,
  guardTransport,
} from "../lib/transport-failure";

/**
 * Private job-brief editor for meeting criteria, decline criteria, salary
 * discretion, and job-specific talking points. Fields remain free text
 * because only the organization agent reads them; they are never published,
 * matched, or shown to candidates. Save replaces the whole brief and permits
 * an all-empty document. The save carries the version the fields were read
 * at as hidden `expectedVersion` (D-391): a brief that moved
 * since the page opened — another save, an import apply, an org-row
 * override — refuses with a 409 in the page banner and writes nothing, never
 * a silent overwrite. Filled or closed seats render refusal instead of the
 * form. A successful save triggers ONE advisory sufficiency-guide run
 * (five fixed points, never blocking); a failed run leaves the saved brief
 * standing and offers a manual re-run.
 */

/**
 * An org-default row's write (replace, suppress, back to inherited): no version carried, the version moved.
 * The action compares the literal itself, so the staff-side dispatch readers can follow it.
 */
const ORG_ROW_ACTION = "save-org-override";

/** The write turn's hands (D-431): the document save, and each org row's one write by row id. */
const SAVE_HAND = "save";
const ORG_ROW_HAND = "org-row:";

/** The four editable brief fields in display order (= `JOB_BRIEF_FIELDS`). */
const TELL_FIELDS = ["meetCriteria", "declineCriteria", "salaryLatitude", "talkingPoints"] as const;

/** The ?draft=1 card's payload — the first firing cluster, or nothing. */
interface TellDraftView {
  /** The exact line appended when staff apply the draft as written. */
  text: string;
  count: number;
  from: string;
  to: string;
}

/**
 * The reflux draft: only under `?draft=1`, the FIRST decline
 * cluster at firing level — threshold reached AND its draft line not already
 * in the rejection criteria. The `viewed` suppression deliberately does NOT apply here:
 * the reader ARRIVES via the report card's viewed navigation, so the report's
 * dedupe must not hide the draft it just pointed at. No cluster at firing
 * level means no card. Show the ordinary form to avoid a misleading draft.
 */
async function loadTellDraft(
  orgContext: { organizationId: string },
  jobId: string,
  declineCriteria: string | null,
  locale: SupportedLocale,
): Promise<TellDraftView | null> {
  const clusters = await declineClustersForJob(getDb(), orgContext, jobId);
  const firing = clusters.find(
    (cluster) =>
      cluster.count >= ASK_DECLINE_CLUSTER_MIN && !hasDeclinePatternDraft(declineCriteria, cluster),
  );
  if (firing === undefined) return null;
  return {
    text: declinePatternDraftText(firing, locale),
    count: firing.count,
    from: firing.from.toISOString(),
    to: firing.to.toISOString(),
  };
}

/** One pinned org-default row as the tell page renders it. */
interface TellOrgRowView {
  id: string;
  field: (typeof TELL_FIELDS)[number];
  categoryLabel: string;
  text: string;
  state: "inherited" | "overridden" | "suppressed";
  overrideText: string | null;
  /** True = the org side revised/removed this row past the pin — the neutral recheck mark. */
  recheck: boolean;
}

/**
 * The provenance read: this job's PINNED org rows with their
 * per-row state. A job that never saved a brief previews the CURRENT
 * document (its first write pins exactly that version). Category labels are
 * resolved server-side so the client needs no cross-namespace lookup.
 */
async function loadTellOrgProvenance(
  orgContext: { organizationId: string },
  jobId: string,
  t: TFunction,
): Promise<{ rows: TellOrgRowView[]; recheckPending: boolean }> {
  const [record, orgCurrent] = await Promise.all([
    getEffectiveJobBriefRecord(getDb(), orgContext, jobId),
    getOrgBriefDefaults(getDb(), orgContext),
  ]);
  const currentDoc = orgCurrent?.doc ?? EMPTY_ORG_BRIEF_DEFAULTS;
  const currentVersion = orgCurrent?.version ?? 0;
  const overrides = record?.orgOverrides ?? {};
  const pinnedDoc =
    record === null
      ? currentDoc
      : await getOrgBriefDefaultsAtVersion(getDb(), orgContext, record.orgDefaultsVersion);
  const recheckPending = record !== null && record.orgDefaultsVersion < currentVersion;
  const inheritance = resolveOrgDefaultInheritance(
    pinnedDoc,
    recheckPending ? currentDoc : pinnedDoc,
    overrides,
  );
  const pendingRowIds = new Set(inheritance.pendingChanges.map((change) => change.rowId));
  const rows = inheritance.rows.map(({ row, override }): TellOrgRowView => {
    const field = orgBriefDefaultTargetField(row.category);
    return {
      id: row.id,
      field,
      categoryLabel: t(`company:companyTell.category.${row.category}`),
      text: row.text,
      state:
        override === null ? "inherited" : "suppressed" in override ? "suppressed" : "overridden",
      overrideText: override !== null && "text" in override ? override.text : null,
      recheck: recheckPending && pendingRowIds.has(row.id),
    };
  });
  return { rows, recheckPending };
}

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

export async function loader({ request, params, context }: Route.LoaderArgs) {
  const session = await requireFullStaff(request, context);
  const { t } = getInstance(context);
  const orgContext = { organizationId: session.organizationId };
  const record = await loadJobPosting(orgContext, session.personId, params.jobId);
  if (record === null) {
    // Missing and cross-organization are indistinguishable: back to the list,
    // which says once that the job was not found.
    throw missingJobRedirect();
  }
  // The four fields and their version come from ONE read: two reads could
  // pair the old fields with a version a save between them already moved.
  const [briefRecord, summaries, orgProvenance] = await Promise.all([
    getJobBriefRecord(getDb(), orgContext, params.jobId),
    loadPipelineSummaries(orgContext, session.personId),
    loadTellOrgProvenance(orgContext, params.jobId, t),
  ]);
  const brief = briefRecord?.brief ?? null;
  const locale = getLocale(context);
  const draftRequested = new URL(request.url).searchParams.get("draft") === "1";
  const draft = draftRequested
    ? await loadTellDraft(orgContext, params.jobId, brief?.declineCriteria ?? null, locale)
    : null;
  // A missing requisition is the implicit open seat (ADR-0089). The loader and
  // authoritative save choke share the display derivation, including an
  // unpublished job with a conversion.
  const summary = summaries.find((candidate) => candidate.jobId === params.jobId);
  const published = record.publishedAt !== null;
  const rawRequisitionState = summary?.requisitionState ?? ("open" as const);
  const hasConvertedHire = (summary?.counts.converted ?? 0) > 0;
  const requisitionState = displayRequisitionState({
    requisitionState: rawRequisitionState,
    published,
    hasConvertedHire,
  });
  return {
    metaTitle: t("jobs:tell.metaTitle"),
    title: record.posting.title,
    // The job summary reads the posting's effective values —
    // the reader is same-organization staff, who already see the whole
    // posting on the Brief tab.
    posting: await withOccupationNames(locale, record.posting),
    published,
    rawRequisitionState,
    hasConvertedHire,
    brief,
    /** The brief version this read saw (0 = none yet) — the save's hidden `expectedVersion`. */
    version: briefRecord?.version ?? 0,
    closed: isClosedRequisitionState(requisitionState),
    orgRows: orgProvenance.rows,
    draft,
  };
}

/**
 * The save: the form's raw strings go straight to `saveJobBrief` — trim and
 * empty→null are the contract's job (`jobBriefInputSchema`, ADR-0065), the
 * surface never re-implements them. Typed refusals map as follows:
 * `job_not_found` (a race past the loader's invisible-join) → 400,
 * `job_closed` (the seat closed between loader and save — the server refusal
 * is the truth, the loader branch is UX) → 409 with the closed copy,
 * `brief_moved` (the brief moved past the page's `expectedVersion`) → 409
 * with the conflict copy; a missing or malformed `expectedVersion` is a bad
 * submission (400), never a conflict — the hidden field is the page's own. The
 * contract's reject (an over-ceiling field, `JOB_BRIEF_FIELD_MAX`) maps to
 * the same generic 400 — a refusal MAPPING, not duplicate validation
 * and never leak a raw ZodError as 500.
 */

/** The contract's reject, without re-validating here (the company.server.ts stance). */
function isZodError(error: unknown): boolean {
  return error !== null && typeof error === "object" && (error as Error).name === "ZodError";
}
export async function action({ request, params, context }: Route.ActionArgs) {
  const session = await requireFullStaff(request, context);
  const { t } = getInstance(context);
  // ADR-0149: every tell verb resolves the job through the gated read first —
  // a forged POST against an invisible assignee-only job gets the same
  // non-leaky 400 as any forged key (the job-room action grammar).
  if (
    (await loadJobPosting(
      { organizationId: session.organizationId },
      session.personId,
      params.jobId,
    )) === null
  ) {
    return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
  }
  const form = await request.formData();
  // Branch the shared rewrite fetcher before
  // the whole-document save (a rewrite POST must never write the brief).
  if (form.get("_action") === "rewrite-field") {
    return handleRewriteField(form, {
      rateLimitKey: `${session.organizationId}:${session.personId}`,
      t,
    });
  }
  // One deviation for one pinned org row: replace / suppress /
  // back-to-inherited, through the ONE override verb — never a document save.
  if (form.get("_action") === "save-org-override") {
    const rowId = String(form.get("rowId") ?? "");
    const mode = String(form.get("mode") ?? "");
    const text = String(form.get("text") ?? "");
    const isNotOverrideMode = mode !== "replace" && mode !== "suppress" && mode !== "inherit";
    if (isNotOverrideMode) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    if (mode === "replace" && text.trim() === "") {
      return data({ error: t("jobs:tell.org.errorRequired") }, { status: 400 });
    }
    const override: JobBriefOrgOverride | null =
      mode === "suppress" ? { suppressed: true } : mode === "inherit" ? null : { text };
    try {
      const { version } = await saveJobBriefOrgOverride(
        getDb(),
        { organizationId: session.organizationId },
        { jobId: params.jobId, rowId, override },
      );
      // The version this write left — the page's document form carries it next.
      return { ok: true as const, org: true as const, version };
    } catch (error) {
      // The composed effective document failed the ADR-0146 gate: the same
      // stable template as the document save — no bypass through overrides.
      if (error instanceof JobBriefProhibitedError) {
        return data({ error: briefLintRefusalMessage(t, error.violations) }, { status: 400 });
      }
      if (error instanceof JobBriefRefusedError) {
        if (error.reason === "job_closed") {
          return data({ error: t("jobs:tell.closed.note") }, { status: 409 });
        }
        if (error.reason === "org_row_not_found") {
          return data({ error: t("jobs:tell.org.rowGone") }, { status: 400 });
        }
        return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
      }
      if (isZodError(error)) {
        return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
      }
      throw error;
    }
  }
  // The advisory guide: reads the SAVED brief, writes nothing. A failure maps
  // to guide-unavailable — the save that triggered it stands untouched.
  if (form.get("_action") === "brief-guide") {
    if (!(await checkBriefGuideRateLimit(`${session.organizationId}:${session.personId}`))) {
      return data({ error: t("jobs:tell.guide.rateLimited") }, { status: 429 });
    }
    try {
      const guide = await runBriefGuide(
        { organizationId: session.organizationId },
        session.personId,
        params.jobId,
        getLocale(context),
      );
      if (guide === null) {
        return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
      }
      return { ok: true as const, guide };
    } catch {
      return data({ error: t("jobs:tell.guide.failed") }, { status: 502 });
    }
  }
  const fieldOf = (name: (typeof TELL_FIELDS)[number]): string | null => {
    const value = form.get(name);
    return typeof value === "string" ? value : null;
  };
  const expectedVersion = parseExpectedVersion(form.get("expectedVersion"));
  if (expectedVersion === null) {
    return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
  }
  const orgContext = { organizationId: session.organizationId };
  let version: number;
  try {
    // The form owns all four fields and saves them whole, over the version it read.
    ({ version } = await saveJobBrief(getDb(), orgContext, {
      jobId: params.jobId,
      expectedVersion,
      brief: {
        meetCriteria: fieldOf("meetCriteria"),
        declineCriteria: fieldOf("declineCriteria"),
        salaryLatitude: fieldOf("salaryLatitude"),
        talkingPoints: fieldOf("talkingPoints"),
      },
    }));
  } catch (error) {
    // The save-time legal gate (ADR-0146): 400 with the stable fixed-template
    // refusal naming each field and flagged expression. The form is controlled
    // state, so the input survives the refusal — rewrite and re-save is the
    // whole recovery path (no override exists).
    if (error instanceof JobBriefProhibitedError) {
      return data({ error: briefLintRefusalMessage(t, error.violations) }, { status: 400 });
    }
    if (error instanceof JobBriefRefusedError) {
      if (error.reason === "job_closed") {
        return data({ error: t("jobs:tell.closed.note") }, { status: 409 });
      }
      if (error.reason === "brief_moved") {
        return data({ error: t("jobs:tell.conflict") }, { status: 409 });
      }
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    if (isZodError(error)) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    throw error;
  }
  // The version this save left: the fields on the page now hold exactly that
  // document, so the next save from this tab claims it.
  return { ok: true as const, version };
}

const LINK_CLASSES = cn("inline-link rounded-input", FOCUS_RING);

/**
 * One pinned org row above its target field: a quiet VALUE with
 * its provenance — inherited (plain text plus the company default label), overridden (chip +
 * this job's text + back-to-inherited), suppressed (the suppression notice +
 * back-to-inherited) — plus the neutral recheck mark linking to the
 * workspace panel (adoption never happens here). Every write goes through
 * the row's own fetcher as `_action=save-org-override`.
 */
function OrgRowLine({
  row,
  jobId,
  onWritten,
  turns,
}: {
  row: TellOrgRowView;
  jobId: string;
  /** This row's write landed and left the brief at `version`. */
  onWritten: (version: number) => void;
  /** The page's one write turn: this row's write waits there while another write of the tab is in flight (D-431). */
  turns: ReturnType<typeof useWriteTurn>;
}) {
  const { t } = useTranslation("jobs");
  const fetcher = useFetcher<{ ok?: true; version?: number; error?: string } | TransportFailed>();
  const written =
    fetcher.data !== undefined && "version" in fetcher.data ? fetcher.data.version : undefined;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the response identity is the trigger; a re-render with the same answer must not report it again.
  useEffect(() => {
    if (written !== undefined) onWritten(written);
  }, [fetcher.data]);
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(row.overrideText ?? row.text);
  const sending = fetcher.state !== "idle";
  // A write of this row waiting its turn wears the row's in-flight face.
  const turnHand = `${ORG_ROW_HAND}${row.id}`;
  // A send the turn starts lands in a later render than the turn's release
  // (the router moves a fetcher in a transition): the row stays in flight
  // across that gap, so the pressed hand keeps its face and the focus.
  // An answer that lands before the in-flight render ends the gap as well.
  const [launched, setLaunched] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new answer is a trigger of its own, even when `sending` reads the same.
  useEffect(() => {
    setLaunched(false);
  }, [sending, fetcher.data]);
  const busy = sending || launched || turns.waitingHand === turnHand;
  // The row's hands share one fetcher: only the pressed one spins and keeps
  // the focus (§8), the others go out of reach.
  const hand = usePressedHand(busy);
  // A row that leaves the page takes its waiting write with it.
  const dropRef = useRef(turns.drop);
  dropRef.current = turns.drop;
  useEffect(() => () => dropRef.current(turnHand), [turnHand]);
  // The open editor's dirty scope: typing marks it through the
  // boundary's input listener; cancel and the written answer (which closes the
  // editor) clear it — a closed editor holds no unsaved face.
  const dirtyState = useProfileDirtyState();
  const scope = `tell-org-${row.id}`;
  const close = () => {
    dirtyState?.markSaved(scope);
    setEditing(false);
  };
  // The closed editor gives the focus back to the door that opened it; when
  // that door is not there (this row's own save keeps it, so only a change
  // made elsewhere at the same time), to the row's first hand that can be
  // pressed. A save keeps the editor open while it is sent — its hand spins
  // and holds the focus — and closes it once the answer says it was written;
  // a refused or cut send leaves the editor, the text and the focus as they
  // were.
  const returnToDoor = () =>
    returnToEntryFormDoor([
      `tell-org-override-${row.id}`,
      () =>
        document.querySelector<HTMLElement>(
          `[data-testid="tell-org-row-${row.id}"] button:not(:disabled)`,
        ),
    ]);
  const saveSent = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the send ending is the trigger; `close` and `returnToDoor` are rebuilt per render over the row's stable id.
  useEffect(() => {
    if (sending || !saveSent.current) return;
    saveSent.current = false;
    if (written === undefined) return;
    close();
    returnToDoor();
  }, [sending]);
  const error =
    fetcher.state === "idle" && fetcher.data !== undefined && "error" in fetcher.data
      ? fetcher.data.error
      : undefined;
  const send = (
    pressed: "seat" | "save",
    mode: "replace" | "suppress" | "inherit",
    value?: string,
  ) => {
    const form = new FormData();
    form.set("_action", ORG_ROW_ACTION);
    form.set("rowId", row.id);
    form.set("mode", mode);
    if (value !== undefined) form.set("text", value);
    hand.press(pressed);
    setLaunched(true);
    if (pressed === "save") saveSent.current = true;
    fetcher.submit(form, { method: "post" });
  };
  // The write leaves now, or waits its turn with what was pressed; a press
  // while another write already waits is not taken (D-424, D-431).
  const submit = (
    pressed: "seat" | "save",
    mode: "replace" | "suppress" | "inherit",
    value?: string,
  ) => {
    const turn = turns.take(turnHand, () => send(pressed, mode, value));
    if (turn === "refused") return;
    hand.press(pressed);
    if (turn === "now") send(pressed, mode, value);
  };
  return (
    <div
      className="flex flex-col gap-1 border-border-soft border-l-2 py-1 pl-3"
      data-testid={`tell-org-row-${row.id}`}
    >
      {row.state === "suppressed" ? (
        <>
          <p className="m-0 text-fg-faint text-sub line-through">{row.text}</p>
          <p className="m-0 text-fg-muted text-meta">{t("tell.org.suppressedNote")}</p>
        </>
      ) : row.state === "overridden" ? (
        <>
          <p className="m-0 flex flex-wrap items-center gap-2 text-body text-fg">
            <Chip tier={2} data-testid={`tell-org-chip-${row.id}`}>
              {t("tell.org.overriddenChip")}
            </Chip>
            <span className="min-w-0">{row.overrideText}</span>
          </p>
          <p className="m-0 text-fg-faint text-meta">
            {t("tell.org.inheritedLabel")}: {row.text}
          </p>
        </>
      ) : (
        <p className="m-0 text-fg-muted text-sub">
          {row.text}
          <span className="ml-2 text-fg-faint text-meta">
            {t("tell.org.inheritedLabel")} · {row.categoryLabel}
          </span>
        </p>
      )}
      {row.recheck ? (
        <p className="m-0 text-fg-muted text-meta" data-testid={`tell-org-recheck-${row.id}`}>
          {t("tell.org.recheckNote")}{" "}
          <Link to={`/jobs/${jobId}/brief`} className={LINK_CLASSES}>
            {t("tell.org.recheckLink")}
          </Link>
        </p>
      ) : null}
      {editing ? (
        <div ref={entryFormFrame} className="flex flex-col gap-2" data-profile-dirty-scope={scope}>
          <Textarea
            rows={2}
            className="max-w-none"
            value={text}
            disabled={busy}
            onChange={(event) => setText(event.target.value)}
            data-testid={`tell-org-edit-${row.id}`}
          />
          <div className="flex gap-1">
            <Button
              type="button"
              variant="solid"
              size="sm"
              busy={hand.pressed === "save"}
              disabled={busy}
              onClick={() => submit("save", "replace", text)}
              data-testid={`tell-org-save-${row.id}`}
            >
              {t("tell.org.saveOverride")}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => {
                close();
                returnToDoor();
              }}
            >
              {t("tell.org.cancel")}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-1">
          {row.state !== "suppressed" ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => setEditing(true)}
              data-testid={`tell-org-override-${row.id}`}
            >
              {t("tell.org.override")}
            </Button>
          ) : null}
          {/* Excluding this job and restoring inheritance
              are the two names of the same hand, so the focus that pressed it
              stays on it when the answer swaps the name (the star's shape). */}
          <Button
            key="seat"
            type="button"
            variant="ghost"
            size="sm"
            busy={hand.pressed === "seat"}
            disabled={busy}
            onClick={() => submit("seat", row.state === "inherited" ? "suppress" : "inherit")}
            data-testid={
              row.state === "inherited"
                ? `tell-org-suppress-${row.id}`
                : `tell-org-revert-${row.id}`
            }
          >
            {row.state === "inherited" ? t("tell.org.suppress") : t("tell.org.revert")}
          </Button>
        </div>
      )}
      {error !== undefined ? (
        <Banner variant="error" data-testid={`tell-org-error-${row.id}`}>
          {error}
        </Banner>
      ) : null}
    </div>
  );
}

/** The route is the dirty boundary; the face inside reads the registry. */
export default function JobTellPage(props: Route.ComponentProps) {
  return (
    <ProfileDirtyBoundary>
      <JobTellFace {...props} />
    </ProfileDirtyBoundary>
  );
}

function JobTellFace({ loaderData, actionData, params }: Route.ComponentProps) {
  const { t, i18n } = useTranslation("jobs");
  const timeZone = useDeviceTimeZone();
  // Controlled state lets rewrite replace or undo text without persisting it.
  // The single explicit form save remains the only write.
  const [values, setValues] = useState<Record<(typeof TELL_FIELDS)[number], string>>(
    () =>
      Object.fromEntries(
        TELL_FIELDS.map((name) => [name, loaderData.brief?.[name] ?? ""]),
      ) as Record<(typeof TELL_FIELDS)[number], string>,
  );
  // The ?draft=1 card stays until staff apply or dismiss it —
  // no persisted draft ledger, recomputed deterministically on the next read.
  const [draft, setDraft] = useState(loaderData.draft);
  // The unsaved mark: any move of `values` off the identity this
  // mount seeded — typing, a rewrite's replace, the accepted draft — marks
  // the `tell` scope; the org rows carry their own. The head's chip reads
  // them all.
  const dirtyState = useProfileDirtyState();
  const seededValues = useRef(values);
  useEffect(() => {
    if (values !== seededValues.current) dirtyState?.markDirty("tell");
  }, [values, dirtyState]);
  const tellScopes = useMemo(
    () => ["tell", ...loaderData.orgRows.map((row) => `tell-org-${row.id}`)],
    [loaderData.orgRows],
  );
  const declineCriteriaRef = useRef<HTMLTextAreaElement>(null);
  // Apply as written: append to the working text (never discard edits in
  // progress), close the card, hand focus to the field, one toast. ZERO
  // server writes — only Save writes the change, and only a
  // save makes the R3 already-written silence take effect.
  const acceptDraft = () => {
    if (draft === null) return;
    const text = draft.text;
    setValues((current) => ({
      ...current,
      declineCriteria:
        current.declineCriteria.trim() === "" ? text : `${current.declineCriteria.trim()}\n${text}`,
    }));
    setDraft(null);
    declineCriteriaRef.current?.focus();
    toast({ title: t("tell.draft.acceptedToast"), dedupeKey: "job-tell-draft-accepted" });
  };
  // Declared before the closed early return to keep hook order stable.
  const guideFetcher = useFetcher<
    { ok?: true; guide?: BriefGuideResult; error?: string } | TransportFailed
  >();
  const runGuide = () => guideFetcher.submit({ _action: "brief-guide" }, { method: "post" });
  // Only a run a person started spins the re-run hand; the run a save starts
  // leaves it out of reach and nothing more.
  const guideHand = usePressedHand(guideFetcher.state !== "idle");
  // The document save rides the page's one fetcher rail: completion
  // toast, no navigation; the typed refusal reports into the Banner below.
  const {
    data: saveData,
    submitSave,
    busy: saveSending,
    isBusy: isSaveSending,
    retry,
  } = useInPageSave<{ ok: true; version: number } | { error: string } | TransportFailed>(
    (result) => ("ok" in result ? { title: t("tell.saved"), dedupeKey: "job-tell-saved" } : null),
  );
  const saved = saveData !== undefined && "ok" in saveData;
  // The org rows' writes carry no version but move it (D-391), so the page's
  // writes take turns: one in flight, at most one waiting (D-424, D-431). A
  // row's send is read through the router until its answer's re-read is done.
  const orgRowsSending = useFetchers().some(
    (fetcher) => fetcher.state !== "idle" && fetcher.formData?.get("_action") === ORG_ROW_ACTION,
  );
  const turns = useWriteTurn(
    !saveSending && !orgRowsSending,
    () => isSaveSending() || orgRowsSending,
  );
  const saveBusy = saveSending || turns.waitingHand === SAVE_HAND;
  /**
   * The document save takes its turn first. A save that waits is this same
   * form submitted again at its turn, so it leaves with the fields and the
   * version the form holds then. A press while the rail itself is sending
   * stays the rail's own to ignore.
   */
  const takeSaveTurn = (event: FormEvent<HTMLFormElement>): boolean => {
    if (isSaveSending()) return true;
    const form = event.currentTarget;
    const turn = turns.take(SAVE_HAND, () => {
      if (form.isConnected) form.requestSubmit();
    });
    if (turn !== "now") event.preventDefault();
    return turn === "now";
  };
  // The version the four fields stand on: seeded with them from the
  // same read and, like them, never taken from a later re-read — any re-read
  // (the settings modal's saves, a rewrite, a guide run) would otherwise move
  // it past text the fields never showed. Only this tab's own writes move it,
  // to the version the server says they left.
  const [readVersion, setReadVersion] = useState(loaderData.version);
  useEffect(() => {
    if (saveData !== undefined && "ok" in saveData) setReadVersion(saveData.version);
  }, [saveData]);
  // The `tell` scope follows the rail with the candidate's revision check:
  // the fields keep their text across the flight, so what was typed during
  // it stays unsaved after the ok.
  const tellSend = useScopeSend("tell", true);
  const { settled: settleTell } = tellSend;
  useEffect(() => {
    if (saveData !== undefined) settleTell("ok" in saveData);
  }, [saveData, settleTell]);
  // One automatic run per successful save (the rail's response identity marks
  // a save); further runs stay on the manual re-run button. The no-JS post
  // reloads the page and, as before the rail, starts no automatic run.
  // biome-ignore lint/correctness/useExhaustiveDependencies: saveData identity IS the trigger; runGuide/saved would re-fire on unrelated renders.
  useEffect(() => {
    if (saved) runGuide();
  }, [saveData]);
  // A filled/closed seat gets a refusal instead of the form, keeping all
  // fields and the save button structurally unavailable.
  // A save cut off before the verdict keeps every field's text (D-248) — read
  // before the closed face's early return (hook order).
  const sendFailed = useSendFailed(saveData ?? actionData, [guideFetcher.data]);
  // Retry in the banner follows the same path as Save (D-449).
  const resendTurn = useResendTurn(turns, { retry, isBusy: isSaveSending }, sendFailed !== null);
  if (loaderData.closed) {
    return (
      <main className="mx-auto w-full max-w-shell p-6">
        <div className="mx-auto w-full max-w-shell">
          <JobTabsHead
            jobId={params.jobId}
            title={loaderData.title}
            facts={{
              requisitionState: loaderData.rawRequisitionState,
              published: loaderData.published,
              hasConvertedHire: loaderData.hasConvertedHire,
            }}
            active="tell"
          />
          <div data-testid="tell-closed">
            <p className="m-0 text-body text-fg">{t("tell.closed.note")}</p>
          </div>
        </div>
      </main>
    );
  }

  // The rail's response outranks actionData in both directions: a later rail
  // save clears a banner left by an earlier no-JS post.
  const resultSource = saveData ?? actionData;
  const error = resultSource !== undefined && "error" in resultSource ? resultSource.error : null;
  // The guide panel appears once a save has triggered (or a re-run is in
  // flight); its failure never touches the saved state.
  const guideVisible = guideFetcher.state !== "idle" || guideFetcher.data !== undefined;
  const guideResult =
    guideFetcher.data !== undefined && "guide" in guideFetcher.data
      ? guideFetcher.data.guide
      : null;
  // A guide run cut off before the server answered says so in the panel, whose
  // re-run hand is the retry (D-248: the pressed hand is the retry).
  const guideError =
    guideFetcher.state !== "idle" || guideFetcher.data === undefined
      ? null
      : isTransportFailed(guideFetcher.data)
        ? sendFailedText(t, guideFetcher.data)
        : "error" in guideFetcher.data
          ? (guideFetcher.data.error ?? null)
          : null;
  return (
    <main className="mx-auto w-full max-w-shell p-6">
      {/* The 5-tab vessel with the writing column at reading width (720)
        and the job summary beside it — the hand that writes the
        instructions sees what the instructions are about (R5). */}
      <div className="mx-auto w-full max-w-shell">
        <JobTabsHead
          jobId={params.jobId}
          title={loaderData.title}
          facts={{
            requisitionState: loaderData.rawRequisitionState,
            published: loaderData.published,
            hasConvertedHire: loaderData.hasConvertedHire,
          }}
          active="tell"
          editingScopes={tellScopes}
        />
        <p className="m-0 mb-3.5 text-body text-fg-muted" data-testid="tell-lead">
          {t("tell.lead")}
        </p>
        <div
          className="grid grid-cols-1 items-start justify-start gap-6 min-[1001px]:grid-cols-(--tell-cols)"
          style={{ "--tell-cols": "minmax(0,720px) 380px" } as CSSProperties}
        >
          <div className="flex min-w-0 flex-col">
            {error !== null ? (
              <Banner variant="error" className="mb-4" data-testid="tell-error">
                {error}
              </Banner>
            ) : null}
            {sendFailed !== null ? (
              <SendFailedBanner
                className="mb-4"
                retry={
                  sendFailed === "own"
                    ? { send: resendTurn.resend, busy: resendTurn.busy(saveSending) }
                    : undefined
                }
              />
            ) : null}
            {guideVisible ? (
              <BriefGuidePanel
                running={guideFetcher.state !== "idle"}
                guide={guideResult ?? null}
                error={guideError}
                rerunPressed={guideHand.pressed !== null}
                onRerun={() => {
                  guideHand.press("rerun");
                  runGuide();
                }}
              />
            ) : null}
            <Form
              method="post"
              className="flex flex-col gap-4 rounded-card border border-border-soft bg-surface p-5 shadow-card"
              onSubmit={(event) => {
                // The Banner's resend is this save again, and waits
                // the turn this press took (D-449).
                const form = event.currentTarget;
                if (takeSaveTurn(event) && submitSave(event, { onResend: tellSend.sent })) {
                  tellSend.sent();
                  resendTurn.sent({ hand: SAVE_HAND, form, carriesVersion: true });
                }
              }}
            >
              {/* The version the fields stand on (D-391): a refused tab keeps
                refusing until reload, while this tab's own writes move it (a tab
                never trips its own lock). */}
              <input type="hidden" name="expectedVersion" value={readVersion} />
              {loaderData.orgRows.length > 0 ? (
                // The R11 inheritance sentence, once for the whole block: what these
                // rows are, and where each kind of change belongs.
                <p className="m-0 text-fg-muted text-sub" data-testid="tell-org-semantics">
                  {t("tell.org.sectionNote")}{" "}
                  <Link
                    to="/company/tell"
                    className={LINK_CLASSES}
                    data-testid="tell-org-defaults-link"
                  >
                    {t("tell.org.editDefaultsLink")}
                  </Link>
                </p>
              ) : null}
              {TELL_FIELDS.map((name) => (
                <div key={name} className="flex flex-col gap-2">
                  {loaderData.orgRows.some((row) => row.field === name) ? (
                    <div className="flex flex-col gap-1" data-testid={`tell-org-block-${name}`}>
                      {loaderData.orgRows
                        .filter((row) => row.field === name)
                        .map((row) => (
                          <OrgRowLine
                            key={row.id}
                            row={row}
                            jobId={params.jobId}
                            onWritten={setReadVersion}
                            turns={turns}
                          />
                        ))}
                    </div>
                  ) : null}
                  {name === "declineCriteria" && draft !== null ? (
                    // The reflux draft card, directly above its
                    // target field. Staff edit directly below the card, so there is
                    // no separate edit-and-apply action (mock draftActs).
                    <div
                      className="rounded-card border border-border-soft bg-surface-2 p-4"
                      data-testid="tell-draft"
                    >
                      <p className="m-0 mb-1.5 font-semibold text-fg-muted text-meta">
                        {t("tell.draft.kicker")}
                      </p>
                      <p className="m-0 mb-2 border-border border-l-2 pl-2.5 text-body text-fg">
                        {draft.text}
                      </p>
                      <p
                        className="m-0 mb-2.5 text-fg-faint text-sub"
                        data-testid="tell-draft-source"
                      >
                        {t("tell.draft.source", {
                          n: draft.count,
                          from: formatDate(new Date(draft.from), timeZone, i18n.language, {
                            month: "numeric",
                            day: "numeric",
                          }),
                          to: formatDate(new Date(draft.to), timeZone, i18n.language, {
                            month: "numeric",
                            day: "numeric",
                          }),
                        })}{" "}
                        <Link
                          to={`/jobs/${params.jobId}/pipeline`}
                          className={LINK_CLASSES}
                          data-testid="tell-draft-records-link"
                        >
                          {t("tell.draft.recordsLink")}
                        </Link>
                      </p>
                      <div className="flex flex-wrap gap-2">
                        <Button
                          type="button"
                          variant="solid"
                          size="sm"
                          onClick={acceptDraft}
                          data-testid="tell-draft-accept"
                        >
                          {t("tell.draft.accept")}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => setDraft(null)}
                          data-testid="tell-draft-dismiss"
                        >
                          {t("tell.draft.dismiss")}
                        </Button>
                      </div>
                    </div>
                  ) : null}
                  <Field
                    label={t(`tell.field.${name}.label`)}
                    hint={
                      name === "meetCriteria"
                        ? t("tell.field.meetCriteria.hint")
                        : name === "salaryLatitude"
                          ? t("tell.field.salaryLatitude.hint")
                          : undefined
                    }
                  >
                    <Textarea
                      name={name}
                      rows={3}
                      className="max-w-none"
                      value={values[name]}
                      onChange={(event) =>
                        setValues((current) => ({ ...current, [name]: event.target.value }))
                      }
                      placeholder={t(`tell.field.${name}.placeholder`)}
                      data-testid={`tell-field-${name}`}
                      ref={name === "declineCriteria" ? declineCriteriaRef : undefined}
                    />
                  </Field>
                  {/* Rewrite and undo stay client-only until the explicit save. */}
                  <RewriteHands
                    field={`job.tell.${name}`}
                    value={values[name]}
                    onReplace={(next) => setValues((current) => ({ ...current, [name]: next }))}
                    action={`/jobs/${params.jobId}/tell`}
                    testId={`tell-rewrite-${name}`}
                  />
                </div>
              ))}
              <div>
                <Button
                  type="submit"
                  variant="solid"
                  busy={saveBusy}
                  disabled={saveBusy}
                  data-testid="tell-save"
                >
                  {t("tell.save")}
                </Button>
              </div>
            </Form>
          </div>
          <TellEssentialsRail posting={loaderData.posting} jobId={params.jobId} />
        </div>
      </div>
    </main>
  );
}

/**
 * The job summary shows the posting's read-only
 * effective values — role, salary, location and skills — so the criteria are written
 * with the posting in view. Staff edit the posting on the Brief tab.
 */
function TellEssentialsRail({
  posting,
  jobId,
}: {
  posting: Route.ComponentProps["loaderData"]["posting"];
  jobId: string;
}) {
  const { t, i18n } = useTranslation("jobs");
  const locale = i18n.language;
  const occupation = posting.occupations?.[0];
  const salary = salaryLabel(t, posting.baseSalary, locale);
  const office = officeFrequencyJobLabel(t, posting);
  const locationLine = [jobLocationsLabel(t, locale, posting), office]
    .filter((part): part is string => part !== null)
    .join(t("brief.listSeparator"));
  const skills = requiredSkillNames(posting);
  return (
    <aside className="flex flex-col gap-4">
      <div
        className="rounded-card border border-border-soft bg-surface p-5 shadow-card"
        data-testid="tell-essentials"
      >
        <p className="m-0 font-semibold text-fg-muted text-meta">{t("tell.essentials.heading")}</p>
        <dl className="m-0 mt-3 grid grid-cols-3 gap-x-3 gap-y-1.5 text-sub">
          <dt className="col-span-1 text-fg-muted">{t("tell.essentials.occupation")}</dt>
          <dd className="col-span-2 m-0 text-fg">{occupation?.name ?? posting.title}</dd>
          {salary !== null ? (
            <>
              <dt className="col-span-1 text-fg-muted">{t("tell.essentials.salary")}</dt>
              <dd className="col-span-2 m-0 text-fg">{salary}</dd>
            </>
          ) : null}
          {locationLine !== "" ? (
            <>
              <dt className="col-span-1 text-fg-muted">{t("tell.essentials.location")}</dt>
              <dd className="col-span-2 m-0 text-fg">{locationLine}</dd>
            </>
          ) : null}
          {skills.length > 0 ? (
            <>
              <dt className="col-span-1 text-fg-muted">{t("tell.essentials.skills")}</dt>
              <dd className="col-span-2 m-0 text-fg">{skills.join(t("brief.listSeparator"))}</dd>
            </>
          ) : null}
        </dl>
        <p className="m-0 mt-3 text-fg-faint text-sub">
          {t("tell.essentials.note")}{" "}
          <Link
            to={`/jobs/${jobId}/brief`}
            className={LINK_CLASSES}
            data-testid="tell-essentials-brief-link"
          >
            {t("tell.essentials.briefLink")}
          </Link>
        </p>
      </div>
    </aside>
  );
}

// The staff settings modal opens over this route: a `?settings=`-only URL
// move (open/close/tab switch) re-runs no loader here.
export { shouldRevalidateIgnoringSettings as shouldRevalidate } from "../lib/settings-revalidate";

/** A send cut off before the server's verdict stays in the face (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
