import { z } from "zod";

/**
 * Boundary gates for the capture layer's enum-like `text` columns: the
 * columns are the format lock, these Zod enums are the
 * gate. Value sets extend additively without a migration — extend the enum
 * here and the new value is accepted everywhere.
 *
 * `packages/db` types its `$type<>()` columns with the types inferred from
 * these enums, so the database layer and this gate cannot drift.
 */

/** How a claim or captured event entered the system (ADR-0064). */
export const provenanceSchema = z
  .enum(["provided", "observed", "inferred"])
  .describe(
    'How the claim or event entered the system: "provided" (self-reported), "observed" (seen in behavior), or "inferred" (derived by a model).',
  );
export type Provenance = z.infer<typeof provenanceSchema>;

/**
 * `interests.kind` — bidirectional intent, negatives first-class. The
 * employer's one move is the proposal (`offered`, `job_to_person` only); the
 * candidate answers a proposal with `interested` or `passed` (`person_to_job`
 * only — a pass adds nothing to history and allows another proposal).
 */
export const interestKindSchema = z
  .enum([
    "interested",
    "offered",
    "passed",
    "saved",
    "not_interested",
    "dismissed",
    "withdrawn",
    "declined",
  ])
  .describe(
    'Interest event kind: "interested" (the candidate\'s own expression of interest — person_to_job), "offered" (the employer\'s proposal of one published job — job_to_person), "passed" (the candidate passed on a proposed job — person_to_job; adds nothing to history, the employer may propose again), "saved", "not_interested", "dismissed", "withdrawn" (seeker-initiated), or "declined" (hirer-initiated).',
  );
export type InterestKind = z.infer<typeof interestKindSchema>;

/**
 * `availability_signals.kind`. The three job-change-intent levels ({@link MOBILITY_LEVELS}, the whole
 * vocabulary of the canonical profile's `mobility`)
 * pair with the two side-job values (`open_to_side_job` expresses side-job interest,
 * `not_open_to_side_job` withdraws it) so the side-job axis is expressible in both directions. The
 * append-only signal history may still hold {@link RETIRED_MOBILITY_HISTORY_KINDS}; readers of that
 * history go through {@link deriveOpenToWork}, never this enum.
 */
export const availabilitySignalKindSchema = z
  .enum([
    "actively_looking",
    "open_to_move",
    "open_to_side_job",
    "not_looking",
    "not_open_to_side_job",
  ])
  .describe(
    'Availability / mobility: "actively_looking", "open_to_move", "open_to_side_job", "not_looking", or "not_open_to_side_job" (withdrawing the side-job desire).',
  );
export type AvailabilitySignalKind = z.infer<typeof availabilitySignalKindSchema>;

/**
 * The three job-change-intent levels of the product canon,
 * strictly ordered from least to most ready to move: `not_looking < open_to_move < actively_looking`. The
 * UI's mobility selector writes exactly this subset to `CandidateProfile.mobility`.
 *
 * This ordered three-level scale is THE canonical job-change-intent vocabulary (ADR-0084 revised) and, since
 * candidate profile 3.0.0, the field's whole type (`z.enum(MOBILITY_LEVELS)`): the side-job kinds are signal
 * kinds only, and the profile write choke moves a residual side-job value onto `sideJobDesire` via
 * {@link normalizeMobility} before the parse (the 3.0.0 migration folded the stored rows the same way).
 */
export const MOBILITY_LEVELS = [
  "not_looking",
  "open_to_move",
  "actively_looking",
] as const satisfies readonly AvailabilitySignalKind[];
export type MobilityLevel = (typeof MOBILITY_LEVELS)[number];

/**
 * Job-change-intent levels that were retired from the vocabulary but survive in the append-only
 * `availability_signals` history (`forbid_mutation` — history is never rewritten). A retired level is
 * not writable anywhere ({@link availabilitySignalKindSchema} rejects it, {@link normalizeMobility} folds a
 * residual stored profile value onto its successor), but a history READER must keep reading it with the
 * meaning it had: `ready_to_move` (ready immediately, folded onto `actively_looking`) disclosed. `open_to_info` is
 * deliberately absent — it never disclosed.
 */
