import {
  availabilitySlots,
  jobConditions,
  jobEvaluationForms,
  jobs,
  registerMatchDeclineCore,
  threadParticipants,
  withTransaction,
} from "@matchwire/db";
import { first, futureSlotStart } from "@matchwire/db/testing";
import { and, eq } from "drizzle-orm";
import { action as decide } from "../routes/decisions";
import {
  ABSENT,
  acceptOffer,
  callEntrance,
  confirmSlotForTest,
  holdInterview,
  type Refs,
  type Staff,
  world,
} from "./confidential-job-web-world";
import type { RouteItem } from "./route-entrances";
import { STAFF_WEB_ENTRANCES, type StaffWebClass } from "./staff-web-entrances";

/**
 * What the walk of the `reference` rows of `STAFF_WEB_ENTRANCES` sends
 * (ADR-0149). A row's request is derived from its key: the route's path
 * pattern filled with the references, and the branch's `<field>=<value>`
 * as the form (`*` sends a value no branch compares). This file carries
 * only what that derivation cannot know — a reference that travels in the
 * query or the form, the fields a branch reads before it reaches the job,
 * and the state the record must be in — and, by name, the rows the walk
 * cannot ask its whole question of.
 */

export interface RowInput {
  /** What tells this request from the row's others, when a branch takes more than one. */
  name?: string;
  /** Path values the references do not fill by name. */
  params?: (refs: Refs) => Record<string, string>;
  /**
   * The path is one page's and the form names what hangs off another job:
   * the form is sent from a page the caller can open and from the hidden
   * job's own, and the page never decides the answer.
   */
  fromPages?: true;
  /** The query string, without its `?`. */
  query?: (refs: Refs) => string;
  /** Form fields beside the branch's own. */
  form?: (refs: Refs) => Record<string, string>;
  /** Bring the record to the state in which the request is the next step. */
  prepare?: (refs: Refs, owner: Staff) => Promise<void>;
  /** A write: whoever sees the job is answered below 400 and a row changes. */
  writes?: true;
}

/** `<route id> <loader|action>[ <branch key>]`, the census's spelling. */
export type RowKey = string;

export interface ReferenceRow {
  key: RowKey;
  id: string;
  side: "loader" | "action";
  /** `<field>=<value>`, `*`, or absent when the entrance has one class. */
  branch?: string;
}

/** The requests a row sends: the ones written for it, or the one its key derives. */
export const inputsOf = (key: RowKey): RowInput[] => [STAFF_WEB_REFERENCE_INPUTS[key] ?? {}].flat();

/** Every row of one class of the classification, in table order. */
export const rowsOfClass = (wanted: StaffWebClass): ReferenceRow[] =>
  Object.entries(STAFF_WEB_ENTRANCES).flatMap(([id, entrance]) =>
    (["loader", "action"] as const).flatMap((side): ReferenceRow[] => {
      const classes = entrance[side];
      if (classes === undefined) return [];
      if (typeof classes === "string") {
        return classes === wanted ? [{ key: `${id} ${side}`, id, side }] : [];
      }
      return Object.entries(classes)
        .filter(([, value]) => value === wanted)
        .map(([branch]) => ({ key: `${id} ${side} ${branch}`, id, side, branch }));
    }),
  );

/** Every `reference` row of the classification, in table order. */
export const referenceRows = (): ReferenceRow[] => rowsOfClass("reference");

/**
 * Where a row's request goes: the route's path pattern filled with `page`'s
 * references by name, the value a branch reads from the path, and what is
 * written for the request. The query names `refs`.
 */
