import {
  getDb,
  getJobExternalPublication,
  grantJobExternalPublication,
  JobExternalPublicationAuthorityError,
  JobExternalPublicationConflictError,
  type JobExternalPublicationRecord,
  type JobExternalPublicationReference,
  JobExternalPublicationRefusedError,
  type JobPostingRecord,
  withdrawJobExternalPublication,
} from "@matchwire/db";
import {
  type DisclosureContext,
  JOB_EXTERNAL_PUBLICATION_POLICY_VERSION,
  type JobExternalPublicationReadiness,
  jobExternalPublicationReadiness,
  publicJobPath,
  isoDatetimeSchema,
} from "@matchwire/schema";
import { isCalendarDate, zonedDateTimeToUtc } from "./lib/zoned-time";

/**
 * Server-side access to a job's internet listing (ADR-0077): the brief
 * route's loader and action call the external-publication choke points
 * (`getJobExternalPublication`, `grantJobExternalPublication`,
 * `withdrawJobExternalPublication`, ADR-0082) directly, over the same seams
 * the MCP tools use. Nothing here touches `job_external_publications` or its
 * history — the choke re-verifies the staff member's authority inside its
 * own transaction and writes the attribution row (`actor_kind = 'ui'`, the
 * credential columns null, ADR-0080). This module builds the `ui` reference
 * from the session, widens the form's calendar dates to instants, and maps
 * the typed errors to the route's result vocabulary.
 */

/** What the section renders: the stored permission, the content's readiness, and the two facts a grant needs. */
export interface JobExternalPublicationView {
  permission: JobExternalPublicationRecord;
  readiness: JobExternalPublicationReadiness;
  /** Latest posting version — the grant's `expectedPostingVersion`. */
  postingVersion: number;
  /** Market publication instant (ISO 8601), or null for a draft. */
  publishedAt: string | null;
  /** The public page's URL as a string — the same path the MCP read returns. */
  publicUrl: string;
}

/**
 * The public web origin: `MW_PUBLIC_WEB_URL` when the deployment states it,
 * else the request's own origin (local development) — the
 * `connectorRedirectUri` fold, never a fabricated absolute URL.
 */
export function publicWebOrigin(request: Request): string {
  const configured = process.env.MW_PUBLIC_WEB_URL;
  return configured !== undefined && configured.trim() !== ""
    ? configured
    : new URL(request.url).origin;
}

/** The public page's absolute URL for one job, joined from the ONE path builder the MCP read uses too. */
export function publicJobUrl(origin: string, jobId: string): string {
  return new URL(publicJobPath(jobId), origin).href;
}

/**
 * The section's view for a job the caller already read through the gated
 * posting read (`loadJobPosting`); `null` when the permission read — the same
 * staff visibility predicate — sees nothing.
 */
export async function loadJobExternalPublication(
  context: DisclosureContext,
  viewerPersonId: string,
  record: JobPostingRecord,
  origin: string,
): Promise<JobExternalPublicationView | null> {
  const permission = await getJobExternalPublication(
    getDb(),
    context,
    { side: "staff", personId: viewerPersonId },
    record.jobId,
  );
  if (permission === null) return null;
  return {
    permission,
    readiness: jobExternalPublicationReadiness(record.posting),
    postingVersion: record.version,
    publishedAt: record.publishedAt?.toISOString() ?? null,
    publicUrl: publicJobUrl(origin, record.jobId),
  };
}

/** The staff member acting through the web session — the `ui` arm of the reference. */
export interface StaffActor {
  organizationId: string;
  personId: string;
  /** `staff_auth_users.id` (the session's better-auth user). */
  authUserId: string;
}

function uiReference(actor: StaffActor): JobExternalPublicationReference {
  return {
    kind: "ui",
    organizationId: actor.organizationId,
    personId: actor.personId,
    userId: actor.authUserId,
  };
}

/** A refusal the section shows in its Banner — the choke's reason, or the opaque authority answer. */
type JobExternalPublicationRefusal =
  | JobExternalPublicationRefusedError["reason"]
  | JobExternalPublicationAuthorityError["reason"];

