import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  CONFIDENTIAL_JOB_TITLE,
  type ConfidentialJobWorld,
  connectTools,
  publishablePosting,
  seedConfidentialJobWorld,
  staffToolContext,
  type ToolCallResult,
} from "./testing/confidential-job-world";
import {
  STAFF_ENTRANCE_BLIND_ROWS,
  type WalkRefs,
  type WalkScene,
} from "./testing/staff-entrance-classification";
import {
  ABSENT,
  ABSENT_REFS,
  comparable,
  everyPage,
  population,
  rowsOf,
  tableDigestsOf,
  toolNamed,
  UNSEEING_CALLERS,
  walkedInputs,
} from "./testing/staff-entrance-walk";

/**
 * The staff-side confidentiality walk (ADR-0149). The population is the
 * registry itself — every tool an employer credential can call — and each
 * tool's class in `STAFF_ENTRANCES` (held total over that population by
 * `staff-entrance-classification.test.ts`) decides what is asserted of it:
 *
 * - a tool that takes a job, or a record hanging off one, answers a staff
 *   caller who cannot see the job exactly as it answers a reference nothing
 *   holds, writes nothing, and names none of the job's records;
 * - a read over the organization's jobs names none of them either;
 * - and the same input from the job's assignee is answered differently, so
 *   no row passes by refusing everyone;
 * - a tool that takes an evaluation request answers a staff member the
 *   request's own rule leaves out — neither its requester, its evaluator nor
 *   an admin — exactly as it answers a request nothing holds, and writes
 *   nothing. An admin is inside that rule, so the request on the confidential
 *   job is the admin's to read and cancel.
 */

let t: TestDb;
let world: ConfidentialJobWorld;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});

async function reseed(): Promise<void> {
  await truncateAll(t.db);
  world = await seedConfidentialJobWorld(t.db);
}

const confidentialRefs = (): WalkRefs => ({
  jobId: world.confidential.jobId,
  candidacyId: world.confidential.candidacyId,
  slotId: world.confidential.slotId,
  threadId: world.confidential.threadId,
  // The confidential job's chat agreed no terms.
  agreementId: ABSENT,
});

const sceneOf = (refs: WalkRefs, actorPersonId: string): WalkScene => ({
  refs,
  requestId: refs === ABSENT_REFS ? ABSENT : world.confidential.evaluationRequestId,
  actorPersonId,
  candidate: world.candidate,
  suitor: world.suitor,
  revisedPosting: publishablePosting("Revised Platform Lead"),
  evaluatorPersonId: world.evaluator.personId,
  absentId: ABSENT,
});

const tableDigests = () => tableDigestsOf(t.db);

/** The confidential job's records and title found in an answer, except the ones the caller's own input named. */
function namedRecords(
  result: ToolCallResult | ToolCallResult[],
  input: Record<string, unknown>,
): string[] {
  const passed = JSON.stringify(input);
  const answer = JSON.stringify(result);
  const markers = [
    ...Object.values(confidentialRefs()),
    world.confidential.evaluationRequestId,
    CONFIDENTIAL_JOB_TITLE,
  ];
  return markers.filter((marker) => !passed.includes(marker) && answer.includes(marker));
}

const unseeingCallers = UNSEEING_CALLERS.map(
  ([label, seat, actor]) => [label, () => seat(world), () => actor(world)] as const,
);

describe.each(unseeingCallers)("%s", (_label, seat, actor) => {
  let call: Awaited<ReturnType<typeof connectTools>>["call"];
  let close: () => Promise<void>;

  beforeAll(async () => {
    await reseed();
    ({ call, close } = await connectTools(population, staffToolContext(t.db, world, seat())));
  });
  afterAll(async () => {
    await close();
  });

  it.each(rowsOf("reference"))(
    "%s answers the confidential job's references as it answers references nothing holds, and writes nothing",
    async (name, entrance) => {
      const walked = walkedInputs(entrance, sceneOf(confidentialRefs(), actor().personId));
      expect(walked.length, name).toBeGreaterThan(0);
      for (const { input, absent } of walked) {
        const before = await tableDigests();
        const missing = await call(name, absent);
        const answer = await call(name, input);
        expect(await tableDigests(), `${name} wrote`).toEqual(before);
        expect(comparable(name, answer, confidentialRefs()), name).toBe(
          comparable(name, missing, ABSENT_REFS),
        );
        expect(namedRecords(answer, input), name).toEqual([]);
      }
    },
  );

  it.each([
    ...rowsOf("set_read"),
    ...rowsOf("no_job_axis").filter(([, entrance]) => entrance.input !== undefined),
  ])(
    "%s names none of the confidential job's records, and writes nothing",
    async (name, entrance) => {
      const input = entrance.input?.(sceneOf(confidentialRefs(), actor().personId)) ?? {};
      const before = await tableDigests();
      const answer = await everyPage(call, name, input);
      expect(await tableDigests(), `${name} wrote`).toEqual(before);
      expect(namedRecords(answer, input), name).toEqual([]);
    },
  );
});

const REQUEST_REF = () => ({ requestId: world.confidential.evaluationRequestId });
const ABSENT_REQUEST_REF = { requestId: ABSENT };

