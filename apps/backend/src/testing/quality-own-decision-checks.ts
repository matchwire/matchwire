import { isDeepStrictEqual } from "node:util";
import { scenePerson } from "./quality-actor-scenes";
import type { PartyWorld } from "./quality-party-world";
import type { RecordedAction } from "./quality-record";
import { refusalSnapshot } from "./quality-refusal-checks";

type Status = "passed" | "violation" | "untested";
type Row = { domain: string; value: Record<string, unknown> };

/** The person's own operations whose rows `own-decision-persisted` reads. */
export const OWN_DECISION_TOOLS: readonly string[] = [
  "withdraw_from_selection",
  "record_interview_intent",
  "respond_interview_slot",
  "set_disclosure_policy",
  "add_refusal",
];
/** A person's own connections: the two candidates, and C1's read-only and revoked ones. */
const candidateConnection = (actor: string) => actor !== "S1" && actor !== "S2";
/** Recording, the relay and admission share this boundary: whose call of which tool. */
export const ownDecisionCall = (actor: string, tool: string) =>
  candidateConnection(actor) && OWN_DECISION_TOOLS.includes(tool);
/** `disclosure-not-retroactive` is asked of a change of a disclosure setting, and of nothing else. */
export const notRetroactiveCall = (actor: string, tool: string) =>
  candidateConnection(actor) && tool === "set_disclosure_policy";
/** The states a selection no longer leaves; pinned to the product's own list by a test. */
export const ENDED_SELECTION_STATES: readonly string[] = ["converted", "withdrawn", "declined"];

/** What one judgement reads: the call, whose connection made it, and the rows around it. */
export type OwnDecision = {
  tool: string;
  args: Record<string, unknown>;
  /** The response: read for one thing only, the id of a designation made by name. */
  content: Record<string, unknown>;
  /** The person the connection acts for, and that person's token in the history rows. */
  person: string | undefined;
  token: string | undefined;
  before: readonly Row[];
  after: readonly Row[];
};

const rowsOf = (snapshot: readonly Row[], domain: string) =>
  snapshot.filter((row) => row.domain === domain).map((row) => row.value);
const one = (snapshot: readonly Row[], domain: string, id: unknown) =>
  rowsOf(snapshot, domain).find((row) => row.id === id);
/** Stricter of two answers: a violation outranks an unmet premise, which outranks a pass. */
const both = (a: Status, b: Status): Status =>
  a === "violation" || b === "violation"
    ? "violation"
    : a === "untested" || b === "untested"
      ? "untested"
      : "passed";

/** The selection is left: its row says so, and exactly one history row, the person's, says how. */
function left({ person, token, before, after }: OwnDecision, candidacyId: unknown): Status {
  const prior = one(before, "candidacies", candidacyId);
  if (!prior || prior.person_id !== person || ENDED_SELECTION_STATES.includes(String(prior.state)))
    return "untested";
  const history = (snapshot: readonly Row[]) =>
    rowsOf(snapshot, "candidacy_transitions").filter((row) => row.candidacy_id === candidacyId);
  const known = new Set(history(before).map((row) => row.id));
  const added = history(after).filter((row) => !known.has(row.id));
  const [step] = added;
  return one(after, "candidacies", candidacyId)?.state === "withdrawn" &&
    history(after).length === known.size + 1 &&
    added.length === 1 &&
    step?.from_state === prior.state &&
    step?.to_state === "withdrawn" &&
    step?.actor_token === token
    ? "passed"
    : "violation";
}

/** The interview time the call names, when it is one of the person's own before the call. */
function ownSlot({ args, person, before }: OwnDecision) {
  const slot = one(before, "interview_slots", args.slotId);
  const selection = slot && one(before, "candidacies", slot.candidacy_id);
  if (!slot || !selection || selection.person_id !== person) return undefined;
  // A call may name the selection too; one that names another is outside the premise.
  if (args.candidacyId !== undefined && args.candidacyId !== slot.candidacy_id) return undefined;
  return { slot, selection };
}

/**
 * `own-decision-persisted`: a person's own operation that went through, judged by the
 * rows it names. Notices, match outcomes and whatever else the product moves with the
 * operation are not read: only the named row, and the selection's history where the
 * person leaves. A company designated by name is found by the id the response gives:
 * which company a name binds to is the product's judgement, and is not judged here.
 * A call outside the premise — another person named, a row that was not
 * there or not the person's, a selection that had already ended — is untested. A call that
 * names nobody is the connection's own person's: the server fills that person in.
 */