export function requestOf<R extends Refs>(
  route: RouteItem,
  row: ReferenceRow,
  input: { params?: (refs: R) => Record<string, string>; query?: (refs: R) => string },
  refs: R,
  page: R = refs,
): { url: string; params: Record<string, string> } {
  const [field, value = ""] = row.branch === undefined ? [] : row.branch.split("=");
  const named = new Map<string, string>(Object.entries(page));
  const params = {
    ...Object.fromEntries(route.params.map((name) => [name, named.get(name) ?? ""])),
    // A branch read from the path is the path's own value.
    ...(field !== undefined && route.params.includes(field) && { [field]: value }),
    ...input.params?.(page),
  };
  // A layout answers under every path of its children; the staff home stands for them.
  const path = (route.path ?? "org").replace(/:(\w+)/g, (_, name: string) => params[name] ?? "");
  const query = input.query?.(refs);
  return { url: `/${path}${query === undefined ? "" : `?${query}`}`, params };
}

/** An id nothing holds, for a field that is not the request's reference. */
const UNHELD = "11111111-1111-4111-8111-111111111111";
const fields =
  (form: Record<string, string>): RowInput["form"] =>
  () =>
    form;
const jobIn =
  (form: Record<string, string>): RowInput["form"] =>
  (refs) => ({ jobId: refs.jobId, ...form });

/**
 * The pass record a job's request names, by the job; a job nothing holds has
 * none. One per job: a later pass on it takes the place.
 */
const passOn = new Map<string, string>();

/** The job's candidate is passed over on it, and the request names that record. */
const passedOver = (name: string, kind: "requirements_unmet" | "company_unfit"): RowInput => ({
  name,
  form: (refs) => ({ declineId: passOn.get(refs.jobId) ?? ABSENT }),
  prepare: async (refs, owner) => {
    const pass = await withTransaction(world.t.db, (tx) =>
      registerMatchDeclineCore(
        tx,
        { organizationId: world.organizationId },
        {
          personId: refs.personId,
          seat: { kind: "job", jobId: refs.jobId },
          kind,
          ...(kind === "company_unfit" && { note: "A note." }),
          decidedBy: owner.personId,
        },
      ),
    );
    passOn.set(refs.jobId, pass.id);
  },
  writes: true,
});

/** Two aspects on the document lane, so every index a verb names exists. */
async function seedEvaluationForm(refs: Refs): Promise<void> {
  await world.t.db.insert(jobEvaluationForms).values({
    jobId: refs.jobId,
    organizationId: world.organizationId,
    aspects: {
      doc: [
        { type: "text", label: "first", required: false },
        { type: "text", label: "second", required: false },
      ],
      interview: [],
    },
  });
}
const aspect = { stage: "doc", type: "text", label: "third" };
const onEvaluationForm = (form: Record<string, string>): RowInput => ({
  form: fields(form),
  prepare: seedEvaluationForm,
  writes: true,
});

/** One condition on the job; the row takes the job's id, so the form can name it. */
async function seedCondition(refs: Refs): Promise<void> {
  await world.t.db.insert(jobConditions).values({
    id: refs.jobId,
    organizationId: world.organizationId,
    jobId: refs.jobId,
    text: "a condition",
    position: 0,
    classification: "subjective",
    enabled: true,
  });
}

/** The same field on every request of a row. */
const each = (shared: RowInput, inputs: RowInput[]): RowInput[] =>
  inputs.map((input) => ({ ...input, ...shared }));
const slotDay = futureSlotStart(7).toISOString().slice(0, 10);
const proposal = { date: slotDay, start: "14:00", end: "15:00", timeZone: "Asia/Tokyo" };
const slotIn =
  (form: Record<string, string>): RowInput["form"] =>
  (refs) => ({ slotId: refs.slotId, ...form });
const candidacyIn =
  (form: Record<string, string>): RowInput["form"] =>
  (refs) => ({ candidacyId: refs.candidacyId, ...form });
const offerAccepted: RowInput["prepare"] = (refs, owner) => acceptOffer(refs, owner.token);
/** A decision's own page names the record it decides. */
const decisionOf = (ref: "candidacyId" | "threadId" | "cardId"): RowInput => ({
  params: (refs) => ({ ref: refs[ref] }),
});
const startsAt = encodeURIComponent(futureSlotStart(7).toISOString());
/** The candidate has said when they are free, so a slot's fit is a word about them. */
const candidateIsFree = async (refs: Pick<Refs, "personId">) => {
  await world.t.db.insert(availabilitySlots).values({
    personId: refs.personId,
    startsAt: futureSlotStart(30),
    endsAt: new Date(futureSlotStart(30).getTime() + 3_600_000),
    source: "manual",
  });
};

