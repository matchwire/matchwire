import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  DEFAULT_INTERVIEW_LEAD_TIME,
  JOB_POSTING_VERSION,
  leadTimeBoundary,
  SLOT_PROPOSAL_MAX,
} from "@matchwire/schema";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addAvailabilitySlot } from "./availability-slots";
import { saveJobPeople } from "./job-staff";
import { jobs, organizations, orgMemberships, persons } from "./schema";
import { candidateSlotFit, listSlotProposalOverlap } from "./slot-proposal-overlap";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };
type Person = typeof persons.$inferSelect;

let t: TestDb;
let organizationId: string;
const context = () => ({ organizationId });

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "overlap organization" }).returning(),
  ).id;
});

async function seedPerson(name: string): Promise<Person> {
  return first(
    await t.db
      .insert(persons)
      .values({ name, resume: resume as CandidateProfile })
      .returning(),
  );
}

async function seedMember(name: string): Promise<Person> {
  const person = await seedPerson(name);
  await t.db.insert(orgMemberships).values({ organizationId, personId: person.id, role: "member" });
  return person;
}

async function seedJob(interviewers: string[] = []): Promise<string> {
  // A job needs one owner; the owner never bounds the overlap.
  const owner = await seedMember(`Assignee ${Math.random()}`);
  const id = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: "Founding Engineer",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "Founding Engineer",
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        publishedAt: new Date(),
      })
      .returning(),
  ).id;
  await saveJobPeople(t.db, context(), {
    jobId: id,
    actorPersonId: null,
    people: { owners: [owner.id], interviewers },
  });
  return id;
}

// The candidate's boundary under the default lead time (UTC, no zone saved):
// tomorrow 00:00 UTC. Hours count from there.
const NOW = new Date();
const boundary = leadTimeBoundary(NOW, DEFAULT_INTERVIEW_LEAD_TIME, "UTC");
const at = (hours: number) => new Date(boundary.getTime() + hours * 60 * 60 * 1000);

async function slot(personId: string, from: number, to: number): Promise<void> {
  await addAvailabilitySlot(t.db, {
    personId,
    startsAt: at(from),
    endsAt: at(to),
    source: "manual",
  });
}

describe("listSlotProposalOverlap (AC8)", () => {
  it("answers the intersection of the candidate's and the seat's interviewers' availability, starts ascending, 14 days, at most 12 — and names the interviewers", async () => {
    const candidate = await seedPerson("Mikumo Candidate");
    const kotani = await seedMember("Kotani");
    const other = await seedMember("Otani");
    const jobId = await seedJob([kotani.id, other.id]);
    // Candidate: 10–14 on day 1, 9–12 on day 2, 20–22 on day 2 (nobody's), and
    // a whole day 20 days out (past the window).
    await slot(candidate.id, 10, 14);
    await slot(candidate.id, 24 + 9, 24 + 12);
    await slot(candidate.id, 24 + 20, 24 + 22);
    await slot(candidate.id, 20 * 24 + 9, 20 * 24 + 18);
    // Interviewers: Kotani 12–16 on day 1 and 9–10 on day 2, Otani 10–11 on day 2
    // and the far day too.
    await slot(kotani.id, 12, 16);
    await slot(kotani.id, 24 + 9, 24 + 10);
    await slot(other.id, 24 + 10, 24 + 11);
    await slot(other.id, 20 * 24 + 9, 20 * 24 + 18);

    const read = await listSlotProposalOverlap(t.db, context(), {
      candidatePersonId: candidate.id,
      seat: { kind: "job", jobId },
      viewerPersonId: null,
      now: NOW,
    });
    expect(read.basis).toBe("interviewer");
    expect(read.basisNames.sort()).toEqual(["Kotani", "Otani"]);
    expect(read.overlap).toEqual([
      { startsAt: at(12), endsAt: at(14) },
      // Kotani 9–10 and Otani 10–11 touch, forming one interval against the candidate's 9–12.
      { startsAt: at(24 + 9), endsAt: at(24 + 11) },
    ]);
    // Neither the candidate's evening (nobody's) nor the far day (outside the window) leaves here.
    const serialized = JSON.stringify(read);
    expect(serialized).not.toContain(at(24 + 20).toISOString());
    expect(serialized).not.toContain(at(20 * 24 + 9).toISOString());
  });

  it("falls back to the viewer's own availability when the seat has no interviewer, with no names", async () => {
    const candidate = await seedPerson("Himuro Candidate");
    const hoshino = await seedMember("Hoshino");
    const jobId = await seedJob();
    await slot(candidate.id, 10, 14);
    await slot(hoshino.id, 13, 18);
    const read = await listSlotProposalOverlap(t.db, context(), {
      candidatePersonId: candidate.id,
      seat: { kind: "job", jobId },
      viewerPersonId: hoshino.id,
      now: NOW,
    });
    expect(read).toEqual({
      basis: "viewer",
      basisNames: [],
      overlap: [{ startsAt: at(13), endsAt: at(14) }],
    });
  });

  it("answers basis null and an empty overlap when the company side has no availability — the candidate's list is never shown bare", async () => {
    const candidate = await seedPerson("Mikumo Candidate");
    const idle = await seedMember("No availability");
    const jobId = await seedJob([idle.id]);
    await slot(candidate.id, 10, 14);
    const withIdleInterviewer = await listSlotProposalOverlap(t.db, context(), {
      candidatePersonId: candidate.id,
      seat: { kind: "job", jobId },
      viewerPersonId: null,
      now: NOW,
    });
    expect(withIdleInterviewer).toEqual({ basis: null, basisNames: [], overlap: [] });
    const noViewer = await listSlotProposalOverlap(t.db, context(), {
      candidatePersonId: candidate.id,
      seat: { kind: "job", jobId: await seedJob() },
      viewerPersonId: null,
      now: NOW,
    });
    expect(noViewer).toEqual({ basis: null, basisNames: [], overlap: [] });
    expect(JSON.stringify(noViewer)).not.toContain(at(10).toISOString());
  });

  it("caps the overlap at twelve of the earliest", async () => {
    const candidate = await seedPerson("Mikumo Candidate");
    const kotani = await seedMember("Kotani");
    const jobId = await seedJob([kotani.id]);
    for (let day = 0; day < 13; day += 1) {
      await slot(candidate.id, day * 24 + 9, day * 24 + 10);
      await slot(kotani.id, day * 24 + 9, day * 24 + 12);
    }
    const read = await listSlotProposalOverlap(t.db, context(), {
      candidatePersonId: candidate.id,
      seat: { kind: "job", jobId },
      viewerPersonId: null,
      now: NOW,
    });
    expect(read.overlap).toHaveLength(SLOT_PROPOSAL_MAX);
    expect(read.overlap[0]?.startsAt).toEqual(at(9));
  });
});

describe("candidateSlotFit (AC10)", () => {
  it("is unknown with nothing registered, within inside a slot, outside otherwise", async () => {
    const candidate = await seedPerson("Mikumo Candidate");
    const interval = { candidatePersonId: candidate.id, startsAt: at(10), endsAt: at(11) };
    expect(await candidateSlotFit(t.db, interval)).toBe("unknown");
    await slot(candidate.id, 9, 12);
    expect(await candidateSlotFit(t.db, interval)).toBe("within");
    expect(await candidateSlotFit(t.db, { ...interval, endsAt: at(13) })).toBe("outside");
    expect(await candidateSlotFit(t.db, { ...interval, endsAt: null })).toBe("within");
  });
});
