import { z } from "zod";
import type { JobBrief, JobBriefField } from "./job-brief";
import { lintJobBrief } from "./job-brief-lint";

/**
 * Brief-revision proposal contract: the accumulated decline reasons
 * and evaluation notes of ONE job, folded by an LLM into a bounded set of
 * HUMAN-APPROVABLE brief edits — append a meet criterion, rephrase one
 * decline sentence, add an interview question. Nothing here learns silently:
 * a proposal is advisory until a human approves it, and the approval writes
 * through `saveJobBrief` (the one choke) like every other brief edit.
 *
 * Everything in this module is pure, DB-free and LLM-free. Two rules are
 * load-bearing:
 *
 * - An item MUST seat ≥2 of the evidence refs the prompt was actually given
 *   ("repeatedly observed", mechanized) — free composition never reaches the
 *   stored payload (the `seatFitJudgments` stance).
 * - The generation-time lint and the approval share ONE composition fold, so
 *   an item is judged in the text that approving it alone would save.
 */

/** Proposal kinds, 1:1 with the audit ruling's three verbs. Closed. */
export const BRIEF_REVISION_KINDS = ["meet_add", "decline_rephrase", "question_add"] as const;
export const briefRevisionKindSchema = z.enum(BRIEF_REVISION_KINDS);
export type BriefRevisionKind = z.infer<typeof briefRevisionKindSchema>;

/** Proposal lifecycle vocabulary (stored as text; boundary-parsed on read). */
export const BRIEF_REVISION_STATUSES = ["pending", "approved", "dismissed", "superseded"] as const;
export const briefRevisionStatusSchema = z.enum(BRIEF_REVISION_STATUSES);
export type BriefRevisionStatus = z.infer<typeof briefRevisionStatusSchema>;

/** Silence threshold: below this many evidence rows since the anchor, no proposal. */
export const BRIEF_REVISION_MIN_EVIDENCE = 5;
/** Newest-first evidence window handed to the LLM. */
export const BRIEF_REVISION_EVIDENCE_WINDOW = 50;
/** At most this many items per proposal (the "propose in one batch" ceiling). */
export const BRIEF_REVISION_ITEMS_MAX = 5;
/** One-sentence ceilings: proposed/current text and the pattern-level rationale. */
export const BRIEF_REVISION_TEXT_MAX = 500;
export const BRIEF_REVISION_RATIONALE_MAX = 200;
/** An item names at least this many of the supplied evidence rows. */
const BRIEF_REVISION_ITEM_EVIDENCE_REFS_MIN = 2;

/**
 * The interview-question prefix a `question_add` composition prepends —
 * the intake tray's `import:review.questionPrefix` (ja) wording, extracted
 * as the shared constant so a question lands in the brief in the same shape
 * regardless of which surface appended it. Generation runs ja-pinned
 * (`ASSESSMENT_RUN_LOCALE`), so the constant is the ja string.
 */
export const BRIEF_REVISION_QUESTION_PREFIX = "面談で確認: ";

/**
 * Which brief field a kind edits — derived, never stored twice:
 * meet_add / question_add land on `meetCriteria`, decline_rephrase on `declineCriteria`.
 */
export function briefRevisionTargetField(kind: BriefRevisionKind): JobBriefField {
  return kind === "decline_rephrase" ? "declineCriteria" : "meetCriteria";
}

/**
 * One proposed edit. `currentText` exists ONLY for `decline_rephrase` (the
 * one existing sentence being rephrased — it must occur exactly once in the
 * target field, which the seating verifies and the composition re-asserts).
 * `evidenceRefs` name ≥2 of the supplied evidence row ids; the payload never
 * copies evidence note text (erasure stays with the source rows).
 */