export const STAFF_WEB_REFERENCE_INPUTS: Record<RowKey, RowInput | RowInput[]> = {
  "routes/candidate-detail loader": { query: (refs) => `job=${refs.jobId}` },
  "routes/candidate-detail action _action=file-material-request": {
    form: jobIn({ _panel: "1", kind: "portfolio" }),
    fromPages: true,
    writes: true,
  },
  "routes/candidate-detail action _action=propose": {
    form: (refs) => ({ _panel: "1", jobIds: refs.jobId }),
    fromPages: true,
  },
  "routes/candidate-detail action _action=release-decline": [
    passedOver("a pass for the job alone", "requirements_unmet"),
    passedOver("a pass for the whole organization", "company_unfit"),
  ],
  "routes/candidate-detail action _action=request-evaluation": {
    form: (refs) => ({ jobId: refs.jobId, evaluatorPersonId: world.admin.personId }),
    fromPages: true,
    writes: true,
  },
  "routes/pools action _action=create-pool": {
    // A pool's name is taken once per organization.
    form: (refs) => ({ jobId: refs.jobId, name: `Pool ${refs.poolId}` }),
    writes: true,
  },
  "routes/pool-detail action _action=request-evaluation": {
    form: (refs) => ({
      jobId: refs.jobId,
      evaluatorPersonId: world.admin.personId,
      personIds: refs.personId,
    }),
    writes: true,
  },
  "routes/report loader": { query: (refs) => `job=${refs.jobId}` },
  "routes/report action _action=ask-respond": {
    form: jobIn({ rule: "tell_unwritten", response: "none" }),
    writes: true,
  },
  "routes/job-new action _action=duplicate-job": {
    form: (refs) => ({ sourceJobId: refs.jobId }),
    writes: true,
  },
  "routes/job-room action intent=republish": {
    // Republishing is the closed room's verb.
    prepare: async (refs) => {
      await world.t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, refs.jobId));
    },
  },
  "routes/job-brief action _action=delete-job-condition": {
    form: (refs) => ({ rowId: refs.jobId }),
    prepare: seedCondition,
    fromPages: true,
    writes: true,
  },
  // An empty condition is refused before a model would read it.
  "routes/job-brief action _action=add-job-condition": { form: fields({ input: "" }) },
  // No source is connected, which the branch says before it searches one.
  "routes/job-brief action _action=connector-search": {
    form: fields({ provider: "google_drive", query: "x" }),
  },
  "routes/job-brief action _action=resolve-import-entries": {
    form: fields({ sourceId: UNHELD, entryKey: "x", resolution: "dismissed" }),
  },
  "routes/job-brief action _action=delete-import-source": { form: fields({ sourceId: UNHELD }) },
  "routes/job-brief action intent=publish": {
    form: fields({ expectedVersion: "1", posting: "{}" }),
  },
  "routes/job-brief action intent=save": { form: fields({ expectedVersion: "1", posting: "{}" }) },
  "routes/job-brief action intent=unpublish": { writes: true },
  "routes/job-tell action _action=save-org-override": {
    form: fields({ rowId: UNHELD, mode: "inherit" }),
  },
  "routes/job-tell action *": { form: fields({ expectedVersion: "0" }), writes: true },
  "routes/job-settings action intent=requisition": {
    form: fields({ to: "on_hold" }),
    writes: true,
  },
  "routes/job-settings action intent=evaluation-aspect-add": onEvaluationForm(aspect),
  "routes/job-settings action intent=evaluation-aspect-update": onEvaluationForm({
    ...aspect,
    index: "0",
  }),
  "routes/job-settings action intent=evaluation-aspect-restore": onEvaluationForm({
    ...aspect,
    index: "0",
  }),
  "routes/job-settings action intent=evaluation-aspect-remove": onEvaluationForm({
    stage: "doc",
    index: "0",
  }),
  "routes/job-settings action intent=evaluation-aspect-move": onEvaluationForm({
    stage: "doc",
    from: "0",
    to: "1",
  }),
  // The routes whose reference is a record hanging off a job.
  // The decisions face has one verb; its requests name the kind.
  "routes/org-decisions action _action=decide": each({ writes: true }, [
    {
      name: "advance the selection",
      form: candidacyIn({ kind: "advance", to: "screening_passed" }),
    },
    {
      name: "register the hire",
      form: candidacyIn({ kind: "advance", hireOp: "register", startDate: slotDay }),
      prepare: offerAccepted,
    },
    {
      name: "record the interview's verdict",
      form: slotIn({ kind: "advance", verdictOp: "record", verdict: "passed" }),
      prepare: holdInterview,
    },
    { name: "confirm a slot", form: slotIn({ kind: "schedule", scheduleOp: "confirm" }) },
    { name: "cancel a slot", form: slotIn({ kind: "schedule", scheduleOp: "cancel" }) },
    {
      name: "propose the slots again",
      form: candidacyIn({ kind: "schedule", scheduleOp: "repropose" }),
    },
    {
      name: "decline at the scheduling stage",
      form: candidacyIn({
        kind: "schedule",
        scheduleOp: "decline",
        declineKind: "requirements_unmet",
      }),
    },
    {
      name: "undo a pass on a matched candidate",
      form: (refs) => ({ kind: "matched", op: "undo-pass", ref: refs.cardId }),
      // The pass that the undo releases is the job's own staff member's.
      prepare: async (refs, owner) => {
        await callEntrance(decide, {
          cookie: owner.cookie,
          url: "/org/decisions",
          params: {},
          form: { _action: "decide", kind: "matched", op: "pass", ref: refs.cardId },
        });
      },
    },
    {
      name: "reply in the chat",
      form: (refs) => ({ kind: "reply", threadId: refs.threadId, body: "Understood." }),
    },
  ]),
  "routes/org-decision-detail loader kind=schedule": decisionOf("candidacyId"),
  "routes/org-decision-detail loader kind=advance": decisionOf("candidacyId"),
  "routes/org-decision-detail loader kind=reply": decisionOf("threadId"),
  "routes/org-decision-detail loader kind=matched": decisionOf("cardId"),
  "routes/message-thread action _action=reply": {
    form: fields({ body: "Understood." }),
    writes: true,
  },
  "routes/message-thread action _action=set-status": {
    form: fields({ status: "closed" }),
    writes: true,
  },
  "routes/message-thread action _action=assign": { writes: true },
  "routes/message-thread action _action=propose": {
    form: (refs) => ({ jobIds: refs.jobId }),
    fromPages: true,
  },
  "routes/message-thread action _action=record-agreement": { writes: true },
  "routes/message-thread action _action=end-job-selection": {
    // Asked in the chat of a pair that has only reached mutual: a proposed interview takes the pass to its own page.
    params: (refs) => ({ threadId: refs.mutualThreadId }),
    form: jobIn({ declineKind: "requirements_unmet" }),
    fromPages: true,
    writes: true,
  },
  "routes/message-thread action _action=propose-slot": {
    // The first proposal opens the selection record, from the chat of a pair that has only reached mutual.
    params: (refs) => ({ threadId: refs.mutualThreadId }),
    form: fields(proposal),
    writes: true,
  },
  "routes/message-thread action _action=confirm-slot": {
    form: slotIn({}),
    fromPages: true,
    writes: true,
  },
  "routes/message-thread action _action=cancel-slot": {
    form: slotIn({}),
    fromPages: true,
    writes: true,
  },
  "routes/org-slot-fit loader": [
    {
      name: "by the selection record",
      query: (refs) => `candidacyId=${refs.candidacyId}&startsAt=${startsAt}`,
      prepare: candidateIsFree,
    },
    {
      name: "by the chat",
      query: (refs) => `threadId=${refs.mutualThreadId}&startsAt=${startsAt}`,
      prepare: async (refs) => {
        // Only the second chat has a job topic and mutual interest. Its candidate
        // is a different person from the one in the selection record.
        const candidate = first(
          await world.t.db
            .select({ personId: threadParticipants.personId })
            .from(threadParticipants)
            .where(
              and(
                eq(threadParticipants.threadId, refs.mutualThreadId),
                eq(threadParticipants.role, "candidate"),
              ),
            ),
        );
        await candidateIsFree(candidate);
      },
    },
  ],
  "routes/pipeline-candidacy action _action=transition": {
    form: fields({ to: "screening_passed" }),
    writes: true,
  },
  "routes/pipeline-candidacy action _action=register-hire": {
    form: fields({ startDate: slotDay }),
    prepare: offerAccepted,
    writes: true,
  },
  "routes/pipeline-candidacy action _action=propose-slot": { form: fields(proposal), writes: true },
  "routes/pipeline-candidacy action _action=record-verdict": {
    form: slotIn({ verdict: "passed" }),
    prepare: holdInterview,
    fromPages: true,
    writes: true,
  },
  "routes/pipeline-candidacy action _action=confirm-slot": {
    form: slotIn({}),
    fromPages: true,
    writes: true,
  },
  "routes/pipeline-candidacy action _action=cancel-slot": {
    form: slotIn({}),
    fromPages: true,
    writes: true,
  },
  "routes/interview-slot-ics loader": { prepare: (refs) => confirmSlotForTest(refs.slotId) },
};

