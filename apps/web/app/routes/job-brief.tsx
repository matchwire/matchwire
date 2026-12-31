import {
  JobPostingRefusedError,
  setJobAssigneeOnly,
  adoptOrgBriefDefaults,
  ASSESSMENT_RUN_LOCALE,
  approveBriefRevisionProposal,
  type BriefRevisionEvidenceEntry,
  BriefRevisionRefusedError,
  countJobFitReadings,
  dismissBriefRevisionProposal,
  getBriefRevisionProposal,
  getDb,
  getEffectiveJobBriefRecord,
  getJobBrief,
  getJobBriefRecord,
  getJobPeople,
  getOrgBriefDefaults,
  getOrgBriefDefaultsAtVersion,
  JobBriefProhibitedError,
  JobBriefRefusedError,
  JobStaffRefusedError,
  resolveBriefRevisionEvidence,
  saveJobPeople,
} from "@matchwire/db";
import {
  composeEffectiveJobBrief,
  displayRequisitionState,
  EMPTY_ORG_BRIEF_DEFAULTS,
  isClosedRequisitionState,
  JOB_BRIEF_FIELDS,
  type JobPosting,
  jobPostingWriteSchema,
  pruneOrgOverrides,
  resolveOrgDefaultInheritance,
  type SaveJobPeopleInput,
  saveJobPeopleInputSchema,
  UUID_PATTERN,
} from "@matchwire/schema";
import type { TFunction } from "i18next";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  data,
  Link,
  redirect,
  useFetcher,
  useLocation,
  useNavigate,
  useNavigation,
} from "react-router";
import { z } from "zod";
import {
  applyBriefImportEntry,
  connectorSearchFailure,
  jobBriefImportApplySchema,
  jobImportResolveSchema,
  jobImportReviewCurrent,
  loadConnectorLanes,
  loadJobImportTray,
  parseConnectorPickEntries,
  registerOrgImportErrorLabel,
  registerOrgImports,
  removeOrgImportSource,
  resolveJobImportEntry,
  retryFailedOrgImportSource,
  searchConnectorSourcesFromForm,
} from "../company-import.server";
import { loadCompanyDoc } from "../company.server";
import {
  addConditionsForJob,
  deleteConditionForJob,
  type JobConditionRefusal,
  loadJobConditionRows,
  restoreConditionForJob,
  toggleConditionForJob,
} from "../job-conditions.server";
import { peopleOptions } from "../people-options.server";
import { BriefRevisionPanel, type BriefRevisionView } from "../components/brief-revision-panel";
import { requestDraftDiscard } from "../components/draft-discard-sender";
import { ImportRail } from "../components/import-rail";
import { JobConditionsSettings } from "../components/job-conditions-settings";
import { JobExternalPublicationSettings } from "../components/job-external-publication-settings";
import { externalPublicationRefusalText } from "../components/job-labels";
import { OrgDefaultsPanel, type OrgDefaultsPanelView } from "../components/org-defaults-panel";
import { JobPostingEditor, type SaveResult } from "../components/job-posting-editor";
import { JobTabsHead } from "../components/job-tabs-head";
import {
  ProfileDirtyBoundary,
  useProfileDirtyState,
  useScopeSend,
} from "../components/profile-dirty-state";
import { requisitionStateLabel } from "../components/pipeline-labels";
import { cn, STANDALONE_LINK_CLASSES } from "../components/ui/cn";
import { toast, UNDO_TOAST_MS } from "../components/ui/toast";
import { type ImportBody, ImportBodyRefusedError, withImportBody } from "../import-body.server";
import { getInstance, getLocale } from "../i18n/i18next.server";
import { withOccupationNames } from "../occupation-names.server";
import {
  externalPublicationInstantsFromForm,
  grantExternalPublicationForJob,
  loadJobExternalPublication,
  publicWebOrigin,
  withdrawExternalPublicationForJob,
} from "../job-external-publication.server";
import { translateJobPostingIssues } from "../job-posting-issue-messages.server";
import {
  discardDraftPosting,
  loadJobPosting,
  savePosting,
  beginPostingOperation,
  setPostingPublished,
  viewerOrganizationName,
} from "../jobs.server";
import { briefLintRefusalMessage, jobConditionsLintRefusalMessage } from "../lib/brief-lint-copy";
import { useInPageSave } from "../lib/use-in-page-save";
import { useRebuiltHand } from "../components/ui/rebuilt-hand-focus";
import { landingOptions } from "../components/landing-focus";
import { useSendFailed } from "../lib/use-send-failed";
import { useImportPoll } from "../lib/import-poll";
import { keepThroughTimedReread } from "../lib/timed-reread";
import { createTitleSuggestionCarry } from "../lib/title-suggestion-carry";
import { loadOrgMembers, requireFullStaff } from "../org.server";
import { loadPipelineSummaries } from "../pipeline.server";
import { parseJsonObject } from "../profile-entries.server";
import { handleRewriteField } from "../rewrite-action.server";
import type { Route } from "./+types/job-brief";
import { missingJobRedirect } from "../jobs-notice.server";
import { SendFailedBanner } from "../components/ui/send-failed-banner";
import { isTransportFailed, type TransportFailed, guardTransport } from "../lib/transport-failure";

