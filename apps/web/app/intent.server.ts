import {
  getCandidateProfilesByTokens,
  getDb,
  getJobPostingsByIds,
  getPersonToken,
  InterestRefusedError,
  jobCounterpartOrganizationId,
  listFormedInterestPairJobsByPersonId,
  listJobInterests,
  listPairOriginsForJob,
  listProposalLedgerForPersons,
  loadProposalOptions,
  loadProposalTermsOption,
  ProfileVersionConflictError,
  proposeFromMatchedCandidate,
  proposeJobs,
  recordInterest,
  saveIntent,
  type InterestRefusalReason,
  type JobPostingViewer,
  type PairOrigin,
  type ProposalCurrentState,
  type ProposalLedgerEntry,
  type ProposalOption,
  type ProposalTermsOption,
} from "@matchwire/db";
import type {
  CandidatePostingAssessment,
  CandidateProfile,
  DisclosureContext,
  IntentFields,
  InterestKind,
} from "@matchwire/schema";
import { anonymousHandleOf, assessCandidateAgainstPosting } from "@matchwire/schema";
import {
  isNewMatchingPaused,
  proposalJobRefusalFor,
  proposalOrganizationRefusalFor,
} from "./matching-pause.server";

/**
 * Server-side intent/interest data access (ADR-0077): React Router
 * loaders/actions call the `@matchwire/db` choke points directly — the same
 * seams reused by MCP tools. Intent saves enqueue reindex and rules work
 * inside the choke point's transaction; interest verbs
 * are capture, not profile content, so they enqueue nothing.
 */

export type SaveIntentActionResult = { ok: true; version: number } | { conflict: string };

/** Save intent through the choke point, which enqueues reindex and rules work in-transaction. */
export async function saveIntentForPerson(input: {
  personId: string;
  intent: IntentFields;
  expectedVersion: number;
  operation?: object | undefined;
}): Promise<SaveIntentActionResult> {
  let version: number;
  try {
    const { operation, ...change } = input;
    ({ version } = await saveIntent(getDb(), change, operation && { source: "ui", operation }));
  } catch (error) {
    if (error instanceof ProfileVersionConflictError) {
      return { conflict: error.message };
    }
    throw error;
  }
  return { ok: true, version };
}

export type ExpressInterestResult =
  | { ok: true; mutual: boolean }
  | { refused: InterestRefusalReason };

/**
 * The interest choke's own word for a refusal. A relayed refusal
 * (`InterestRefusedError.relayed`: the edition module's word, passed through
 * by the proposal writer) belongs to the employer's proposal alone and never
 * reaches a candidate's verb or a decision's answer; one that did would be a
 * defect, so it is thrown through rather than mislabelled. The unit that
 * hands the organization's arm to `recordInterest` the same relayed way
 * widens this function (and `ExpressInterestResult`) in the same change.
 */
export function ownInterestReason(error: InterestRefusedError): InterestRefusalReason {
  if (error.relayed === true) throw error;
  return error.reason as InterestRefusalReason;
}

/**
 * Record one interest verb for the SESSION person as actor. Candidate verbs
 * (`person_to_job`) target the actor's own pair; the employer's `declined`
 * (`job_to_person`) carries the target person's token from the panel. The
 * employer's affirmative move is the proposal ({@link proposeJobsForPerson}) —
 * `job_to_person` × `interested` refuses at the choke (`kind_direction_mismatch`).
 *
 * On the CANDIDATE arm the counterpart is the JOB's employer, resolved from
 * the job row: a candidate expresses interest in any employer's
 * published posting (ADR-0070), so no session organization could be the right
 * answer. On the EMPLOYER arm the acting staff member's own organization is
 * required and unchanged — the choke refuses when it differs from the job's,
 * which is what keeps staff off other employers' postings.
 */
