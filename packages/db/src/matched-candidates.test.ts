import { MATCHED_CANDIDATES_SURFACES as SCHEMA_MATCHED_CANDIDATES_SURFACES } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import { proposeJobs } from "./interests";
import {
  alternateByJob,
  MATCHED_CANDIDATES_SURFACES,
  proposeFromMatchedCandidate,
} from "./matched-candidates";
import type { Person } from "./schema";
import type { TestDatabase } from "./testing/harness";
import type { Transaction } from "./transaction";

/** Values the compile-time pin below names but never reads: it is never called. */
declare const hoshino: Person;
declare function context(): { organizationId: string };

describe("the addressees — the job's owners, jobs alternated (AC3)", () => {
  it("alternateByJob interleaves per-job sequences", () => {
    expect(alternateByJob([["a1", "a2", "a3"], ["b1"], ["c1", "c2"]])).toEqual([
      "a1",
      "b1",
      "c1",
      "a2",
      "c2",
      "a3",
    ]);
    expect(alternateByJob([])).toEqual([]);
  });
});

describe("proposeFromMatchedCandidate — the picker's outcomes (AC7)", () => {
  it("proposeJobs and the picker refuse an open transaction by type, so their after-commit tail can never ride a caller's transaction or announce twice", () => {
    // A compile-time pin, read by the lane's typecheck: a drizzle transaction
    // is structurally an AnyDb, so the refusal is OuterDb's `rollback?: never`.
    // The function is never called; the `expect` keeps the body a test.
    const refused = async (tx: Transaction, person: Person, jobId: string) => {
      // @ts-expect-error — a Transaction is not an OuterDb
      await proposeJobs(tx, context(), {
        actorToken: hoshino.subjectToken,
        personToken: person.subjectToken,
        jobIds: [jobId],
      });
      // @ts-expect-error — a Transaction is not an OuterDb
      await proposeFromMatchedCandidate(tx, context(), {
        actorToken: hoshino.subjectToken,
        personToken: person.subjectToken,
        jobIds: [jobId],
        matchedJobId: jobId,
        decidedBy: hoshino.id,
      });
    };
    // The positive half of the same pin: a concrete database handle is
    // accepted with no directive, so an over-narrowed type fails typecheck.
    const accepted = async (db: TestDatabase, person: Person, jobId: string) => {
      await proposeJobs(db, context(), {
        actorToken: hoshino.subjectToken,
        personToken: person.subjectToken,
        jobIds: [jobId],
      });
    };
    expect(refused).toBeTypeOf("function");
    expect(accepted).toBeTypeOf("function");
  });
});

describe("the surface names", () => {
  it("re-exports the schema mapping as the single source of surface names", () => {
    expect(MATCHED_CANDIDATES_SURFACES).toBe(SCHEMA_MATCHED_CANDIDATES_SURFACES);
  });
});
