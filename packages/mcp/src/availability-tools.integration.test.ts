import { randomUUID } from "node:crypto";
import {
  addAvailabilitySlot,
  addOrgMember,
  availabilitySlots,
  createCandidateProfile,
  getCandidateProfile,
  getPersonInterviewLeadTime,
  organizations,
  setPersonInterviewLeadTime,
  setPersonTimeZone,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  DEFAULT_INTERVIEW_LEAD_TIME,
  type InterviewLeadTime,
  leadTimeBoundary,
  type ViewerContext,
} from "@matchwire/schema";
import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  deleteAvailabilityTool,
  listAvailabilityTool,
  saveAvailabilityTool,
  setPersonInterviewLeadTimeTool,
} from "./availability-tools";
import { connectTools, type ToolCallResult } from "./testing/confidential-job-world";
import { expectInvalidCursorRefusal, expectPagedWalk } from "./testing/page-walk";
import type { ToolContext, ToolCredential } from "./tool";
import { toolErrorEnvelopeSchema, toolErrorEnvelopeOf } from "./tool-error";

const AVAILABILITY_TOOLS = [
  saveAvailabilityTool,
  listAvailabilityTool,
  deleteAvailabilityTool,
  setPersonInterviewLeadTimeTool,
];

const HOUR = 60 * 60 * 1000;
/** Deterministic FAR-FUTURE instants (comparable across re-evaluation); the past stays relative to real now. */
const FUTURE_BASE = Date.UTC(2035, 0, 6);
const future = (hours: number) => new Date(FUTURE_BASE + hours * HOUR).toISOString();
const past = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();

const baseResume = (name: string): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name },
});

let t: TestDb;
let viewer: ViewerContext;
let organizationId: string;
let personId: string;

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "availability organization" }).returning(),
  ).id;
  viewer = { organizationId, viewerToken: crypto.randomUUID() };
  ({ personId } = await createCandidateProfile(t.db, { resume: baseResume("Hana Smith") }));
});

function context(credential: ToolCredential): ToolContext {
  return {
    db: t.db,
    viewer,
    credential,
  };
}

/** Default caller: a person-bound credential with both required intent scopes. */
function boundContext(): ToolContext {
  return context({ scopes: ["intent:read", "intent:write"], personId, realm: "candidate" });
}

async function connectedClient(ctx: ToolContext = boundContext()) {
  return await connectTools(AVAILABILITY_TOOLS, ctx);
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  return (await client.callTool({ name, arguments: args })) as ToolCallResult;
}

const savedOf = (result: ToolCallResult) =>
  z.object(saveAvailabilityTool.outputSchema).parse(result.structuredContent);

const listedOf = (result: ToolCallResult) =>
  z.object(listAvailabilityTool.outputSchema).parse(result.structuredContent);

async function slotRows() {
  return await t.db.select().from(availabilitySlots);
}

