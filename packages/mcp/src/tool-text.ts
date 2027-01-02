import { DEFAULT_LOCALE, type SupportedLocale } from "@matchwire/schema";
import type { CredentialRealm } from "@matchwire/db";
import IntlMessageFormat, { type PrimitiveType } from "intl-messageformat";
import en from "./locales/en.json" with { type: "json" };
import ja from "./locales/ja.json" with { type: "json" };
import zhHans from "./locales/zh-Hans.json" with { type: "json" };
import zhHant from "./locales/zh-Hant.json" with { type: "json" };
import type { ToolErrorCode, ToolErrorPayload } from "./tool-error";

/** MCP-owned human-facing copy. Discovery, schemas, and domain data never use this catalog. */
export const TOOL_DISPLAY_KEYS = [
  "cannot_end_employment",
  "end_employment_needs_person",
  "invalid_conditions",
  "not_found",
  "search_unavailable",
  // The material seam speaks its own stable messages over the generic
  // `already_open` / `already_resolved` reason slugs — the display overrides
  // keep the domain byte-identical to its seam.
  "material_already_open",
  "material_already_resolved",
  // `invalid_url` is shared with the webhook seam, whose message names a
  // webhook. The material shelf speaks its own stable text over the same
  // reason slug, and carries no guard detail (the shared validator returns a
  // reason, not the guard's discriminator).
  "material_invalid_url",
  "material_invalid_file",
  "material_storage_required",
] as const;
type ToolDisplayKey = (typeof TOOL_DISPLAY_KEYS)[number];

export const DEGRADATION_KEYS = [
  "match_index_pending",
  "match_precompute_pending",
  "recommend_jobs_index_pending",
  "recommend_jobs_precompute_pending",
] as const;
export type DegradationKey = (typeof DEGRADATION_KEYS)[number];