const RETIRED_MOBILITY_HISTORY_KINDS = ["ready_to_move"] as const;

/**
 * The intent levels whose selection starts disclosure: "open to a good opportunity", or `open_to_move`, and
 * above. {@link deriveOpenToWork} takes the current levels from here.
 */
export const OPEN_TO_WORK_MOBILITY_LEVELS = [
  "open_to_move",
  "actively_looking",
] as const satisfies readonly MobilityLevel[];

/**
 * The disclosing set {@link deriveOpenToWork} reads: the current levels plus the retired history kinds.
 * Exported for the SQL twin of the derivation (`candidateMatchingIntentSql`, `@matchwire/db`).
 */
export const DISCLOSING_MOBILITY_KINDS: readonly string[] = [
  ...OPEN_TO_WORK_MOBILITY_LEVELS,
  ...RETIRED_MOBILITY_HISTORY_KINDS,
];

/**
 * The ADR-0084 openToWork derivation: `openToWork` is a VALUE DERIVED from the job-change-intent axis,
 * never an independent preference — `open_to_move` and above discloses, everything else (unset, `not_looking`,
 * a deviant stored value) does not. Pure and total over any string so callers can feed a raw
 * stored `mobility` without a schema parse; the profile write chokes apply it via {@link
 * applyDerivedOpenToWork} on EVERY write, which is what makes a non-disclosing-intent × disclosure-on
 * contradiction structurally unrepresentable. A retired history kind ({@link RETIRED_MOBILITY_HISTORY_KINDS})
 * derives what it derived before retirement, so a signal-history reader sees old rows unchanged.
 */
export function deriveOpenToWork(mobility?: string): boolean {
  return DISCLOSING_MOBILITY_KINDS.includes(mobility ?? "");
}

/**
 * Deterministic write-time normalization of the openToWork axis: the stored `openToWork` must AGREE with {@link
 * deriveOpenToWork} of the profile's mobility. A profile that already agrees (absent ≡ false) passes through
 * UNTOUCHED — representation preserved, so consistent documents round-trip verbatim (ADR-0092 export fidelity).
 * A contradiction is silently normalized: a deriving intent sets `openToWork: true`; a non-deriving one
 * DROPS the contradicting `true` key (not `openToWork: undefined` — the document equals a never-written
 * profile). Idempotent and pure — callers get a new object on rewrite, never a mutation. Applied by
 * `saveCandidateProfile` / `createCandidateProfile` (`@matchwire/db`) in the normalization stage, covering
 * every write path (web save, `saveIntent` merge, MCP `update_candidate_profile` / `import_resume`).
 */
export function applyDerivedOpenToWork<
  T extends { mobility?: AvailabilitySignalKind; openToWork?: boolean },
>(profile: T): T {
  const derived = deriveOpenToWork(profile.mobility);
  if ((profile.openToWork === true) === derived) {
    return profile;
  }
  if (derived) {
    return { ...profile, openToWork: true };
  }
  const { openToWork: _contradiction, ...rest } = profile;
  return rest as unknown as T;
}

/**
 * The side-job sibling of {@link deriveOpenToWork} (ADR-0165): the side-job
 * disclosure axis derives solely from the stored side-job desire — true iff
 * it is exactly "open". Pure and total over any raw stored string so callers
 * can feed an unparsed document. Unlike `openToWork` this derivation is
 * never stored: the intent gate reads it live, and no write choke, backfill,
 * or index depends on it. Disclosure through this axis additionally requires
 * the gate's own-employer audience proof — deriving true here never
 * discloses by itself.
 */
export function deriveOpenToSideJob(sideJobDesire?: string): boolean {
  return sideJobDesire === "open";
}

/** The side-job axis value each deprecated mobility kind normalizes onto. */
const SIDE_JOB_DESIRE_BY_SIGNAL = {
  open_to_side_job: "open",
  not_open_to_side_job: "not_open",
} as const;

