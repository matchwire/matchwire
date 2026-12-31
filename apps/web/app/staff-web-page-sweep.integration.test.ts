import { addOrgMember, getDb, removeOrgMember } from "@matchwire/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { coreRoutes } from "./routes";
import {
  type Answer,
  addHiddenJob,
  answerOf,
  callEntrance,
  closeWorld,
  finishFirstRun,
  type Needles,
  openWorld,
  proposeOpenJobToMatchedPerson,
  recast,
  type Staff,
  type SweepRefs,
  seedPerson,
  seedSweepBase,
  world,
} from "./testing/confidential-job-web-world";
import { readRouteTable } from "./testing/route-entrances";
import {
  inputsOf,
  type ReferenceRow,
  type RowInput,
  requestOf,
  rowsOfClass,
} from "./testing/staff-web-entrance-inputs";
import {
  type AllowedDifference,
  type PageRead,
  readTitle,
  STAFF_WEB_ALLOWED_DIFFERENCES,
  STAFF_WEB_OWN_SEAT_READS,
  STAFF_WEB_PAGE_READS,
  STAFF_WEB_STILL_READS,
  SWEEP_INTERVIEW_DAYS,
  SWEEP_WORLD_LEAVES_OUT,
} from "./testing/staff-web-page-reads";

/**
 * Staff-side confidentiality over what the pages a staff member can open
 * answer (ADR-0149), on a real database (ADR-0056). An `assignee_only` job
 * exists only for its assignees. The rows are the `set_read` rows of
 * `STAFF_WEB_ENTRANCES` and its `reference` rows that are reads, each of the
 * latter asked naming a job everyone sees. One world is read twice — before such a job and
 * its records exist, and after — and of each request the same is held:
 *
 * - a staff member who cannot see the job — a member, and an admin while
 *   the assignee remains — is answered the same both times, and the second
 *   answer carries neither the job's title nor a reference to it or to a
 *   record hanging off it — the admin but for the places the table sets
 *   aside by that caller's name, which a member's answer is held in whole;
 * - the job's assignee is answered otherwise the second time, so no request
 *   passes by answering nobody anything;
 * - once the assignee of a second such job has left the organization, an
 *   admin's answer moves as the assignee's did (the escheat), and a plain
 *   member's still does not.
 *
 * What an answer may show all the same, and the requests the world moves
 * for no one, are pinned by name in `staff-web-page-reads.ts`.
 */

const modules = import.meta.glob<Record<string, unknown>>([
  "./routes/*.{ts,tsx}",
  "./layouts/*.{ts,tsx}",
  "!./routes/*.test.{ts,tsx}",
]);
const routes = new Map(readRouteTable(coreRoutes).map((item) => [item.id, item]));

/** Every `set_read` row, and every `reference` row that is a read. */
const rows = [
  ...rowsOfClass("set_read"),
  ...rowsOfClass("reference").filter((row) => row.side === "loader"),
];
interface Asked {
  title: string;
  row: ReferenceRow;
  read: PageRead & Pick<RowInput, "prepare">;
}
const asked: Asked[] = rows.flatMap((row) =>
  // A `reference` row with nothing written here is sent the walk's request.
  [STAFF_WEB_PAGE_READS[row.key] ?? inputsOf(row.key)].flat().map((read) => ({
    title: readTitle(row.key, read),
    row,
    read,
  })),
);
const titles = asked.map(({ title }) => title);

// A hook timeout does not cancel its promise. Let the current operation finish
// before closing the database, but never start another one during teardown.
let closing = false;
let inFlight: Promise<unknown> | undefined;
function inWorld<T>(operation: () => Promise<T>): Promise<T> {
  if (closing) throw new Error("The staff sweep is closing");
  const pending = operation();
  inFlight = pending;
  return pending;
}

async function send({ row, read }: Asked, staff: Staff, refs: SweepRefs): Promise<Answer> {
  const route = routes.get(row.id);
  if (route === undefined) throw new Error(`${row.id} is not a route`);
  const module = await modules[`./${route.file}`]?.();
  if (module?.[row.side] === undefined) throw new Error(`${route.file} exports no ${row.side}`);
  const answer = await inWorld(async () =>
    answerOf(
      await callEntrance(module[row.side], {
        cookie: staff.cookie,
        ...requestOf(route, row, read, refs),
      }),
    ),
  );
  // The instant an answer was made is not part of what it says.
  return {
    ...answer,
    body: answer.body.replace(/"(generatedAt|evaluatedAt)":"[^"]*"/g, '"$1":"<now>"'),
  };
}

