import { useOnboardingStep, useOnboardingLink } from "../components/onboarding-steps";
import {
  type EntrySection,
  candidateProfileMatchReadiness,
  materialDisclosurePolicySchema,
  personDisplayNameSchema,
  STRICT_UUID_PATTERN,
} from "@matchwire/schema";
import type { CSSProperties } from "react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { data, redirect, useRouteLoaderData, useSearchParams } from "react-router";
import { z } from "zod";
import type { loader as candidateShellLoader } from "../layouts/candidate-shell";
import { withReturnTo } from "../components/auth/entrance";
import { MaterialsShelf } from "../components/materials-shelf";
import { ImportReviewPanel } from "../components/import-review";
import { ProfileEditor } from "../components/profile-editor";
import { Banner } from "../components/ui/banner";
import { ButtonLink } from "../components/ui/button";
import { PageFootBar } from "../components/page-foot-bar";
import { PageHeader } from "../components/ui/page-header";
import { SendFailedBanner } from "../components/ui/send-failed-banner";
import { getCandidateAuth } from "../auth/candidate.server";
import { type ImportBody, ImportBodyRefusedError, withImportBody } from "../import-body.server";
import { getInstance } from "../i18n/i18next.server";
import { useImportPoll } from "../lib/import-poll";
import { pageRailHeight } from "../lib/page-rail-height";
import { keepThroughTimedReread } from "../lib/timed-reread";
import { guardTransport } from "../lib/transport-failure";
import { useSendFailed } from "../lib/use-send-failed";
import {
  applyImportEntries,
  applyImportLabel,
  applyImportLink,
  applyImportName,
  applyImportSummary,
  applyImportUrl,
  changeMaterialDisclosure,
  dismissImportEntries,
  importApplyItemsSchema,
  importDismissItemsSchema,
  loadImportTray,
  registerImportErrorLabel,
  registerImports,
  removeImportSource,
  resolveAppliedImportEntry,
  resolveAppliedImportLabel,
  resolveAppliedImportName,
  resolveAppliedImportSummary,
  retryFailedImportSource,
} from "../import-tray.server";
import {
  applyEntryChange,
  type EntryChange,
  isEntrySection,
  parseJsonObject,
} from "../profile-entries.server";
import { focusAnchorId, parseProfileFocus, type ProfileFocus } from "../profile-focus";
import { translateProfileIssues } from "../profile-issue-messages.server";
import { beginProfileOperation, loadOwnContacts, loadProfile } from "../profile.server";
import { handleRewriteField } from "../rewrite-action.server";
import { requireCandidateSession, signOutCandidateHeaders } from "../session.server";
import { loadOwnClaimBadges } from "../verification.server";
import type { Route } from "./+types/profile";

const APPLIED_IMPORT_SOURCE_IDS_MAX = 50;

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

/**
 * One-way best-effort sync of a confirmed non-empty name into the auth
 * user's bookkeeping `name`. The profile stays the source of truth
 * (ADR-0098: auth owns identity+credentials+sessions only); a sync failure
 * never fails the profile save that already committed. Lives at the route
 * layer because `updateUser` needs the request's session headers — shared by
 * the `update-basics` save and the direct name apply.
 */