/**
 * Deterministic write-time normalization of the job-change-intent axis, applied BEFORE the schema parse so a
 * legacy value from any door self-heals instead of failing it. Three mappings: the side-job kinds are not
 * `mobility` values (the 3.0.0 contract narrowed the field to {@link MOBILITY_LEVELS}) and belong on the
 * `sideJobDesire` axis (they express side-job interest, not job-change intent); the retired level `open_to_info` stores as `not_looking` — the two derived identical
 * behavior everywhere ({@link deriveOpenToWork} false), so the rewrite changes nothing observable; and the
 * retired level `ready_to_move` stores as `actively_looking` — both disclose, so disclosure, the agent's
 * activity and the report state are unchanged, and only the label and the rail's derived sentence become the
 * successor's (drizzle 0205 rewrites the stored rows the same way).
 * {@link MOBILITY_LEVELS}, profiles without `mobility`, and out-of-vocabulary strings pass through untouched
 * (identity — the parse right after this call still rejects garbage), so the function is idempotent and total
 * over raw stored documents. Pure — callers get a new object, never a mutation.
 *
 * Applied by `saveCandidateProfile` / `createCandidateProfile` (`@matchwire/db`) in their shared normalization
 * stage right before the schema parse, so every profile write path (web save, `saveIntent` merge, MCP
 * `update_candidate_profile` / `import_resume`, creation-time imports) converges on the canonical vocabulary
 * without a bulk data migration.
 */
export function normalizeMobility<
  T extends {
    mobility?: string;
    sideJobDesire?: "open" | "not_open";
  },
>(profile: T): T {
  if (profile.mobility === "open_to_info") {
    return { ...profile, mobility: "not_looking" } as T;
  }
  if (profile.mobility === "ready_to_move") {
    return { ...profile, mobility: "actively_looking" } as T;
  }
  if (profile.mobility !== "open_to_side_job" && profile.mobility !== "not_open_to_side_job") {
    return profile;
  }
  const desire = profile.sideJobDesire ?? SIDE_JOB_DESIRE_BY_SIGNAL[profile.mobility];
  // Drop the key (not `mobility: undefined`) so the normalized document
  // serializes without a spurious key and equals a never-written profile.
  const { mobility: _deprecated, ...rest } = profile;
  return { ...rest, sideJobDesire: desire } as T;
}

/** The entry sections {@link normalizePeriods} heals — the write boundary's period-rule sections. */
const PERIOD_NORMALIZED_SECTIONS = ["work", "education"] as const;

/**
 * Older work and education entries with only a start date meant ongoing. Restore that
 * meaning before validating a full write or a merged section update. Respect explicit
 * `current` values and leave malformed entries for validation. Return an unchanged
 * document by identity and copy only on repair.
 */
export function normalizePeriods<T extends { work?: unknown; education?: unknown }>(profile: T): T {
  let changed = false;
  const healed: Record<string, unknown> = { ...profile };
  for (const section of PERIOD_NORMALIZED_SECTIONS) {
    const entries = profile[section];
    if (!Array.isArray(entries)) continue;
    let sectionChanged = false;
    const nextEntries = entries.map((entry) => {
      const isNonRecordEntry = entry === null || typeof entry !== "object" || Array.isArray(entry);
      if (isNonRecordEntry) return entry;
      const record = entry as Record<string, unknown>;
      const isNotLegacyStartOnly =
        record.startDate === undefined ||
        record.endDate !== undefined ||
        record.current !== undefined;
      if (isNotLegacyStartOnly) return entry;
      sectionChanged = true;
      return { ...record, current: true };
    });
    if (sectionChanged) {
      healed[section] = nextEntries;
      changed = true;
    }
  }
  return changed ? (healed as T) : profile;
}