describe("the subject ref", () => {
  it("an unknown person refuses identically across nonexistent ids", async () => {
    // Each call is bound to the id it names: the persona binding must not mask
    // the ref's refusal.
    const save = async (missingId: string) => {
      const { client, close } = await connectedClient(
        context({ scopes: ["*"], personId: missingId, realm: "candidate" }),
      );
      try {
        return await call(client, "save_availability", {
          personId: missingId,
          slots: [{ startsAt: future(24), endsAt: future(25) }],
        });
      } finally {
        await close();
      }
    };
    const nonexistent = await save(randomUUID());
    const alsoNonexistent = await save(randomUUID());
    expect(nonexistent.isError).toBe(true);
    expect(alsoNonexistent.isError).toBe(true);
    expect(first(nonexistent.content).text).toBe("no such person");
    expect(first(alsoNonexistent.content).text).toBe(first(nonexistent.content).text);
    expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(nonexistent)).error).toEqual({
      code: "not_found",
    });
    expect(await slotRows()).toHaveLength(0);
  });

  it("set_person_interview_lead_time refuses an unknown person identically, with zero writes", async () => {
    // A planted value on the one real person: "zero writes" is then a
    // difference the assert can see, not a null that was null before.
    const kept: InterviewLeadTime = { value: 3, unit: "hour" };
    await setPersonInterviewLeadTime(t.db, { personId, leadTime: kept });
    const set = async (missingId: string) => {
      const { client, close } = await connectedClient(
        context({ scopes: ["*"], personId: missingId, realm: "candidate" }),
      );
      try {
        return await call(client, "set_person_interview_lead_time", {
          personId: missingId,
          leadTime: { value: 2, unit: "day" } satisfies InterviewLeadTime,
        });
      } finally {
        await close();
      }
    };
    const nonexistent = await set(randomUUID());
    const alsoNonexistent = await set(randomUUID());
    expect(nonexistent.isError).toBe(true);
    expect(alsoNonexistent.isError).toBe(true);
    expect(first(nonexistent.content).text).toBe("no such person");
    expect(first(alsoNonexistent.content).text).toBe(first(nonexistent.content).text);
    expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(nonexistent)).error).toEqual({
      code: "not_found",
    });
    expect(await getPersonInterviewLeadTime(t.db, personId)).toEqual(kept);
  });
});

describe("save_availability", () => {
  it("writes every row with source 'agent' in one call so the UI chip derives from that value", async () => {
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "save_availability", {
        personId,
        slots: [
          { startsAt: future(48), endsAt: future(50) },
          { startsAt: future(24), endsAt: future(26) },
        ],
      });
      expect(result.isError).toBeFalsy();
      const output = savedOf(result);
      expect(output).toMatchObject({ personId, added: 2 });
      // The rows actually inserted, in input order.
      expect(output.slots.map((slot) => slot.startsAt)).toEqual([future(48), future(24)]);

      const rows = await slotRows();
      expect(rows).toHaveLength(2);
      expect(rows.every((row) => row.source === "agent")).toBe(true);
      expect(rows.every((row) => row.personId === personId)).toBe(true);
    } finally {
      await close();
    }
  });

  it("a batch containing endsAt <= startsAt refuses WHOLE at input validation — zero writes, never the generic failure", async () => {
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "save_availability", {
        personId,
        slots: [
          { startsAt: future(24), endsAt: future(26) },
          { startsAt: future(48), endsAt: future(48) }, // zero-length: invalid
        ],
      });
      expect(result.isError).toBe(true);
      expect(first(result.content).text).toMatch(/end after it starts/);
      expect(first(result.content).text).not.toBe("save_availability failed");
      expect(await slotRows()).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("dedup-skips input slots identical to an existing FUTURE slot (and intra-batch repeats): idempotent re-send, skips not counted in added", async () => {
    const { client, close } = await connectedClient();
    try {
      const slot = { startsAt: future(24), endsAt: future(26) };
      const firstSave = savedOf(
        await call(client, "save_availability", { personId, slots: [slot] }),
      );
      expect(firstSave.added).toBe(1);

      // Verbatim re-send + one new slot (sent twice in the same batch).
      const fresh = { startsAt: future(48), endsAt: future(50) };
      const second = savedOf(
        await call(client, "save_availability", { personId, slots: [slot, fresh, fresh] }),
      );
      expect(second.added).toBe(1);
      expect(second.slots).toHaveLength(1);
      expect(second.slots[0]?.startsAt).toBe(fresh.startsAt);
      expect(await slotRows()).toHaveLength(2);

      // A pure duplicate batch is a no-op with added: 0.
      const third = savedOf(
        await call(client, "save_availability", { personId, slots: [slot, fresh] }),
      );
      expect(third).toEqual({ personId, added: 0, slots: [] });
      expect(await slotRows()).toHaveLength(2);
    } finally {
      await close();
    }
  });

  it("accepts offset-bearing slots and deduplicates the same instant across different offsets", async () => {
    /** The SAME instant re-expressed in +09:00 (JST) notation. */
    const asJst = (iso: string) =>
      `${new Date(new Date(iso).getTime() + 9 * HOUR).toISOString().slice(0, -1)}+09:00`;
    const { client, close } = await connectedClient();
    try {
      const zForm = { startsAt: future(24), endsAt: future(26) };
      const jstForm = { startsAt: asJst(zForm.startsAt), endsAt: asJst(zForm.endsAt) };

      // A JST-expressed interval is accepted and stored as its UTC instants.
      const firstSave = savedOf(
        await call(client, "save_availability", { personId, slots: [jstForm] }),
      );
      expect(firstSave.added).toBe(1);
      expect(firstSave.slots[0]).toMatchObject(zForm);

      // The same instants in Z notation are the SAME slot — skipped, added: 0.
      const second = savedOf(await call(client, "save_availability", { personId, slots: [zForm] }));
      expect(second).toEqual({ personId, added: 0, slots: [] });
      expect(await slotRows()).toHaveLength(1);
    } finally {
      await close();
    }
  });
});