/**
 * Job-content workspace combining the published posting, assigned people,
 * delegation, and consequence rail. One save performs posting then people
 * writes. Posting version conflict returns 409 before people can be written.
 */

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
  const [
    people,
    brief,
    members,
    organizationName,
    company,
    summaries,
    connectors,
    jobConditionRows,
    externalPublication,
  ] = await Promise.all([
    getJobPeople(getDb(), orgContext, params.jobId),
    getJobBrief(getDb(), orgContext, params.jobId),
    loadOrgMembers(orgContext),
    viewerOrganizationName(orgContext),
    loadCompanyDoc(orgContext),
    loadPipelineSummaries(orgContext, session.personId),
    loadConnectorLanes(orgContext),
    // The registered conditions — one gated read, closed jobs included (the page just
    // does not draw the section on the replacement face).
    loadJobConditionRows(orgContext, session.personId, params.jobId),
    // The internet listing (ADR-0082): the stored permission and the content's
    // readiness beside the market publication card; the same replacement-face rule.
    loadJobExternalPublication(orgContext, session.personId, record, publicWebOrigin(request)),
  ]);
  // The review judges candidates against the stored posting + brief, so it
  // waits for both.
  const importTray = await loadJobImportTray(
    orgContext,
    params.jobId,
    jobImportReviewCurrent(record.posting, brief),
  );
  const revision = await loadBriefRevisionView(orgContext, params.jobId);
  const orgDefaults = await loadOrgDefaultsView(orgContext, params.jobId, t);
  // A missing requisition is the implicit open seat (ADR-0089). The loader uses
  // the same display derivation as the authoritative save choke, including an
  // unpublished job with a conversion.
  const summary = summaries.find((candidate) => candidate.jobId === params.jobId);
  const rawRequisitionState = summary?.requisitionState ?? ("open" as const);
  const hasConvertedHire = (summary?.counts.converted ?? 0) > 0;
  const requisitionState = displayRequisitionState({
    requisitionState: rawRequisitionState,
    published: record.publishedAt !== null,
    hasConvertedHire,
  });
  return {
    metaTitle: t("jobs:brief.metaTitle"),
    requisitionState,
    // The head chip's ledger-shared fold takes the RAW facts.
    rawRequisitionState,
    hasConvertedHire,
    closed: isClosedRequisitionState(requisitionState),
    importTray,
    connectors,
    revision,
    orgDefaultsPanel: orgDefaults.panel,
    tellOrgLine: orgDefaults.tellOrgLine,
    posting: await withOccupationNames(getLocale(context), record.posting),
    version: record.version,
    publishedAt: record.publishedAt?.toISOString() ?? null,
    assigneeOnly: record.assigneeOnly,
    viewerPersonId: session.personId,
    people,
    tellFilled: [
      brief?.meetCriteria,
      brief?.declineCriteria,
      brief?.salaryLatitude,
      brief?.talkingPoints,
    ].filter((field) => field != null).length,
    memberOptions: await peopleOptions(members),
    organizationName,
    companyIntro: company.doc.intro,
    jobConditionRows,
    externalPublication,
  };
}

/**
 * The pending proposal as the panel renders it, or `null` when
 * nothing is pending (the section stays absent — no standing empty state).
 * Evidence refs resolve to their surviving source rows; erased refs degrade
 * to a count. The impact line carries the REAL number of judged pairs and
 * their current readings — never a predicted movement.
 */
async function loadBriefRevisionView(
  orgContext: { organizationId: string },
  jobId: string,
): Promise<BriefRevisionView | null> {
  const proposal = await getBriefRevisionProposal(getDb(), orgContext, jobId);
  if (proposal === null || proposal.status !== "pending") return null;
  const refs = [...new Set(proposal.payload.items.flatMap((item) => item.evidenceRefs))];
  const [briefRecord, entries, impact] = await Promise.all([
    getJobBriefRecord(getDb(), orgContext, jobId),
    resolveBriefRevisionEvidence(getDb(), orgContext, { jobId, ids: refs }),
    countJobFitReadings(getDb(), orgContext, jobId),
  ]);
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  return {
    proposalId: proposal.id,
    generationLocale: ASSESSMENT_RUN_LOCALE,
    briefMoved: briefRecord === null || briefRecord.version !== proposal.briefVersion,
    impact,
    items: proposal.payload.items.map((item) => {
      // Keep the resolver's order and the last row if both sources share an ID.
      const itemRefs = new Set(item.evidenceRefs);
      const resolved = entries.filter(
        (entry) => itemRefs.has(entry.id) && byId.get(entry.id) === entry,
      );
      return {
        id: item.id,
        kind: item.kind,
        currentText: item.currentText,
        proposedText: item.proposedText,
        rationale: item.rationale,
        evidence: {
          declineCount: resolved.filter((entry) => entry.source === "decline").length,
          evaluationCount: resolved.filter((entry) => entry.source === "evaluation").length,
          missingCount: item.evidenceRefs.length - resolved.length,
          entries: resolved.map((entry: BriefRevisionEvidenceEntry) => ({
            id: entry.id,
            source: entry.source,
            label: entry.source === "decline" ? entry.kind : entry.grade,
            note: entry.note,
            date: entry.occurredAt.toISOString().slice(0, 10),
          })),
        },
      };
    }),
  };
}

/**
 * The org-defaults recheck view: the panel EXISTS only while
 * this job's pin sits behind the current defaults version; otherwise the
 * section is absent (never an empty state). The impact line rides only when
 * adopting would really change the composed effective document — pin-only
 * catch-ups announce nothing. The tell-card line states the standing
 * inheritance (rows inherited + overrides) whenever any pinned row exists.
 */
async function loadOrgDefaultsView(
  orgContext: { organizationId: string },
  jobId: string,
  t: TFunction,
): Promise<{ panel: OrgDefaultsPanelView | null; tellOrgLine: string | null }> {
  const [jobBriefRecord, orgCurrent] = await Promise.all([
    getEffectiveJobBriefRecord(getDb(), orgContext, jobId),
    getOrgBriefDefaults(getDb(), orgContext),
  ]);
  const currentDoc = orgCurrent?.doc ?? EMPTY_ORG_BRIEF_DEFAULTS;
  const currentVersion = orgCurrent?.version ?? 0;
  const overrides = jobBriefRecord?.orgOverrides ?? {};
  // A job that never saved a brief previews the CURRENT document — its first
  // write pins exactly that version, so the preview is honest.
  const isBriefNeverSaved = jobBriefRecord === null;
  const pinnedDoc = isBriefNeverSaved
    ? currentDoc
    : await getOrgBriefDefaultsAtVersion(getDb(), orgContext, jobBriefRecord.orgDefaultsVersion);
  const tellOrgLine =
    pinnedDoc.rows.length === 0
      ? null
      : t("jobs:brief.orgDefaults.inheritLine", {
          n: String(pinnedDoc.rows.length),
          m: String(Object.keys(overrides).length),
        });
  if (isBriefNeverSaved || jobBriefRecord.orgDefaultsVersion >= currentVersion) {
    return { panel: null, tellOrgLine };
  }
  const inheritance = resolveOrgDefaultInheritance(pinnedDoc, currentDoc, overrides);
  const nextEffective = composeEffectiveJobBrief(
    currentDoc,
    pruneOrgOverrides(currentDoc, overrides),
    jobBriefRecord.brief,
  );
  const effectiveChanges = JOB_BRIEF_FIELDS.some(
    (field) => nextEffective[field] !== jobBriefRecord.effective[field],
  );
  const impact = effectiveChanges ? await countJobFitReadings(getDb(), orgContext, jobId) : null;
  return {
    panel: {
      toVersion: currentVersion,
      changes: inheritance.pendingChanges.map((change) => ({
        kind: change.kind,
        rowId: change.rowId,
        categoryLabel: t(`company:companyTell.category.${change.category}`),
        currentText: change.currentText,
        nextText: change.nextText,
        unaffected: change.unaffectedByOverride,
      })),
      effectiveChanges,
      impact,
    },
    tellOrgLine,
  };
}