export async function expressInterest(input: {
  actorPersonId: string;
  direction: "person_to_job" | "job_to_person";
  kind: InterestKind;
  jobId: string;
  personToken?: string;
  rationale?: string;
  /** The candidate's note to the company on `interested` (ADR-0235 §2) — the choke refuses it elsewhere. */
  note?: string;
  /** Required on the `job_to_person` arm; absent on the candidate arm. */
  employerOrganizationId?: string;
}): Promise<ExpressInterestResult> {
  const db = getDb();
  const actorToken = await getPersonToken(db, input.actorPersonId);
  if (actorToken === null) {
    return { refused: "person_not_found" };
  }
  const personToken = input.direction === "person_to_job" ? actorToken : input.personToken;
  if (personToken === undefined) {
    return { refused: "person_not_found" };
  }
  const organizationId =
    input.direction === "job_to_person"
      ? (input.employerOrganizationId ?? null)
      : await jobCounterpartOrganizationId(db, input.jobId);
  if (organizationId === null) {
    return { refused: "job_not_found" };
  }
  try {
    const result = await recordInterest(
      db,
      { organizationId },
      {
        actorToken,
        direction: input.direction,
        kind: input.kind,
        personToken,
        jobId: input.jobId,
        ...(input.rationale !== undefined &&
          input.rationale !== "" && {
            rationale: input.rationale,
          }),
        ...(input.note !== undefined && input.note !== "" && { note: input.note }),
        // The candidate's own hand meets the organization arm of the
        // recruitment gate (ADR-0133): the choke asks the seam for the job's
        // organization on `interested` alone and refuses with the seat's
        // reason, so every door — the job page, the match card, the
        // proposal's card — shows the one `job_not_accepting` sentence.
        ...(input.direction === "person_to_job" && {
          organizationMatchingPaused: isNewMatchingPaused,
        }),
      },
    );
    return { ok: true, mutual: result.state.mutual };
  } catch (error) {
    if (error instanceof InterestRefusedError) {
      return { refused: ownInterestReason(error) };
    }
    throw error;
  }
}

/** For both sides of a selection, any Sec-GPC header suppresses the optional hook. */
export function selectionGpc(request: Request): boolean {
  return request.headers.has("Sec-GPC");
}

export type ProposeJobsActionResult =
  | {
      ok: true;
      jobs: Array<{ jobId: string; state: "waiting" | "mutual" }>;
      /** The terms row this proposal recorded, always awaiting the answer; null when none was proposed. */
      terms: { agreementId: string; state: "waiting" } | null;
      /** The chat a mutual transition opened in this call; null otherwise. */
      threadId: string | null;
    }
  | {
      /** The writer's own word, or — with `relayed` — the edition module's word passed through verbatim. */
      refused: InterestRefusalReason | (string & {});
      jobIds?: readonly string[];
      terms?: true;
      /** `true` when `refused` is the edition module's refusal of one job, relayed by the writer; the route answers 409. */
      relayed?: true;
    };

/**
 * The employer's move inside a match (product canon §3 4.): propose one or
 * several of the organization's published jobs to the room's person — no
 * message, all jobs or none — through the SAME `proposeJobs` choke the MCP
 * `propose_jobs` tool calls. The room's params carry a person id, so the
 * target's token is resolved here. Both arms of the one question are handed
 * over here, because the interest spine reads no edition; the choke asks
 * them in its own transaction, and the inbound exemption is its own gate.
 */
export async function proposeJobsForPerson(
  context: DisclosureContext,
  input: {
    actorPersonId: string;
    personId: string;
    jobIds: readonly string[];
    gpc?: boolean;
    /** Propose terms independent of any job posting as well, or alone. */
    terms?: boolean;
  },
): Promise<ProposeJobsActionResult> {
  const db = getDb();
  const [actorToken, personToken] = await Promise.all([
    getPersonToken(db, input.actorPersonId),
    getPersonToken(db, input.personId),
  ]);
  if (actorToken === null || personToken === null) {
    return { refused: "person_not_found" };
  }
  try {
    const result = await proposeJobs(db, context, {
      actorToken,
      personToken,
      gpc: input.gpc,
      jobIds: input.jobIds,
      ...(input.terms !== undefined && { terms: input.terms }),
      viewer: { side: "staff", personId: input.actorPersonId },
      organizationRefusal: proposalOrganizationRefusalFor(context.organizationId),
      jobRefusal: proposalJobRefusalFor(context.organizationId),
    });
    return {
      ok: true,
      jobs: result.jobs.map((job) => ({ jobId: job.jobId, state: job.state })),
      terms: result.terms,
      threadId: result.openedThread?.id ?? null,
    };
  } catch (error) {
    if (error instanceof InterestRefusedError) {
      return {
        refused: error.reason,
        ...(error.jobIds !== undefined && { jobIds: error.jobIds }),
        ...(error.terms === true && { terms: true }),
        ...(error.relayed === true && { relayed: true }),
      };
    }
    throw error;
  }
}

/**
 * The picker's send from a matched candidate's card or band row: the SAME gates and writer as
 * {@link proposeJobsForPerson}, composed
 * with the pass on the matched job when the picker left it unchecked —
 * whether proposing other jobs or only terms independent of a job —
 * in ONE transaction (`proposeFromMatchedCandidate`); the session person is
 * the pass's `decided_by`.
 */