const outsideTheRequest = unseeingCallers.filter(
  ([label]) => label !== "an admin while an assignee remains",
);

describe("evaluation requests", () => {
  it("the walk below holds every row of the class, and two callers", () => {
    expect(rowsOf("explicit_invitation").length).toBeGreaterThan(0);
    expect(outsideTheRequest).toHaveLength(unseeingCallers.length - 1);
  });

  describe.each(outsideTheRequest)("%s", (_label, seat, actor) => {
    let call: Awaited<ReturnType<typeof connectTools>>["call"];
    let close: () => Promise<void>;

    beforeAll(async () => {
      await reseed();
      ({ call, close } = await connectTools(population, staffToolContext(t.db, world, seat())));
    });
    afterAll(async () => {
      await close();
    });

    it.each(rowsOf("explicit_invitation"))(
      "%s answers the confidential job's request as it answers a request nothing holds, and writes nothing",
      async (name, entrance) => {
        const input = entrance.input(sceneOf(confidentialRefs(), actor().personId));
        const before = await tableDigests();
        const missing = await call(name, entrance.input(sceneOf(ABSENT_REFS, actor().personId)));
        const answer = await call(name, input);
        expect(await tableDigests(), `${name} wrote`).toEqual(before);
        expect(answer.isError, name).toBe(true);
        expect(comparable(name, answer, REQUEST_REF()), name).toBe(
          comparable(name, missing, ABSENT_REQUEST_REF),
        );
        expect(namedRecords(answer, input), name).toEqual([]);
      },
    );
  });

  describe("the request's own people, and an admin", () => {
    beforeEach(reseed);

    async function as<T>(
      seat: ConfidentialJobWorld["assignee"],
      run: (call: Awaited<ReturnType<typeof connectTools>>["call"]) => Promise<T>,
    ): Promise<T> {
      const { call, close } = await connectTools(population, staffToolContext(t.db, world, seat));
      try {
        return await run(call);
      } finally {
        await close();
      }
    }

    it.each(rowsOf("explicit_invitation"))(
      "%s answers its party differently from a request nothing holds",
      async (name, entrance) => {
        const party = entrance.party === "requester" ? world.assignee : world.evaluator;
        await as(party, async (call) => {
          const missing = await call(name, entrance.input(sceneOf(ABSENT_REFS, party.personId)));
          const answer = await call(
            name,
            entrance.input(sceneOf(confidentialRefs(), party.personId)),
          );
          expect(answer.isError ?? false, name).toBe(false);
          expect(comparable(name, answer, REQUEST_REF()), name).not.toBe(
            comparable(name, missing, ABSENT_REQUEST_REF),
          );
        });
      },
    );

    it("an admin while an assignee remains reads the request and cancels it", async () => {
      await as(world.admin, async (call) => {
        const requestId = world.confidential.evaluationRequestId;
        const read = await call("get_evaluation_request", {
          requestId,
          viewerPersonId: world.admin.personId,
        });
        expect(read.isError ?? false).toBe(false);
        expect(read.structuredContent?.request).toMatchObject({ id: requestId, canceledAt: null });
        const canceled = await call("cancel_evaluation_request", {
          requestId,
          actorPersonId: world.admin.personId,
        });
        expect(canceled.isError ?? false).toBe(false);
        expect(canceled.structuredContent?.request).toMatchObject({
          id: requestId,
          status: "canceled",
        });
      });
    });
  });
});

describe("the job's assignee, with the same input", () => {
  // A write that lands changes the world the next row reads.
  let stale = true;
  beforeEach(async () => {
    if (stale) await reseed();
    stale = false;
  });

  async function asAssignee<T>(
    name: string,
    run: (call: Awaited<ReturnType<typeof connectTools>>["call"]) => Promise<T>,
  ): Promise<T> {
    const { call, close } = await connectTools(
      population,
      staffToolContext(t.db, world, world.assignee),
    );
    try {
      return await run(call);
    } finally {
      stale = toolNamed.get(name)?.kind === "write";
      await close();
    }
  }

  it.each(rowsOf("reference").filter(([name]) => !(name in STAFF_ENTRANCE_BLIND_ROWS)))(
    "%s is answered differently from references nothing holds",
    async (name, entrance) => {
      const walked = walkedInputs(entrance, sceneOf(confidentialRefs(), world.assignee.personId));
      expect(walked.length, name).toBeGreaterThan(0);
      await asAssignee(name, async (call) => {
        for (const { input, absent } of walked) {
          const missing = await call(name, absent);
          const answer = await call(name, input);
          expect(comparable(name, answer, confidentialRefs()), name).not.toBe(
            comparable(name, missing, ABSENT_REFS),
          );
        }
      });
    },
  );

  it.each(rowsOf("set_read").filter(([name]) => !(name in STAFF_ENTRANCE_BLIND_ROWS)))(
    "%s names the confidential job or one of its records",
    async (name, entrance) => {
      const input = entrance.input(sceneOf(confidentialRefs(), world.assignee.personId));
      const answer = await asAssignee(name, (call) => everyPage(call, name, input));
      expect(namedRecords(answer, input), name).not.toEqual([]);
    },
  );
});
