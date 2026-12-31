/**
 * The MCP "first voice" guidance vocabulary (ADR-0073/0083).
 *
 * Tiny English constants shared across the tool-description surface so the calling-order and permission
 * framing is authored ONCE and pinned by a single pattern test (`description-guidance.test.ts`), never
 * drifting per file.
 *
 * They intentionally carry no forbidden-promise vocabulary such as watching, push, or auto-execution:
 * connecting the server grows a door an agent may read through and, within the scopes the person granted,
 * act through — it does not grow a background process. See `instructions.ts` for the same honesty frame at
 * the server-instructions layer, and `forbidden-words.test.ts` for the guard.
 */

/**
 * The employer-realm published-job sentence: an outward employer write acts
 * only on a job the organization has published — the posting being live IS
 * the hiring team's permission, exactly as on the employer app. Reused
 * verbatim across every employer write that declares `publishedJob` and
 * pinned by the pattern test.
 */
export const EMPLOYER_PUBLISHED_JOB_SENTENCE =
  "Passes while the job is published; an unpublished job refuses (job_not_published).";

/**
 * The clause both-realm writes append: with an employer credential the same
 * published-job rule applies, while a candidate credential is decided by its
 * scopes alone.
 */
export const EMPLOYER_ARM_PUBLISHED_JOB_CLAUSE =
  "With an employer credential the call passes only while the job is published.";

/**
 * The seat clause every candidacy-keyed write that can reach a record on the
 * agreed terms (ADR-0229) appends to its published-job sentence:
 * such a record names no job, so the published-job gate has nothing to check
 * and the call passes — the same shape `propose_conversation_interview_slot`
 * states for the slot. Pinned by the pattern test over the exact set.
 */
export const AGREED_TERMS_SEAT_CLAUSE = "A record on the agreed terms names no job and passes.";

/**
 * The first-tool/role cue anchor pinned on the candidate-side READ descriptions
 * that the pattern test lists: each of them says "Start with …" — either "Start
 * with this to …" when the read IS a good first move, or "Start with <tool> …"
 * when a listing tool comes first. One stable substring the pattern test asserts.
 */
export const FIRST_MOVE_ANCHOR = "Start with";
