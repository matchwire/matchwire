import { JOB_POSTING_VERSION, type JobPosting } from "@matchwire/schema";
import { asc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createJobPosting,
  publishJobPosting,
  saveJobPosting,
  unpublishJobPosting,
} from "./job-posting";
import { transitionRequisition } from "./pipeline";
import { jobs, jobSkillTerms, organizations } from "./schema";
import {
  lookupJobSkillTermDisplays,
  recountJobSkillTerms,
  rebuildJobSkillTerms,
  searchJobSkillTerms,
} from "./term-aggregates";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";
import { withTransaction } from "./transaction";

/** Fully-specified posting — every statutory publish item met (the job-posting suite's fixture). */
const publishable = (overrides: Partial<JobPosting> = {}): JobPosting => ({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Founding Engineer",
  description: "Help build the AI-native talent marketplace.",
  hiringOrganization: { name: "matchwire" },
  jobLocation: "JP-13",
  baseSalary: { currency: "JPY", min: 8_000_000, max: 14_000_000, unit: "YEAR" },
  laborConditions: {
    placeOfWork: "Head office, 1-1-1 Marunouchi, Chiyoda, Tokyo",
    placeOfWorkChangeScope: "Company-designated offices",
    workScopeChange: "Duties assigned by the company",
    contractPeriod: { type: "indefinite" },
    probation: { exists: true, detail: "Three months with unchanged terms" },
    workingHours: { start: "09:00", end: "18:00", breakMinutes: 60, overtime: true },
    socialInsurance: ["health_insurance", "employees_pension"],
    smokingPolicy: { measures: "no_smoking_indoors" },
  },
  ...overrides,
});

const staff = { side: "staff", personId: null } as const;

let t: TestDb;
let organizationId: string;

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization A" }).returning(),
  ).id;
});

const context = () => ({ organizationId });

async function published(posting: Partial<JobPosting>): Promise<string> {
  const { jobId } = await createJobPosting(t.db, context(), { posting: publishable(posting) });
  await publishJobPosting(t.db, context(), staff, { jobId, expectedVersion: 1 });
  return jobId;
}

async function unpublish(jobId: string, expectedVersion = 1): Promise<void> {
  await unpublishJobPosting(t.db, context(), staff, { jobId, expectedVersion });
}

/** The whole table, `normalized` ascending — the assertion shape of every case. */
async function rows(): Promise<Array<{ normalized: string; display: string; jobCount: number }>> {
  return await t.db
    .select({
      normalized: jobSkillTerms.normalized,
      display: jobSkillTerms.display,
      jobCount: jobSkillTerms.jobCount,
    })
    .from(jobSkillTerms)
    .orderBy(asc(jobSkillTerms.normalized));
}