async function syncAuthUserName(request: Request, rawName: unknown): Promise<void> {
  const name = personDisplayNameSchema.safeParse(rawName);
  if (!name.success) return;
  try {
    await getCandidateAuth().api.updateUser({
      body: { name: name.data },
      headers: request.headers,
    });
  } catch (error) {
    console.warn("profile: saved the profile but failed to sync the account name", error);
  }
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const session = await requireCandidateSession(request);
  const { t } = getInstance(context);
  const record = await loadProfile(session.personId);
  if (record === null) {
    // Person erased (or the session outlived the data): sign out cleanly.
    throw redirect("/signin", { headers: await signOutCandidateHeaders(request) });
  }
  // Derive trust badges from the person's annotated claims in the same-organization self read.
  const verification = await loadOwnClaimBadges(session.personId, record.resume);
  // Compute the import tray and single diff review from the person's own
  // drafted sources (never on any disclosure path). The profile is the
  // person's — no employer setting shapes this surface.
  const importTray = await loadImportTray(session.personId, record.resume);
  // The verified contact channels, mirrored read-only into the basics card: a projection at read
  // time — never part of the document.
  const contacts = await loadOwnContacts(session.personId);
  // Derive section draft state from the loaded review and compute the shared
  // profile-material readiness gate (work or education)
  // needed by onboarding.
  const review = importTray.review;
  const draftSections: EntrySection[] =
    review === null
      ? []
      : [
          ...new Set(
            [...review.news, ...review.conflicts].map((item): EntrySection => item.section),
          ),
        ];
  return {
    metaTitle: t("profile:overview.metaTitle"),
    profile: record.resume,
    version: record.version,
    hasProfileMaterial: candidateProfileMatchReadiness(record.resume).ready,
    draftSections,
    verification,
    importTray,
    contacts,
  };
}

/**
 * The editor save path rebuilds
 * the full document from the stored version plus ONE entry-unit change,
 * re-parses with the canonical Zod schema (the contract is the only
 * validator), and saves through the `@matchwire/db` choke point with the
 * loaded `expectedVersion`; reindex is enqueued in the transaction. Entry-unit
 * intents are the only write surface.
 */
export async function action(args: Route.ActionArgs) {
  const session = await requireCandidateSession(args.request);
  const operation = beginProfileOperation(args.request, session.personId);
  try {
    return await withImportBody(args.request, (body) => actionOn(args, session, body, operation));
  } catch (error) {
    if (!(error instanceof ImportBodyRefusedError)) throw error;
    const { t } = getInstance(args.context);
    return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
  }
}