export const briefRevisionItemSchema = z
  .strictObject({
    id: z.string().min(1).max(64),
    kind: briefRevisionKindSchema,
    currentText: z.string().min(1).max(BRIEF_REVISION_TEXT_MAX).nullable(),
    proposedText: z.string().min(1).max(BRIEF_REVISION_TEXT_MAX),
    rationale: z.string().min(1).max(BRIEF_REVISION_RATIONALE_MAX),
    evidenceRefs: z.array(z.uuid()).min(BRIEF_REVISION_ITEM_EVIDENCE_REFS_MIN),
  })
  .superRefine((item, ctx) => {
    if ((item.kind === "decline_rephrase") !== (item.currentText !== null)) {
      ctx.addIssue({
        code: "custom",
        message: "currentText is required for decline_rephrase and forbidden otherwise",
      });
    }
    if (new Set(item.evidenceRefs).size !== item.evidenceRefs.length) {
      ctx.addIssue({ code: "custom", message: "evidenceRefs must be unique" });
    }
  });
export type BriefRevisionItem = z.infer<typeof briefRevisionItemSchema>;

/**
 * The persisted body of one proposal row
 * (`job_brief_revision_proposals.payload`). An empty proposal is never
 * stored: zero seated items means no row.
 */
export const briefRevisionProposalPayloadSchema = z
  .strictObject({
    items: z.array(briefRevisionItemSchema).min(1).max(BRIEF_REVISION_ITEMS_MAX),
  })
  .superRefine((payload, ctx) => {
    const ids = new Set(payload.items.map((item) => item.id));
    if (ids.size !== payload.items.length) {
      ctx.addIssue({ code: "custom", message: "item ids must be unique" });
    }
  });
export type BriefRevisionProposalPayload = z.infer<typeof briefRevisionProposalPayloadSchema>;

/**
 * One item as the MODEL returned it — deliberately wider than
 * {@link BriefRevisionItem} (the `FitJudgmentCandidate` stance): every field
 * a bare string, so a hallucinated kind or ref is a value the seating drops,
 * not a parse error upstream. Empty `currentText` means "no target sentence
 * named".
 */
export interface BriefRevisionItemCandidate {
  kind: string;
  currentText: string;
  proposedText: string;
  rationale: string;
  evidenceRefs: readonly string[];
}

export interface SeatBriefRevisionInput {
  /** The CURRENT brief document the proposal edits (generation-time version). */
  brief: JobBrief;
  /** The evidence row ids the prompt was actually given — the only nameable refs. */
  evidenceIds: readonly string[];
}

export interface SeatedBriefRevisionItems {
  items: BriefRevisionItem[];
  /**
   * How many model outputs were discarded: an unknown kind, an out-of-bound
   * sentence, a ref the prompt never supplied, fewer than 2 valid refs, a
   * rephrase whose target sentence does not occur exactly once, a no-op
   * already present in the field, a duplicate of an earlier seated item, an
   * item past the ceiling, or an item whose single-item composition violates
   * the prohibited-criteria lint. A count and nothing else — no text
   * survives a drop.
   */
  dropped: number;
}

/** Non-overlapping occurrence count of `needle` in `haystack`. */
function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/**
 * THE qualification for brief-revision items (`seatFitJudgments`' twin).
 * Every drop counts once; a seated item parses by construction
 * ({@link briefRevisionItemSchema}) and composes cleanly on its own —
 * including the save-time prohibited-criteria lint, so the machine never
 * proposes what the machine would refuse (enforcement stays at the
 * `saveJobBrief` choke regardless). Ids are assigned HERE, deterministically
 * (`meet_add-1`, …) — a model never mints identity. Pure and deterministic.
 */