export type JobExternalPublicationOutcome =
  | { ok: true; changed: boolean; permission: JobExternalPublicationRecord }
  | { conflict: { axis: "permission" | "posting"; expectedVersion: number; latestVersion: number } }
  | { refused: JobExternalPublicationRefusal };

function outcomeOf(error: unknown): JobExternalPublicationOutcome {
  if (error instanceof JobExternalPublicationConflictError) {
    return {
      conflict: {
        axis: error.axis,
        expectedVersion: error.expectedVersion,
        latestVersion: error.latestVersion,
      },
    };
  }
  if (error instanceof JobExternalPublicationRefusedError) return { refused: error.reason };
  if (error instanceof JobExternalPublicationAuthorityError) return { refused: error.reason };
  throw error;
}

export interface GrantExternalPublicationInput {
  jobId: string;
  expectedPermissionVersion: number;
  expectedPostingVersion: number;
  /** ISO 8601 instants with offset — widened from the form's calendar dates by the route. */
  originalPublishedAt: string;
  validThrough: string;
}

/** Permit the internet listing as the signed-in staff member — the same choke the MCP grant tool calls. */
export async function grantExternalPublicationForJob(
  actor: StaffActor,
  input: GrantExternalPublicationInput,
  operation?: object | null,
): Promise<JobExternalPublicationOutcome> {
  try {
    const result = await grantJobExternalPublication(
      getDb(),
      uiReference(actor),
      {
        ...input,
        // The disclosure policy the server judges under — never a form field.
        policyVersion: JOB_EXTERNAL_PUBLICATION_POLICY_VERSION,
      },
      operation,
    );
    return { ok: true, changed: result.changed, permission: result.permission };
  } catch (error) {
    return outcomeOf(error);
  }
}

/** Withdraw the internet listing as the signed-in staff member; market publication is untouched. */
export async function withdrawExternalPublicationForJob(
  actor: StaffActor,
  input: { jobId: string; expectedPermissionVersion: number },
): Promise<JobExternalPublicationOutcome> {
  try {
    const result = await withdrawJobExternalPublication(getDb(), uiReference(actor), input);
    return { ok: true, changed: result.changed, permission: result.permission };
  } catch (error) {
    return outcomeOf(error);
  }
}

const CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** The choke's own instant gate — a stored value sent back must still pass it, or the route answers 400, never 500. */
const STORED_INSTANT = isoDatetimeSchema({ offset: true });

/**
 * One form date → one instant in the device's zone: the original listing
 * date at the start of its day, the deadline at the end of its day (the last
 * moment applications are still open). A stored original date comes back as
 * the ISO instant the section rendered and passes through unchanged — the
 * choke refuses a changed one, so the form never re-derives it.
 */
function instantOf(value: string, timeZone: string, endOfDay: boolean): string | null {
  if (CALENDAR_DATE.test(value)) {
    if (!isCalendarDate(value)) return null;
    let instant: Date;
    try {
      // An unknown zone throws inside the shared zoned-time seam — the 400 arm.
      instant = zonedDateTimeToUtc(value, endOfDay ? "23:59" : "00:00", timeZone);
    } catch {
      return null;
    }
    if (Number.isNaN(instant.getTime())) return null;
    return new Date(instant.getTime() + (endOfDay ? 59_999 : 0)).toISOString();
  }
  return STORED_INSTANT.safeParse(value).success && Number.isFinite(Date.parse(value))
    ? value
    : null;
}

/** The grant form's two instants, or null when a field is missing or malformed (the route's 400). */
export function externalPublicationInstantsFromForm(
  form: FormData,
): { originalPublishedAt: string; validThrough: string } | null {
  const timeZone = form.get("timeZone");
  const original = form.get("originalPublishedAt");
  const valid = form.get("validThrough");
  if (typeof timeZone !== "string" || typeof original !== "string" || typeof valid !== "string") {
    return null;
  }
  const originalPublishedAt = instantOf(original, timeZone, false);
  const validThrough = instantOf(valid, timeZone, true);
  if (originalPublishedAt === null || validThrough === null) return null;
  return { originalPublishedAt, validThrough };
}