/** The action over a body already read: its text fields, and its files still in the temp area. */
async function actionOn(
  { request, context: routerContext }: Route.ActionArgs,
  session: Awaited<ReturnType<typeof requireCandidateSession>>,
  { form, files, filesBeyondBatch }: ImportBody,
  operation?: object,
) {
  const { t } = getInstance(routerContext);

  // The client confirms one entry or the basics group at a time; the server
  // rebuilds the full document from the
  // stored version, re-parses with the canonical schema, and saves through
  // the same choke — with one conflict retry against the latest document.
  const intent = form.get("_action");

  // Validate the complete multipart batch before any row or upload side effect.
  if (intent === "register-imports") {
    const urls = form.getAll("url").filter((value): value is string => typeof value === "string");
    const pastes = form
      .getAll("paste")
      .filter((value): value is string => typeof value === "string");
    const result = await registerImports(session.personId, {
      urls,
      files,
      filesBeyondBatch,
      pastes,
    });
    if (!result.ok) {
      const status = "error" in result && result.error === "rate_limited" ? 429 : 400;
      return data({ error: registerImportErrorLabel(t, result) }, { status });
    }
    return { ok: true as const, registered: result.registered };
  }

  // The avatar verbs live on `/api/settings-account`: here
  // `upload-avatar`/`delete-avatar` are unknown intents, refused as 400 by
  // the fall-through below.

  // The material-disclosure verbs (ADR-0159): session-sourced actor = subject
  // (the choke's structural not_self is the first layer). The confirmation
  // ceremony lives in the shelf UI — by the time a submission arrives the
  // person has confirmed; refusals render on the shelf's error banner.
  if (intent === "set-material-policy") {
    const sourceId = form.get("sourceId");
    const policy = materialDisclosurePolicySchema.safeParse(form.get("policy"));
    if (typeof sourceId !== "string" || !STRICT_UUID_PATTERN.test(sourceId) || !policy.success) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const changed = await changeMaterialDisclosure(session.personId, {
      kind: "policy",
      sourceId,
      policy: policy.data,
    });
    if (!changed.ok) {
      return data(
        { error: t(`profile:materials.disclosureError.${changed.error}`) },
        { status: 400 },
      );
    }
    return { ok: true as const };
  }

  if (intent === "grant-material-share" || intent === "withdraw-material-share") {
    const sourceId = form.get("sourceId");
    const granteeOrganizationId = form.get("granteeOrganizationId");
    if (
      typeof sourceId !== "string" ||
      !STRICT_UUID_PATTERN.test(sourceId) ||
      typeof granteeOrganizationId !== "string" ||
      !STRICT_UUID_PATTERN.test(granteeOrganizationId)
    ) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const changed = await changeMaterialDisclosure(session.personId, {
      kind: intent === "grant-material-share" ? "grant" : "withdraw",
      sourceId,
      granteeOrganizationId,
    });
    if (!changed.ok) {
      return data(
        { error: t(`profile:materials.disclosureError.${changed.error}`) },
        { status: 400 },
      );
    }
    return { ok: true as const };
  }

  if (intent === "delete-import-source") {
    const sourceId = form.get("sourceId");
    if (typeof sourceId !== "string" || !STRICT_UUID_PATTERN.test(sourceId)) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const removed = await removeImportSource(session.personId, sourceId);
    if (!removed.ok) {
      // Object-first delete refused: the row survives and the
      // shelf offers the same delete again — never a silent orphan.
      return data({ error: t(`profile:materials.deleteError.${removed.error}`) }, { status: 502 });
    }
    return { ok: true as const };
  }

  // Re-queue one failed row (its stored `ref` is re-read — no re-upload).
  // The choke refuses non-failed rows and other persons' rows; both surface
  // as the same 400 so a forged id learns nothing.
  if (intent === "retry-import-source") {
    const sourceId = form.get("sourceId");
    if (typeof sourceId !== "string" || !STRICT_UUID_PATTERN.test(sourceId)) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const retried = await retryFailedImportSource(session.personId, sourceId);
    if (!retried) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    return { ok: true as const };
  }

  // Accept only keys and chosen field names; recompute values from stored drafts.
  if (intent === "apply-import-entries") {
    const expectedVersion = Number(form.get("expectedVersion"));
    const rawItems = form.get("items");
    const parsedItems =
      typeof rawItems === "string" && Number.isInteger(expectedVersion)
        ? importApplyItemsSchema.safeParse(safeJsonParse(rawItems))
        : undefined;
    if (parsedItems === undefined || !parsedItems.success) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const outcome = await applyImportEntries(
      session.personId,
      parsedItems.data,
      expectedVersion,
      operation,
    );
    if ("conflict" in outcome) {
      // `conflict: true` is the machine-readable cue for the client to
      // revalidate the loader (React Router skips revalidation on 4xx).
      return data({ error: t("profile:save.conflict"), conflict: true }, { status: 409 });
    }
    if ("fieldErrors" in outcome) {
      return data({ fieldErrors: translateProfileIssues(t, outcome.fieldErrors) }, { status: 400 });
    }
    if ("invalid" in outcome) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    return { ok: true as const, version: outcome.version };
  }

  // The self-introduction draft: the client sends no values — the
  // server recomputes the standing card from stored drafts and applies it.
  if (intent === "apply-import-summary") {
    const expectedVersion = Number(form.get("expectedVersion"));
    if (!Number.isInteger(expectedVersion)) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const chosenSource = form.get("sourceId");
    const outcome = await applyImportSummary({
      personId: session.personId,
      chosenSourceId:
        typeof chosenSource === "string" && chosenSource !== "" ? chosenSource : undefined,
    });
    if ("conflict" in outcome) {
      return data({ error: t("profile:save.conflict"), conflict: true }, { status: 409 });
    }
    if ("fieldErrors" in outcome) {
      return data({ fieldErrors: translateProfileIssues(t, outcome.fieldErrors) }, { status: 400 });
    }
    if ("invalid" in outcome) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    return { ok: true as const, version: outcome.version };
  }

  // The headline draft: the same no-values contract as the summary
  // apply — the server recomputes the standing card from stored drafts.
  if (intent === "apply-import-label") {
    const expectedVersion = Number(form.get("expectedVersion"));
    if (!Number.isInteger(expectedVersion)) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const chosenSource = form.get("sourceId");
    const outcome = await applyImportLabel({
      personId: session.personId,
      chosenSourceId:
        typeof chosenSource === "string" && chosenSource !== "" ? chosenSource : undefined,
    });
    if ("conflict" in outcome) {
      return data({ error: t("profile:save.conflict"), conflict: true }, { status: 409 });
    }
    if ("fieldErrors" in outcome) {
      return data({ fieldErrors: translateProfileIssues(t, outcome.fieldErrors) }, { status: 400 });
    }
    if ("invalid" in outcome) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    return { ok: true as const, version: outcome.version };
  }

  // The name draft: the same no-values contract as the summary
  // apply — the server recomputes the standing card from stored drafts. A
  // successful apply also fires the auth `user.name` one-way sync,
  // exactly as the update-basics path does.
  if (intent === "apply-import-name") {
    const expectedVersion = Number(form.get("expectedVersion"));
    if (!Number.isInteger(expectedVersion)) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const chosenSource = form.get("sourceId");
    const outcome = await applyImportName({
      personId: session.personId,
      chosenSourceId:
        typeof chosenSource === "string" && chosenSource !== "" ? chosenSource : undefined,
    });
    if ("conflict" in outcome) {
      return data({ error: t("profile:save.conflict"), conflict: true }, { status: 409 });
    }
    if ("fieldErrors" in outcome) {
      return data({ fieldErrors: translateProfileIssues(t, outcome.fieldErrors) }, { status: 400 });
    }
    if ("invalid" in outcome) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    await syncAuthUserName(request, outcome.name);
    return { ok: true as const, version: outcome.version };
  }

  // The link draft: the same no-values contract as the summary
  // apply — the server recomputes the standing card from stored drafts. The
  // applied url surfaces through the links section's existing basics.url row.
  if (intent === "apply-import-url") {
    const expectedVersion = Number(form.get("expectedVersion"));
    if (!Number.isInteger(expectedVersion)) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const chosenSource = form.get("sourceId");
    const outcome = await applyImportUrl({
      personId: session.personId,
      chosenSourceId:
        typeof chosenSource === "string" && chosenSource !== "" ? chosenSource : undefined,
    });
    if ("conflict" in outcome) {
      return data({ error: t("profile:save.conflict"), conflict: true }, { status: 409 });
    }
    if ("fieldErrors" in outcome) {
      return data({ fieldErrors: translateProfileIssues(t, outcome.fieldErrors) }, { status: 400 });
    }
    if ("invalid" in outcome) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    return { ok: true as const, version: outcome.version };
  }

  // A drafted basics.profiles link: the client names the standing
  // card by its sentinel entryKey, never a URL value — the server recomputes
  // the review from stored drafts and refuses a key outside it.
  if (intent === "apply-import-link") {
    const expectedVersion = Number(form.get("expectedVersion"));
    const entryKey = form.get("entryKey");
    if (
      !Number.isInteger(expectedVersion) ||
      typeof entryKey !== "string" ||
      entryKey === "" ||
      entryKey.length > 2048
    ) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const outcome = await applyImportLink(session.personId, entryKey);
    if ("conflict" in outcome) {
      return data({ error: t("profile:save.conflict"), conflict: true }, { status: 409 });
    }
    if ("fieldErrors" in outcome) {
      return data({ fieldErrors: translateProfileIssues(t, outcome.fieldErrors) }, { status: 400 });
    }
    if ("invalid" in outcome) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    return { ok: true as const, version: outcome.version };
  }

  if (intent === "dismiss-import-entries") {
    const rawItems = form.get("items");
    const parsedItems =
      typeof rawItems === "string"
        ? importDismissItemsSchema.safeParse(safeJsonParse(rawItems))
        : undefined;
    if (parsedItems === undefined || !parsedItems.success) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    await dismissImportEntries(session.personId, parsedItems.data);
    return { ok: true as const };
  }

  // Invoke the shared rewrite handler only after the candidate-realm gate.
  if (intent === "rewrite-field") {
    return handleRewriteField(form, {
      rateLimitKey: session.personId,
      t,
    });
  }

  // Normalize and deduplicate the whole skill batch against stored state in one
  // transaction and, when changed, one version increment.
  if (intent === "bulk-add-skills") {
    const bulkVersion = Number(form.get("expectedVersion"));
    const rawNames = form.get("names");
    const parsedNames =
      typeof rawNames === "string" && Number.isInteger(bulkVersion)
        ? z.array(z.string()).min(1).max(100).safeParse(safeJsonParse(rawNames))
        : undefined;
    if (parsedNames === undefined || !parsedNames.success) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const outcome = await applyEntryChange(
      session.personId,
      { kind: "bulk-add-skills", names: parsedNames.data },
      bulkVersion,
    );
    if ("signedOut" in outcome) {
      throw redirect("/signin", { headers: await signOutCandidateHeaders(request) });
    }
    if ("conflict" in outcome) {
      return data({ error: t("profile:save.conflict"), conflict: true }, { status: 409 });
    }
    if ("fieldErrors" in outcome) {
      return data({ fieldErrors: translateProfileIssues(t, outcome.fieldErrors) }, { status: 400 });
    }
    return { ok: true as const, version: outcome.version };
  }

  if (intent === "upsert-entry" || intent === "delete-entry" || intent === "update-basics") {
    const intentVersion = Number(form.get("expectedVersion"));
    if (!Number.isInteger(intentVersion)) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    let change: EntryChange;
    if (intent === "update-basics") {
      // Salary remains owned by `/conditions`; this path accepts basics only.
      const basics = parseJsonObject(form.get("basics"));
      // The basics as the form opened them: optional, so a caller
      // that does not carry them keeps the wholesale replace.
      const base = form.has("base") ? parseJsonObject(form.get("base")) : undefined;
      if (basics === null || base === null) {
        return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
      }
      change = { kind: "basics", basics, ...(base !== undefined && { base }) };
    } else {
      const section = form.get("section");
      const index = Number(form.get("index"));
      if (
        typeof section !== "string" ||
        !isEntrySection(section) ||
        !Number.isInteger(index) ||
        index < 0
      ) {
        return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
      }
      if (intent === "upsert-entry") {
        const entry = parseJsonObject(form.get("entry"));
        // The entry as the form opened it: optional, so a caller
        // that does not carry it keeps the index address.
        const snapshot = form.has("snapshot") ? parseJsonObject(form.get("snapshot")) : undefined;
        if (entry === null || snapshot === null) {
          return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
        }
        change = {
          kind: "upsert",
          section,
          index,
          entry,
          insert: form.get("insert") === "1",
          ...(snapshot !== undefined && { snapshot }),
        };
      } else {
        const snapshot = parseJsonObject(form.get("snapshot"));
        if (snapshot === null) {
          return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
        }
        change = { kind: "delete", section, index, snapshot };
      }
    }
    const outcome = await applyEntryChange(session.personId, change, intentVersion, operation);
    if ("signedOut" in outcome) {
      throw redirect("/signin", { headers: await signOutCandidateHeaders(request) });
    }
    if ("conflict" in outcome) {
      return data({ error: t("profile:save.conflict"), conflict: true }, { status: 409 });
    }
    if ("fieldErrors" in outcome) {
      return data({ fieldErrors: translateProfileIssues(t, outcome.fieldErrors) }, { status: 400 });
    }
    // An edited import saves through the normal entry path, then consumes its
    // review marker. A stale or deleted source can lose only that bookkeeping.
    const importSourceId = form.get("importSourceId");
    const importEntryKey = form.get("importEntryKey");
    const isEditedImport =
      intent === "upsert-entry" &&
      typeof importSourceId === "string" &&
      STRICT_UUID_PATTERN.test(importSourceId) &&
      typeof importEntryKey === "string" &&
      importEntryKey !== "";
    if (isEditedImport) {
      await resolveAppliedImportEntry(session.personId, importSourceId, importEntryKey);
    }
    // The summary draft edited through the basics editor: the save
    // carries every holding source, consumed as one group so no sibling
    // source resurfaces the card. Only a save that actually left a summary
    // consumes — an erased-to-blank save keeps the drafts reviewable and the
    // `applied` record honest.
    const rawSummarySourceIds = form.get("importSummarySourceIds");
    const shouldConsumeSummaryDraft =
      intent === "update-basics" &&
      typeof rawSummarySourceIds === "string" &&
      change.kind === "basics" &&
      typeof change.basics.summary === "string" &&
      change.basics.summary.trim() !== "";
    if (shouldConsumeSummaryDraft) {
      const parsed = z
        .array(z.string().regex(STRICT_UUID_PATTERN))
        .max(APPLIED_IMPORT_SOURCE_IDS_MAX)
        .safeParse(safeJsonParse(rawSummarySourceIds));
      if (parsed.success) {
        await resolveAppliedImportSummary(session.personId, parsed.data);
      }
    }
    // The headline draft edited through the basics editor: the same
    // group consumption and honest bookkeeping as the summary seam above.
    const rawLabelSourceIds = form.get("importLabelSourceIds");
    const shouldConsumeHeadlineDraft =
      intent === "update-basics" &&
      typeof rawLabelSourceIds === "string" &&
      change.kind === "basics" &&
      typeof change.basics.label === "string" &&
      change.basics.label.trim() !== "";
    if (shouldConsumeHeadlineDraft) {
      const parsed = z
        .array(z.string().max(36).regex(STRICT_UUID_PATTERN))
        .max(APPLIED_IMPORT_SOURCE_IDS_MAX)
        .safeParse(safeJsonParse(rawLabelSourceIds));
      if (parsed.success) {
        await resolveAppliedImportLabel(session.personId, parsed.data);
      }
    }
    // The name draft edited through the basics editor: the same
    // group consumption and honest bookkeeping as the summary seam above —
    // only a save that actually left a name consumes the holders.
    const rawNameSourceIds = form.get("importNameSourceIds");
    const shouldConsumeNameDraft =
      intent === "update-basics" &&
      typeof rawNameSourceIds === "string" &&
      change.kind === "basics" &&
      typeof change.basics.name === "string" &&
      change.basics.name.trim() !== "";
    if (shouldConsumeNameDraft) {
      const parsed = z
        .array(z.string().max(36).regex(STRICT_UUID_PATTERN))
        .max(APPLIED_IMPORT_SOURCE_IDS_MAX)
        .safeParse(safeJsonParse(rawNameSourceIds));
      if (parsed.success) {
        await resolveAppliedImportName(session.personId, parsed.data);
      }
    }
    // The auth `user.name` one-way sync — the shared route-layer
    // helper; a nameless or blank-name save never fires it.
    // A form that left the name as it opened did not write it: the
    // stored name may be another writer's, so there is nothing to sync.
    const wroteName =
      change.kind === "basics" &&
      (change.base === undefined || change.base.name !== change.basics.name);
    if (change.kind === "basics" && wroteName) {
      await syncAuthUserName(request, change.basics.name);
    }
    // A noop delete (target already gone) reports itself so the client can
    // skip the undo toast: this request removed nothing.
    return outcome.noop === true
      ? { ok: true as const, version: outcome.version, noop: true as const }
      : { ok: true as const, version: outcome.version };
  }

  // Entry-unit intents are the only write surface; reject unknown intents.
  return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
}