describe("recountJobSkillTerms through the publish / unpublish / save chokes", () => {
  it("AC1: publishing stands the posting's `skills` and `skillRequirements[].name`, folded; a draft stands nothing", async () => {
    const { jobId } = await createJobPosting(t.db, context(), {
      posting: publishable({
        skills: ["Go", "ＧＯ"],
        skillRequirements: [
          { name: "Kubernetes", necessity: "required" },
          { name: "Python", necessity: "preferred" },
        ],
      }),
    });
    expect(await rows()).toEqual([]);

    await publishJobPosting(t.db, context(), staff, { jobId, expectedVersion: 1 });
    expect(await rows()).toEqual([
      { normalized: "go", display: "Go", jobCount: 1 },
      { normalized: "kubernetes", display: "Kubernetes", jobCount: 1 },
      { normalized: "python", display: "Python", jobCount: 1 },
    ]);
  });

  it("AC2: unpublishing drops the words only that posting listed; shared words survive with the lower count", async () => {
    await published({ skills: ["Go"] });
    const rustJob = await published({ skills: ["Go", "Rust"] });
    expect(await rows()).toEqual([
      { normalized: "go", display: "Go", jobCount: 2 },
      { normalized: "rust", display: "Rust", jobCount: 1 },
    ]);

    await unpublish(rustJob);
    expect(await rows()).toEqual([{ normalized: "go", display: "Go", jobCount: 1 }]);
  });

  it("AC3: a save while published swaps the words; a draft's save moves nothing", async () => {
    const jobId = await published({ skills: ["Go"] });
    await saveJobPosting(t.db, context(), staff, {
      jobId,
      posting: publishable({ skills: ["Rust"] }),
      expectedVersion: 1,
    });
    expect(await rows()).toEqual([{ normalized: "rust", display: "Rust", jobCount: 1 }]);

    const { jobId: draftId } = await createJobPosting(t.db, context(), {
      posting: publishable({ skills: ["Go"] }),
    });
    await saveJobPosting(t.db, context(), staff, {
      jobId: draftId,
      posting: publishable({ skills: ["Terraform"] }),
      expectedVersion: 1,
    });
    expect(await rows()).toEqual([{ normalized: "rust", display: "Rust", jobCount: 1 }]);
  });

  it("`display` keeps the first observed spelling across later postings and recounts", async () => {
    const typeScriptJob = await published({ skills: ["TypeScript"] });
    await published({ skills: ["typescript"] });
    expect(await rows()).toEqual([
      { normalized: "typescript", display: "TypeScript", jobCount: 2 },
    ]);
    await unpublish(typeScriptJob);
    expect(await rows()).toEqual([
      { normalized: "typescript", display: "TypeScript", jobCount: 1 },
    ]);
  });

  it("AC7: two transactions unpublishing one word's only two postings, both recounting after both UPDATEs, leave no stale row (the vocabulary's lock)", async () => {
    for (let round = 0; round < 3; round += 1) {
      const a = await published({ skills: ["Go"] });
      const b = await published({ skills: ["Go"] });
      expect(await rows()).toEqual([{ normalized: "go", display: "Go", jobCount: 2 }]);

      // The interleaving the lock exists for: each transaction has taken its
      // posting off the market, neither has committed, and both recount now.
      // Without the lock each census still sees the OTHER posting published
      // (READ COMMITTED never shows uncommitted rows) and writes `go = 1`;
      // with it the second recount runs after the first commit and reads 0.
      const ready: Array<() => void> = [];
      const bothReady = Promise.all([
        new Promise<void>((resolve) => ready.push(resolve)),
        new Promise<void>((resolve) => ready.push(resolve)),
      ]);
      const unpublishThenRecount = (jobId: string) =>
        withTransaction(t.db, async (tx) => {
          await tx.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, jobId));
          ready.shift()?.();
          await bothReady;
          await recountJobSkillTerms(tx, ["Go"]);
        });
      await Promise.all([unpublishThenRecount(a), unpublishThenRecount(b)]);
      expect(await rows()).toEqual([]);
    }
  });

  it("a draft's save never recounts — a raw row the draft's word names keeps its raw count", async () => {
    // A row the chokes never wrote (a raw seed's leftover) stands in for
    // "nobody recounted": a recount would find zero published postings
    // listing Cobol and DELETE it.
    await t.db.execute(sql`
      INSERT INTO job_skill_terms (normalized, display, job_count)
      VALUES (mw_normalize_skill_term('Cobol'), 'Cobol', 7)
    `);
    const { jobId } = await createJobPosting(t.db, context(), {
      posting: publishable({ skills: ["Cobol"] }),
    });
    await saveJobPosting(t.db, context(), staff, {
      jobId,
      posting: publishable({ skills: ["Cobol", "Fortran"] }),
      expectedVersion: 1,
    });
    expect(await rows()).toEqual([{ normalized: "cobol", display: "Cobol", jobCount: 7 }]);
  });

  it("re-publishing an already-published posting is a no-op for the vocabulary — a raw count survives it", async () => {
    const jobId = await published({ skills: ["Go"] });
    await t.db.execute(sql`UPDATE job_skill_terms SET job_count = 7 WHERE normalized = 'go'`);
    const { publishedAt } = first(
      await t.db.select({ publishedAt: jobs.publishedAt }).from(jobs).where(eq(jobs.id, jobId)),
    );
    const again = await publishJobPosting(t.db, context(), staff, { jobId, expectedVersion: 1 });
    expect(again.publishedAt).toEqual(publishedAt);
    expect(await rows()).toEqual([{ normalized: "go", display: "Go", jobCount: 7 }]);
  });

  it("AC9: the row carries NO person identifier — privacy by structure, not policy", async () => {
    const result = await t.db.execute(sql`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'job_skill_terms'
      ORDER BY column_name
    `);
    const names = (result.rows as Array<{ column_name: string }>).map((row) => row.column_name);
    expect(names).toEqual(["display", "job_count", "normalized"]);
  });
});

