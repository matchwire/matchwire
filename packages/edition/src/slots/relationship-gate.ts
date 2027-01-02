import { getExtension, hasExtension } from "../registry";
import { declareExtensionSlot, type ExtensionSlot } from "./slot";

/**
 * The one question the core asks about an organization before a NEW
 * relationship forms: does this organization accept one now? The core asks
 * and reads the answer; WHY an organization would not is the loaded module's
 * to know (docs/decisions/0133). The question carries the act that would form
 * the relationship, because the module may answer the two acts differently.
 *
 * Some of the core's choke points ask from inside a transaction they hold
 * open — the interest verb, the proposal, the match draw, the job frame's
 * reads, a candidate's recommendations.
 * Those hand their transaction over on the question (`db`), and a module
 * that reads to answer reads through it: an answer fetched on another
 * connection would be a second connection taken while the first is held
 * (docs/decisions/0265).
 */

/**
 * `"start"` — a new relationship begins from the core's side: a candidate's
 * discovery, the match round, a candidate's interest, the REST mirror.
 * `"propose"` — the organization proposes jobs or independent terms.
 */
export type RelationshipAction = "start" | "propose";

export interface RelationshipQuestion {
  readonly organizationId: string;
  readonly action: RelationshipAction;
  /** Ask about one job as well as its organization. */
  readonly jobId?: string;
  /** Ask for jobs that cannot start a relationship, even when the organization accepts. */
  readonly includeJobRefusals?: true;
  /**
   * The places the core already holds on that job — the match cards standing
   * unanswered for it, each a place taken until it is answered or lapses. A
   * module that counts places counts these as used; absent means none.
   */
  readonly heldPlaces?: number;
  /**
   * The transaction the core holds open while it asks — `@matchwire/db`'s
   * handle, typed `unknown` because this package cannot name it (the
   * notification channels' `db` is the same promise). Present, the module
   * reads through it and takes no other connection; a read that fails on it
   * fails the core's transaction unless the module fences the read with a
   * savepoint of its own. Absent, the question was asked outside any
   * transaction and the module reads on a connection of its own.
   */
  readonly db?: unknown;
}

/** The same question for a list of jobs at once; the answer is per job id. */
export interface RelationshipQuestionForJobs {
  readonly organizationId: string;
  readonly action: RelationshipAction;
  readonly jobIds: readonly string[];
}

/**
 * Why a relationship is refused, in the module's own words. `reason` is a
 * stable word the module chooses; `message` is its sentence. The core carries
 * both through verbatim and interprets neither.
 */
export interface RelationshipRefusal {
  readonly reason: string;
  readonly message: string;
}

/**
 * A refusal that also reaches a job the person chose first. Without the mark
 * the core leaves such a job out of an organization's refusal: the person
 * asked, and the organization answers. With it the core refuses there too,
 * as long as the person and the organization are not yet mutual. The mark is
 * the one thing the core reads of a refusal; its meaning is the same for
 * every module, and why a module sets it stays the module's own.
 */
export interface RelationshipRefusalOfChosenJobs extends RelationshipRefusal {
  readonly appliesToChosenJobs: true;
}

export type RelationshipAnswer = {
  /** Independent of the organization's verdict. Older modules may omit this map. */
  readonly jobRefusals?: ReadonlyMap<string, RelationshipRefusal>;
} & (
  | { readonly accepts: true }
  | {
      readonly accepts: false;
      readonly refusal: RelationshipRefusal | RelationshipRefusalOfChosenJobs;
    }
);

/**
 * What a loaded module registers. Both members are function PROPERTIES on
 * purpose (the hooks' reason): a method signature is checked bivariantly,
 * which would let an implementation that needs more than the question
 * register without a type error.
 */
export interface OrganizationRelationshipGate {
  readonly accepts: (question: RelationshipQuestion) => Promise<RelationshipAnswer>;
  /** The same question over a list of jobs; one answer per id in `jobIds`. */
  readonly acceptsForJobs: (
    question: RelationshipQuestionForJobs,
  ) => Promise<ReadonlyMap<string, RelationshipAnswer>>;
}

/**
 * Organization relationship gate slot. Unregistered (community): every
 * organization accepts every new relationship — the readers below answer so
 * without consulting anything. Registered: the module's answer is handed back
 * as given, and a module that throws rejects the reader too; the rule that an
 * answer the module cannot produce means "accept" is the module's own, kept
 * inside its implementation, never in the core.
 */
export const organizationRelationshipGateSlot: ExtensionSlot<OrganizationRelationshipGate> =
  declareExtensionSlot("organization-relationship-gate");

/** Ask the one question. Community accepts; a registered module answers. */
export async function acceptsNewRelationship(
  question: RelationshipQuestion,
): Promise<RelationshipAnswer> {
  if (!hasExtension(organizationRelationshipGateSlot)) return { accepts: true };
  return await getExtension(organizationRelationshipGateSlot).accepts(question);
}

/**
 * Ask the one question for a list of jobs. Community accepts every id handed
 * in; a registered module answers per id.
 */
export async function acceptsNewRelationshipForJobs(
  question: RelationshipQuestionForJobs,
): Promise<ReadonlyMap<string, RelationshipAnswer>> {
  if (!hasExtension(organizationRelationshipGateSlot)) {
    return new Map(question.jobIds.map((jobId) => [jobId, { accepts: true } as const]));
  }
  return await getExtension(organizationRelationshipGateSlot).acceptsForJobs(question);
}