describe("save_availability writes through the NON-merged choke path (premise pin)", () => {
  it("leaves an overlapped pre-existing slot row identical and inserts input-exact agent rows (no union leveling)", async () => {
    // Seed slot A, a row the merged path would absorb: manual, [T+24h, T+25h).
    await addAvailabilitySlot(t.db, {
      personId,
      startsAt: new Date(future(24)),
      endsAt: new Date(future(25)),
      source: "manual",
    });
    const [seeded] = await slotRows();
    if (seeded === undefined) throw new Error("fixture: the seeded slot row is missing");

    const slotB = { startsAt: future(24.5), endsAt: future(25.5) };
    const slotC = { startsAt: future(25.5), endsAt: future(26.5) };
    // Fixture preconditions, asserted so a later fixture edit cannot turn the
    // pin into a silent miss: B strictly overlaps A, and C touches the end of
    // A∪B exactly (the leveling core merges on overlap OR touch).
    expect(Date.parse(slotB.startsAt)).toBeLessThan(seeded.endsAt.getTime());
    expect(seeded.startsAt.getTime()).toBeLessThan(Date.parse(slotB.endsAt));
    expect(Date.parse(slotC.startsAt)).toBe(
      Math.max(seeded.endsAt.getTime(), Date.parse(slotB.endsAt)),
    );

    const { client, close } = await connectedClient();
    try {
      const saved = savedOf(
        await call(client, "save_availability", { personId, slots: [slotB, slotC] }),
      );
      // Soft assertions so a violating tree reports EVERY fired discriminator
      // in one run instead of stopping at the first (the test still fails).
      expect.soft(saved.added).toBe(2);

      const rows = await slotRows();
      // 4. Nothing vanished, nothing fused: 1 seeded + 2 inserted.
      expect.soft(rows).toHaveLength(3);
      // 1. A survives under the SAME id with every column unchanged — the
      //    merged path hard-deletes it into a replacement union row.
      expect.soft(rows.find((row) => row.id === seeded.id)).toEqual(seeded);
      // 2. The inserted rows carry the INPUT boundaries — the merged path
      //    would level A, B, and C into one [T+24h, T+26.5h) union row.
      const inserted = rows
        .filter((row) => row.id !== seeded.id)
        .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
      expect
        .soft(inserted.map((row) => [row.startsAt.toISOString(), row.endsAt.toISOString()]))
        .toEqual([
          [slotB.startsAt, slotB.endsAt],
          [slotC.startsAt, slotC.endsAt],
        ]);
      // 3. The inserted rows stay source "agent" — a merged union row is
      //    always "manual".
      expect.soft(inserted.map((row) => row.source)).toEqual(["agent", "agent"]);
    } finally {
      await close();
    }
  });
});

