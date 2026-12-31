import { randomUUID } from "node:crypto";
import {
  CANDIDATE_OR_ENGINE_VIEWER,
  ensureCandidacyCore,
  getDb,
  transitionCandidacy,
  persons,
  staffRecordViewer,
  publishJobPosting,
  unpublishJobPosting,
  withTransaction,
} from "@matchwire/db";
import {
  type CandidateProfile,
  JOB_POSTING_VERSION,
  type JobPosting,
  jobPostingSchema,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { createPosting } from "../jobs.server";

/**
 * Test fixture for the human flow: decide, convert,
 * then unpublish — the seat is NEVER touched), replayed through the real choke
 * points. The result is the derivation-closed fact pattern: raw seat
 * `open`, `published_at` null, one `converted` candidacy + employment.
 * Shared by the jobs / job-room / job-brief / job-tell route integration tests.
 */

/** Meets every statutory publish item. */
export const PUBLISHABLE_POSTING: JobPosting = jobPostingSchema.parse({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Internal Helpdesk",
  description: "First-line internal IT support",
  hiringOrganization: { name: "Hiring Corp" },
  jobLocation: "JP-13",
  baseSalary: { currency: "JPY", min: 5_000_000, unit: "YEAR" },
  laborConditions: {
    placeOfWork: "Tokyo HQ",
    placeOfWorkChangeScope: "Company-designated locations",
    workScopeChange: "Company-designated duties",
    contractPeriod: { type: "indefinite" },
    probation: { exists: false },
    workingHours: {
      start: "09:00",
      end: "18:00",
      breakMinutes: 60,
      overtime: false,
      holidays: "Sat/Sun/public holidays",
    },
    socialInsurance: ["health_insurance", "employees_pension"],
    smokingPolicy: { measures: "no_smoking_indoors" },
  },
});

async function seedPerson(name: string): Promise<{ id: string; token: string }> {
  const [person] = await getDb()
    .insert(persons)
    .values({
      name,
      email: `${randomUUID()}@example.com`,
      resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } } as CandidateProfile,
    })
    .returning();
  if (person === undefined) throw new Error("person fixture failed");
  return { id: person.id, token: person.subjectToken };
}

/**
 * Drive one candidacy applied → accepted → converted through the chokes on
 * an already-PUBLISHED job: the record opens through the selection record's
 * one core (`ensureCandidacyCore`), the converted entry writes the
 * employment. Never a direct `candidacies` INSERT.
 */
async function convertOneHire(
  organizationId: string,
  jobId: string,
  startDate = "2026-06-01",
): Promise<void> {
  const db = getDb();
  const context = { organizationId };
  const candidate = await seedPerson("Converted Hanako");
  const requester = await seedPerson("Hiring Staff");
  const { candidacy } = await withTransaction(db, (tx) =>
    ensureCandidacyCore(tx, context, {
      personId: candidate.id,
      seat: { kind: "job", jobId },
      occurredAt: new Date(),
    }),
  );
  await transitionCandidacy(db, staffRecordViewer(context), {
    candidacyId: candidacy.id,
    to: "accepted",
    actorToken: requester.token,
  });
  await transitionCandidacy(db, staffRecordViewer(context), {
    candidacyId: candidacy.id,
    to: "converted",
    actorToken: requester.token,
    employment: { startDate },
  });
}

/**
 * The full pattern: create a publishable posting → publish → convert one
 * hire → unpublish. Returns the jobId whose display state derives to
 * `filled` while the raw seat stays `open`.
 */
export async function derivedFilledJob(
  organizationId: string,
  startDate = "2026-06-01",
): Promise<string> {
  const context = { organizationId };
  const { jobId } = await createPosting(context, PUBLISHABLE_POSTING);
  // Fixture bootstrap has no staff session; the job is never assignee-only,
  // so the seed posture (CANDIDATE_OR_ENGINE_VIEWER) publishes it directly
  // through the db chokes.
  await publishJobPosting(getDb(), context, CANDIDATE_OR_ENGINE_VIEWER, {
    jobId,
    expectedVersion: 1,
  });
  await convertOneHire(organizationId, jobId, startDate);
  await unpublishJobPosting(getDb(), context, CANDIDATE_OR_ENGINE_VIEWER, {
    jobId,
    expectedVersion: 1,
  });
  return jobId;
}