/** The chat page's own request for a row, with nothing borrowed from another page. */
const onTheChat = (key: RowKey, input: RowInput = {}): [RowKey, RowInput] => [key, input];
/** A row whose request names the seat the terms opened, or names it and the chat. */
const onTheSeat = (key: RowKey, input: RowInput | RowInput[]): [RowKey, RowInput | RowInput[]] => [
  key,
  input,
];

/**
 * The rows walked a second time, on terms agreed in the job's chat
 * (ADR-0229): the chat's topic is the agreed terms, and the references name
 * that chat and the seat the terms opened. A row is here when its request
 * names the chat, or the seat's selection record or slot; its input is
 * written for that world — the chat's next slot proposal lands on the seat, a
 * second record of terms is refused as already agreed, and the interview's
 * verdict and the company's pass on the terms are recorded from the chat. The staff decision pages for a slot and
 * for the next stage are not here: they answer no caller about a seat on the
 * agreed terms, whose home is the chat.
 */
export const STAFF_WEB_AGREED_TERMS_INPUTS: Record<RowKey, RowInput | RowInput[]> =
  Object.fromEntries([
    onTheChat("routes/message-thread loader"),
    onTheChat("routes/message-thread-window loader"),
    onTheChat("routes/message-thread action _action=reply", {
      form: fields({ body: "Understood." }),
      writes: true,
    }),
    onTheChat("routes/message-thread action _action=set-status", {
      form: fields({ status: "closed" }),
      writes: true,
    }),
    onTheChat("routes/message-thread action _action=assign", { writes: true }),
    onTheChat("routes/message-thread action _action=unassign"),
    onTheChat("routes/message-thread action _action=record-agreement"),
    onTheChat("routes/message-thread action _action=end-agreed-terms", {
      form: (refs) => ({ agreementId: refs.agreementId, declineKind: "requirements_unmet" }),
      writes: true,
    }),
    onTheChat("routes/message-thread action _action=end-job-selection", {
      form: jobIn({ declineKind: "requirements_unmet" }),
    }),
    onTheChat("routes/message-thread action _action=propose-slot", {
      form: fields(proposal),
      writes: true,
    }),
    onTheChat("routes/message-thread action _action=record-verdict", {
      form: slotIn({ verdict: "passed" }),
      prepare: holdInterview,
      writes: true,
    }),
    onTheChat("routes/org-decision-detail loader kind=reply", decisionOf("threadId")),
    onTheChat("routes/message-thread action _action=confirm-slot", {
      form: slotIn({}),
      fromPages: true,
      writes: true,
    }),
    onTheChat("routes/message-thread action _action=cancel-slot", {
      form: slotIn({}),
      fromPages: true,
      writes: true,
    }),
    onTheSeat(
      "routes/org-decisions action _action=decide",
      each({ writes: true }, [
        {
          name: "reply in the chat",
          form: (refs) => ({ kind: "reply", threadId: refs.threadId, body: "Understood." }),
        },
        {
          name: "record the interview's verdict",
          form: slotIn({ kind: "advance", verdictOp: "record", verdict: "passed" }),
          prepare: holdInterview,
        },
        { name: "confirm a slot", form: slotIn({ kind: "schedule", scheduleOp: "confirm" }) },
        { name: "cancel a slot", form: slotIn({ kind: "schedule", scheduleOp: "cancel" }) },
        {
          name: "propose the slots again",
          form: candidacyIn({ kind: "schedule", scheduleOp: "repropose" }),
        },
      ]),
    ),
    onTheSeat(
      "routes/org-slot-fit loader",
      each({ prepare: candidateIsFree }, [
        {
          name: "by the selection record",
          query: (refs) => `candidacyId=${refs.candidacyId}&startsAt=${startsAt}`,
        },
        { name: "by the chat", query: (refs) => `threadId=${refs.threadId}&startsAt=${startsAt}` },
      ]),
    ),
    onTheSeat("routes/interview-slot-ics loader", {
      prepare: (refs) => confirmSlotForTest(refs.slotId),
    }),
  ]);