describe("list_availability and delete_availability", () => {
  it("lists FUTURE slots only, start ascending, ISO-projected; delete removes exactly the target", async () => {
    const { client, close } = await connectedClient();
    try {
      await call(client, "save_availability", {
        personId,
        slots: [
          { startsAt: future(72), endsAt: future(74) },
          { startsAt: past(4), endsAt: past(2) }, // ended: hidden from list
          { startsAt: future(24), endsAt: future(26) },
        ],
      });
      const listed = listedOf(await call(client, "list_availability", { personId }));
      expect(listed.personId).toBe(personId);
      expect(listed.slots.map((slot) => slot.startsAt)).toEqual([future(24), future(72)]);
      expect(listed.slots.every((slot) => slot.source === "agent")).toBe(true);

      const target = listed.slots[0]?.id as string;
      const deleted = await call(client, "delete_availability", { personId, slotId: target });
      expect(deleted.isError).toBeFalsy();
      const after = listedOf(await call(client, "list_availability", { personId }));
      expect(after.slots.map((slot) => slot.id)).toEqual([listed.slots[1]?.id]);
      expect(await slotRows()).toHaveLength(2); // the past row survives; only the target is gone
    } finally {
      await close();
    }
  });

  it("walks pages by keyset cursor and refuses a bad cursor", async () => {
    const { client, close } = await connectedClient();
    try {
      await call(client, "save_availability", {
        personId,
        slots: [
          { startsAt: future(24), endsAt: future(26) },
          { startsAt: future(48), endsAt: future(50) },
          { startsAt: future(72), endsAt: future(74) },
        ],
      });
      const callList = (args: Record<string, unknown>) =>
        call(client, "list_availability", { personId, ...args });
      await expectPagedWalk({
        call: callList,
        itemsField: "slots",
        keyOf: (slot) => (slot as { id: string }).id,
        expectTotal: 3,
      });
      await expectInvalidCursorRefusal(callList, "list_availability");

      // The short-notice period is a person-level value, the same on
      // every page — the second page (by cursor) carries what the first did.
      // The boundary is bracketed by the same predicate around the walk so a
      // midnight crossing between the two calls is not a flake.
      const before = leadTimeBoundary(new Date(), DEFAULT_INTERVIEW_LEAD_TIME, "UTC").toISOString();
      const firstPage = listedOf(await callList({ limit: 2 }));
      const secondPage = listedOf(
        await callList({ limit: 2, cursor: firstPage.nextCursor as string }),
      );
      const after = leadTimeBoundary(new Date(), DEFAULT_INTERVIEW_LEAD_TIME, "UTC").toISOString();
      expect(firstPage.slots).toHaveLength(2);
      expect(secondPage.slots).toHaveLength(1);
      expect(secondPage.leadTime).toEqual(firstPage.leadTime);
      expect([before, after]).toContain(firstPage.boundary);
      expect([before, after]).toContain(secondPage.boundary);
      expect(secondPage.boundary >= firstPage.boundary).toBe(true);

      // Negative pin: the output schema `listedOf` enforces REQUIRES both
      // fields — a page without them is not this tool's page.
      const { leadTime: _lead, boundary: _boundary, ...withoutPeriod } = firstPage;
      expect(z.object(listAvailabilityTool.outputSchema).safeParse(withoutPeriod).success).toBe(
        false,
      );
    } finally {
      await close();
    }
  });

  it("deleting a nonexistent slot and another PERSON's real slot refuse with ONE stable text and a not_found envelope", async () => {
    const foreign = await createCandidateProfile(t.db, {
      resume: baseResume("Taro External"),
    });
    const foreignSlot = await addAvailabilitySlot(t.db, {
      personId: foreign.personId,
      startsAt: new Date(future(24)),
      endsAt: new Date(future(26)),
      source: "manual",
    });

    const { client, close } = await connectedClient();
    try {
      const nonexistent = await call(client, "delete_availability", {
        personId,
        slotId: randomUUID(),
      });
      const otherPersons = await call(client, "delete_availability", {
        personId,
        slotId: foreignSlot.id,
      });
      expect(nonexistent.isError).toBe(true);
      expect(otherPersons.isError).toBe(true);
      expect(first(nonexistent.content).text).toBe("no such slot for this person");
      expect(first(otherPersons.content).text).toBe(first(nonexistent.content).text);
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(nonexistent)).error).toEqual({
        code: "not_found",
      });
      // The other person's row is untouched — a slot follows its person, never an organization.
      expect(await slotRows()).toHaveLength(1);
    } finally {
      await close();
    }
  });
});