/**
 * Drops every location-preference entry CONTAINED by another entry of the same
 * list: a region entry (ISO 3166-2, `"JP-13"`) falls exactly when its whole
 * country (ISO 3166-1 alpha-2, `"JP"`) is also listed — the country already
 * covers it, so the drop is meaning-preserving (every location predicate
 * derives the same verdict). Whole-country entries always stay, order is
 * preserved, and duplicates pass through untouched (uniqueness is not this
 * axis's contract). A list without a contained pair returns the SAME array
 * (identity — the {@link normalizePeriods} posture), so the function is
 * idempotent and total. Pure — callers never see a mutation.
 *
 * A region is recognized by its hyphen at position 3 — the exact shape the
 * 0176 SQL twin matches (`LIKE '__-%'`) — so a malformed string (`"JPX-1"`)
 * never folds and stays for the schema parse to reject loudly.
 */
export function dropContainedLocationPreferences<T extends string>(
  list: readonly T[],
): readonly T[] {
  const isRegion = (entry: string): boolean => entry.charAt(2) === "-";
  const countries = new Set<string>(list.filter((entry) => !isRegion(entry)));
  const folded = list.filter((entry) => !isRegion(entry) || !countries.has(entry.slice(0, 2)));
  return folded.length === list.length ? list : folded;
}

/**
 * Deterministic write-time containment resolution of `desiredLocations`, applied BEFORE the
 * write-schema parse: a stored or submitted list carrying both a whole country and one of its regions
 * (`["JP", "JP-13"]`) folds to the country via {@link dropContainedLocationPreferences}. The UI gesture
 * resolves the OPPOSITE way (a region chosen while its whole country is selected REPLACES the country —
 * a narrowing intent the picker can read); a raw list handed to a write door carries no intent, so this
 * choke folds in the meaning-preserving direction (country ⊃ region, predicates unchanged). A region can
 * only fall when its country stays, so a non-empty list never folds to empty and the write schema's
 * `min(1)` is undisturbed. Profiles without the key, non-array shapes, and lists with non-string entries
 * pass through untouched (garbage is left for the parse to reject loudly), and an unchanged document
 * returns the SAME object. Idempotent, total, and pure.
 *
 * Applied by `normalizeResumeForWrite` and by `saveCandidateProfileSections`' post-merge parse
 * (`@matchwire/db`), so every profile write door (web conditions action, MCP `save_conditions` /
 * `update_candidate_profile` / `import_resume`) converges without door-local implementations.
 */
export function normalizeLocationContainment<T extends { desiredLocations?: unknown }>(
  profile: T,
): T {
  const entries = profile.desiredLocations;
  if (
    !Array.isArray(entries) ||
    !entries.every((entry): entry is string => typeof entry === "string")
  )
    return profile;
  const folded = dropContainedLocationPreferences(entries);
  return folded === entries ? profile : { ...profile, desiredLocations: folded };
}

/**
 * `match_outcomes.kind` — the reciprocal learning label (ADR-0046-compatible).
 * `declined` is the candidacy machine's hirer-initiated terminal. Values are
 * additive because the column is untyped `text`.
 */
export const matchOutcomeKindSchema = z
  .enum(["mutual_interest", "agreed", "hired", "withdrawn", "declined"])
  .describe(
    'Match outcome kind: "mutual_interest", "agreed", "hired", "withdrawn" (seeker-initiated), or "declined" (hirer-initiated).',
  );
export type MatchOutcomeKind = z.infer<typeof matchOutcomeKindSchema>;

/** `verification_annotations.state` — transitions are new rows, never mutations. */
export const verificationStateSchema = z
  .enum(["unverified", "verified", "disputed", "expired"])
  .describe('Verification state: "unverified", "verified", "disputed", or "expired".');
export type VerificationState = z.infer<typeof verificationStateSchema>;

/** `verification_annotations.method`. */
export const verificationMethodSchema = z
  .enum(["issuer_authoritative", "vc_reference", "document_review"])
  .describe('Verification method: "issuer_authoritative", "vc_reference", or "document_review".');
export type VerificationMethod = z.infer<typeof verificationMethodSchema>;

/** `verification_annotations.issuer_trust_level`. */
export const issuerTrustLevelSchema = z
  .enum(["authoritative", "trusted", "asserted", "unknown"])
  .describe('Issuer trust level: "authoritative", "trusted", "asserted", or "unknown".');
export type IssuerTrustLevel = z.infer<typeof issuerTrustLevelSchema>;