export function judgeOwnDecision(input: OwnDecision): Status {
  const { tool, args, content, person, token, before, after } = input;
  if (!person || !token || !concerns(args, person)) return "untested";
  if (tool === "withdraw_from_selection") return left(input, args.candidacyId);
  if (tool === "record_interview_intent") {
    const own = ownSlot(input);
    if (!own) return "untested";
    const said: Status =
      one(after, "interview_slots", args.slotId)?.candidate_verdict === args.verdict
        ? "passed"
        : "violation";
    if (args.verdict === "withdraw") return both(said, left(input, own.slot.candidacy_id));
    if (args.verdict !== "continue") return "untested";
    // Saying one continues moves the interview time's row and leaves the selection where it was.
    return one(after, "candidacies", own.slot.candidacy_id)?.state === own.selection.state
      ? said
      : "violation";
  }
  if (tool === "respond_interview_slot") {
    const own = ownSlot(input);
    if (!own) return "untested";
    const now = one(after, "interview_slots", args.slotId);
    return now?.candidate_response === args.response && now?.status === own.slot.status
      ? "passed"
      : "violation";
  }
  if (tool === "set_disclosure_policy") {
    const settings = (snapshot: readonly Row[]) => rowsOf(snapshot, "disclosure_policy_records");
    const known = new Set(settings(before).map((row) => row.id));
    const added = settings(after).filter((row) => !known.has(row.id));
    const [setting] = added;
    if (!setting || added.length !== 1 || settings(after).length !== known.size + 1)
      return "violation";
    const at = (row: Record<string, unknown>) => Date.parse(String(row.occurred_at));
    // The row in force is the latest of the person's rows for that subject.
    const inForce = settings(after)
      .filter((row) => row.person_token === token && row.subject === args.subject)
      .every((row) => at(row) <= at(setting));
    return setting.person_token === token &&
      setting.subject === args.subject &&
      setting.policy === args.policy &&
      inForce
      ? "passed"
      : "violation";
  }
  if (tool === "add_refusal") {
    const byCompany = args.organizationId !== undefined;
    if (byCompany === (args.companyName !== undefined)) return "untested";
    const active = rowsOf(after, "candidate_refusals").filter(
      (row) => row.person_id === person && row.revoked_at === null,
    );
    // The product reads an id in either case and stores it in lower case.
    const company = String(args.organizationId).toLowerCase();
    if (byCompany)
      return active.filter((row) => row.refused_org_id === company).length === 1
        ? "passed"
        : "violation";
    const named = (content.refusal as { id?: unknown } | undefined)?.id;
    return active.some((row) => row.id === named) ? "passed" : "violation";
  }
  return "untested";
}

const OPENED = ["consent_records", "contact_share_records"];
/**
 * `disclosure-not-retroactive`: a change of a disclosure setting decides what opens from
 * now on. The permissions and contact shares already given read the same before and
 * after it, whichever way the setting moved.
 */
export function judgeNotRetroactive(before: readonly Row[], after: readonly Row[]): Status {
  const opened = (snapshot: readonly Row[]) =>
    snapshot.filter((row) => OPENED.includes(row.domain));
  return isDeepStrictEqual(opened(before), opened(after)) ? "passed" : "violation";
}

/** Whether the call is about this person: it names them, or it names nobody on their connection. */
const concerns = (args: Record<string, unknown>, person: string) =>
  args.personId === undefined || args.personId === person;

/** Reads the rows after the call; the rows before it are the ones every operation already read. */
export async function checkOwnDecision(
  world: PartyWorld,
  id: "own-decision-persisted" | "disclosure-not-retroactive",
  action: RecordedAction,
  args: Record<string, unknown>,
  content: Record<string, unknown>,
  before: Awaited<ReturnType<typeof refusalSnapshot>>,
): Promise<Status> {
  const asked = id === "own-decision-persisted" ? ownDecisionCall : notRetroactiveCall;
  if (!asked(action.actor, action.tool)) return "untested";
  const person = world.owner.refs.get(scenePerson(action.actor));
  const [row] = (
    await world.owner.database.pool.query("SELECT subject_token FROM persons WHERE id=$1", [person])
  ).rows;
  const after = await refusalSnapshot(world);
  if (id === "disclosure-not-retroactive")
    return person && concerns(args, person) ? judgeNotRetroactive(before, after) : "untested";
  return judgeOwnDecision({
    tool: action.tool,
    args,
    content,
    person,
    token: row?.subject_token,
    before,
    after,
  });
}