describe("list_availability carries the person's short-notice period", () => {
  it("returns the saved leadTime and the boundary drawn in the saved time zone", async () => {
    const lead: InterviewLeadTime = { value: 14, unit: "day" };
    await setPersonInterviewLeadTime(t.db, { personId, leadTime: lead });
    await setPersonTimeZone(t.db, { personId, timeZone: "Asia/Tokyo" });
    const { client, close } = await connectedClient();
    try {
      const before = leadTimeBoundary(new Date(), lead, "Asia/Tokyo").toISOString();
      const listed = listedOf(await call(client, "list_availability", { personId }));
      const after = leadTimeBoundary(new Date(), lead, "Asia/Tokyo").toISOString();
      expect(listed.leadTime).toEqual(lead);
      // A `day` boundary in Asia/Tokyo (no DST) is always a JST midnight.
      expect(listed.boundary).toMatch(/T15:00:00\.000Z$/);
      expect([before, after]).toContain(listed.boundary);
    } finally {
      await close();
    }
  });

  it("reads null and the product default drawn in UTC when neither the setting nor a time zone is saved", async () => {
    const { client, close } = await connectedClient();
    try {
      const before = leadTimeBoundary(new Date(), DEFAULT_INTERVIEW_LEAD_TIME, "UTC").toISOString();
      const listed = listedOf(await call(client, "list_availability", { personId }));
      const after = leadTimeBoundary(new Date(), DEFAULT_INTERVIEW_LEAD_TIME, "UTC").toISOString();
      expect(listed.leadTime).toBeNull();
      expect(listed.boundary).toMatch(/T00:00:00\.000Z$/);
      expect([before, after]).toContain(listed.boundary);
    } finally {
      await close();
    }
  });

  it("draws an hour-unit boundary as rolling hours from the call, unchanged by the saved time zone", async () => {
    const lead: InterviewLeadTime = { value: 3, unit: "hour" };
    await setPersonInterviewLeadTime(t.db, { personId, leadTime: lead });
    const { client, close } = await connectedClient();
    try {
      const readBracketed = async () => {
        const before = leadTimeBoundary(new Date(), lead, "UTC").getTime();
        const listed = listedOf(await call(client, "list_availability", { personId }));
        const after = leadTimeBoundary(new Date(), lead, "UTC").getTime();
        expect(listed.leadTime).toEqual(lead);
        const boundary = Date.parse(listed.boundary);
        expect(boundary).toBeGreaterThanOrEqual(before);
        expect(boundary).toBeLessThanOrEqual(after);
        return listed;
      };
      await readBracketed();
      await setPersonTimeZone(t.db, { personId, timeZone: "Asia/Tokyo" });
      await readBracketed();
    } finally {
      await close();
    }
  });
});