function parsePeople(raw: FormDataEntryValue | null): SaveJobPeopleInput | null {
  const parsed = saveJobPeopleInputSchema.safeParse(parseJsonObject(raw));
  return parsed.success ? parsed.data : null;
}

/**
 * The revision-decision payload: ids ONLY — the applied text always
 * recomputes from the STORED payload inside the choke, so a forged
 * submission cannot smuggle content (the apply-brief-import stance).
 * Zero selected items refuses here (400) before the choke's own guard.
 */
const briefRevisionDecisionSchema = z.strictObject({
  proposalId: z.uuid(),
  itemIds: z.array(z.string().min(1).max(64)).min(1),
});

/** Maps the revision choke's typed refusals to stable responses — the lint gate reuses the template. */
function briefRevisionRefusalResponse(error: unknown, t: TFunction) {
  if (error instanceof BriefRevisionRefusedError) {
    if (error.reason === "brief_moved") {
      return data({ error: t("jobs:brief.revision.moved") }, { status: 409 });
    }
    if (error.reason === "items_empty") {
      return data({ error: t("jobs:brief.revision.itemsEmpty") }, { status: 400 });
    }
    // proposal_not_found (invisible and already-decided alike — no oracle).
    return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
  }
  if (error instanceof JobBriefProhibitedError) {
    // A lexicon revised after generation: the stable ADR-0146 refusal; the
    // proposal stays pending and the human unchecks the violating item.
    return data({ error: briefLintRefusalMessage(t, error.violations) }, { status: 400 });
  }
  if (error instanceof JobBriefRefusedError) {
    if (error.reason === "job_closed") {
      return data({ error: t("jobs:brief.closed.note") }, { status: 409 });
    }
    return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
  }
  throw error;
}

/** Maps the assignee-only toggle's typed refusals to one field-level message (ADR-0149). */
function assigneeOnlyErrorMessage(t: TFunction, reason: JobPostingRefusedError["reason"]): string {
  switch (reason) {
    case "not_assignee":
      return t("jobs:brief.people.assigneeOnlyDisabledReason");
    case "no_active_owner":
      return t("jobs:brief.people.error.assigneeOnlyNoActiveOwner");
    default:
      return t("common:error.invalidSubmission");
  }
}

/** Maps typed people-assignment refusals to one field-level message. */
function peopleErrorMessage(t: TFunction, reason: JobStaffRefusedError["reason"]): string {
  switch (reason) {
    case "not_org_member":
      return t("jobs:brief.people.error.notOrgMember");
    case "not_full_staff":
      return t("jobs:brief.people.error.notFullStaff");
    case "job_not_found":
      return t("common:error.invalidSubmission");
  }
}

/**
 * Maps the job-conditions choke's typed refusals to the section's Banner copy. The four
 * user-caused refusals carry their own sentence; `prohibited_criteria` is the ADR-0146 refusal in the
 * brief's own frame; everything else (invisible job, missing row, a switch on a non-auto row, a snapshot
 * the web boundary did not sign) is the non-leaky invalid-submission line — no existence oracle.
 */
function jobConditionErrorText(t: TFunction, refusal: JobConditionRefusal): string {
  switch (refusal.refused) {
    case "prohibited_criteria":
      return jobConditionsLintRefusalMessage(t, refusal.hits);
    case "rows_limit":
      return t("jobs:conditions.error.rowsLimit");
    case "text_too_long":
      return t("jobs:conditions.error.textTooLong");
    case "empty_input":
      return t("jobs:conditions.error.emptyInput");
    case "classification_failed":
      return t("jobs:conditions.error.classificationFailed");
    default:
      return t("common:error.invalidSubmission");
  }
}

/**
 * Reparses assembled content with the canonical schema, overwrites organization
 * name from organization state, saves through the posting choke, then replaces people
 * assignments. Posting conflict occurs before the people write. Publish also
 * makes the job visible — publication is the whole permission for the
 * organization's outward moves — before redirecting to the room. Unpublish changes visibility without changing
 * content.
 */
export async function action(args: Route.ActionArgs) {
  const session = await requireFullStaff(args.request, args.context);
  try {
    return await withImportBody(args.request, (body) => actionOn(args, session, body));
  } catch (error) {
    if (!(error instanceof ImportBodyRefusedError)) throw error;
    const { t } = getInstance(args.context);
    return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
  }
}

