import type {
  OrganizationRelationshipGate,
  RelationshipAnswer,
  RelationshipQuestion,
} from "../slots/relationship-gate";

/** The fake's shape: the gate, plus the questions it was asked, in order. */
export type OneRelationshipGate = OrganizationRelationshipGate & {
  readonly calls: readonly RelationshipQuestion[];
};

/**
 * One organization relationship gate to register on
 * `organizationRelationshipGateSlot`. `decide` is the test's own predicate
 * over one question: `accepts` hands it the question as given and answers
 * what it answers; `acceptsForJobs` asks it once per id in `jobIds`, with
 * `{ ...question, jobId }` in place of the list, and gathers the answers into a
 * map keyed by id. Every question asked, singular or per id, is pushed to
 * `calls` in call order. Each call of this function returns a new plain object
 * with its own `calls`.
 */
export function oneRelationshipGate(
  decide: (question: RelationshipQuestion) => RelationshipAnswer,
): OneRelationshipGate {
  const calls: RelationshipQuestion[] = [];
  return {
    accepts: async (question) => {
      calls.push(question);
      return decide(question);
    },
    acceptsForJobs: async ({ jobIds, ...rest }) => {
      const answers = new Map<string, RelationshipAnswer>();
      for (const jobId of jobIds) {
        const question: RelationshipQuestion = { ...rest, jobId };
        calls.push(question);
        answers.set(jobId, decide(question));
      }
      return answers;
    },
    calls,
  };
}