describe("set_person_interview_lead_time writes the person's short-notice period", () => {
  const setOf = (result: ToolCallResult) =>
    z.object(setPersonInterviewLeadTimeTool.outputSchema).parse(result.structuredContent);

  it("saves { value, unit } through the screen's choke; list_availability reads it back with its boundary; the profile version stays", async () => {
    const lead: InterviewLeadTime = { value: 14, unit: "day" };
    await setPersonTimeZone(t.db, { personId, timeZone: "Asia/Tokyo" });
    const { client, close } = await connectedClient();
    try {
      const versionBefore = (await getCandidateProfile(t.db, personId))?.version;
      const boundaryBefore = leadTimeBoundary(new Date(), lead, "Asia/Tokyo").toISOString();
      const result = await call(client, "set_person_interview_lead_time", {
        personId,
        leadTime: lead,
      });
      const listed = listedOf(await call(client, "list_availability", { personId }));
      const boundaryAfter = leadTimeBoundary(new Date(), lead, "Asia/Tokyo").toISOString();
      expect(result.isError).toBeFalsy();
      expect(setOf(result)).toEqual({ personId, leadTime: lead });
      expect(await getPersonInterviewLeadTime(t.db, personId)).toEqual(lead);
      expect(listed.leadTime).toEqual(lead);
      expect(listed.boundary).toMatch(/T15:00:00\.000Z$/);
      expect([boundaryBefore, boundaryAfter]).toContain(listed.boundary);
      // A setting, not profile data: no profile version is appended.
      expect(versionBefore).toBe(1);
      expect((await getCandidateProfile(t.db, personId))?.version).toBe(1);
    } finally {
      await close();
    }
  });

  it("null clears the setting: the row reads null and list_availability draws the product default in UTC", async () => {
    await setPersonInterviewLeadTime(t.db, { personId, leadTime: { value: 3, unit: "hour" } });
    const { client, close } = await connectedClient();
    try {
      const before = leadTimeBoundary(new Date(), DEFAULT_INTERVIEW_LEAD_TIME, "UTC").toISOString();
      const result = await call(client, "set_person_interview_lead_time", {
        personId,
        leadTime: null,
      });
      const listed = listedOf(await call(client, "list_availability", { personId }));
      const after = leadTimeBoundary(new Date(), DEFAULT_INTERVIEW_LEAD_TIME, "UTC").toISOString();
      expect(result.isError).toBeFalsy();
      expect(setOf(result)).toEqual({ personId, leadTime: null });
      expect(await getPersonInterviewLeadTime(t.db, personId)).toBeNull();
      expect(listed.leadTime).toBeNull();
      expect(listed.boundary).toMatch(/T00:00:00\.000Z$/);
      expect([before, after]).toContain(listed.boundary);
    } finally {
      await close();
    }
  });

  it("is idempotent: the same value twice returns the same output twice", async () => {
    const lead: InterviewLeadTime = { value: 48, unit: "hour" };
    const { client, close } = await connectedClient();
    try {
      const once = await call(client, "set_person_interview_lead_time", {
        personId,
        leadTime: lead,
      });
      const twice = await call(client, "set_person_interview_lead_time", {
        personId,
        leadTime: lead,
      });
      expect(once.isError).toBeFalsy();
      expect(twice.isError).toBeFalsy();
      expect(setOf(twice)).toEqual(setOf(once));
      expect(await getPersonInterviewLeadTime(t.db, personId)).toEqual(lead);
    } finally {
      await close();
    }
  });

  it("refuses above the ceiling and off-shape input at the input boundary, with zero writes", async () => {
    const kept: InterviewLeadTime = { value: 3, unit: "hour" };
    await setPersonInterviewLeadTime(t.db, { personId, leadTime: kept });
    const { client, close } = await connectedClient();
    try {
      const rejected: unknown[] = [
        { value: 15, unit: "day" },
        { value: 337, unit: "hour" },
        { value: -1, unit: "day" },
        { value: 1.5, unit: "day" },
        { value: 1, unit: "week" },
        { value: 1, unit: "day", extra: true },
      ];
      for (const leadTime of rejected) {
        const result = await call(client, "set_person_interview_lead_time", { personId, leadTime });
        expect(result.isError, `${JSON.stringify(leadTime)} must refuse`).toBe(true);
        expect(await getPersonInterviewLeadTime(t.db, personId)).toEqual(kept);
      }
      // The ceiling itself passes: the refusal is strictly above it.
      const atCeiling = await call(client, "set_person_interview_lead_time", {
        personId,
        leadTime: { value: 336, unit: "hour" },
      });
      expect(atCeiling.isError).toBeFalsy();
    } finally {
      await close();
    }
  });
});

