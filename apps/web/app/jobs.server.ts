import {
  getExtensionBundle,
  jobListingAfterCommitSlot,
  jobPostingAfterCommitSlot,
  hasExtension,
} from "@matchwire/edition";
import {
  type AnyDb,
  type Transaction,
  withJobPostingTransaction,
  countMatchExclusions,
  createJobPosting,
  deleteDraftJob,
  getDb,
  getJobBrief,
  getJobPeople,
  getJobPosting,
  getPersonToken,
  JobBriefProhibitedError,
  JobPostingNotPublishableError,
  latestReturnedDeclines,
  listMatchedCandidatesForJob,
  MATCHED_CANDIDATES_SURFACES,
  type MatchDeclineReturnCause,
  type MatchExclusionCounts,
  OccupationUnknownError,
  type JobPostingRecord,
  JobPostingRefusedError,
  JobPostingVersionConflictError,
  JobStaffRefusedError,
  organizations,
  type PairOrigin,
  saveJobBrief,
  saveJobPeople,
  saveJobPosting,
  setJobAssigneeOnly,
  publishJobPosting,
  unpublishJobPosting,
  withTransaction,
} from "@matchwire/db";
import {
  type DisclosureContext,
  type JobPosting,
  type SaveJobPeopleInput,
  type JobPostingPublishItemId,
  type MatchDeclineKind,
  type MatchFitByAxis,
  UUID_PATTERN,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";

/**
 * Server-side job-posting data access (ADR-0077): React Router
 * loaders/actions are the web app's trusted server tier and call the
 * `@matchwire/db` choke points directly, using the same seams as MCP tools.
 * Reads/writes are organization-scoped through the session's
 * {@link DisclosureContext}; the reindex enqueue rides each choke point's
 * own transaction (ADR-0082), so nothing here enqueues. The write and its
 * job commit or roll back together.
 */

/** The organization organization's display name (pre-fills hiringOrganization.name). */
export async function viewerOrganizationName(context: DisclosureContext): Promise<string> {
  const name = await withTransaction(getDb(), async (tx) => {
    const [row] = await tx
      .select({ name: organizations.name })
      .from(organizations)
      .where(eq(organizations.id, context.organizationId))
      .limit(1);
    return row?.name;
  });
  return name ?? "";
}

export async function loadJobPosting(
  context: DisclosureContext,
  viewerPersonId: string,
  jobId: string,
): Promise<JobPostingRecord | null> {
  // A malformed route param is indistinguishable from a missing job — it
  // must not surface as a Postgres uuid-cast error.
  if (!UUID_PATTERN.test(jobId)) return null;
  // The staff viewer composes here (ADR-0149): an assignee-only job reads as
  // null for a non-assignee — the routes' existing redirect/404 arms are the
  // not-found equivalence.
  return await getJobPosting(getDb(), context, { side: "staff", personId: viewerPersonId }, jobId);
}

/**
 * One row of the room's candidate list: the match seam's
 * company read — a pair standing as a matched candidate on this job — as
 * the band renders it. The identity half is a discriminated union (ADR-0158's
 * pattern, ADR-0200): the identified arm alone carries the name; the
 * anonymous arm carries the pseudonymous handle. `ref` is the row's identity
 * on the page and the fade's key (the card row, or the interest row).
 */
export type RoomMatchedRow = {
  ref: string;
  personId: string;
  personToken: string;
  /** How the pair came into view (D-066's two chips). */
  origin: PairOrigin;
  /** The candidate's interest on a pair the engine drew — date interest arrived; null while none. */
  interestArrivedAt: Date | null;
  /** The note the candidate sent with their interest; null when none. */
  note: string | null;
  /** The four-axis fit — the same chips the matched card and the candidate's card wear. */
  fit: MatchFitByAxis;
} & ({ kind: "identified"; name: string } | { kind: "anonymous"; handle: string });

/**
 * The full room's band rows: the SAME set the employer home's
 * section, the Decisions tab and the MCP read derive from
 * (`listMatchedCandidatesForJob`) — the engine's standing cards in the job's
 * ranking order, then the people who said interested from search — with the
 * engine-origin rows' exposure recorded under the band's own surface
 * (`web:candidate-match`, exposure-or-fail, ADR-0072). Read for every full
 * room under the job-scope cap pause (the rows already standing hold the
 * job's places), never at zero credit, where the whole band folds (D-136 (2)).
 * The caller gates on fullRoom — preparing/closed rooms must neither read nor
 * record. A viewer who no longer resolves reads nothing and records nothing.
 */
export async function loadRoomMatched(
  context: DisclosureContext,
  input: { jobId: string; viewerPersonId: string },
): Promise<RoomMatchedRow[]> {
  const entries = await listMatchedCandidatesForJob(getDb(), context, {
    jobId: input.jobId,
    viewerPersonId: input.viewerPersonId,
    surface: MATCHED_CANDIDATES_SURFACES.room,
  });
  return entries.map((entry): RoomMatchedRow => {
    const shared = {
      ref: entry.ref,
      personId: entry.personId,
      personToken: entry.personToken,
      origin: entry.origin,
      interestArrivedAt: entry.interestArrivedAt,
      note: entry.note,
      fit: entry.fit,
    };
    return entry.identified
      ? { ...shared, kind: "identified", name: entry.candidateName }
      : { ...shared, kind: "anonymous", handle: entry.candidateName };
  });
}

/** Whether the viewer owns the job (`job_staff_assignments.owner`) — the band's hands are the owners' (R6). */
export async function isJobOwner(
  context: DisclosureContext,
  input: { jobId: string; viewerPersonId: string },
): Promise<boolean> {
  const people = await getJobPeople(getDb(), context, input.jobId);
  return people.owners.some((owner) => owner.personId === input.viewerPersonId);
}

export interface RoomMatchReturnNote {
  kind: MatchDeclineKind;
  cause: MatchDeclineReturnCause;
}

/**
 * The match band's re-entry annotations: per shown person, the
 * latest decline that no longer suppresses this job — prior reason kind plus
 * the cause-grade change (profile updated / job changed / the chosen date
 * arrived / explicitly released). A post-serve bounded read over the shown
 * rows only (never a serve-path stage), keyed for the row join. Staff
 * surfaces only; the vocabulary never reaches a candidate-facing wire. Read
 * as the viewing staff member (ADR-0149): a decline recorded on a job that
 * person cannot see annotates nothing.
 */
export async function loadRoomMatchReturnNotes(
  context: DisclosureContext,
  input: { jobId: string; personIds: readonly string[]; viewerPersonId: string },
): Promise<Record<string, RoomMatchReturnNote>> {
  const { viewerPersonId, ...served } = input;
  const notes = await latestReturnedDeclines(
    getDb(),
    context,
    { personId: viewerPersonId },
    served,
  );
  return Object.fromEntries(
    [...notes.values()].map((note) => [note.personId, { kind: note.kind, cause: note.cause }]),
  );
}

/**
 * The room footer's exclusion counts: how many candidates
 * the engine's load gates withhold from this job's rail, per closed reason.
 * A thin wrapper over the `countMatchExclusions` mirror — counts only, no
 * ids; aggregates emit no impression (ADR-0072). Staff surfaces only (the
 * job room); nothing candidate-facing reads this. Read as the session's
 * staff member (ADR-0149): the counts speak only of jobs that member can see.
 */
export async function countRoomMatchExclusions(
  context: DisclosureContext,
  input: { jobId: string; viewerPersonId: string },
): Promise<MatchExclusionCounts> {
  return await countMatchExclusions(
    getDb(),
    context,
    { personId: input.viewerPersonId },
    { jobId: input.jobId },
  );
}

/** Start checks on this request only. Never await them or copy request data into a commit. */
export function beginPostingOperation(
  request: Request,
  { organizationId, personId }: { organizationId: string; personId: string },
) {
  if (!hasExtension(jobPostingAfterCommitSlot) && !hasExtension(jobListingAfterCommitSlot))
    return null;
  const operation = Object.freeze({});
  const failed = () => console.error("Job posting preparation failed");
  async function prepare() {
    for (const hook of [
      ...getExtensionBundle(jobPostingAfterCommitSlot),
      ...getExtensionBundle(jobListingAfterCommitSlot),
    ]) {
      try {
        void hook.prepare?.({ request, organizationId, personId, operation }).catch(failed);
      } catch {
        failed();
      }
    }
  }
  void prepare().catch(failed);
  return operation;
}

export type CreatePostingResult = { ok: true; jobId: string };

/**
 * Create through the choke point (always a draft; reindex enqueued in-tx).
 * The choke's row check — an occupation number that names no row
 * (ADR-0237) — propagates as `OccupationUnknownError`: the creation route
 * catches it as an invalid submission, and every other caller hands the
 * choke numbers it read from stored documents.
 */
export async function createPosting(
  context: DisclosureContext,
  posting: JobPosting,
  origin?: { personId: string; source: "ui" | "import"; operation: object | null },
): Promise<CreatePostingResult> {
  const { jobId } = await createJobPosting(getDb(), context, { posting, ...origin });
  return { ok: true, jobId };
}

/**
 * Start a new job from an existing one: copy the posting content (retitled by
 * the caller's suffix pattern), the staff assignments, and the private brief
 * (saved as its own version 1) into an UNPUBLISHED draft — never the publish
 * state, import sources, derived criteria, requisition state, or version
 * history. Returns null for an invisible source (missing and
 * cross-organization are indistinguishable — no existence oracle). The brief
 * copy rides the saveJobBrief choke, so the save-time prohibited-criteria
 * lint (ADR-0146) covers it; a pre-gate source brief that no longer passes
 * degrades to a brief-less duplicate instead of failing the whole copy.
 */
export async function duplicatePosting(
  context: DisclosureContext,
  input: {
    sourceJobId: string;
    operation: object | null;
    /** The acting staff member — the owner fallback keeping owners non-empty. */
    creatorPersonId: string;
    /** i18n retitle (localized copy of the title), applied before the create. */
    copyTitle: (title: string) => string;
  },
): Promise<{ jobId: string; title: string } | null> {
  if (!UUID_PATTERN.test(input.sourceJobId)) return null;
  return await withJobPostingTransaction(getDb(), context, async (tx, writes) => {
    const source = await getJobPosting(
      tx,
      context,
      { side: "staff", personId: input.creatorPersonId },
      input.sourceJobId,
    );
    if (source === null) return null;
    const posting: JobPosting = { ...source.posting, title: input.copyTitle(source.posting.title) };
    let jobId: string;
    try {
      ({ jobId } = await writes.create({
        posting,
        source: "ui",
        personId: input.creatorPersonId,
        operation: input.operation,
      }));
    } catch (error) {
      // A stored reference whose row has since gone cannot be copied: the same
      // refusal the route gives a missing source.
      if (error instanceof OccupationUnknownError) return null;
      throw error;
    }

    await copyJobDetails(tx, context, input, jobId, source.assigneeOnly);
    return { jobId, title: posting.title };
  });
}

async function copyJobDetails(
  tx: Transaction,
  context: DisclosureContext,
  input: { sourceJobId: string; creatorPersonId: string },
  jobId: string,
  assigneeOnly: boolean,
) {
  const sourcePeople = await getJobPeople(tx, context, input.sourceJobId);
  const owners = sourcePeople.owners.map((person) => person.personId);
  const people = {
    owners: owners.length === 0 ? [input.creatorPersonId] : owners,
    interviewers: sourcePeople.interviewers.map((person) => person.personId),
  };
  try {
    await saveJobPeople(tx, context, { jobId, people, actorPersonId: input.creatorPersonId });
  } catch (error) {
    if (!(error instanceof JobStaffRefusedError) || error.reason === "job_not_found") throw error;
    // A copied person no longer assignable (role changed):
    // fall back to the creator so the new draft still lands owned.
    await saveJobPeople(tx, context, {
      jobId,
      people: { owners: [input.creatorPersonId], interviewers: [] },
      actorPersonId: input.creatorPersonId,
    });
  }

  if (assigneeOnly) {
    // A failed restriction must roll back the copy.
    await setJobAssigneeOnly(tx, context, {
      jobId,
      assigneeOnly: true,
      actorPersonId: input.creatorPersonId,
    });
  }

  const brief = await getJobBrief(tx, context, input.sourceJobId);
  if (brief !== null) {
    try {
      await saveJobBrief(tx, context, { jobId, brief });
    } catch (error) {
      // A stored brief that no longer passes the save-time lint (a pre-gate
      // row): the duplicate still lands — posting and people are copied,
      // only the brief copy is skipped (the people-fallback degradation
      // stance). Post-gate rows all passed the lint, so this line is
      // defensive, not a path.
      if (!(error instanceof JobBriefProhibitedError)) throw error;
    }
  }
}

export type DiscardDraftResult = { ok: true } | { conflict: string } | { refused: "draft_in_use" };

/**
 * The duplicate's undo: delete the never-published draft the
 * duplicate just made, through the one choke that removes a job row. `null`
 * for an invisible job (missing and cross-organization are
 * indistinguishable); the typed refusals map to the brief's error band.
 */
export async function discardDraftPosting(
  context: DisclosureContext,
  viewerPersonId: string,
  input: { jobId: string; expectedVersion: number },
): Promise<DiscardDraftResult | null> {
  if (!UUID_PATTERN.test(input.jobId)) return null;
  try {
    const deleted = await deleteDraftJob(
      getDb(),
      context,
      { side: "staff", personId: viewerPersonId },
      input,
    );
    return deleted === null ? null : { ok: true };
  } catch (error) {
    if (error instanceof JobPostingVersionConflictError) return { conflict: error.message };
    if (error instanceof JobPostingRefusedError && error.reason === "draft_in_use") {
      return { refused: "draft_in_use" };
    }
    throw error;
  }
}

/** The publish-gate refusal: the unmet statutory item ids. */
interface NotPublishableResult {
  notPublishable: JobPostingPublishItemId[];
}

interface PostingForm {
  posting: JobPosting;
  operation: object | null;
  people: SaveJobPeopleInput;
  /** Omitted when the toggle did not change. */
  assigneeOnly?: boolean;
}

type AssignmentRefusal =
  | { peopleRefused: JobStaffRefusedError["reason"] }
  | { visibilityRefused: JobPostingRefusedError["reason"] };

export async function savePostingPeople(
  db: AnyDb,
  context: DisclosureContext,
  actorPersonId: string,
  jobId: string,
  { people, assigneeOnly }: Pick<PostingForm, "people" | "assigneeOnly">,
): Promise<AssignmentRefusal | null> {
  try {
    await saveJobPeople(db, context, { jobId, people, actorPersonId });
  } catch (error) {
    if (error instanceof JobStaffRefusedError) return { peopleRefused: error.reason };
    throw error;
  }
  // Apply the toggle against the new assignments (ADR-0149).
  if (assigneeOnly !== undefined) {
    try {
      await setJobAssigneeOnly(db, context, { jobId, assigneeOnly, actorPersonId });
    } catch (error) {
      if (error instanceof JobPostingRefusedError) return { visibilityRefused: error.reason };
      throw error;
    }
  }
  return null;
}

/** Expected refusals keep the saved draft. An unexpected error aborts the request. */
export async function saveAndPublishPosting(
  context: DisclosureContext,
  personId: string,
  form: PostingForm,
  existing?: { jobId: string; expectedVersion: number },
) {
  const viewer = { side: "staff", personId } as const;
  const origin = { source: "ui", operation: form.operation } as const;
  return await withJobPostingTransaction(getDb(), context, async (tx, writes) => {
    const { jobId, version } = existing
      ? {
          jobId: existing.jobId,
          ...(await writes.save(viewer, { ...existing, ...origin, posting: form.posting })),
        }
      : { version: 1, ...(await writes.create({ ...origin, posting: form.posting, personId })) };
    const refused = await savePostingPeople(tx, context, personId, jobId, form);
    if (refused) return { jobId, ...refused };
    const actorToken = await getPersonToken(tx, personId);
    try {
      await writes.publish(viewer, {
        jobId,
        expectedVersion: version,
        ...origin,
        ...(actorToken !== null && { actorToken }),
      });
    } catch (error) {
      const refusal = translate(error);
      if (refusal) return { jobId, ...refusal };
      throw error;
    }
    return { ok: true as const, jobId, version };
  });
}

export async function savePosting(
  context: DisclosureContext,
  personId: string,
  input: PostingForm & { jobId: string; expectedVersion: number; publish: boolean },
) {
  const { jobId, expectedVersion, posting, operation } = input;
  try {
    if (input.publish)
      return await saveAndPublishPosting(context, personId, input, { jobId, expectedVersion });
    const { version } = await saveJobPosting(
      getDb(),
      context,
      { side: "staff", personId },
      { jobId, expectedVersion, posting, operation, source: "ui" },
    );
    const refused = await savePostingPeople(getDb(), context, personId, jobId, input);
    return refused ?? { ok: true as const, version };
  } catch (error) {
    if (error instanceof JobPostingRefusedError) return { closed: true };
    if (error instanceof OccupationUnknownError) return { invalid: error.message };
    const typed = translate(error);
    if (typed !== undefined) return typed;
    throw error;
  }
}

export type PublishPostingResult =
  | { ok: true; publishedAt: Date | null }
  | { conflict: string }
  | NotPublishableResult;

/** Publish (gate enforced in the choke point) or unpublish; reindex enqueued in-tx. */
export async function setPostingPublished(
  context: DisclosureContext,
  viewerPersonId: string,
  input: {
    jobId: string;
    expectedVersion: number;
    published: boolean;
    operation?: object | null;
    /** The publishing staff person (persons.id), used as the `job_published` event actor. */
    actorPersonId?: string;
  },
): Promise<PublishPostingResult> {
  let publishedAt: Date | null;
  try {
    if (input.published) {
      // Resolve the actor's opaque subject_token. The event
      // recipient is the publishing human; an unresolvable person simply
      // emits no event (the choke point's actor-less arm).
      const actorToken =
        input.actorPersonId === undefined
          ? undefined
          : ((await getPersonToken(getDb(), input.actorPersonId)) ?? undefined);
      ({ publishedAt } = await publishJobPosting(
        getDb(),
        context,
        { side: "staff", personId: viewerPersonId },
        {
          jobId: input.jobId,
          expectedVersion: input.expectedVersion,
          ...(actorToken !== undefined && { actorToken }),
          ...(input.operation && { source: "ui", operation: input.operation }),
        },
      ));
    } else {
      ({ publishedAt } = await unpublishJobPosting(
        getDb(),
        context,
        { side: "staff", personId: viewerPersonId },
        input,
      ));
    }
  } catch (error) {
    const typed = translate(error);
    if (typed !== undefined) return typed;
    throw error;
  }
  return { ok: true, publishedAt };
}

/** Map the choke points' typed errors to action-result shapes (anything else rethrows). */
function translate(error: unknown): { conflict: string } | NotPublishableResult | undefined {
  if (error instanceof JobPostingVersionConflictError) {
    return { conflict: error.message };
  }
  if (error instanceof JobPostingNotPublishableError) {
    return { notPublishable: error.unmetItems };
  }
  return undefined;
}