describe("one lock and two statements whatever the posting lists", () => {
  it("AC1/AC2: a 3000-word posting's recount takes ONE advisory lock and makes TWO round trips", async () => {
    const skills = Array.from(
      { length: 3000 },
      (_, index) => `Skill${String(index).padStart(4, "0")}`,
    );
    const { jobId } = await createJobPosting(t.db, context(), {
      posting: publishable({ skills }),
    });
    const calls: string[] = [];
    let advisoryLockCount = -1;
    await withTransaction(t.db, async (tx) => {
      await tx.update(jobs).set({ publishedAt: sql`now()` }).where(eq(jobs.id, jobId));
      // Every query entrance counts — `execute` and the builders alike — so a
      // per-term loop hidden behind `.insert()` / `.delete()` would still show.
      const counting = new Proxy(tx, {
        get(target, property, receiver) {
          const value = Reflect.get(target, property, receiver);
          if (typeof value !== "function") return value;
          if (
            typeof property === "string" &&
            ["execute", "select", "insert", "update", "delete"].includes(property)
          ) {
            return (...args: unknown[]) => {
              calls.push(property);
              return Reflect.apply(value, target, args);
            };
          }
          return value.bind(target);
        },
      });
      await recountJobSkillTerms(counting, skills);
      const locks = await tx.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM pg_locks
        WHERE locktype = 'advisory' AND pid = pg_backend_pid()
      `);
      advisoryLockCount = locks.rows[0]?.n ?? -1;
    });
    expect(advisoryLockCount).toBe(1);
    expect(calls).toEqual(["execute", "execute"]);
    expect((await rows()).length).toBe(3000);
  }, 60_000);

  it("AC13: a rebuild racing the last posting's unpublish waits for the recount's commit and never writes the word back", async () => {
    const jobId = await published({ skills: ["Go"] });
    expect(await rows()).toEqual([{ normalized: "go", display: "Go", jobCount: 1 }]);

    // B takes the posting off the market and recounts (the row is deleted,
    // uncommitted, and B holds the vocabulary's lock), then parks until the
    // rebuild is OBSERVED blocked; no timed wait anywhere.
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let recounted: () => void = () => {};
    const recountDone = new Promise<void>((resolve) => {
      recounted = resolve;
    });
    const unpublishing = withTransaction(t.db, async (tx) => {
      await tx.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, jobId));
      await recountJobSkillTerms(tx, ["Go"]);
      recounted();
      await released;
    });
    await recountDone;

    const rebuilding = rebuildJobSkillTerms(t.db);
    // Under the lock the rebuild blocks on the advisory lock; without it, its
    // upsert blocks on B's row lock — both read as `Lock` here, so the same
    // observation drives both the pinned and the mutant run.
    for (let attempt = 0; ; attempt += 1) {
      const waiting = await t.db.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
      `);
      if ((waiting.rows[0]?.n ?? 0) >= 1) break;
      if (attempt > 5000) throw new Error("the rebuild never blocked on a lock");
    }
    release();
    await unpublishing;
    // With the lock the walk runs on a snapshot AFTER B's commit: no
    // published posting lists Go, so nothing is written back.
    expect(await rebuilding).toEqual({ terms: 0 });
    expect(await rows()).toEqual([]);
  });
});