describe("credential enforcement requires persona binding (ADR-0105)", () => {
  it("a person-bound credential with the intent scopes uses all four tools as itself", async () => {
    const { client, close } = await connectedClient(); // boundContext
    try {
      const saved = savedOf(
        await call(client, "save_availability", {
          personId,
          slots: [{ startsAt: future(24), endsAt: future(26) }],
        }),
      );
      expect(saved.added).toBe(1);
      const listed = listedOf(await call(client, "list_availability", { personId }));
      expect(listed.slots).toHaveLength(1);
      const deleted = await call(client, "delete_availability", {
        personId,
        slotId: saved.slots[0]?.id as string,
      });
      expect(deleted.isError).toBeFalsy();
      const setLead = await call(client, "set_person_interview_lead_time", {
        personId,
        leadTime: { value: 2, unit: "day" },
      });
      expect(setLead.isError).toBeFalsy();
    } finally {
      await close();
    }
  });
});

describe("an interviewing staff member can be the subject of the same three tools", () => {
  let staffPersonId: string;

  beforeEach(async () => {
    // The fixture mints staff through the shipped ADR-0091 choke point: an
    // org membership over a persons row — `requireVisiblePerson` needs no
    // more, and the binding machinery never looks at the realm.
    const staff = await addOrgMember(t.db, viewer, {
      email: "interviewer@example.com",
      name: "Ichiro Interview",
      role: "member",
    });
    staffPersonId = staff.personId;
  });

  /** The interviewer's own person-bound intent key; the database-backed mint surface is the real boundary. */
  function staffContext(): ToolContext {
    return context({
      scopes: ["intent:read", "intent:write"],
      personId: staffPersonId,
      // A staff member's OWN bound Bearer key is employer realm (ADR-0170):
      // the binding names who acts, never which face.
      realm: "employer",
    });
  }

  it("stores source agent, lists future slots in ascending ISO order, and deletes the target", async () => {
    const { client, close } = await connectedClient(staffContext());
    try {
      const saved = savedOf(
        await call(client, "save_availability", {
          personId: staffPersonId,
          slots: [
            { startsAt: future(72), endsAt: future(74) },
            { startsAt: past(4), endsAt: past(2) }, // ended: hidden from list
            { startsAt: future(24), endsAt: future(26) },
          ],
        }),
      );
      expect(saved.added).toBe(3);

      // The /org/availability "Agent" chip is driven solely by the stored source
      // value alone; the database row is the UI acceptance signal.
      const rows = await slotRows();
      expect(rows).toHaveLength(3);
      expect(rows.every((row) => row.source === "agent")).toBe(true);
      expect(rows.every((row) => row.personId === staffPersonId)).toBe(true);

      // Future-only, start ascending, ISO strings on the wire (the zod parse
      // in listedOf enforces availabilitySlotWireSchema — no Date leaks).
      const boundaryBefore = leadTimeBoundary(
        new Date(),
        DEFAULT_INTERVIEW_LEAD_TIME,
        "UTC",
      ).toISOString();
      const listed = listedOf(await call(client, "list_availability", { personId: staffPersonId }));
      const boundaryAfter = leadTimeBoundary(
        new Date(),
        DEFAULT_INTERVIEW_LEAD_TIME,
        "UTC",
      ).toISOString();
      expect(listed.slots.map((slot) => slot.startsAt)).toEqual([future(24), future(72)]);
      expect(listed.slots.every((slot) => typeof slot.startsAt === "string")).toBe(true);
      expect(listed.leadTime).toBeNull();
      expect(listed.boundary).toMatch(/T00:00:00\.000Z$/);
      expect([boundaryBefore, boundaryAfter]).toContain(listed.boundary);

      const target = listed.slots[0]?.id as string;
      const deleted = await call(client, "delete_availability", {
        personId: staffPersonId,
        slotId: target,
      });
      expect(deleted.isError).toBeFalsy();
      const after = listedOf(await call(client, "list_availability", { personId: staffPersonId }));
      expect(after.slots.map((slot) => slot.id)).toEqual([listed.slots[1]?.id]);
    } finally {
      await close();
    }
  });
});