/** Every request's answer for one caller, by the request's name. */
type Reading = Map<string, Answer>;
async function readAll(staff: Staff, refs: SweepRefs): Promise<Reading> {
  const reading: Reading = new Map();
  for (const one of asked) reading.set(one.title, await send(one, staff, refs));
  return reading;
}

/**
 * The answer without `places`, the places it is allowed to differ in. Of a
 * list of rows, only the rows `before` did not have are set aside.
 */
function setAside(
  places: AllowedDifference[],
  answer: Answer | undefined,
  before: Answer | undefined,
): Answer | undefined {
  if (answer === undefined || places.length === 0) return answer;
  if (places.some(({ at }) => at === "")) return { status: 0, body: "" };
  const holderOf = (source: Answer | undefined, keys: string[]) => {
    let holder = JSON.parse(source?.body ?? "{}") as Record<string, unknown> | undefined;
    const root = holder;
    for (const key of keys.slice(0, -1)) {
      holder = holder?.[key] as Record<string, unknown> | undefined;
    }
    return { root, holder, key: keys.at(-1) ?? "" };
  };
  let kept = answer;
  for (const { at, rows } of places) {
    const { root, holder, key } = holderOf(kept, at.split("."));
    if (holder === undefined) continue;
    if (rows === true) {
      // A place declared a list of rows is one, or the declaration is wrong.
      if (!Array.isArray(holder[key])) throw new Error(`${at} is not a list of rows`);
      const was = holderOf(before, at.split("."));
      const had = new Set(
        ((was.holder?.[was.key] ?? []) as unknown[]).map((row) => JSON.stringify(row)),
      );
      holder[key] = (holder[key] as unknown[]).filter((row) => had.has(JSON.stringify(row)));
    } else {
      delete holder[key];
    }
    kept = { status: kept.status, body: JSON.stringify(root) };
  }
  return kept;
}

/** The kinds of `needles` an answer carries. */
const kindsIn = (answer: Answer | undefined, needles: Needles): string[] =>
  Object.entries(needles)
    .filter(([, value]) => answer?.body.includes(value))
    .map(([kind]) => kind);

/** The places set aside for `who`: every place naming no caller, and the ones naming this one. */
const placesFor = (title: string, who: string): AllowedDifference[] =>
  (STAFF_WEB_ALLOWED_DIFFERENCES[title] ?? []).filter(
    (place) => place.who === undefined || place.who === who,
  );

/** The places set aside for `who` alone. */
const ownPlaces = (title: string, who: string): AllowedDifference[] =>
  (STAFF_WEB_ALLOWED_DIFFERENCES[title] ?? []).filter((place) => place.who === who);

/** One job added to the world: who was read before and after, and what only its people may be shown. */
interface Round {
  needles: Needles;
  before: Record<string, Reading>;
  after: Record<string, Reading>;
}
/** The job whose assignee remains, and the job whose assignee has left. */
let held: Round;
let left: Round;
/** The person matched on the assignee's job alone, read once the job everyone sees is proposed to them. */
const PROPOSED_ON_OPEN = [
  "routes/candidate-proposal-options loader",
  "routes/candidate-detail loader — matched on the job",
];
const proposedOnOpen: Record<string, Reading> = {};
/** The job everyone sees, and who agrees terms in each round's job. */
let open: { jobId: string; agreedInHeld: string; agreedInLeft: string };

// Showing a record can itself leave a record. The assignee must always read first.
const others = ["colleague", "admin"] as const;
const everyone = ["assignee", ...others] as const;
type Caller = (typeof everyone)[number];

// Vitest runs beforeAll hooks in registration order. Give each caller one
// load-adjusted timeout and look up the world only when that hook runs.
function registerReads(
  callers: readonly Caller[],
  refs: () => SweepRefs,
  answers: Record<string, Reading>,
) {
  for (const who of callers) {
    beforeAll(async () => {
      answers[who] = await readAll(world[who], refs());
    });
  }
}