export async function proposeJobsFromMatchedCandidate(
  context: DisclosureContext,
  input: {
    actorPersonId: string;
    personId: string;
    jobIds: readonly string[];
    gpc?: boolean;
    terms?: boolean;
    matchedJobId: string;
  },
): Promise<ProposeJobsActionResult> {
  const db = getDb();
  const [actorToken, personToken] = await Promise.all([
    getPersonToken(db, input.actorPersonId),
    getPersonToken(db, input.personId),
  ]);
  if (actorToken === null || personToken === null) {
    return { refused: "person_not_found" };
  }
  try {
    const result = await proposeFromMatchedCandidate(db, context, {
      actorToken,
      personToken,
      gpc: input.gpc,
      jobIds: input.jobIds,
      ...(input.terms !== undefined && { terms: input.terms }),
      matchedJobId: input.matchedJobId,
      decidedBy: input.actorPersonId,
      viewer: { side: "staff", personId: input.actorPersonId },
      organizationRefusal: proposalOrganizationRefusalFor(context.organizationId),
      jobRefusal: proposalJobRefusalFor(context.organizationId),
    });
    return {
      ok: true,
      jobs: result.jobs.map((job) => ({ jobId: job.jobId, state: job.state })),
      terms: result.terms,
      threadId: result.openedThread?.id ?? null,
    };
  } catch (error) {
    if (error instanceof InterestRefusedError) {
      return {
        refused: error.reason,
        ...(error.jobIds !== undefined && { jobIds: error.jobIds }),
        ...(error.terms === true && { terms: true }),
        ...(error.relayed === true && { relayed: true }),
      };
    }
    throw error;
  }
}

/** The picker's terms row — the db read as is; its dates serialize on the wire. */
export type RoomProposalTermsOption = ProposalTermsOption;

/**
 * The room's terms row (product canon §3 4.): no conditions are
 * compared and only the write answers that the terms cannot be proposed
 * (ADR-0143), so the row carries just the pair's standing state, read from
 * its latest agreement record. `null` for a person outside the premise (no
 * formed pair) and for a missing person (fail closed), exactly as the job
 * rows answer `[]`.
 */
export async function loadProposalTermsOptionForPerson(
  context: DisclosureContext,
  viewerPersonId: string,
  input: { personId: string },
): Promise<RoomProposalTermsOption | null> {
  const db = getDb();
  const personToken = await getPersonToken(db, input.personId);
  if (personToken === null) return null;
  return await loadProposalTermsOption(
    db,
    context,
    { side: "staff", personId: viewerPersonId },
    { personToken },
  );
}

/**
 * One row of the room's proposal picker: the db row (every published job the
 * viewer may see, with the write's gates mirrored read-only) plus the room's
 * own assessment for the row's one-line fit — the SAME
 * `assessCandidateAgainstPosting` the comparison table renders, computed here so the
 * raw profile never travels. Null while the candidate is not openToWork
 * (preference-derived bits stay off the wire, matching the table's absence)
 * or the posting could not be read.
 */
export interface RoomProposalOption {
  jobId: string;
  title: string;
  /** false ⇔ the matching rules exclude the job for this person — proposal disabled, no reason, never checkable. */
  proposable: boolean;
  /** Present only on a formed pair — the origin chip (matched by the engine, or interested from search). */
  origin?: { kind: "matched" | "expressed_interest"; at: Date };
  /** The candidate's note sent with their standing interested — quoted on the headline; absent when none. */
  note?: string;
  /** The pair's standing proposal state; null while nothing stands. */
  current: ProposalCurrentState | null;
  facts: ProposalOption["facts"];
  assessment: CandidatePostingAssessment | null;
}

/**
 * The room's proposal picker rows (ADR-0143, product canon §3 4.): the
 * organization's published jobs through the shared db read — `[]` for a
 * person outside the premise (no formed pair and no standing proposal on a
 * job the viewer sees) and for a missing person
 * (fail closed) — with the room's assessment computed per row when the
 * candidate's profile is open (`profile` null = closed, no verdicts).
 */
