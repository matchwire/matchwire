import {
  addOrgMember,
  candidateEvaluations,
  changeOrgMemberRole,
  organizations,
  removeOrgMember,
  saveTalentPool,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  recordingDb,
  surfaceForTest,
  type TestDb,
  truncateAll,
} from "@matchwire/db/testing";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type ConfidentialJobWorld,
  connectTools,
  publishablePosting,
  seedConfidentialJobWorld,
  type ToolCallResult,
} from "./testing/confidential-job-world";
import { SEAT_WALK_INPUTS, seatWalkInputs } from "./testing/staff-entrance-classification";
import {
  type AnyToolDefinition,
  requiredScopeForTool,
  type ToolContext,
  toolServesRealm,
} from "./tool";
import { toolErrorEnvelopeOf } from "./tool-error";
import { productTools } from "./tools";

/**
 * The seat walk (ADR-0105, ADR-0091). The population is the registry itself —
 * every tool an employer credential can call — and each is called through the
 * registration wrapper with three credentials bound to a person, all holding
 * every scope:
 *
 * - bound to a person in the evaluator seat: refused `seat_restricted` with
 *   not one row changed, unless the tool declares `evaluatorSeat`;
 * - bound to a person who is no longer on the roster: refused
 *   `subject_not_member` with not one row changed, on every tool;
 * - bound to a member: never answered with either refusal, so no row passes
 *   by refusing everyone.
 *
 * A tool the walk has no input for fails it. An input the tool's schema
 * refuses fails it too, since that answer is not the seat refusal.
 */

const population: readonly AnyToolDefinition[] = productTools.filter((tool) =>
  toolServesRealm(tool, "employer"),
);
const toolNamed = new Map(population.map((tool) => [tool.name, tool]));
const ABSENT = "00000000-0000-4000-8000-00000000dead";

interface Seat {
  personId: string;
  personToken: string;
}

let t: TestDb;
let world: ConfidentialJobWorld;
/** Added to the roster as a member, then removed from it. */
let removed: Seat;
let poolId: string;
/** Whether a call of the last test may have changed a row. */
let dirty = true;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});

async function reseed(): Promise<void> {
  await truncateAll(t.db);
  world = await seedConfidentialJobWorld(t.db);
  const context = { organizationId: world.organizationId };
  const added = await addOrgMember(t.db, context, {
    email: `${crypto.randomUUID()}@example.test`,
    name: "Rokuro Retired",
    role: "member",
  });
  await removeOrgMember(t.db, context, { personId: added.personId });
  removed = { personId: added.personId, personToken: crypto.randomUUID() };
  poolId = (await saveTalentPool(t.db, context, { personId: null }, { name: "Walk pool" })).id;
  dirty = false;
}

beforeEach(async () => {
  if (dirty) await reseed();
});

/** One digest per table of the database: equal digests ⇔ not one row changed anywhere. */
async function tableDigests(): Promise<Record<string, string>> {
  const tables = await t.db.execute(
    sql`SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables
        WHERE schemaname NOT IN ('pg_catalog', 'information_schema') ORDER BY 1`,
  );
  const selects = (tables.rows as { name: string }[]).map(
    ({ name }) =>
      `SELECT '${name}' AS name, md5(coalesce(string_agg(r::text, chr(10) ORDER BY r::text), '')) AS digest FROM ${name} r`,
  );
  const result = await t.db.execute(sql.raw(selects.join(" UNION ALL ")));
  return Object.fromEntries(
    (result.rows as { name: string; digest: string }[]).map((row) => [row.name, row.digest]),
  );
}

const changedTables = (before: Record<string, string>, after: Record<string, string>) =>
  Object.keys(after).filter((name) => after[name] !== before[name]);

/** A credential of the world's organization bound to `seat`, holding every scope. */
const boundTo = (seat: Seat, db: ToolContext["db"] = t.db): ToolContext => ({
  db,
  viewer: { organizationId: world.organizationId, viewerToken: seat.personToken },
  credential: { scopes: ["*"], personId: seat.personId, realm: "employer" },
});

const inputsFor = (name: string, seat: Seat) =>
  seatWalkInputs(name, {
    refs: {
      jobId: world.confidential.jobId,
      candidacyId: world.confidential.candidacyId,
      slotId: world.confidential.slotId,
      threadId: world.confidential.threadId,
      // The world's chat agreed no terms: an id nothing holds.
      agreementId: ABSENT,
    },
    requestId: world.confidential.evaluationRequestId,
    actorPersonId: seat.personId,
    candidate: world.candidate,
    suitor: world.suitor,
    revisedPosting: publishablePosting("Revised Platform Lead"),
    evaluatorPersonId: world.evaluator.personId,
    absentId: ABSENT,
    poolId,
  });