async function prepareSweep() {
  await inWorld(openWorld);
  await inWorld(finishFirstRun);
  const { assignee } = world;
  const first = await inWorld(() => seedSweepBase(assignee.personId));
  const second = await inWorld(() => recast(first, assignee.personId));
  open = {
    jobId: first.jobId,
    agreedInHeld: first.agreedPersonId,
    agreedInLeft: second.agreedPersonId,
  };
  // Whoever will leave exists as a person from the start: adding the second job adds no one.
  const departing = await inWorld(() => seedPerson("Departing Recruiter"));
  for (const {
    read: { prepare },
  } of asked) {
    if (prepare) await inWorld(() => prepare(first, assignee));
  }

  return { first, second, departing };
}

let setup: Awaited<ReturnType<typeof prepareSweep>>;
beforeAll(async () => {
  setup = await prepareSweep();
});

const heldBefore: Round["before"] = {};
const heldAfter: Round["after"] = {};
let heldRefs: SweepRefs;
registerReads(everyone, () => setup.first, heldBefore);

beforeAll(async () => {
  const { first } = setup;
  const { assignee } = world;
  const added = await inWorld(() =>
    addHiddenJob(first, assignee.personId, SWEEP_INTERVIEW_DAYS[0]),
  );
  heldRefs = { ...first, boundPoolId: added.boundPoolId };
  held = { needles: added.needles, before: heldBefore, after: heldAfter };
});

registerReads(everyone, () => heldRefs, heldAfter);

beforeAll(async () => {
  const { first } = setup;
  const { assignee } = world;
  // The job everyone sees is then proposed to the person matched on the
  // assignee's job alone; the person's two proposal reads are read again.
  await inWorld(() => proposeOpenJobToMatchedPerson(first, assignee.personId));
  for (const who of everyone) {
    const reading: Reading = new Map();
    for (const one of asked.filter(({ title }) => PROPOSED_ON_OPEN.includes(title))) {
      reading.set(one.title, await send(one, world[who], first));
    }
    proposedOnOpen[who] = reading;
  }
});

const leftBefore: Round["before"] = {};
const leftAfter: Round["after"] = {};
let leftRefs: SweepRefs;
registerReads(others, () => setup.second, leftBefore);

beforeAll(async () => {
  const { second, departing } = setup;
  const { organizationId } = world;
  await inWorld(() =>
    addOrgMember(
      getDb(),
      { organizationId },
      { email: departing.email ?? "", name: departing.name, role: "member" },
    ),
  );
  const orphaned = await inWorld(() => addHiddenJob(second, departing.id, SWEEP_INTERVIEW_DAYS[1]));
  await inWorld(() => removeOrgMember(getDb(), { organizationId }, { personId: departing.id }));
  leftRefs = { ...second, boundPoolId: orphaned.boundPoolId };
  left = { needles: orphaned.needles, before: leftBefore, after: leftAfter };
});

registerReads(others, () => leftRefs, leftAfter);

afterAll(async () => {
  closing = true;
  // Vitest already reports the failed hook, including a failure to open the database.
  await Promise.allSettled([inFlight]);
  if (world.t !== undefined) await closeWorld();
});

/** `who` cannot see the round's job: the same answer both times, and nothing of the job in it. */
function expectUnmoved(round: Round, who: string, title: string): void {
  const before = round.before[who]?.get(title);
  const after = round.after[who]?.get(title);
  expect(after, `${who}: ${title}`).toBeDefined();
  const places = placesFor(title, who);
  expect(setAside(places, after, before), who).toEqual(setAside(places, before, before));
  // Only a place set aside for this caller alone is left out of the search.
  expect(kindsIn(setAside(ownPlaces(title, who), after, before), round.needles), who).toEqual([]);
  // A page set aside whole is one born with the job's records: it opens.
  if (places.some(({ at }) => at === "")) expect(after?.status, who).toBe(200);
}

/**
 * Whether `who`'s answers need `spared`: the two differ once every other
 * place allowed them is set aside — or, of a place set aside for one caller,
 * a reference to the job's records is found in the answer and not outside
 * the place, which a page set aside whole would otherwise hide.
 */
function needs(round: Round, who: string, title: string, spared: AllowedDifference): boolean {
  const others = placesFor(title, who).filter((place) => place !== spared);
  const before = round.before[who]?.get(title);
  const after = round.after[who]?.get(title);
  const differs =
    JSON.stringify(setAside(others, after, before)) !==
    JSON.stringify(setAside(others, before, before));
  if (differs || spared.who === undefined) return differs;
  const outside = kindsIn(setAside([spared], after, before), round.needles);
  return kindsIn(after, round.needles).some((kind) => !outside.includes(kind));
}