export async function loadProposalOptionsForPerson(
  context: DisclosureContext,
  viewerPersonId: string,
  input: { personId: string; profile: CandidateProfile | null },
): Promise<RoomProposalOption[]> {
  const db = getDb();
  const personToken = await getPersonToken(db, input.personId);
  if (personToken === null) return [];
  const viewer = { side: "staff" as const, personId: viewerPersonId };
  const options = await loadProposalOptions(db, context, viewer, { personToken });
  if (options.length === 0) return [];
  const postings =
    input.profile === null
      ? []
      : await getJobPostingsByIds(
          db,
          context,
          viewer,
          options.map((option) => option.jobId),
        );
  const postingById = new Map(postings.map((record) => [record.jobId, record.posting]));
  return options.map((option) => {
    const posting = postingById.get(option.jobId);
    return {
      jobId: option.jobId,
      title: option.title,
      proposable: option.proposable,
      ...(option.origin !== undefined && { origin: option.origin }),
      ...(option.note !== undefined && { note: option.note }),
      current: option.current,
      facts: option.facts,
      assessment:
        input.profile === null || posting === undefined
          ? null
          : assessCandidateAgainstPosting(input.profile, posting),
    };
  });
}

/**
 * The contextless room picker's feed (ADR-0143): the published jobs holding
 * a formed pair with this person, through the shared db read — the
 * organization's own standing proposal admits the person to the proposal
 * but forms no pair, so it adds no job here. `[]` for a missing person
 * (fail closed).
 */
export async function listFormedPairJobOptions(
  context: DisclosureContext,
  viewerPersonId: string,
  input: { personId: string },
): Promise<Array<{ jobId: string; title: string }>> {
  return await listFormedInterestPairJobsByPersonId(
    getDb(),
    context,
    { side: "staff", personId: viewerPersonId },
    input,
  );
}

/** One row of the room's mutual interest band — only what the band renders. */
export interface MutualBandRow {
  personToken: string;
  /**
   * identified → real name; anonymous → the pseudonymous handle (ADR-0200).
   * BOTH arms carry `personId` and door into the person's room — an
   * employer judges the anonymous card there (ADR-0143); only the identity
   * fields differ by arm.
   */
  person:
    | { kind: "identified"; personId: string; name: string }
    | { kind: "anonymous"; personId: string; handle: string };
  /** When mutuality (re-)completed. */
  mutualAt: Date;
  /**
   * The pair's still-voiceless auto-opened conversation (ADR-0142) — the
   * band row's door into `/messages/:threadId`; null for a pre-ruling
   * threadless mutual (door-less, label + date only).
   */
  threadId: string | null;
  /**
   * How the pair came into view on this job (ADR-0143's two arms) — the
   * band's origin chip, the same reading as the overview tab's list. Absent
   * on a historical mutual formed by employer verbs alone.
   */
  origin?: PairOrigin;
}

/**
 * The room's pre-pipeline band: mutual pairs still waiting for a first voice
 * (ADR-0142 — no candidacy, and either no thread or an auto-opened thread
 * with zero messages). One
 * `listJobInterests` read with the read-side flag — the filter runs before
 * consent resolution inside the choke point, so pairs the band never shows
 * write no disclosure event. The anonymous profile document never reaches
 * the client: the band carries only the handle and the room door for
 * anonymous counterparts (ADR-0200).
 */
export async function loadMutualBand(
  context: DisclosureContext,
  viewerPersonId: string,
  jobId: string,
): Promise<MutualBandRow[]> {
  const entries = await listJobInterests(
    getDb(),
    context,
    { side: "staff", personId: viewerPersonId },
    jobId,
    { mutualUnmetOnly: true },
  );
  // The anonymous arm carries no person id on the wire shape; the door
  // needs one, so resolve the band's tokens in ONE bounded keyed fetch.
  const anonymousTokens = entries.flatMap((entry) =>
    entry.person?.kind === "anonymous" ? [entry.personToken] : [],
  );
  const personIdByToken = new Map(
    (await getCandidateProfilesByTokens(getDb(), anonymousTokens)).map(
      (row) => [row.personToken, row.personId] as const,
    ),
  );
  const rows: MutualBandRow[] = [];
  for (const entry of entries) {
    // The flag guarantees a resolvable person and a mutualAt; skip
    // defensively rather than render a row the band cannot label.
    if (entry.person === null || entry.mutualAt === undefined) continue;
    let person: MutualBandRow["person"];
    if (entry.person.kind === "identified") {
      person = { kind: "identified", personId: entry.person.personId, name: entry.person.name };
    } else {
      const personId = personIdByToken.get(entry.personToken);
      if (personId === undefined) continue;
      person = { kind: "anonymous", personId, handle: anonymousHandleOf(personId) };
    }
    rows.push({
      personToken: entry.personToken,
      person,
      mutualAt: entry.mutualAt,
      threadId: entry.threadId ?? null,
      ...(entry.origin !== undefined && { origin: entry.origin }),
    });
  }
  return rows;
}