export function seatBriefRevisionItems(
  candidates: readonly BriefRevisionItemCandidate[],
  input: SeatBriefRevisionInput,
): SeatedBriefRevisionItems {
  const supplied = new Set(input.evidenceIds);
  const counters: Record<BriefRevisionKind, number> = {
    meet_add: 0,
    decline_rephrase: 0,
    question_add: 0,
  };
  const seatedItems: BriefRevisionItem[] = [];
  let dropped = 0;

  for (const candidate of candidates) {
    if (seatedItems.length >= BRIEF_REVISION_ITEMS_MAX) {
      dropped += 1;
      continue;
    }
    const kindParse = briefRevisionKindSchema.safeParse(candidate.kind.trim());
    if (!kindParse.success) {
      dropped += 1;
      continue;
    }
    const kind = kindParse.data;
    const proposedText = candidate.proposedText.trim();
    const rationale = candidate.rationale.trim();
    if (
      proposedText === "" ||
      proposedText.length > BRIEF_REVISION_TEXT_MAX ||
      rationale === "" ||
      rationale.length > BRIEF_REVISION_RATIONALE_MAX
    ) {
      dropped += 1;
      continue;
    }
    const refs = [...new Set(candidate.evidenceRefs.map((ref) => ref.trim()))];
    if (
      refs.some((ref) => !supplied.has(ref)) ||
      refs.length < BRIEF_REVISION_ITEM_EVIDENCE_REFS_MIN
    ) {
      dropped += 1;
      continue;
    }
    const field = briefRevisionTargetField(kind);
    const fieldText = input.brief[field] ?? "";
    let currentText: string | null = null;
    if (kind === "decline_rephrase") {
      currentText = candidate.currentText.trim();
      if (
        currentText === "" ||
        currentText.length > BRIEF_REVISION_TEXT_MAX ||
        countOccurrences(fieldText, currentText) !== 1
      ) {
        dropped += 1;
        continue;
      }
    }
    // No-op guard: text already in the field, or a duplicate of an earlier
    // seated item on the same field (double-append / double-rephrase).
    const duplicate = seatedItems.some(
      (seated) =>
        briefRevisionTargetField(seated.kind) === field &&
        (seated.proposedText === proposedText ||
          (currentText !== null && seated.currentText === currentText)),
    );
    if (fieldText.includes(proposedText) || duplicate) {
      dropped += 1;
      continue;
    }
    const draft: BriefRevisionItem = {
      id: `${kind}-${counters[kind] + 1}`,
      kind,
      currentText,
      proposedText,
      rationale,
      evidenceRefs: refs,
    };
    // The machine-refuses-machine guard: an item whose OWN composition would
    // fail the save-time lint is discarded at generation time.
    if (lintJobBrief(composeBriefRevision(input.brief, [draft])).length > 0) {
      dropped += 1;
      continue;
    }
    counters[kind] += 1;
    seatedItems.push(draft);
  }

  return { items: seatedItems, dropped };
}

/** Append with a blank line; an empty field takes the value alone. */
function appendToField(current: string | null, value: string): string {
  return current === null || current.trim() === "" ? value : `${current}\n\n${value}`;
}

/**
 * THE composition fold: current brief + chosen items → the next whole
 * document (assignable to `saveJobBrief`'s input). The generation-time lint
 * of each item and the approval both call this. Items apply in order;
 * a `decline_rephrase` whose target sentence no longer occurs exactly once
 * throws (an invariant break — the caller verifies the brief version is
 * unchanged before composing, so this never fires on the approval path
 * without a bug, and a thrown composition writes nothing).
 */
export function composeBriefRevision(
  brief: JobBrief,
  items: readonly BriefRevisionItem[],
): JobBrief {
  const next: JobBrief = { ...brief };
  for (const item of items) {
    const field = briefRevisionTargetField(item.kind);
    const current = next[field];
    if (item.kind === "decline_rephrase") {
      const currentText = item.currentText;
      if (currentText === null || countOccurrences(current ?? "", currentText) !== 1) {
        throw new Error(
          `decline_rephrase ${item.id} does not match exactly one occurrence of its target sentence`,
        );
      }
      next[field] = (current ?? "").replace(currentText, item.proposedText);
      continue;
    }
    const value =
      item.kind === "question_add"
        ? `${BRIEF_REVISION_QUESTION_PREFIX}${item.proposedText}`
        : item.proposedText;
    next[field] = appendToField(current, value);
  }
  return next;
}