/** Whether `who`'s answer moved when the round's job was added. */
const moved = (round: Round, who: string, title: string): boolean =>
  JSON.stringify(round.after[who]?.get(title)) !== JSON.stringify(round.before[who]?.get(title));

/** What whoever sees the job is shown of it, by request. */
const shown = new Map(asked.map(({ title, read }) => [title, read.shows]));

describe("staff page responses for assignee-only jobs (ADR-0149)", () => {
  it("covers all set_read and reference reads and lists only request forms the scan sends", () => {
    expect(rows.filter((row) => row.id !== "routes/org-decision-detail").length).toBeGreaterThan(
      25,
    );
    // Every row sends a request, and no two requests share a name.
    expect(rows.filter((row) => !asked.some((one) => one.row === row))).toEqual([]);
    expect(new Set(titles).size).toBe(titles.length);
    const keys = new Set(rows.map((row) => row.key));
    expect(Object.keys(STAFF_WEB_PAGE_READS).filter((key) => !keys.has(key))).toEqual([]);
    const named = [STAFF_WEB_ALLOWED_DIFFERENCES, STAFF_WEB_STILL_READS, STAFF_WEB_OWN_SEAT_READS];
    expect(
      named.flatMap((table) => Object.keys(table)).filter((title) => !titles.includes(title)),
    ).toEqual([]);
    // A request the world moves for no one cannot also be one it moves for the assignee alone.
    expect(Object.keys(STAFF_WEB_OWN_SEAT_READS).filter((t) => t in STAFF_WEB_STILL_READS)).toEqual(
      [],
    );
    // What waits for a ruling names the issue that owns it.
    const owners = [
      ...Object.values(STAFF_WEB_ALLOWED_DIFFERENCES).flat(),
      ...Object.values(STAFF_WEB_OWN_SEAT_READS),
      ...Object.values(SWEEP_WORLD_LEAVES_OUT),
    ].flatMap(({ owner }) => (owner === undefined ? [] : [owner]));
    for (const owner of owners) expect(owner).toMatch(/^#[1-9]\d*$/);
  });

  it.each(titles)(
    "%s adding a job changes the assignee response but reveals neither job nor records to unauthorized staff",
    (title) => {
      expectUnmoved(held, "colleague", title);
      expectUnmoved(held, "admin", title);
      // A request the world moves does not belong in the list, and one it does not is in it.
      expect(moved(held, "assignee", title)).toBe(STAFF_WEB_STILL_READS[title] === undefined);
      expect(kindsIn(held.after.assignee?.get(title), held.needles)).toEqual(
        expect.arrayContaining(shown.get(title) ?? []),
      );
    },
  );

  it.each(titles)(
    "%s after departure the administrator sees the assignee's changes while unrelated staff see no change",
    (title) => {
      expectUnmoved(left, "colleague", title);
      const ownSeat = STAFF_WEB_OWN_SEAT_READS[title];
      // Where a ruling is pending, whether the admin's answer moves is not held.
      if (ownSeat?.owner !== undefined) return;
      const stays = STAFF_WEB_STILL_READS[title] !== undefined || ownSeat !== undefined;
      expect(moved(left, "admin", title)).toBe(!stays);
      expect(kindsIn(left.after.admin?.get(title), left.needles)).toEqual(
        expect.arrayContaining(shown.get(title) ?? []),
      );
    },
  );

  it("requires every allowed difference for the current responses", () => {
    const unneeded = Object.entries(STAFF_WEB_ALLOWED_DIFFERENCES).flatMap(([title, places]) =>
      places
        // A place set aside for the admin is needed by the admin's answers
        // while the job's assignee remains: once the job has come to the
        // admin, every answer about it moves and proves nothing of the place.
        .filter((place) =>
          place.who === undefined
            ? ![held, left].some((round) => needs(round, "colleague", title, place))
            : !needs(held, place.who, title, place),
        )
        .map((place) => `${title} @ ${place.at}`),
    );
    expect(unneeded).toEqual([]);
  });

  it("shows job-independent terms only in visible proposal options and the person's job page row", () => {
    const options = "routes/candidate-proposal-options loader";
    const termsOf = (answer: Answer | undefined) =>
      (JSON.parse(answer?.body ?? "{}") as { terms?: unknown }).terms;
    expect(termsOf(held.after.assignee?.get(options))).toEqual({ current: null });
    expect(termsOf(left.after.admin?.get(options))).toEqual({ current: null });
    for (const reading of [held.after.colleague, held.after.admin, left.after.colleague]) {
      expect(termsOf(reading?.get(options))).toBeNull();
    }

    // The page of the job everyone sees lists whoever agreed the terms, under
    // their name, with what stands proposed to them: that job, for every reader.
    const page = "routes/job-room loader";
    const kindsOn = (reading: Reading | undefined, personId: string) => {
      const answer = JSON.parse(reading?.get(page)?.body ?? "{}") as {
        roomKnown?: { person: { kind: string; personId: string } }[];
        roomProposals?: Record<string, { kind: string; jobId?: string }[]>;
      };
      const row = answer.roomKnown?.find(({ person }) => person.personId === personId);
      expect(row?.person.kind).toBe("identified");
      const proposals = answer.roomProposals?.[personId] ?? [];
      expect(proposals.flatMap(({ jobId }) => jobId ?? [])).toEqual([open.jobId]);
      return proposals.map(({ kind }) => kind);
    };
    expect(kindsOn(held.after.assignee, open.agreedInHeld)).toEqual(["job", "terms"]);
    expect(kindsOn(left.after.admin, open.agreedInLeft)).toEqual(["job", "terms"]);
    for (const reading of [held.before.assignee, held.after.colleague, held.after.admin]) {
      expect(kindsOn(reading, open.agreedInHeld)).toEqual(["job"]);
    }
    for (const reading of [left.before.admin, left.after.colleague]) {
      expect(kindsOn(reading, open.agreedInLeft)).toEqual(["job"]);
    }
  });

  it("returns the assignee proposal minus restricted jobs to all staff who can see a public proposal", () => {
    const [optionsTitle, pageTitle] = PROPOSED_ON_OPEN;
    interface Row {
      jobId: string;
      current: { state: string } | null;
    }
    const optionsOf = (reading: Reading | undefined) =>
      JSON.parse(reading?.get(optionsTitle ?? "")?.body ?? "{}") as {
        options: Row[];
        terms: unknown;
      };
    const pageOf = (reading: Reading | undefined) =>
      (
        JSON.parse(reading?.get(pageTitle ?? "")?.body ?? "{}") as {
          view: { proposal: Row[]; proposalTerms: unknown };
        }
      ).view;
    const visible = (rows: Row[]) => rows.filter((row) => row.jobId !== held.needles.job);
    const asAssignee = optionsOf(proposedOnOpen.assignee);
    expect(asAssignee.options.map((row) => row.jobId).sort()).toEqual(
      [open.jobId, held.needles.job].sort(),
    );
    expect(asAssignee.options.find((row) => row.jobId === open.jobId)?.current?.state).toBe(
      "waiting",
    );
    const assigneePage = pageOf(proposedOnOpen.assignee);
    for (const who of ["colleague", "admin"]) {
      // Before the proposal they were answered as about a person the organization never met.
      expect(optionsOf(held.after[who])).toEqual({ options: [], terms: null });
      const options = optionsOf(proposedOnOpen[who]);
      expect(options).toEqual({ options: visible(asAssignee.options), terms: asAssignee.terms });
      const page = pageOf(proposedOnOpen[who]);
      expect(page.proposal).toEqual(visible(assigneePage.proposal));
      expect(page.proposalTerms).toEqual(assigneePage.proposalTerms);
      for (const title of PROPOSED_ON_OPEN) {
        expect(kindsIn(proposedOnOpen[who]?.get(title), held.needles), `${who}: ${title}`).toEqual(
          [],
        );
      }
    }
  });

  it("exposes each type of job and record reference in an authorized response", () => {
    const seen = new Set(
      titles.flatMap((title) => kindsIn(held.after.assignee?.get(title), held.needles)),
    );
    expect([...seen].sort()).toEqual(Object.keys(held.needles).sort());
    const escheated = new Set(
      titles.flatMap((title) => kindsIn(left.after.admin?.get(title), left.needles)),
    );
    expect([...escheated]).toEqual(expect.arrayContaining(["job", "title"]));
  });
});