function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/**
 * Onboarding uses the same readiness rule as matching. Work or education qualifies.
 * Skills, certificates and languages alone do not.
 */
export function OnboardingProfileFooter({
  onboarded,
  hasProfileMaterial,
  readVersion,
  returnTo = null,
}: {
  onboarded: boolean;
  hasProfileMaterial: boolean;
  readVersion?: () => number | null;
  returnTo?: string | null;
}) {
  const { t } = useTranslation("onboarding");
  const onClick = useOnboardingLink("profile", hasProfileMaterial ? "next" : "skip", readVersion);
  if (onboarded !== false) return null;
  const nextTo = withReturnTo("/conditions", returnTo);
  return (
    <PageFootBar data-testid="onboarding-profile-footer">
      {hasProfileMaterial ? (
        <span className="text-fg-muted text-sub" data-testid="onboarding-profile-material-present">
          {t("profileFooter.materialPresent")}
        </span>
      ) : (
        <span className="text-fg-faint text-sub" data-testid="onboarding-profile-skip-note">
          {t("profileFooter.skipNote")}
        </span>
      )}
      <div className="ml-auto">
        {hasProfileMaterial ? (
          <ButtonLink
            onClick={onClick}
            to={nextTo}
            variant="solid"
            data-testid="onboarding-profile-next"
          >
            {t("profileFooter.next")}
          </ButtonLink>
        ) : (
          // Writing on this page stays the primary move; skipping is the
          // quieter secondary path to the same destination.
          <ButtonLink onClick={onClick} to={nextTo} data-testid="onboarding-profile-skip">
            {t("profileFooter.skip")}
          </ButtonLink>
        )}
      </div>
    </PageFootBar>
  );
}