const REASON_KEYS = [
  "binding_required",
  "start_date_required",
  "agreement_not_available",
  "already_agreed",
  "already_canceled",
  "already_mutual",
  "already_proposed",
  "already_recorded",
  "aspect_type_mismatch",
  "aspects_changed",
  "authority_refused",
  "already_open",
  "already_requested",
  "already_resolved",
  "already_shared",
  "assignee_not_found",
  "availability_slot_date_order",
  // Deprecated emitter, retained forever within MCP major 1 (ADR-0073). The
  // record-opening gate that raised it retired: share_material's
  // material arm is the person's explicit grant, the decisions page's choke.
  "beyond_disclosure",
  "blank_paste",
  "brief_moved",
  "candidacy_not_active",
  "candidacy_not_found",
  "candidate_not_found",
  "candidate_withdrawn",
  "cannot_propose",
  "classification_failed",
  "confirmed_slot_conflict",
  "connection_inactive",
  "contact_not_registered",
  "conversation_closed",
  "defaults_moved",
  // Deprecated emitter, retained forever within MCP major 1: error reasons
  // are an additive-only wire vocabulary (ADR-0073). The application door
  // that raised it retired; the room's proposal reuses a standing record.
  "duplicate_candidacy",
  "duplicate_endpoint_name",
  "duplicate_endpoint_url",
  "duplicate_pool_name",
  // Deprecated emitter, retained forever within MCP major 1: error reasons
  // are an additive-only wire vocabulary (ADR-0073).
  "duplicate_profile_email",
  "empty_input",
  "empty_patch",
  "employment_conflict",
  // Deprecated emitter, retained forever within MCP major 1: error reasons
  // are an additive-only wire vocabulary (ADR-0073).
  "employment_date_order",
  "evaluator_not_member",
  "grantee_not_found",
  // Deprecated emitter, retained forever within MCP major 1: error reasons
  // are an additive-only wire vocabulary (ADR-0073).
  "hidden_section",
  "identity_closed",
  "insufficient_scope",
  "interview_not_done",
  "invalid_arrivals_cursor",
  "invalid_candidacy_transition",
  "invalid_conditions",
  "invalid_cursor",
  "invalid_interview_slot_transition",
  "invalid_profile",
  "invalid_requisition_transition",
  "invalid_snapshot",
  "invalid_url",
  "interview_slot_cancelled",
  "interview_slot_confirmed",
  "interview_slot_contact_invalid",
  "interview_slot_date_order",
  "interview_slot_declined",
  "interview_slot_in_past",
  "interview_slot_not_confirmed",
  "interview_slot_note_not_allowed",
  "interview_started",
  "items_empty",
  "job_closed",
  "job_not_available",
  "job_not_found",
  "job_not_published",
  "job_not_accepting",
  "invalid_instant",
  "material_not_found",
  "no_open_agreement",
  "no_open_proposal",
  "not_auto_row",
  "option_unknown",
  "org_row_not_found",
  "original_date_changed",
  "kind_direction_mismatch",
  // Deprecated emitter, retained forever within MCP major 1 (ADR-0073). The
  // lead-time acceptance gate that raised it retired: the agent's
  // accept is the screen's accept, the same choke.
  "lead_time_boundary",
  "message_not_found",
  "no_relationship",
  "no_rule",
  "not_accepting",
  "not_candidate",
  "not_employer_participant",
  "not_evaluator",
  "no_open_card",
  "no_open_thread",
  "not_oauth_client",
  "not_participant",
  "not_publishable",
  "pair_not_formed",
  "pair_not_mutual",
  "profile_moved",
  "refused_org_not_found",
  "required_unanswered",
  "rows_limit",
  "sms_kind_not_served",
  "text_too_long",
  "version_ceiling",
  "not_requester",
  "not_self",
  "not_thread_staff",
  "note_not_allowed",
  "note_too_long",
  "occurred_at_out_of_order",
  "open_to_work_derived",
  "participant_not_found",
  // Deprecated emitter, retained forever within MCP major 1: error reasons
  // are an additive-only wire vocabulary (ADR-0073). The messaging seam now
  // emits `participant_not_found` — the predicate this name claimed cannot
  // exist, since `persons` carries no organization column (ADR-0070).
  "participant_not_in_organization",
  "paste_too_long",
  "persona_mismatch",
  "person_not_found",
  "occupation_text_invalid",
  "occupation_unknown",
  "pool_not_found",
  "prohibited_criteria",
  "rationale_not_allowed",
  "realm_arm_mismatch",
  "refused_organization",
  "rule_not_allowed",
  "seat_restricted",
  "stale_notice",
  "subject_mismatch",
  "subject_not_member",
  "thread_closed",
  "thread_not_found",
  "watchlist_immutable",
] as const;
type ReasonKey = (typeof REASON_KEYS)[number];

type CatalogKey =
  | `error.${ToolErrorCode}`
  | `reason.${ReasonKey}`
  | `display.${ToolDisplayKey}`
  | `degradation.${DegradationKey}`;

type LocaleCatalog = Record<CatalogKey, string>;

/** Exported for structural coverage tests; runtime callers render through the functions below. */
export const MCP_TEXT_CATALOG: Record<SupportedLocale, LocaleCatalog> = {
  en,
  ja,
  "zh-Hans": zhHans,
  "zh-Hant": zhHant,
};

type NotFoundDisplayResource =
  | "person"
  | "person_or_job"
  | "person_or_selection"
  | "job_posting"
  | "candidacy"
  | "candidacy_or_slot"
  | "interview_slot"
  | "person_or_conversation"
  | "thread"
  | "replyable_thread"
  | "evaluation_request"
  | "webhook_endpoint"
  | "availability_slot"
  | "conversation_engagement"
  | "material_request"
  | "material"
  | "condition"
  | "proposal"
  | "agreement"
  | "published_job";

/** Key-specific display arguments keep call sites typed; raw prose is never accepted here. */
export type ToolDisplayText =
  | { key: "cannot_end_employment"; values?: undefined }
  | { key: "end_employment_needs_person"; values?: undefined }
  | { key: "invalid_conditions"; values: { issues: PrimitiveType } }
  | { key: "not_found"; values: { resource: NotFoundDisplayResource } }
  | { key: "search_unavailable"; values: { surface: "jobs" | "candidates" } }
  | { key: "material_already_open"; values?: undefined }
  | { key: "material_already_resolved"; values?: undefined }
  | {
      key: "material_invalid_url" | "material_invalid_file" | "material_storage_required";
      values?: undefined;
    };

