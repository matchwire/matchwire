import { futureSlotStart } from "@matchwire/db/testing";
import type { Needles, SweepRefs } from "./confidential-job-web-world";
import type { RowKey } from "./staff-web-entrance-inputs";

/**
 * What the sweep of the pages a staff member can open sends, and what it is
 * allowed to find (ADR-0149). A row's request is derived from its key as the
 * walk derives it (`requestOf`), and this file carries what that derivation
 * cannot know: the value a path or a query takes, the differences an answer
 * may show, and the requests whose answer nothing in the world moves.
 */

export interface PageRead {
  /** What tells this request from the row's others. */
  name?: string;
  /** Path values the references do not fill by name. */
  params?: (refs: SweepRefs) => Record<string, string>;
  /** The query string, without its `?`. */
  query?: (refs: SweepRefs) => string;
  /** What whoever sees the job is shown of it here, by kind. */
  shows?: (keyof Needles)[];
}

/**
 * The days ahead a hidden job's interview is confirmed for; the interview on
 * the seat its agreed terms opened is two days later. All inside the window below.
 */
export const SWEEP_INTERVIEW_DAYS = [5, 6] as const;
const day = (daysAhead: number) => encodeURIComponent(futureSlotStart(daysAhead).toISOString());

/** A person's page, opened from the job everyone sees — or, `unnamed`, naming no job. */
const personPage = (
  name: string,
  person:
    | "matchedPersonId"
    | "jobDeclinedPersonId"
    | "orgDeclinedPersonId"
    | "mutualPersonId"
    | "agreedPersonId",
  shows: (keyof Needles)[],
  unnamed = false,
): PageRead => ({
  name: unnamed ? `${name}, with no job named` : name,
  params: (refs) => ({ personId: refs[person] }),
  ...(!unnamed && { query: (refs: SweepRefs) => `job=${refs.jobId}` }),
  shows,
});

/**
 * Written for a `set_read` row, or for a `reference` row in place of the
 * request the walk sends it (`STAFF_WEB_REFERENCE_INPUTS`): every `reference`
 * row is asked naming the job everyone sees.
 */
export const STAFF_WEB_PAGE_READS: Record<RowKey, PageRead | PageRead[]> = {
  "routes/candidate-detail loader": [
    {
      name: "in selection on both jobs",
      query: (refs) => `job=${refs.jobId}`,
      shows: ["title", "evaluationRequest"],
    },
    {
      name: "in selection on both jobs, with no job named",
      shows: ["job", "title", "evaluationRequest"],
    },
    personPage("matched on the job", "matchedPersonId", ["job", "title"]),
    personPage("passed over for the job", "jobDeclinedPersonId", ["job", "title", "decline"]),
    personPage("passed over for the job", "jobDeclinedPersonId", ["job", "title", "decline"], true),
    personPage("passed over for the organization", "orgDeclinedPersonId", [
      "job",
      "title",
      "organizationDecline",
    ]),
    personPage(
      "passed over for the organization",
      "orgDeclinedPersonId",
      ["job", "title", "organizationDecline"],
      true,
    ),
    personPage("mutual on the job", "mutualPersonId", ["job", "title", "thread"]),
    personPage("agreed terms in the job's chat", "agreedPersonId", [
      "job",
      "title",
      "agreedThread",
      "seatEvaluation",
      "seatOpenRequest",
      "seatDecline",
    ]),
  ],
  "routes/pool-detail loader": [
    { name: "a pool anchored to no job", shows: ["evaluationRequest"] },
    {
      name: "a pool anchored to the job",
      params: (refs) => ({ poolId: refs.boundPoolId }),
      shows: ["job", "title", "evaluationRequest"],
    },
  ],
  "routes/messages loader": { query: () => "tab=all" },
  "routes/message-thread loader": [
    // The chat of the person the later job is proposed to.
    { params: (refs) => ({ threadId: refs.mutualThreadId }), shows: ["job", "title"] },
    {
      name: "a chat whose topic moved on to the job",
      params: (refs) => ({ threadId: refs.turnedThreadId }),
      shows: ["job", "title", "laterLine"],
    },
    {
      name: "a chat whose topic was the job for a time",
      params: (refs) => ({ threadId: refs.returnedThreadId }),
      shows: ["job", "title", "betweenLine"],
    },
  ],
  "routes/org-calendar-window loader": { query: () => `from=${day(1)}&to=${day(10)}` },
  "routes/candidate-proposal-options loader": [
    { params: (refs) => ({ personId: refs.matchedPersonId }) },
    {
      name: "agreed terms in the job's chat",
      params: (refs) => ({ personId: refs.agreedPersonId }),
      shows: ["job", "title", "agreedThread"],
    },
  ],
};

/** A request's name: its row, and what tells it from the row's others. */
export const readTitle = (key: RowKey, read: PageRead): string =>
  read.name === undefined ? key : `${key} — ${read.name}`;

export interface AllowedDifference {
  why: string;
  /** The issue that decides it, while a ruling is pending. */
  owner?: string;
  /** Where in the answer it sits: keys from the root, joined by dots; empty for the whole answer. */
  at: string;
  /** The place is a list, and only the rows that were not in it before are set aside. */
  rows?: true;
  /**
   * The one caller the place is set aside for; absent, every caller who
   * cannot see the job. A place set aside for one caller is left out of what
   * the job's references are looked for in, for that caller alone.
   */
  who?: "admin";
}

const ORGANIZATIONS_POOL = "a pool is the organization's, whatever job it is anchored to";

/**
 * What an answer may show that it did not before the job was added, by
 * request. The sweep sets these places aside before it compares and never
 * reads what they hold; the job's title and references are looked for in
 * the whole answer all the same — but for a place set aside for one caller,
 * which that caller's search leaves out. An entry the answers no longer need
 * is red.
 */