async function callAs(seat: Seat, tool: AnyToolDefinition, input: Record<string, unknown>) {
  const { call, close } = await connectTools([tool], boundTo(seat));
  try {
    return await call(tool.name, input);
  } finally {
    await close();
  }
}

/** The refusal's envelope, or `undefined` for a success. */
const errorOf = (result: ToolCallResult) =>
  result.isError === true ? toolErrorEnvelopeOf(result)?.error : undefined;

const SEAT_REASONS: readonly (string | undefined)[] = ["seat_restricted", "subject_not_member"];

describe("the population", () => {
  it("the walk's own inputs name tools an employer credential can call", () => {
    expect(Object.keys(SEAT_WALK_INPUTS).filter((name) => !toolNamed.has(name))).toEqual([]);
  });
});

describe("every tool an employer credential can call, by the seat of the person it is bound to", () => {
  it.each(population.map((tool) => tool.name))("%s", async (name) => {
    const tool = toolNamed.get(name) as AnyToolDefinition;
    const requiredScope = requiredScopeForTool(tool);
    const count = inputsFor(name, world.assignee).length;
    expect(count, "the walk has no input for this tool").toBeGreaterThan(0);
    for (let index = 0; index < count; index += 1) {
      const untouched = await tableDigests();

      const asRemoved = await callAs(removed, tool, inputsFor(name, removed)[index] ?? {});
      expect(errorOf(asRemoved)).toEqual({
        code: "forbidden",
        reason: "subject_not_member",
        details: { requiredScope },
      });
      expect(changedTables(untouched, await tableDigests())).toEqual([]);

      const asEvaluator = await callAs(
        world.evaluator,
        tool,
        inputsFor(name, world.evaluator)[index] ?? {},
      );
      if (tool.evaluatorSeat === true) {
        expect(SEAT_REASONS).not.toContain(errorOf(asEvaluator)?.reason);
      } else {
        expect(errorOf(asEvaluator)).toEqual({
          code: "forbidden",
          reason: "seat_restricted",
          details: { requiredScope },
        });
        expect(changedTables(untouched, await tableDigests())).toEqual([]);
      }

      const asMember = await callAs(
        world.assignee,
        tool,
        inputsFor(name, world.assignee)[index] ?? {},
      );
      expect(SEAT_REASONS).not.toContain(errorOf(asMember)?.reason);
      dirty = changedTables(untouched, await tableDigests()).length > 0;
      // The next input of the same tool starts from the seeded world again.
      if (dirty && index + 1 < count) await reseed();
    }
  });
});

describe("the evaluator seat's own tools", () => {
  beforeEach(() => {
    dirty = true;
  });

  it("the request's evaluator lists it, reads it and saves an evaluation on it, and only that row is written", async () => {
    const requestId = world.confidential.evaluationRequestId;
    const actor = world.evaluator.personId;
    const { call, close } = await connectTools(
      population.filter((tool) => tool.evaluatorSeat === true),
      boundTo(world.evaluator),
    );
    try {
      const before = await tableDigests();
      const listed = await call("list_evaluation_requests", {
        direction: "received",
        personId: actor,
      });
      expect(listed.isError).not.toBe(true);
      expect(JSON.stringify(listed.structuredContent)).toContain(requestId);
      const read = await call("get_evaluation_request", { requestId, viewerPersonId: actor });
      expect(read.isError).not.toBe(true);
      expect(changedTables(before, await tableDigests())).toEqual([]);

      const saved = await call("save_evaluation_request_item", {
        requestId,
        personId: world.candidate.personId,
        actorPersonId: actor,
        grade: "A",
      });
      expect(saved.isError).not.toBe(true);
      expect(changedTables(before, await tableDigests())).toEqual([
        "public.evaluation_request_items",
      ]);

      // Canceling is the requester's: the ledger's own rule answers, not the seat check.
      const canceled = await call("cancel_evaluation_request", {
        requestId,
        actorPersonId: actor,
      });
      expect(errorOf(canceled)).toMatchObject({ code: "refused", reason: "not_requester" });
    } finally {
      await close();
    }
  });
});