/**
 * The rows walked a third time, on a chat whose topic moved on to the job
 * (ADR-0142, ADR-0149): the pair's one chat opened on a job everyone sees and
 * its topic is now the job only its people see. A row is here when its
 * request names the chat and acts on it, or reads it to act. The chat's own
 * page is not: it opens for whoever read the chat before, as the record of
 * what was written then, and the sweep reads it.
 */
export const STAFF_WEB_TURNED_CHAT_INPUTS: Record<RowKey, RowInput | RowInput[]> =
  Object.fromEntries([
    onTheChat("routes/message-thread-window loader"),
    onTheChat("routes/message-thread action _action=reply", {
      form: fields({ body: "Understood." }),
      writes: true,
    }),
    onTheChat("routes/message-thread action _action=set-status", {
      form: fields({ status: "closed" }),
      writes: true,
    }),
    onTheChat("routes/message-thread action _action=assign", { writes: true }),
    onTheChat("routes/message-thread action _action=unassign"),
    onTheChat("routes/message-thread action _action=record-agreement", { writes: true }),
    onTheChat("routes/message-thread action _action=end-agreed-terms"),
    onTheChat("routes/message-thread action _action=end-job-selection", {
      form: jobIn({ declineKind: "requirements_unmet" }),
      writes: true,
    }),
    onTheChat("routes/message-thread action _action=propose-slot", {
      form: fields(proposal),
      writes: true,
    }),
    onTheChat("routes/message-thread action _action=propose", {
      form: (refs) => ({ jobIds: refs.jobId }),
    }),
    onTheChat("routes/message-thread action _action=record-verdict", {
      form: fields({ slotId: UNHELD, verdict: "passed" }),
    }),
    onTheChat("routes/org-decision-detail loader kind=reply", decisionOf("threadId")),
    onTheChat("routes/org-decisions action _action=decide", {
      name: "reply in the chat",
      form: (refs) => ({ kind: "reply", threadId: refs.threadId, body: "Understood." }),
      writes: true,
    }),
    onTheChat("routes/org-slot-fit loader", {
      name: "by the chat",
      query: (refs) => `threadId=${refs.threadId}&startsAt=${startsAt}`,
      prepare: candidateIsFree,
    }),
  ]);