describe("rebuildJobSkillTerms (the full walk, the migration backfill's twin)", () => {
  it("the rebuild keeps the stored `display` even when a later spelling is listed by more postings", async () => {
    await published({ skills: ["TypeScript"] });
    await published({ skills: ["typescript"] });
    await published({ skills: ["typescript"] });
    const before = [{ normalized: "typescript", display: "TypeScript", jobCount: 3 }];
    expect(await rows()).toEqual(before);
    // mode() over the listed spellings would say `typescript`; the upsert's
    // SET carries `job_count` only, so the first observed spelling stays.
    expect(await rebuildJobSkillTerms(t.db)).toEqual({ terms: 1 });
    expect(await rows()).toEqual(before);
  });

  it("AC8: after the chokes' sequence the rebuild is a no-op — idempotent, display kept, vanished words pruned", async () => {
    const a = await published({
      skills: ["Go"],
      skillRequirements: [{ name: "Kubernetes", necessity: "required" }],
    });
    const b = await published({ skills: ["go", "Rust"] });
    await unpublish(b);
    await saveJobPosting(t.db, context(), staff, {
      jobId: a,
      posting: publishable({ skills: ["Go", "Python"] }),
      expectedVersion: 1,
    });
    const before = await rows();
    expect(before).toEqual([
      { normalized: "go", display: "Go", jobCount: 1 },
      { normalized: "python", display: "Python", jobCount: 1 },
    ]);

    // A stale row the chokes never see (a raw seed's leftover) is pruned.
    await t.db.execute(sql`
      INSERT INTO job_skill_terms (normalized, display, job_count)
      VALUES (mw_normalize_skill_term('Cobol'), 'Cobol', 7)
    `);
    const rebuilt = await rebuildJobSkillTerms(t.db);
    expect(rebuilt).toEqual({ terms: 2 });
    expect(await rows()).toEqual(before);
  });

  it("AC8: raw published rows + rebuild equals the same postings published through the choke", async () => {
    const posting = publishable({
      skills: ["Go", "ＧＯ"],
      skillRequirements: [
        { name: "Kubernetes", necessity: "required" },
        { name: "Python", necessity: "preferred" },
      ],
    });
    await published(posting);
    const draftRows = await createJobPosting(t.db, context(), {
      posting: publishable({ skills: ["Rust"] }),
    });
    expect(draftRows.version).toBe(1);
    const viaChoke = await rows();

    await truncateAll(t.db);
    organizationId = first(
      await t.db.insert(organizations).values({ name: "organization B" }).returning(),
    ).id;
    // Raw rows: one published (the walk's population), one draft (outside it).
    await t.db.insert(jobs).values([
      { organizationId, title: posting.title, posting, publishedAt: new Date() },
      {
        organizationId,
        title: "Draft",
        posting: publishable({ skills: ["Rust"] }),
        publishedAt: null,
      },
    ]);
    expect(await rows()).toEqual([]);
    expect(await rebuildJobSkillTerms(t.db)).toEqual({ terms: 3 });
    expect(await rows()).toEqual(viaChoke);
  });
});

describe("searchJobSkillTerms (the typeahead read)", () => {
  it("returns spellings only, prefix hits first, then by job count, no threshold", async () => {
    await published({ skills: ["Go", "Golang"] });
    await published({ skills: ["Go", "Django"] });
    const hits = await searchJobSkillTerms(t.db, { query: "go" });
    expect(hits).toEqual([{ display: "Go" }, { display: "Golang" }]);
    for (const hit of hits) expect(Object.keys(hit)).toEqual(["display"]);
    expect(await searchJobSkillTerms(t.db, { query: "go", limit: 1 })).toEqual([{ display: "Go" }]);
    expect(await searchJobSkillTerms(t.db, { query: "  " })).toEqual([]);
  });

  it("prefix hits before word-start hits, and the most-listed spelling first among the prefix hits", async () => {
    // Listing order deliberately disagrees with spelling order (Golang > Go
    // by count, Go < Golang by `normalized`), and the word-start hit
    // (`Cloud Go` → `cloudgo`, no `go%` prefix) is the most listed of all.
    await published({ skills: ["Golang"] });
    await published({ skills: ["Golang"] });
    await published({ skills: ["Go"] });
    expect(await searchJobSkillTerms(t.db, { query: "go" })).toEqual([
      { display: "Golang" },
      { display: "Go" },
    ]);
    for (let index = 0; index < 3; index += 1) await published({ skills: ["Cloud Go"] });
    expect(await searchJobSkillTerms(t.db, { query: "go" })).toEqual([
      { display: "Golang" },
      { display: "Go" },
      { display: "Cloud Go" },
    ]);
  });

  it("a `job_count = 0` row is offered by neither read", async () => {
    await published({ skills: ["Go"] });
    await t.db.execute(sql`
      INSERT INTO job_skill_terms (normalized, display, job_count) VALUES ('golang', 'Golang', 0)
    `);
    expect(await searchJobSkillTerms(t.db, { query: "go" })).toEqual([{ display: "Go" }]);
    expect(await lookupJobSkillTermDisplays(t.db, ["go", "golang"])).toEqual(
      new Map([["go", "Go"]]),
    );
  });

  it("a word listed only by drafts, or only by candidate profiles, is not offered", async () => {
    await createJobPosting(t.db, context(), { posting: publishable({ skills: ["Terraform"] }) });
    await t.db.execute(sql`
      INSERT INTO skill_terms (normalized, display, person_count)
      VALUES (mw_normalize_skill_term('Terraform'), 'Terraform', 3)
    `);
    expect(await searchJobSkillTerms(t.db, { query: "terra" })).toEqual([]);
  });

  it("non-ASCII queries match as a flat substring", async () => {
    await published({ skills: ["機械学習"] });
    expect(await searchJobSkillTerms(t.db, { query: "学習" })).toEqual([{ display: "機械学習" }]);
  });
});