describe("a seat changed after the connection was made", () => {
  beforeEach(() => {
    dirty = true;
  });

  it("member → evaluator → member on ONE connection: works, is refused with the row untouched, works again", async () => {
    const context = { organizationId: world.organizationId };
    const who = world.colleague;
    // The world met the candidate on the confidential job only, which the
    // colleague cannot see; the ordinary job's match card lets them evaluate.
    await surfaceForTest(t.db, {
      organizationId: world.organizationId,
      personId: world.candidate.personId,
      jobId: world.ordinary.jobId,
    });
    const evaluationTools = population.filter((tool) =>
      ["get_candidate_evaluation", "save_candidate_evaluation"].includes(tool.name),
    );
    const { call, close } = await connectTools(evaluationTools, boundTo(who));
    const save = (note: string) =>
      call("save_candidate_evaluation", { personId: world.candidate.personId, grade: "S", note });
    const read = () => call("get_candidate_evaluation", { personId: world.candidate.personId });
    const notes = async () =>
      (await t.db.select().from(candidateEvaluations)).map((row) => row.note);
    try {
      expect((await save("Written as member")).isError).not.toBe(true);
      expect((await read()).isError).not.toBe(true);
      expect(await notes()).toEqual(["Written as member"]);

      await changeOrgMemberRole(t.db, context, { personId: who.personId, role: "evaluator" });
      expect(errorOf(await save("Written as reviewer"))).toMatchObject({
        code: "forbidden",
        reason: "seat_restricted",
      });
      expect(errorOf(await read())).toMatchObject({
        code: "forbidden",
        reason: "seat_restricted",
      });
      expect(await notes()).toEqual(["Written as member"]);

      await changeOrgMemberRole(t.db, context, { personId: who.personId, role: "member" });
      expect((await save("Written after returning to membership")).isError).not.toBe(true);
      expect((await read()).isError).not.toBe(true);
      expect(await notes()).toEqual(["Written after returning to membership"]);
    } finally {
      await close();
    }
  });
});

describe("who the seat check asks about, and what it costs", () => {
  const briefDefaults = () => toolNamed.get("get_org_brief_defaults") as AnyToolDefinition;

  it("an admin is a full seat", async () => {
    const answer = await callAs(world.admin, briefDefaults(), {});
    expect(answer.isError).not.toBe(true);
  });

  it("a person who is a member of ANOTHER organization only is not on this one's roster", async () => {
    const other = first(
      await t.db.insert(organizations).values({ name: "another organization" }).returning(),
    );
    const elsewhere = await addOrgMember(
      t.db,
      { organizationId: other.id },
      { email: `${crypto.randomUUID()}@example.test`, name: "Nanami External", role: "admin" },
    );
    dirty = true;
    const answer = await callAs(
      { personId: elsewhere.personId, personToken: crypto.randomUUID() },
      briefDefaults(),
      {},
    );
    expect(errorOf(answer)).toMatchObject({ code: "forbidden", reason: "subject_not_member" });
  });

  it("a bound employer credential spends one roster read per call — three statements — and an unbound key none", async () => {
    const statementsOf = async (ctx: (db: ToolContext["db"]) => ToolContext) => {
      const recorded = recordingDb(t.pool);
      const { call, close } = await connectTools([briefDefaults()], ctx(recorded.db));
      try {
        expect((await call("get_org_brief_defaults", {})).isError).not.toBe(true);
      } finally {
        await close();
      }
      return recorded.queries;
    };
    const bound = await statementsOf((db) => boundTo(world.assignee, db));
    const unbound = await statementsOf((db) => ({
      ...boundTo(world.assignee, db),
      credential: { scopes: ["*"], personId: null, realm: "employer" },
    }));
    expect(bound.length - unbound.length).toBe(3);
    expect(bound.slice(3)).toEqual(unbound);
    expect(bound.slice(0, 3).map((statement) => statement.toLowerCase())).toEqual([
      "begin",
      expect.stringContaining('from "org_memberships"'),
      "commit",
    ]);
  });

  it("on a tool that fences the person an unbound key names, a bound credential still reads the roster once, not twice", async () => {
    const tool = toolNamed.get("list_evaluation_requests") as AnyToolDefinition;
    const input = { direction: "sent", personId: world.assignee.personId };
    const statementsOf = async (personId: string | null) => {
      const recorded = recordingDb(t.pool);
      const { call, close } = await connectTools([tool], {
        ...boundTo(world.assignee, recorded.db),
        credential: { scopes: ["*"], personId, realm: "employer" },
      });
      try {
        expect((await call(tool.name, input)).isError).not.toBe(true);
      } finally {
        await close();
      }
      return recorded.queries.length;
    };
    // The key's one read is the roster fence; the bound credential's is the seat check.
    expect(await statementsOf(world.assignee.personId)).toBe(await statementsOf(null));
  });
});
