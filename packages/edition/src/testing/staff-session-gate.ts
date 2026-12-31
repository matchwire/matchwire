import type {
  StaffNonSsoSessionAnswer,
  StaffNonSsoSessionGate,
  StaffNonSsoSessionQuestion,
} from "../slots/staff-session-gate";

/** The fake's shape: the gate, plus the questions it was asked, in order. */
export type OneStaffSessionGate = StaffNonSsoSessionGate & {
  readonly calls: readonly StaffNonSsoSessionQuestion[];
};

/**
 * One staff non-SSO session gate to register on `staffNonSsoSessionGateSlot`.
 * `decide` is the test's own predicate over one question: `allowNonSsoIssuance`
 * hands it the question as given and answers what it answers. Every question
 * asked is pushed to `calls` in call order. Each call of this function returns
 * a new plain object with its own `calls`.
 */
export function oneStaffSessionGate(
  decide: (question: StaffNonSsoSessionQuestion) => StaffNonSsoSessionAnswer,
): OneStaffSessionGate {
  const calls: StaffNonSsoSessionQuestion[] = [];
  return {
    allowNonSsoIssuance: async (question) => {
      calls.push(question);
      return decide(question);
    },
    calls,
  };
}