describe("lookupJobSkillTermDisplays (the exact read — the interpretation seam's vocabulary choke)", () => {
  it("AC8: exact keys answer the vocabulary's spelling; a prefix is not a match", async () => {
    await published({ skills: ["Go", "Google Cloud"] });
    expect(await lookupJobSkillTermDisplays(t.db, ["go"])).toEqual(new Map([["go", "Go"]]));
    // "google" is a prefix of "googlecloud" and a superstring of "go" — neither is exact.
    expect(await lookupJobSkillTermDisplays(t.db, ["google"])).toEqual(new Map());
    expect(await lookupJobSkillTermDisplays(t.db, ["go", "googlecloud", "rust"])).toEqual(
      new Map([
        ["go", "Go"],
        ["googlecloud", "Google Cloud"],
      ]),
    );
  });

  it("AC8: the fold's twin — a hiragana key meets the katakana row the posting listed (case, width and kana folded in SQL)", async () => {
    await published({ skills: ["パイソン", "TypeScript"] });
    expect(await lookupJobSkillTermDisplays(t.db, ["ぱいそん", "typescript"])).toEqual(
      new Map([
        ["ぱいそん", "パイソン"],
        ["typescript", "TypeScript"],
      ]),
    );
  });

  it("AC8: no threshold — one posting's word already answers; a word only drafts list does not", async () => {
    await published({ skills: ["Rust"] });
    await createJobPosting(t.db, context(), { posting: publishable({ skills: ["Terraform"] }) });
    expect(await lookupJobSkillTermDisplays(t.db, ["rust", "terraform"])).toEqual(
      new Map([["rust", "Rust"]]),
    );
  });
});

describe("a job that stops recruiting (both reads)", () => {
  it.each(["on_hold", "filled", "closed"] as const)(
    "%s: its words leave both reads without taking a place under the limit, a shared word stays, and a reopening brings them back",
    async (stopped) => {
      const stoppedJob = await published({ skills: ["Go", "Goland", "Golang"] });
      await published({ skills: ["Go", "Google Cloud", "Gopher"] });
      // A draft recruits nobody, so it must not keep the stopped job's word.
      await createJobPosting(t.db, context(), { posting: publishable({ skills: ["Goland"] }) });
      const offered = async () => ({
        suggested: (await searchJobSkillTerms(t.db, { query: "go", limit: 3 })).map(
          (hit) => hit.display,
        ),
        read: [
          ...(await lookupJobSkillTermDisplays(t.db, ["go", "goland", "gopher"])).values(),
        ].sort(),
      });
      // The job's own words rank ahead of the other job's, so a word left out
      // only after the limit would leave the list short.
      const recruiting = {
        suggested: ["Go", "Goland", "Golang"],
        read: ["Go", "Goland", "Gopher"],
      };
      expect(await offered()).toEqual(recruiting);

      await transitionRequisition(t.db, context(), staff, { jobId: stoppedJob, to: stopped });
      expect(await offered()).toEqual({
        suggested: ["Go", "Google Cloud", "Gopher"],
        read: ["Go", "Gopher"],
      });

      await transitionRequisition(t.db, context(), staff, { jobId: stoppedJob, to: "open" });
      expect(await offered()).toEqual(recruiting);
    },
  );
});