export interface BlindRow {
  why: string;
  /** The walked row, or the test file, that holds the gate this row stands behind. */
  heldBy: string;
  /**
   * The walk does not send the request as someone who sees the job: carried
   * out, it would call a model. Without it, the walk sends the request as the
   * assignee and holds the answer equal to the one for a job nothing holds.
   */
  unasked?: true;
}

const BRIEF_GATE = "routes/job-brief action intent=unpublish";
const behindBriefGate = (needs: string): BlindRow => ({
  why: `the branch needs ${needs}, which the world does not seed; the action reads the job as the caller before it reads the branch`,
  heldBy: BRIEF_GATE,
});
const refusesEveryone = (heldBy: string): BlindRow => ({
  why: "the arm refuses every caller",
  heldBy,
});

/**
 * Rows the world cannot make tell a job the caller sees from one nothing
 * holds. Each is still sent as a caller who cannot see the job, in both
 * forms, with every table held still.
 */
export const STAFF_WEB_BLIND_ROWS: Record<RowKey, BlindRow> = {
  "routes/job-room action *": refusesEveryone("routes/job-room action intent=republish"),
  "routes/job-brief action *": refusesEveryone(BRIEF_GATE),
  "routes/job-settings action *": refusesEveryone("routes/job-settings action intent=requisition"),
  "routes/job-interest loader": {
    why: "a redirect to the job's room that copies the path's reference for every caller",
    heldBy: "routes/job-room loader",
  },
  "routes/job-interest action": {
    why: "a redirect to the job's room that copies the path's reference for every caller",
    heldBy: "routes/job-room loader",
  },
  "routes/job-brief action _action=restore-job-condition": behindBriefGate(
    "the signed snapshot a deletion answers with",
  ),
  "routes/job-brief action _action=rewrite-field": behindBriefGate("a model's rewrite"),
  "routes/job-brief action _action=toggle-job-condition": behindBriefGate(
    "a condition a model compiled into a rule",
  ),
  "routes/job-brief action _action=apply-brief-import": behindBriefGate("an imported document"),
  "routes/job-brief action _action=retry-import-source": behindBriefGate("a failed import"),
  "routes/job-brief action _action=approve-brief-revision": behindBriefGate(
    "a revision a model proposed",
  ),
  "routes/job-brief action _action=dismiss-brief-revision": behindBriefGate(
    "a revision a model proposed",
  ),
  "routes/job-tell action _action=rewrite-field": {
    why: "the branch needs a model's rewrite; the action reads the job as the caller before it reads the branch",
    heldBy: "routes/job-tell action *",
  },
  "routes/job-tell action _action=brief-guide": {
    why: "a model writes the guide; the action reads the job as the caller before it reads the branch",
    heldBy: "routes/job-tell action *",
    unasked: true,
  },
  "routes/pipeline-candidacy action *": refusesEveryone(
    "routes/pipeline-candidacy action _action=transition",
  ),
  "routes/message-thread action *": refusesEveryone("routes/message-thread action _action=reply"),
  "routes/message-thread-window action": {
    why: "the route answers a read only",
    heldBy: "routes/message-thread-window loader",
  },
  "routes/interview-slot-ics action": {
    why: "the route answers a read only",
    heldBy: "routes/interview-slot-ics loader",
  },
  ...Object.fromEntries(
    ["_action=fact-append", "_action=fact-later", "_action=fact-none", "_action=frame-dismiss"]
      .concat(["_action=frame-interest", "_action=frame-revisit", "*"])
      .map((branch) => [
        `routes/org-decision-detail action ${branch}`,
        {
          why: "the staff path takes no verb: every request is refused",
          heldBy: "routes/org-decision-detail loader kind=advance",
        },
      ]),
  ),
};

/**
 * Rows the walk does not call: what the rule asks of them is a ruling the
 * named issue owns, and the walk takes the row once it is made.
 */
export const STAFF_WEB_RULING_ROWS: Record<RowKey, { owner: string; why: string }> = {};