/** One row of the overview tab's candidate list the engine did not serve: a person the company knows through THIS job. */
export interface RoomKnownRow {
  personToken: string;
  /** Same fold as {@link MutualBandRow.person}: both arms carry `personId` and door into the person's room. */
  person:
    | { kind: "identified"; personId: string; name: string }
    | { kind: "anonymous"; personId: string; handle: string };
}

/**
 * The job page's second arm (ADR-0134 — the per-job list tells a candidate
 * who sent interest from search apart from an engine match; ADR-0143's
 * arm-inbound, and the company's own proposal): every pair of THIS job that
 * the person's own interested or the company's `offered` formed, that is
 * not mutual (the pipeline tab's band holds those, ADR-0142), has no
 * candidacy (a candidacy is a stage row — `exclude.personIds` is the
 * board's people, the same line the mutual band draws) and the engine did
 * not just serve (`exclude.tokens`). One `listJobInterests` read in the
 * default shape — identities fold as the mutual band's do (ADR-0200) and
 * nothing is recorded: these rows are not engine results, so they log no
 * exposure (ADR-0072's logged ≡ shown covers the engine's rows only). Order
 * is the caller's (the loader sorts by origin instant once it has read it).
 */
export async function loadRoomKnownPeople(
  context: DisclosureContext,
  viewerPersonId: string,
  jobId: string,
  exclude: { tokens: ReadonlySet<string>; personIds: ReadonlySet<string> },
): Promise<RoomKnownRow[]> {
  const entries = await listJobInterests(
    getDb(),
    context,
    { side: "staff", personId: viewerPersonId },
    jobId,
  );
  // The people who said interested from search are the band's matched rows
  // now (the match seam's second arm); this arm keeps only the
  // company's own standing proposals — awaiting a reply, or passed and proposable
  // again — that are not mutual.
  const known = entries.filter(
    (entry) =>
      !entry.mutual &&
      entry.employer.strong === "offered" &&
      !exclude.tokens.has(entry.personToken),
  );
  const anonymousTokens = known.flatMap((entry) =>
    entry.person?.kind === "anonymous" ? [entry.personToken] : [],
  );
  const personIdByToken = new Map(
    (await getCandidateProfilesByTokens(getDb(), anonymousTokens)).map(
      (row) => [row.personToken, row.personId] as const,
    ),
  );
  const rows: RoomKnownRow[] = [];
  for (const entry of known) {
    // An erased person (the pair verbs outlive the person) has no row to door into.
    if (entry.person === null) continue;
    let person: RoomKnownRow["person"];
    if (entry.person.kind === "identified") {
      person = { kind: "identified", personId: entry.person.personId, name: entry.person.name };
    } else {
      const personId = personIdByToken.get(entry.personToken);
      if (personId === undefined) continue;
      person = { kind: "anonymous", personId, handle: anonymousHandleOf(personId) };
    }
    if (exclude.personIds.has(person.personId)) continue;
    rows.push({ personToken: entry.personToken, person });
  }
  return rows;
}

/**
 * The overview list's two sidecars, keyed by personId for the rows the
 * loader already holds (both arms, tokens in hand): the pair's origin on
 * this job ({@link listPairOriginsForJob} — the engine's rows read `matched`
 * from the exposure the band's read just recorded) and the person's
 * proposal ledger ({@link listProposalLedgerForPersons} — the same fold the
 * candidate room's picker reads, ADR-0149's viewer axis on the job titles).
 * Empty rows ⇒ two empty records and no query.
 */
export async function loadRoomPeopleSidecars(
  context: DisclosureContext,
  viewer: JobPostingViewer,
  input: { jobId: string; people: readonly { personToken: string; personId: string }[] },
): Promise<{
  origins: Record<string, PairOrigin>;
  proposals: Record<string, ProposalLedgerEntry[]>;
}> {
  const origins: Record<string, PairOrigin> = {};
  const proposals: Record<string, ProposalLedgerEntry[]> = {};
  if (input.people.length === 0) return { origins, proposals };
  const personTokens = [...new Set(input.people.map((row) => row.personToken))];
  const personIdByToken = new Map(input.people.map((row) => [row.personToken, row.personId]));
  const [originByToken, ledgerByToken] = await Promise.all([
    listPairOriginsForJob(getDb(), context, { jobId: input.jobId, personTokens }),
    listProposalLedgerForPersons(getDb(), context, viewer, { personTokens }),
  ]);
  for (const [token, origin] of originByToken) {
    const personId = personIdByToken.get(token);
    if (personId !== undefined) origins[personId] = origin;
  }
  for (const [token, entries] of ledgerByToken) {
    const personId = personIdByToken.get(token);
    if (personId !== undefined) proposals[personId] = entries;
  }
  return { origins, proposals };
}