/** The action over a body already read: its text fields, and its files still in the temp area. */
async function actionOn(
  { request, params, context: routerContext }: Route.ActionArgs,
  session: Awaited<ReturnType<typeof requireFullStaff>>,
  { form, files, filesBeyondBatch }: ImportBody,
) {
  const { t } = getInstance(routerContext);
  const orgContext = { organizationId: session.organizationId };
  if (!UUID_PATTERN.test(params.jobId)) {
    return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
  }
  // ADR-0149: every verb on this route resolves the job through the gated
  // read first — a forged POST against an invisible assignee-only job gets
  // the same non-leaky 400 as any forged key (the job-room action grammar);
  // navigations keep landing on the loader's replacement arm.
  const gatedRecord = await loadJobPosting(orgContext, session.personId, params.jobId);
  if (gatedRecord === null) {
    return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
  }

  // The shared import rail posts `_action`; the workspace's own verbs keep
  // `intent`, and every import stays scoped to this job id.
  const importAction = String(form.get("_action") ?? "");
  // The picker's search shares this route's jobs:manage gate; results are never persisted.
  if (importAction === "connector-search") {
    const result = await searchConnectorSourcesFromForm(orgContext, session.personId, form);
    if (result === null) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    if (!result.ok) {
      const failure = connectorSearchFailure(t, result);
      return data({ error: failure.message }, { status: failure.status });
    }
    return { ok: true as const, results: result.results };
  }
  if (importAction === "register-imports") {
    const urls = form.getAll("url").map((value) => String(value));
    const pastes = form.getAll("paste").map((value) => String(value));
    const connectors = parseConnectorPickEntries(form.getAll("connector"));
    if (connectors === null) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    let result: Awaited<ReturnType<typeof registerOrgImports>>;
    try {
      result = await registerOrgImports(orgContext, session.personId, {
        jobId: params.jobId,
        urls,
        files,
        filesBeyondBatch,
        pastes,
        connectors,
      });
    } catch (error) {
      // The choke refuses a job outside this organization (indistinguishable from
      // missing) with a RangeError — a forged POST maps to 400, never 500.
      if (error instanceof RangeError) {
        return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
      }
      throw error;
    }
    if (!result.ok) {
      return data(
        { error: registerOrgImportErrorLabel(t, result) },
        { status: result.error === "rate_limited" ? 429 : 400 },
      );
    }
    return { ok: true as const, registered: result.registered };
  }
  if (importAction === "delete-import-source") {
    const sourceId = String(form.get("sourceId") ?? "");
    if (!UUID_PATTERN.test(sourceId)) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    await removeOrgImportSource(orgContext, { jobId: params.jobId, sourceId });
    return { ok: true as const };
  }
  // Re-queue one failed row of THIS job's face (its stored `ref` is re-read).
  // The choke refuses non-failed rows and rows on another face; both surface
  // as the same 400 so a forged id learns nothing.
  if (importAction === "retry-import-source") {
    const sourceId = String(form.get("sourceId") ?? "");
    if (!UUID_PATTERN.test(sourceId)) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const retried = await retryFailedOrgImportSource(orgContext, {
      jobId: params.jobId,
      sourceId,
    });
    if (!retried) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    return { ok: true as const };
  }
  // The shared rewrite seam runs inside this route's
  // requireFullStaff gate; returns text only, persists nothing.
  if (importAction === "rewrite-field") {
    return handleRewriteField(form, {
      rateLimitKey: `${session.organizationId}:${session.personId}`,
      t,
    });
  }
  if (importAction === "resolve-import-entries") {
    const parsed = jobImportResolveSchema.safeParse({
      sourceId: String(form.get("sourceId") ?? ""),
      entryKey: String(form.get("entryKey") ?? ""),
      resolution: String(form.get("resolution") ?? ""),
    });
    if (!parsed.success) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    await resolveJobImportEntry(orgContext, params.jobId, parsed.data);
    return { ok: true as const };
  }
  // Server-side brief apply: keys only — the value recomputes from stored
  // drafts and lands through the saveJobBrief choke.
  if (importAction === "apply-brief-import") {
    const parsed = jobBriefImportApplySchema.safeParse({
      sourceId: String(form.get("sourceId") ?? ""),
      entryKey: String(form.get("entryKey") ?? ""),
    });
    if (!parsed.success) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const outcome = await applyBriefImportEntry(
      orgContext,
      session.personId,
      params.jobId,
      parsed.data,
      t("import:review.questionPrefix"),
    );
    if ("closed" in outcome) {
      return data({ error: t("jobs:brief.closed.note") }, { status: 409 });
    }
    if ("invalid" in outcome) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    // The save-time legal gate (ADR-0146): the same stable refusal as the
    // tell save; the entry stays unconsumed in the tray (exclusion is the
    // human's own act).
    if ("prohibited" in outcome) {
      return data({ error: briefLintRefusalMessage(t, outcome.prohibited) }, { status: 400 });
    }
    return { ok: true as const };
  }
  // Brief-revision decisions: the same two verbs the employer MCP
  // carries (apply_/dismiss_job_brief_revision_proposal). Approval composes
  // the CHECKED items from the stored payload and saves through the one choke
  // transaction (version bump + version row + lint + atomic re-judgment enqueue);
  // dismissal decides the row and resets the evidence anchor. Neither fires a
  // notification.
  if (importAction === "approve-brief-revision") {
    const parsed = briefRevisionDecisionSchema.safeParse({
      proposalId: String(form.get("proposalId") ?? ""),
      itemIds: form.getAll("itemIds").map((value) => String(value)),
    });
    if (!parsed.success) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    try {
      const approved = await approveBriefRevisionProposal(getDb(), orgContext, {
        jobId: params.jobId,
        proposalId: parsed.data.proposalId,
        itemIds: parsed.data.itemIds,
      });
      return { ok: true as const, revisionVersion: approved.version };
    } catch (error) {
      return briefRevisionRefusalResponse(error, t);
    }
  }
  if (importAction === "dismiss-brief-revision") {
    const proposalId = String(form.get("proposalId") ?? "");
    if (!UUID_PATTERN.test(proposalId)) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    try {
      await dismissBriefRevisionProposal(getDb(), orgContext, {
        jobId: params.jobId,
        proposalId,
      });
      return { ok: true as const };
    } catch (error) {
      return briefRevisionRefusalResponse(error, t);
    }
  }
  // The org-defaults adoption (the employer MCP's
  // adopt_org_brief_defaults is the same verb): payload is the
  // target version ONLY — the transaction prunes orphans, composes, lints,
  // and enqueues the re-judgment atomically inside the one choke verb.
  if (importAction === "adopt-org-defaults") {
    const toVersion = Number(form.get("toVersion"));
    if (!Number.isInteger(toVersion) || toVersion < 0) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    try {
      const adopted = await adoptOrgBriefDefaults(getDb(), orgContext, {
        jobId: params.jobId,
        toVersion,
      });
      return {
        ok: true as const,
        adoptedVersion: adopted.version,
        effectiveChanged: adopted.effectiveChanged,
      };
    } catch (error) {
      // The org side raced ahead (or the surface is stale): one 409 reload
      // answer; the mark stays until a fresh panel adopts the real current.
      if (error instanceof JobBriefRefusedError && error.reason === "defaults_moved") {
        return data({ error: t("jobs:brief.orgDefaults.moved") }, { status: 409 });
      }
      return briefRevisionRefusalResponse(error, t);
    }
  }

  // The job-conditions row verbs: the mirror of the candidate page's four, over the same
  // choke the employer's MCP tools use. Identity comes from the session and the job from the
  // gated route param; every refusal is a typed 400 on the section's own Banner rail, and no verb
  // navigates or moves the posting version (the editor's draft survives untouched).
  if (importAction === "add-job-condition") {
    const input = form.get("input");
    if (typeof input !== "string") {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const result = await addConditionsForJob(orgContext, session.personId, params.jobId, input);
    if ("refused" in result) {
      return data({ error: jobConditionErrorText(t, result) }, { status: 400 });
    }
    return { ok: true as const, saved: "jobConditionAdded" as const };
  }
  if (importAction === "delete-job-condition") {
    const rowId = form.get("rowId");
    if (typeof rowId !== "string") {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const result = await deleteConditionForJob(orgContext, session.personId, params.jobId, rowId);
    if ("refused" in result) {
      return data({ error: jobConditionErrorText(t, result) }, { status: 400 });
    }
    return {
      ok: true as const,
      saved: "jobConditionDeleted" as const,
      snapshot: result.snapshot,
      signature: result.signature,
    };
  }
  if (importAction === "restore-job-condition") {
    const snapshot = form.get("snapshot");
    const signature = form.get("signature");
    if (typeof snapshot !== "string" || typeof signature !== "string") {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const result = await restoreConditionForJob(
      orgContext,
      session.personId,
      params.jobId,
      snapshot,
      signature,
    );
    if ("refused" in result) {
      return data({ error: jobConditionErrorText(t, result) }, { status: 400 });
    }
    return { ok: true as const, saved: "jobConditionRestored" as const };
  }
  if (importAction === "toggle-job-condition") {
    const rowId = form.get("rowId");
    const enabled = form.get("enabled");
    if (typeof rowId !== "string" || (enabled !== "0" && enabled !== "1")) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const result = await toggleConditionForJob(
      orgContext,
      session.personId,
      params.jobId,
      rowId,
      enabled === "1",
    );
    if ("refused" in result) {
      return data({ error: jobConditionErrorText(t, result) }, { status: 400 });
    }
    return { ok: true as const, saved: "jobConditionToggled" as const, enabled: result.enabled };
  }

  const intent = form.get("intent");
  if (intent === "external-grant" || intent === "external-withdraw") {
    // The internet listing's two hands (ADR-0082): fetcher posts answered in
    // JSON, the `ui` reference built from the session, every judgement the
    // choke's own — authority inside its transaction, readiness at read time.
    const actor = {
      organizationId: session.organizationId,
      personId: session.personId,
      authUserId: session.authUserId,
    };
    const expectedPermissionVersion = Number(form.get("expectedPermissionVersion"));
    if (!Number.isInteger(expectedPermissionVersion) || expectedPermissionVersion < 0) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    let outcome: Awaited<ReturnType<typeof grantExternalPublicationForJob>>;
    if (intent === "external-withdraw") {
      outcome = await withdrawExternalPublicationForJob(actor, {
        jobId: params.jobId,
        expectedPermissionVersion,
      });
    } else {
      const expectedPostingVersion = Number(form.get("expectedPostingVersion"));
      // The empty check before the instants (D-216 (h), D-227): an empty
      // date is that FIELD's refusal, in the form's order; a malformed date
      // or a missing time zone stays the shapeless 400 below.
      for (const [field, key] of [
        ["validThrough", "jobs:externalPublication.validThroughRequired"],
        ["originalPublishedAt", "jobs:externalPublication.originalPublishedAtRequired"],
      ] as const) {
        const raw = form.get(field);
        if (typeof raw !== "string" || raw.trim() === "") {
          return data({ error: t(key), field }, { status: 400 });
        }
      }
      const instants = externalPublicationInstantsFromForm(form);
      if (
        !Number.isInteger(expectedPostingVersion) ||
        expectedPostingVersion < 1 ||
        instants === null
      ) {
        return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
      }
      outcome = await grantExternalPublicationForJob(
        actor,
        {
          jobId: params.jobId,
          expectedPermissionVersion,
          expectedPostingVersion,
          ...instants,
        },
        beginPostingOperation(request, session),
      );
    }
    if ("conflict" in outcome) return data({ error: t("jobs:edit.conflict") }, { status: 409 });
    if ("refused" in outcome) {
      return data({ error: externalPublicationRefusalText(t, outcome.refused) }, { status: 400 });
    }
    return {
      ok: true as const,
      saved:
        intent === "external-grant" ? ("externalGranted" as const) : ("externalWithdrawn" as const),
      changed: outcome.changed,
    };
  }
  const expectedVersion = Number(form.get("expectedVersion"));
  if (!Number.isInteger(expectedVersion)) {
    return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
  }

  if (intent === "unpublish") {
    const result = await setPostingPublished(orgContext, session.personId, {
      jobId: params.jobId,
      expectedVersion,
      published: false,
    });
    if ("conflict" in result) return data({ error: t("jobs:edit.conflict") }, { status: 409 });
    if ("notPublishable" in result) {
      return data({ unmetItems: result.notPublishable }, { status: 422 });
    }
    // A `_panel`-marked fetcher post answers JSON — no redirect, so the
    // editor's in-progress draft survives and revalidation alone flips the
    // publish card. Marker-less posts keep the self-redirect below.
    // The 409/422 refusals above never fork on the marker.
    if (form.get("_panel") === "1") return { ok: true as const };
    return redirect(`/jobs/${params.jobId}/brief`);
  }

  // The duplicate's undo: delete the never-published draft the
  // duplicate just made. The choke refuses a published row, a later version
  // and any candidate relationship with zero writes; an invisible job is the
  // loader's own exit. The `_panel` marker answers JSON for the toast's hand;
  // a marker-less post lands on the draft list.
  if (intent === "discard-draft") {
    const result = await discardDraftPosting(orgContext, session.personId, {
      jobId: params.jobId,
      expectedVersion,
    });
    if (result === null) throw missingJobRedirect();
    // A later version means the person saved the copy: the same sentence as
    // the other refusals — the draft is no longer the empty one the duplicate
    // made. Use `jobs:edit.draftInUse` even if the same person saved it.
    if ("conflict" in result || "refused" in result) {
      return data({ error: t("jobs:edit.draftInUse") }, { status: 409 });
    }
    if (form.get("_panel") === "1") return { ok: true as const, discarded: true as const };
    return redirect("/jobs?tab=draft");
  }

  if (intent !== "save" && intent !== "publish") {
    return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
  }
  const rawPosting = form.get("posting");
  if (typeof rawPosting !== "string") {
    return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
  }
  let candidate: unknown;
  try {
    candidate = JSON.parse(rawPosting);
  } catch {
    return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
  }
  const parsed = jobPostingWriteSchema.safeParse(candidate);
  if (!parsed.success) {
    return data(
      {
        fieldErrors: translateJobPostingIssues(t, parsed.error.issues),
      },
      { status: 400 },
    );
  }
  const people = parsePeople(form.get("people"));
  if (people === null) {
    return data({ peopleError: t("jobs:brief.people.error.ownersRequired") }, { status: 400 });
  }

  // Organization name is server-owned and always overwritten from organization state.
  const posting: JobPosting = {
    ...parsed.data,
    hiringOrganization: {
      ...parsed.data.hiringOrganization,
      name: await viewerOrganizationName(orgContext),
    },
  };

  const operation = beginPostingOperation(request, session);
  const saved = await savePosting(orgContext, session.personId, {
    operation,
    jobId: params.jobId,
    posting,
    expectedVersion,
  });
  if ("conflict" in saved) return data({ error: t("jobs:edit.conflict") }, { status: 409 });
  if ("notPublishable" in saved) {
    return data({ unmetItems: saved.notPublishable }, { status: 422 });
  }
  // An occupation number that names no row: the editor never sends one, so
  // this is a hand-built submission.
  if ("invalid" in saved) {
    return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
  }
  // The choke point's `job_closed` refusal is authoritative; a direct POST
  // past the loader's replacement page maps to 409
  // with the closed copy (the tell action's stance). `intent=publish` is
  // save-first, so the same refusal stands in front of it.
  if ("closed" in saved) {
    return data({ error: t("jobs:brief.closed.note") }, { status: 409 });
  }

  try {
    await saveJobPeople(getDb(), orgContext, {
      jobId: params.jobId,
      people,
      actorPersonId: session.personId,
    });
  } catch (error) {
    if (error instanceof JobStaffRefusedError) {
      return data({ peopleError: peopleErrorMessage(t, error.reason) }, { status: 400 });
    }
    throw error;
  }

  // Staff-side confidentiality (ADR-0149): apply the toggle AFTER the people
  // save so a same-submit owner change and the flag land in choke order; the
  // verb's typed refusals map to the same field-level message slot.
  const assigneeOnlyDraft = form.get("assigneeOnly") === "true";
  if (assigneeOnlyDraft !== gatedRecord.assigneeOnly) {
    try {
      await setJobAssigneeOnly(getDb(), orgContext, {
        jobId: params.jobId,
        assigneeOnly: assigneeOnlyDraft,
        actorPersonId: session.personId,
      });
    } catch (error) {
      if (error instanceof JobPostingRefusedError) {
        return data(
          { peopleError: assigneeOnlyErrorMessage(t, error.reason) },
          { status: error.reason === "job_not_found" ? 404 : 400 },
        );
      }
      throw error;
    }
  }

  if (intent === "publish") {
    const published = await setPostingPublished(orgContext, session.personId, {
      jobId: params.jobId,
      expectedVersion: saved.version,
      published: true,
      ...(operation && { operation }),
      actorPersonId: session.personId,
    });
    if ("conflict" in published) return data({ error: t("jobs:edit.conflict") }, { status: 409 });
    if ("notPublishable" in published) {
      return data({ unmetItems: published.notPublishable }, { status: 422 });
    }
    // Publication is the delegation: the room is live immediately.
    // The confirmed publish rides the page's publish rail: a
    // `_panel`-marked fetcher post answers JSON, and the route fires the
    // completion toast and lands in the room itself; a marker-less post
    // keeps the redirect. The 409/422 refusals above never fork on the marker.
    if (form.get("_panel") === "1") return { ok: true as const, published: true as const };
    return redirect(`/jobs/${params.jobId}`);
  }

  return { ok: true as const, version: saved.version };
}

const LINK_CLASSES = STANDALONE_LINK_CLASSES;

/** The editor's one dirty scope; the head's chip reads it. */
const POSTING_SCOPES = ["posting"] as const;

/**
 * The route is the dirty boundary: the registry lives above the
 * editor's version-keyed remount, so a save's reseed cannot lose it, and the
 * face reads the registry for the header's editing chip and the rails'
 * saved/failed answers.
 */
export default function JobBriefPage(props: Route.ComponentProps) {
  return (
    <ProfileDirtyBoundary>
      <JobBriefFace {...props} />
    </ProfileDirtyBoundary>
  );
}

function JobBriefFace({ loaderData, actionData, params }: Route.ComponentProps) {
  const { t } = useTranslation("jobs");
  const { t: ti } = useTranslation("import");
  const published = loaderData.publishedAt !== null;
  // A closed seat draws no import rail, so nothing there waits on a row.
  useImportPoll(!loaderData.closed && loaderData.importTray.hasPending);
  // Import resolutions are a separate ledger from posting saves. Declare the
  // hooks before the early return to keep hook order stable.
  const resolveFetcher = useFetcher();
  // The title's occupation suggestions outlive the editor a save rebuilds:
  // the page holds the last answer and the rebuilt editor takes it only for
  // the same posting, language and title. One carry per mount of this page —
  // leaving the page drops it.
  const [suggestionCarry] = useState(createTitleSuggestionCarry);
  // The editor's save rail: programmatic payload dispatch with the
  // completion toast. ROUTE-owned so the editor's version-keyed remount (the
  // post-save reseed) cannot drop the completion signal.
  const saveRail = useInPageSave<NonNullable<SaveResult> | TransportFailed>((saved) =>
    "ok" in saved && "version" in saved
      ? {
          title: t("editor.saved"),
          dedupeKey: "job-brief-saved",
        }
      : null,
  );
  // The publish rail: publish and unpublish, once confirmed in the
  // editor's card, post here as `_panel`-marked fetcher writes. The rail is
  // ROUTE-owned because a publish saves first and the version bump remounts
  // the editor before an editor-owned fetcher could read its answer. The
  // completion toast is the rail's; a published answer then lands in the
  // room (publication is the delegation) — the toast store outlives
  // the route, so the toast rides into the room.
  const navigate = useNavigate();
  const publishRail = useInPageSave<NonNullable<SaveResult> | TransportFailed>((result) =>
    "ok" in result
      ? {
          title:
            "published" in result
              ? t("brief.publish.publishedToast")
              : t("brief.publish.unpublishedToast"),
          dedupeKey: "job-publish-state",
        }
      : null,
  );
  // The `posting` scope follows the save rail: saving at dispatch,
  // closed on the saved answer (the version bump remounts the editor, so
  // text typed during the flight is gone either way), failed on a refusal —
  // the chip stays until the next save goes through.
  const postingSend = useScopeSend("posting");
  const { settled: settlePosting } = postingSend;
  useEffect(() => {
    const saved = saveRail.data;
    if (saved === undefined) return;
    settlePosting("ok" in saved && "version" in saved);
  }, [saveRail.data, settlePosting]);
  // A successful save rebuilds the editor and the Save button that was
  // pressed with it: the rebuilt one takes the focus the pressed one held.
  // The memory is the page's because the editor's own is rebuilt too. A save
  // that was refused or cut off rebuilds nothing, so the memory ends there —
  // the rebuild a later publish brings is not this press's answer.
  const saveHand = useRebuiltHand();
  const { answered: saveAnswered, forget: forgetSaveHand } = saveHand;
  // Another job's brief reuses this page and builds its own editor: that
  // Save button belongs to a different job. Forget focus before its ref attaches.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the job is the signal — the memory is owed to the job it was pressed on.
  useLayoutEffect(() => forgetSaveHand, [params.jobId, forgetSaveHand]);
  useEffect(() => {
    const saved = saveRail.data;
    if (saveRail.busy || saved === undefined) return;
    saveAnswered("ok" in saved && "version" in saved);
  }, [saveRail.busy, saveRail.data, saveAnswered]);
  const dirtyState = useProfileDirtyState();
  const landedPublish = useRef<SaveResult>(undefined);
  useEffect(() => {
    const result = publishRail.data;
    if (
      publishRail.busy ||
      result === undefined ||
      !("ok" in result) ||
      !("published" in result) ||
      landedPublish.current === result
    ) {
      return;
    }
    landedPublish.current = result;
    // The publish saved the draft first: close the scope before the landing
    // below, so the guard asks nothing. Unpublish keeps the
    // version and the in-progress draft, so it leaves the scope alone.
    dirtyState?.markSaved("posting");
    void navigate(`/jobs/${params.jobId}`, landingOptions());
  }, [publishRail.busy, publishRail.data, navigate, params.jobId, dirtyState]);
  // Starting a rail save dismisses lingering actionData (a failed publish's
  // banner) — route-owned so the editor's remount cannot resurrect a
  // dismissed banner; the rail's own refusal outranks it inside the editor.
  const dismissedActionData = useRef<typeof actionData>(undefined);
  useEffect(() => {
    if (saveRail.busy) dismissedActionData.current = actionData;
  }, [saveRail.busy, actionData]);
  const liveActionData =
    actionData !== undefined && actionData === dismissedActionData.current ? undefined : actionData;
  // A save or publish cut off before the verdict keeps the editor and every
  // field (D-248); the Banner's retry sends the failed rail's last send again.
  const failedRail = isTransportFailed(publishRail.data) ? publishRail : saveRail;
  const sendFailed = useSendFailed(failedRail.data ?? liveActionData);
  // The retry is one more hand of the editor (D-360): it waits on what every
  // editor hand waits on — both rails and the navigation leg.
  const navigation = useNavigation();
  const railsBusy = navigation.state !== "idle" || saveRail.busy || publishRail.busy;

  // A duplicate lands here with `{ duplicated: { title } }` in the location
  // state: read ONCE, then clear the history entry's state so a
  // reload cannot say it twice (no storage, no URL mark; the ref survives
  // StrictMode's simulated remount). The toast carries the undo
  // (ADR-0138): the undo publishes `discard-draft` with the version the page
  // landed on to the resident `DraftDiscardSender`, so it still works after
  // this page is gone (rule 3) — a save in between is a changed draft, and
  // the choke refuses it.
  const location = useLocation();
  const duplicatedRead = useRef(false);
  const landedVersion = loaderData.version;
  useEffect(() => {
    const state: unknown = location.state;
    if (
      duplicatedRead.current ||
      typeof state !== "object" ||
      state === null ||
      !("duplicated" in state)
    ) {
      return;
    }
    const duplicated = (state as { duplicated: unknown }).duplicated;
    if (
      typeof duplicated !== "object" ||
      duplicated === null ||
      !("title" in duplicated) ||
      typeof duplicated.title !== "string"
    ) {
      return;
    }
    duplicatedRead.current = true;
    window.history.replaceState({ ...window.history.state, usr: null }, "");
    const jobId = params.jobId;
    toast({
      title: t("new.duplicate.createdToast", { title: duplicated.title }),
      dedupeKey: "job-duplicate",
      durationMs: UNDO_TOAST_MS,
      action: {
        label: t("common:action.undo"),
        onClick: () =>
          requestDraftDiscard({
            jobId,
            expectedVersion: landedVersion,
            doneTitle: t("new.duplicate.discardedToast"),
          }),
      },
    });
  }, [location.state, t, landedVersion, params.jobId]);

  // A filled/closed seat gets a replacement instead of the workspace, keeping
  // edit, save, publish, and import controls structurally unavailable.
  if (loaderData.closed) {
    return (
      <main className="mx-auto w-full max-w-shell p-6">
        <div className="mx-auto w-full max-w-shell">
          <JobTabsHead
            jobId={params.jobId}
            title={loaderData.posting.title}
            facts={{
              requisitionState: loaderData.rawRequisitionState,
              published: loaderData.publishedAt !== null,
              hasConvertedHire: loaderData.hasConvertedHire,
            }}
            active="brief"
          />
          <div data-testid="brief-closed">
            <p className="m-0 font-semibold text-body text-fg">
              {t("brief.closed.heading", {
                state: requisitionStateLabel(t, loaderData.requisitionState),
              })}
            </p>
            <p className="m-0 mt-2 text-fg-muted text-sub" data-testid="brief-closed-note">
              {t("brief.closed.note")}
            </p>
            <p className="m-0 mt-3">
              <Link
                to={`/jobs/${params.jobId}`}
                className={LINK_CLASSES}
                data-testid="brief-closed-room-link"
              >
                {t("brief.closed.backToJob")}
              </Link>
            </p>
          </div>
        </div>
      </main>
    );
  }
  const importRail = (
    <ImportRail
      sources={loaderData.importTray.sources}
      hasPending={loaderData.importTray.hasPending}
      storageConfigured={loaderData.importTray.storageConfigured}
      action={`/jobs/${params.jobId}/brief`}
      acceptJson={false}
      allowPaste
      allowRetry
      connectors={loaderData.connectors}
      dropzoneHint={t("brief.import.dropzoneHint")}
      urlPlaceholder={t("brief.import.urlPlaceholder")}
      progress={ti("progressFields")}
    />
  );
  return (
    <main className="mx-auto w-full max-w-shell p-6">
      {/* The 5-tab vessel: the workspace shares the list's skeleton so
        switching tabs never moves the left edge (v9.1). */}
      <div className="mx-auto w-full max-w-shell space-y-5">
        <JobTabsHead
          jobId={params.jobId}
          title={loaderData.posting.title}
          facts={{
            requisitionState: loaderData.rawRequisitionState,
            published: loaderData.publishedAt !== null,
            hasConvertedHire: loaderData.hasConvertedHire,
          }}
          active="brief"
          editingScopes={POSTING_SCOPES}
        />
        <p className="text-right">
          <Link
            to={`/jobs/${params.jobId}/jsonld`}
            reloadDocument
            data-testid="jsonld-link"
            className={cn(LINK_CLASSES, "text-meta")}
          >
            {t("edit.jsonldLink")}
          </Link>
        </p>
        {/* Occupation is a non-blocking hint and never enters publish readiness. */}
        {loaderData.posting.occupations === undefined ? (
          <p className="text-fg-muted text-sub" data-testid="occupations-hint">
            {t("edit.occupationsHint")}
          </p>
        ) : null}
        <OrgDefaultsPanel view={loaderData.orgDefaultsPanel} />
        <BriefRevisionPanel revision={loaderData.revision} />
        {sendFailed !== null ? (
          <SendFailedBanner
            retry={sendFailed === "own" ? { send: failedRail.retry, busy: railsBusy } : undefined}
          />
        ) : null}
        {/* Remount on version bumps only: a save's revalidation reseeds the
          editor from the saved record. `publishedAt` left the key
          — unpublish keeps the version, and remounting on the flip would
          destroy the in-progress draft the fetcher leg now preserves. The
          jobId prefix guards the cross-job same-version collision. */}
        <JobPostingEditor
          key={`${params.jobId}-${loaderData.version}`}
          initialPosting={loaderData.posting}
          version={loaderData.version}
          result={liveActionData}
          saveRail={{
            submitPayload: (formData) => {
              // The Banner's resend is this save again.
              const sent = saveRail.submitPayload(formData, { onResend: postingSend.sent });
              if (sent) postingSend.sent();
              return sent;
            },
            busy: saveRail.busy,
            data: saveRail.data,
          }}
          saveHand={saveHand}
          publishRail={{
            submitPayload: (formData) => {
              const sent = publishRail.submitPayload(formData);
              if (sent) forgetSaveHand();
              return sent;
            },
            busy: publishRail.busy,
            data: publishRail.data,
          }}
          suggestionCarry={suggestionCarry}
          jobId={params.jobId}
          published={published}
          initialPeople={loaderData.people}
          initialAssigneeOnly={loaderData.assigneeOnly}
          viewerPersonId={loaderData.viewerPersonId}
          tellFilled={loaderData.tellFilled}
          tellOrgLine={loaderData.tellOrgLine}
          organizationName={loaderData.organizationName}
          companyIntro={loaderData.companyIntro}
          memberOptions={loaderData.memberOptions}
          importRail={importRail}
          importReview={loaderData.importTray.review}
          onResolveImport={(input) =>
            resolveFetcher.submit(
              { _action: "resolve-import-entries", ...input },
              { method: "post" },
            )
          }
        />
        {/* The registered conditions (D-067) sit BELOW the editor and
          outside its version key: they are a matching concern, not posting
          content, and their fetcher-driven row state must survive a save's
          remount. The closed face above never draws this section. */}
        <JobConditionsSettings rows={loaderData.jobConditionRows} />
        {/* The internet listing (D-075) sits beside the conditions, outside the
          editor's version key for the same reason: an armed withdrawal or an
          in-flight grant must survive a save's remount. Never on the closed face.
          The grant carries the posting version the editor's save and publish
          move, so it waits for them (D-431). */}
        {loaderData.externalPublication !== null ? (
          <JobExternalPublicationSettings
            jobId={params.jobId}
            view={loaderData.externalPublication}
            postingWrites={{
              busy: railsBusy,
              isBusy: () =>
                navigation.state !== "idle" || saveRail.isBusy() || publishRail.isBusy(),
            }}
          />
        ) : null}
      </div>
    </main>
  );
}

// The staff settings modal opens over this route: a `?settings=`-only URL
// move (open/close/tab switch) re-runs no loader here.
export { shouldRevalidateIgnoringSettings as shouldRevalidate } from "../lib/settings-revalidate";

/** A send cut off before the server's verdict stays in the face (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}

/**
 * The 5-second re-read while a source is processing, cut off before the
 * server's answer, leaves the page and what is typed into it as they are
 * (D-295); every other failed read is thrown on as it came.
 */
export async function clientLoader({ request, serverLoader }: Route.ClientLoaderArgs) {
  return keepThroughTimedReread(["routes/job-brief"], request, serverLoader);
}