export default function ProfilePage({ loaderData, actionData }: Route.ComponentProps) {
  const { t } = useTranslation("profile");
  const shellData = useRouteLoaderData<typeof candidateShellLoader>("layouts/candidate-shell");
  const onboarded = shellData?.shell.onboarded ?? true;
  useOnboardingStep(onboarded ? null : "profile");
  const hasProfileMaterial = loaderData.hasProfileMaterial;
  useImportPoll(loaderData.importTray.hasPending);
  // The forms' own Banners show their cut-off sends in place (`IntentFailureBanner`),
  // and an entry's delete and undo say theirs in an error toast; this is the
  // page's Banner for the remaining hands — the shelf's remove, retry and
  // disclosure, the review's apply and dismiss, the intake's register, the
  // work section's fact answer and draft apply — whose pressed hand is the
  // retry (D-248).
  const sendFailed = useSendFailed(undefined);
  // Parse the `?focus=` deep link once; the ref pins the first
  // render's value), then consume it — the replace navigation strips the
  // params so re-renders and back-navigation never re-fire.
  const [searchParams, setSearchParams] = useSearchParams();
  const focusRef = useRef<ProfileFocus | null | undefined>(undefined);
  if (focusRef.current === undefined) focusRef.current = parseProfileFocus(searchParams);
  const focus = focusRef.current;
  // Editing the summary draft prefills the basics editor below
  // and scrolls to it. Saving consumes the listed sources.
  const [summaryDraftEdit, setSummaryDraftEdit] = useState<{
    value: string;
    sourceIds: string[];
  } | null>(null);
  // Editing the headline draft prefills its field.
  const [labelDraftEdit, setLabelDraftEdit] = useState<{
    value: string;
    sourceIds: string[];
  } | null>(null);
  // Editing the name draft prefills its field.
  const [nameDraftEdit, setNameDraftEdit] = useState<{
    value: string;
    sourceIds: string[];
  } | null>(null);
  const consumedRef = useRef(false);
  useEffect(() => {
    if (focus === null || consumedRef.current) return;
    consumedRef.current = true;
    document.getElementById(focusAnchorId(focus))?.scrollIntoView({ block: "start" });
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete("focus");
        return next;
      },
      { replace: true, preventScrollReset: true },
    );
  }, [focus, setSearchParams]);
  return (
    <>
      <main className="mx-auto w-full max-w-shell flex-1 p-6">
        {/* Workspace: the document takes all space left by the 380px rail. */}
        <div className="mx-auto w-full max-w-shell space-y-4">
          <PageHeader className="mb-4" title={t("overview.title")} />
          {/* Keep the materials shelf first in DOM order, then move it to a 380px side column on wide layouts. */}
          <div
            className="grid grid-cols-1 items-start gap-5 min-[1000px]:grid-cols-(--profile-workspace-cols)"
            style={{ "--profile-workspace-cols": "minmax(0,1fr) 380px" } as CSSProperties}
          >
            <aside
              ref={pageRailHeight}
              data-testid="import-rail-slot"
              className="min-w-0 empty:hidden min-[1000px]:order-last min-[1000px]:page-rail"
            >
              <MaterialsShelf
                sources={loaderData.importTray.sources}
                hasPending={loaderData.importTray.hasPending}
                storageConfigured={loaderData.importTray.storageConfigured}
              />
            </aside>
            <section className="min-w-0 space-y-8">
              {actionData !== undefined && "error" in actionData ? (
                <Banner variant="error" data-testid="save-error">
                  {actionData.error}
                </Banner>
              ) : null}
              {/* Keep import review adjacent to the document it can change. */}
              {loaderData.importTray.review !== null ? (
                <ImportReviewPanel
                  review={loaderData.importTray.review}
                  reviewCounts={loaderData.importTray.reviewCounts}
                  profile={loaderData.profile}
                  version={loaderData.version}
                  skillAlignments={loaderData.importTray.skillAlignments}
                  onEditSummary={(draft) => {
                    setSummaryDraftEdit(draft);
                    document.getElementById("section-basics")?.scrollIntoView({ block: "start" });
                  }}
                  onEditLabel={(draft) => {
                    setLabelDraftEdit(draft);
                    document.getElementById("section-basics")?.scrollIntoView({ block: "start" });
                  }}
                  onEditName={(draft) => {
                    setNameDraftEdit(draft);
                    document.getElementById("section-basics")?.scrollIntoView({ block: "start" });
                  }}
                />
              ) : null}
              <ProfileEditor
                profile={loaderData.profile}
                version={loaderData.version}
                contacts={loaderData.contacts}
                verification={loaderData.verification}
                draftSections={loaderData.draftSections}
                summaryDraft={summaryDraftEdit}
                labelDraft={labelDraftEdit}
                nameDraft={nameDraftEdit}
              />
              {sendFailed !== null ? <SendFailedBanner /> : null}
            </section>
          </div>
        </div>
      </main>
      <OnboardingProfileFooter
        onboarded={onboarded}
        readVersion={() =>
          sendFailed !== null || (actionData !== undefined && !("ok" in actionData))
            ? null
            : loaderData.version
        }
        hasProfileMaterial={hasProfileMaterial}
        returnTo={shellData?.onboardingReturnTo ?? null}
      />
    </>
  );
}

export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}

/**
 * The 5-second re-read while a material is processing, cut off before the
 * server's answer, leaves the page and what is typed into it as they are
 * (D-295); every other failed read is thrown on as it came.
 */
export async function clientLoader({ request, serverLoader }: Route.ClientLoaderArgs) {
  return keepThroughTimedReread(["routes/profile"], request, serverLoader);
}

// The settings modal opens over this route: a `?settings=`-only URL move
// (open/close/tab switch) re-runs no loader here.
export { shouldRevalidateIgnoringSettings as shouldRevalidate } from "../lib/settings-revalidate";