function value(
  details: ToolErrorPayload["details"],
  key: string,
  fallback = "none",
): PrimitiveType {
  const candidate = details?.[key];
  return typeof candidate === "string" || typeof candidate === "number" ? candidate : fallback;
}

function listValue(details: ToolErrorPayload["details"], key: string): PrimitiveType {
  const candidate = details?.[key];
  return Array.isArray(candidate) ? candidate.join(", ") : "?";
}

/**
 * Deduplicate each quoted expression with its field name, when present.
 * Preserve the order of the first occurrences. If the classifier supplies
 * no expressions, return `none` so the catalog omits the list clause.
 */
function violationsValue(
  locale: SupportedLocale,
  details: ToolErrorPayload["details"],
): PrimitiveType {
  const candidate = details?.violations;
  if (!Array.isArray(candidate)) return "none";
  const items: string[] = [];
  for (const entry of candidate) {
    const violation = entry as { field?: unknown; expression?: unknown };
    if (typeof violation.expression !== "string") continue;
    const field = typeof violation.field === "string" ? violation.field : "";
    const item =
      locale === "en"
        ? `${field}${field ? " " : ""}“${violation.expression}”`
        : `${field}「${violation.expression}」`;
    if (!items.includes(item)) items.push(item);
  }
  return items.length === 0 ? "none" : items.join(", ");
}

const REASON_KEY_BY_REASON: Partial<Record<string, ReasonKey>> = Object.fromEntries(
  REASON_KEYS.map((key) => [key, key]),
);

export function errorCatalogKey(error: ToolErrorPayload): CatalogKey {
  const reasonKey = error.reason === undefined ? undefined : REASON_KEY_BY_REASON[error.reason];
  return reasonKey === undefined ? `error.${error.code}` : `reason.${reasonKey}`;
}

function render(
  locale: SupportedLocale,
  key: CatalogKey,
  values: Record<string, PrimitiveType>,
): string {
  return String(new IntlMessageFormat(MCP_TEXT_CATALOG[locale][key], locale).format(values));
}

/**
 * Render human-facing tool failure text without consulting raw Error.message.
 *
 * `face` is the realm of the connection the refusal goes to, and the only
 * input that picks a wording by who reads it: a refusal the two faces share
 * reads, on the candidate face, without the caller's organization, because a
 * candidate belongs to no organization (ADR-0070). The kind and the reason are
 * the same on both faces; any other face, or none, reads the employer wording.
 */
export function renderToolError(
  locale: SupportedLocale = DEFAULT_LOCALE,
  error: ToolErrorPayload,
  options: { toolName: string; display?: ToolDisplayText; face?: CredentialRealm },
): string {
  const key: CatalogKey =
    options.display === undefined ? errorCatalogKey(error) : `display.${options.display.key}`;
  return render(locale, key, {
    toolName: options.toolName,
    face: options.face ?? "employer",
    boundary: value(error.details, "boundary", "?"),
    candidacyId: value(error.details, "candidacyId"),
    confirmedSlotId: value(error.details, "confirmedSlotId"),
    expectedVersion: value(error.details, "expectedVersion", "?"),
    from: value(error.details, "from", "?"),
    latestVersion: value(error.details, "latestVersion", "?"),
    priorStartDate: value(error.details, "priorStartDate", "?"),
    requiredScope: value(error.details, "requiredScope", "?"),
    retryAt: value(error.details, "retryAt", "?"),
    sections: listValue(error.details, "sections"),
    state: value(error.details, "state", "unknown"),
    threadId: value(error.details, "threadId"),
    to: value(error.details, "to", "?"),
    unmetItems: listValue(error.details, "unmetItems"),
    urlGuard: value(error.details, "urlGuard", "invalid"),
    violations: violationsValue(locale, error.details),
    ...options.display?.values,
  });
}

export function renderDegradation(
  locale: SupportedLocale = DEFAULT_LOCALE,
  key: DegradationKey,
): string {
  return render(locale, `degradation.${key}`, {});
}

/** Structural test helper: every supported locale must own exactly the same typed key set. */
export const MCP_TEXT_CATALOG_KEYS: CatalogKey[] = Object.keys(en) as (keyof typeof en)[];