const PERSONS_POOLS: AllowedDifference = {
  why: ORGANIZATIONS_POOL,
  at: "view.poolContext.pools",
  rows: true,
};

/**
 * A real name is what the candidate disclosed to the organization, whichever
 * job the pair became mutual on: every staff member reads the person under
 * it, and under what was confirmed of their record.
 */
const PERSONS_DISCLOSURE = {
  why: "a real name is the candidate's disclosure to the organization, whichever job the pair became mutual on",
};
const PERSONS_DISCLOSED_PLACES: AllowedDifference[] = [
  "metaTitle",
  "view.kind",
  "view.name",
  "view.handle",
  "view.avatarUrl",
  "view.verification",
].map((at) => ({ ...PERSONS_DISCLOSURE, at }));

/**
 * An open evaluation request is told to an admin wherever the candidate is
 * shown: asking for an evaluation is a disclosure its assignee made, and an
 * admin reads every request of the organization. The place names the
 * request, its evaluator and its instant, never the job.
 */
const ADMINS_OPEN_REQUEST = {
  why: "an admin reads every evaluation request of the organization, a job's assignee having asked for it",
  who: "admin",
} as const;
const PERSONS_OPEN_REQUEST: AllowedDifference = { ...ADMINS_OPEN_REQUEST, at: "view.openRequest" };
const POOLS_OPEN_REQUESTS: AllowedDifference = { ...ADMINS_OPEN_REQUEST, at: "openRequests" };

export const STAFF_WEB_ALLOWED_DIFFERENCES: Record<string, AllowedDifference[]> = {
  "routes/candidate-detail loader — in selection on both jobs": [
    PERSONS_POOLS,
    PERSONS_OPEN_REQUEST,
  ],
  "routes/candidate-detail loader — in selection on both jobs, with no job named": [
    PERSONS_POOLS,
    PERSONS_OPEN_REQUEST,
  ],
  "routes/candidate-detail loader — passed over for the job": [PERSONS_POOLS],
  "routes/candidate-detail loader — passed over for the job, with no job named": [PERSONS_POOLS],
  "routes/candidate-detail loader — passed over for the organization": [PERSONS_POOLS],
  "routes/candidate-detail loader — passed over for the organization, with no job named": [
    PERSONS_POOLS,
  ],
  "routes/candidate-detail loader — mutual on the job": [
    PERSONS_POOLS,
    ...PERSONS_DISCLOSED_PLACES,
  ],
  // Their name was disclosed to the organization before any terms: agreeing them discloses nothing.
  "routes/candidate-detail loader — agreed terms in the job's chat": [
    PERSONS_POOLS,
    PERSONS_OPEN_REQUEST,
  ],
  // The chat is read as the record of what came before: its page opens, and draws no hand.
  "routes/message-thread loader — a chat whose topic moved on to the job": [
    { why: "a chat read as a record keeps its exchange and offers nothing to do on it", at: "" },
  ],
  "routes/pools loader": [{ why: ORGANIZATIONS_POOL, at: "pools", rows: true }],
  "routes/pool-detail loader — a pool anchored to no job": [POOLS_OPEN_REQUESTS],
  // The pool's own page is born with the pool, and whoever cannot see the job can still open it.
  "routes/pool-detail loader — a pool anchored to the job": [
    { why: ORGANIZATIONS_POOL, at: "" },
    POOLS_OPEN_REQUESTS,
  ],
};

/**
 * Requests whose answer the world does not move for anyone: the page speaks
 * of nothing but what the request named. Each is still read as someone who
 * cannot see the job, and its answer is held still for who can.
 */
export const STAFF_WEB_STILL_READS: Record<string, { why: string }> = Object.fromEntries(
  [
    "routes/org-decision-detail loader kind=matched",
    "routes/message-thread-window loader",
    "routes/org-slot-fit loader — by the selection record",
    "routes/org-slot-fit loader — by the chat",
    "routes/job-brief loader",
    "routes/job-public-preview loader",
    "routes/job-tell loader",
    "routes/job-pipeline loader",
    "routes/pipeline-candidacy loader",
    "routes/job-settings loader",
    "routes/job-interest loader",
    "routes/interview-slot-ics loader",
    "routes/job-jsonld loader",
    "routes/job-reference loader",
  ].map((title) => [
    title,
    { why: "the page speaks only of the job, or the record, the request named" },
  ]),
);

const OWN_SEAT = {
  why: "the page answers about the caller's own seat, and the admin a job has come to holds none on it",
};

/**
 * Requests whose answer moves for the job's assignee and not for the admin
 * the job has come to once its assignee has left. With an owner, whether the
 * admin's answer moves waits for that issue's ruling and is not held.
 */
export const STAFF_WEB_OWN_SEAT_READS: Record<string, { why: string; owner?: string }> = {
  "layouts/staff-shell loader": OWN_SEAT,
  "routes/org-calendar loader": OWN_SEAT,
  "routes/org-calendar-window loader": OWN_SEAT,
  // A decision's page carries the shell's count of the caller's own decisions.
  "routes/org-decision-detail loader kind=schedule": OWN_SEAT,
  "routes/org-decision-detail loader kind=reply": OWN_SEAT,
  "routes/org-decision-detail loader kind=advance": OWN_SEAT,
};

/**
 * Shapes the sweep's world leaves out: what the rule asks of each is a
 * ruling, or a measured repair, the named issue owns, and the world takes
 * the shape once it is made.
 */
export const SWEEP_WORLD_LEAVES_OUT: Record<string, { owner: string }> = {};
