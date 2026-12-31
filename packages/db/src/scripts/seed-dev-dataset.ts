import { parseArgs } from "node:util";
import { readFile } from "node:fs/promises";
import { hashPassword } from "better-auth/crypto";
import { runMigrations } from "graphile-worker";
import { Pool } from "pg";
import {
  apiScopeBundleSlot,
  getExtensionBundle,
  loadEdition,
  notificationKindBundleSlot,
} from "@matchwire/edition";
import {
  CANDIDATE_PROFILE_VERSION,
  COMPANY_PROFILE_VERSION,
  type CandidateProfile,
  type CompanyProfile,
  installApiScopes,
  installNotificationKinds,
  JOB_POSTING_VERSION,
  type JobPosting,
} from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import {
  addOrgMember,
  AlreadyOrgMemberError,
  candidateAuthAccounts,
  candidateAuthUsers,
  closeDb,
  createCandidateProfile,
  createJobPosting,
  getDb,
  jobs,
  markPersonOnboarded,
  markStaffOnboarded,
  mintStaffCredentialAccount,
  persons,
  publishJobPosting,
  recordEmailSuppression,
  saveCandidateProfile,
  saveCompanyProfile,
  saveIntent,
  saveJobPeople,
  setPersonTimeZone,
} from "../index";
import { CANDIDATE_OR_ENGINE_VIEWER } from "../job-visibility";
import {
  getOrCreateOccupationByName,
  resolveOccupationsByLabel,
  type SeedOccupationRef,
} from "./occupation-resolution";
import { getOrCreateOrganizationByName } from "./org-resolution";

/**
 * Bulk development dataset: many employer accounts (one recruiting account per
 * company, several postings each) and many candidate accounts, all sign-in
 * capable, for manual verification of the product surfaces.
 *
 *   DATABASE_URL=… pnpm --filter @matchwire/db seed-dev-dataset -- \
 *     --dataset /path/outside/the/repo/dev-dataset.json [--reset]
 *
 * The dataset file carries the CONTENT and lives OUTSIDE this repository: it
 * holds market facts crawled from third-party listings, which the published
 * source tree must never carry. This script carries the WRITES. Most of them go
 * through the same choke points the product uses, so those rows obey the
 * invariants a real session's writes would. Some are direct, such as the publish
 * time of a job and the login of a candidate. Re-running is idempotent per
 * account: an existing candidate e-mail or an existing (organization, staff
 * e-mail) pair is skipped.
 *
 * `--reset` empties the app tables first (the occupation vocabulary, PostGIS's
 * SRID catalogue and the migration journal survive: they are reference data,
 * not app state). Dev data is disposable by decision — `docs/decisions/0088`.
 */

const log = (line: string) => console.log(`[seed-dev-dataset] ${line}`);

/**
 * Reference tables a reset must not empty — they come from migrations,
 * importers or an extension, not from users. `spatial_ref_sys` is PostGIS's
 * SRID catalogue: a plain table in `public` that the extension owns and our
 * role owns too, so without a seat here the TRUNCATE below reaches it,
 * succeeds, and leaves its 8500 rows gone. The migration journal holds its
 * seat as insurance only — drizzle keeps it in the `drizzle` schema, which
 * the `public` filter never reaches.
 */
const KEEP_TABLES = ["occupations", "spatial_ref_sys", "__drizzle_migrations"];

interface DatasetStaff {
  name: string;
  email: string;
  role: "admin" | "member" | "evaluator";
}
interface DatasetJob {
  posting: Record<string, unknown> & { title: string; description: string };
  publishedDaysAgo: number | null;
}
interface DatasetCompany {
  slug: string;
  name: string;
  staff: DatasetStaff;
  profile: { intro?: string; facts?: unknown[]; links?: unknown[] };
  jobs: DatasetJob[];
}
interface DatasetOccupation {
  kind: "esco" | "verbatim";
  /** The dataset spells "absent" as both a missing key and `null`. */
  label?: string | null;
  text?: string | null;
}
interface DatasetCandidate {
  name: string;
  email: string;
  resume: Record<string, unknown>;
  desiredOccupations: DatasetOccupation[];
  intent?: {
    mobility?: string;
    sideJobDesire?: string;
    availability?: { earliestStartDate?: string };
  };
  timeZone: string;
  onboarded: boolean;
}
interface Dataset {
  passwords: { candidate: string; staff: string };
  companies: DatasetCompany[];
  candidates: DatasetCandidate[];
}

const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY);

/**
 * Empty every app table in one statement so foreign keys never order the
 * work. Partitions are skipped: truncating the parent takes them with it.
 */
async function resetAppTables(db: ReturnType<typeof getDb>): Promise<void> {
  const keep = KEEP_TABLES.map((name) => `'${name}'`).join(", ");
  const rows = await db.execute<{ table_name: string }>(
    sql.raw(`
      SELECT c.relname AS table_name
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relkind IN ('r', 'p')
        AND c.relispartition = false
        AND c.relname NOT IN (${keep})
      ORDER BY c.relname
    `),
  );
  const tables = rows.rows.map((row) => `"public"."${row.table_name}"`);
  if (tables.length > 0) {
    await db.execute(sql.raw(`TRUNCATE TABLE ${tables.join(", ")} RESTART IDENTITY CASCADE`));
  }
  // The queue's own tables are private to graphile-worker and change shape
  // between its versions; drop the schema and let `runMigrations` rebuild it.
  await db.execute(sql.raw("DROP SCHEMA IF EXISTS graphile_worker CASCADE"));
  log(`reset: ${tables.length} app tables emptied, queue schema dropped (reference tables kept)`);
}

/**
 * The dataset's occupation words, resolved once to `occupations` rows (ADR-0237: a stored reference is
 * the row's number, and a word that is not yet a row cannot be stored). `labels` are the ESCO-labelled words
 * (the committed ja vocabulary's preferred and synonym spellings → the ESCO row); every other word — a dataset
 * `verbatim` entry, a job's `occupationVerbatim`, or an `esco` label with no such row — goes through
 * {@link getOrCreateOccupationByName}, which finds a row by its name or creates one (`esco_uri NULL`).
 */
interface SeedOccupations {
  /** ESCO-resolved, keyed by the ja label. */
  labels: Map<string, SeedOccupationRef>;
  /** Every other word, keyed by the raw word — a row found by its normalized name, or created. */
  words: Map<string, SeedOccupationRef>;
  created: number;
}

async function resolveSeedOccupations(
  db: ReturnType<typeof getDb>,
  dataset: Dataset,
): Promise<SeedOccupations> {
  const labels = new Set<string>();
  const words = new Set<string>();
  for (const company of dataset.companies) {
    for (const job of company.jobs) {
      // The dataset spells "absent" as both a missing key and `null`.
      const posting = job.posting as { occupationLabel?: unknown; occupationVerbatim?: unknown };
      if (typeof posting.occupationLabel === "string") labels.add(posting.occupationLabel);
      if (typeof posting.occupationVerbatim === "string") words.add(posting.occupationVerbatim);
    }
  }
  for (const candidate of dataset.candidates) {
    for (const entry of candidate.desiredOccupations) {
      if (entry.kind === "esco" && typeof entry.label === "string") labels.add(entry.label);
      if (entry.kind !== "esco" && typeof entry.text === "string") words.add(entry.text);
    }
  }
  const resolved = await resolveOccupationsByLabel(db, [...labels]);
  log(`occupation vocabulary: ${resolved.size}/${labels.size} labels resolved`);
  for (const label of labels) if (!resolved.has(label)) words.add(label);
  const rows = new Map<string, SeedOccupationRef>();
  let created = 0;
  for (const word of words) {
    const { created: isNew, ...ref } = await getOrCreateOccupationByName(db, word);
    rows.set(word, ref);
    if (isNew) created += 1;
  }
  log(
    `occupation words outside the vocabulary: ${rows.size} rows (${created} created, esco_uri NULL)`,
  );
  return { labels: resolved, words: rows, created };
}

/** Appends a reference unless its number is already in the list (the contract's uniqueness is by number). */
function pushUnique(out: SeedOccupationRef[], ref: SeedOccupationRef | undefined): void {
  if (ref === undefined) return;
  if (out.some((entry) => entry.id === ref.id)) return;
  out.push({ id: ref.id, name: ref.name });
}

function candidateOccupations(
  entries: readonly DatasetOccupation[],
  vocabulary: SeedOccupations,
): CandidateProfile["desiredOccupations"] {
  const out: SeedOccupationRef[] = [];
  for (const entry of entries) {
    if (entry.kind === "esco" && typeof entry.label === "string") {
      pushUnique(out, vocabulary.labels.get(entry.label) ?? vocabulary.words.get(entry.label));
      continue;
    }
    if (typeof entry.text === "string") pushUnique(out, vocabulary.words.get(entry.text));
  }
  return out.length > 0 ? out : undefined;
}

function jobOccupations(
  label: string | undefined,
  verbatim: string | undefined,
  vocabulary: SeedOccupations,
): JobPosting["occupations"] {
  const hit = typeof label === "string" ? vocabulary.labels.get(label) : undefined;
  if (hit !== undefined) return [{ id: hit.id, name: hit.name }];
  const word = typeof verbatim === "string" ? vocabulary.words.get(verbatim) : undefined;
  if (word !== undefined) return [{ id: word.id, name: word.name }];
  return undefined;
}

async function seedCompanies(
  db: ReturnType<typeof getDb>,
  dataset: Dataset,
  vocabulary: SeedOccupations,
  staffPasswordHash: string,
): Promise<{ organizations: number; staff: number; published: number; drafts: number }> {
  let orgCount = 0;
  let staffCount = 0;
  let published = 0;
  let drafts = 0;

  for (const company of dataset.companies) {
    // Dev/preview posture (the seed-org precedent): staff sign in with a
    // password and no TOTP, so a verification walk starts at the product
    // surfaces instead of the registration gate. Never a production path.
    const org = await getOrCreateOrganizationByName(db, company.name, {
      requireStaffTwoFactor: false,
    });
    const context = { organizationId: org.id };
    if (org.created) orgCount += 1;

    // Always through `addOrgMember`: it finds or creates the person and
    // answers "already a member" itself. A person standing under this email
    // without a membership (a candidate sign-up) must still get the row — the
    // login below is refused for a non-member.
    let personId: string;
    try {
      const added = await addOrgMember(db, context, {
        email: company.staff.email,
        name: company.staff.name,
        role: company.staff.role,
      });
      personId = added.personId;
      staffCount += 1;
    } catch (error) {
      if (!(error instanceof AlreadyOrgMemberError)) throw error;
      personId = error.personId;
    }
    await markStaffOnboarded(db, context, { personId });
    await mintStaffCredentialAccount(db, {
      organizationId: org.id,
      personId,
      name: company.staff.name,
      email: company.staff.email,
      passwordHash: staffPasswordHash,
    });

    // The profile is written once, on the organization's first appearance:
    // rewriting it every run would bump its version for no change.
    if (org.created) {
      const profile: CompanyProfile = {
        schemaVersion: COMPANY_PROFILE_VERSION,
        ...(company.profile as Omit<CompanyProfile, "schemaVersion">),
      };
      await saveCompanyProfile(db, context, { profile });
    }

    // Postings are keyed by title within the organization — the dataset keeps
    // titles unique per company — so a re-run adds only what is missing.
    const existingTitles = new Set(
      (
        await db.select({ title: jobs.title }).from(jobs).where(eq(jobs.organizationId, org.id))
      ).map((row) => row.title),
    );

    for (const job of company.jobs) {
      if (existingTitles.has(job.posting.title)) continue;
      const { occupationLabel, occupationVerbatim, ...rest } = job.posting as Record<
        string,
        unknown
      > & { occupationLabel?: string; occupationVerbatim?: string };
      const occupations = jobOccupations(occupationLabel, occupationVerbatim, vocabulary);
      const posting = {
        schemaVersion: JOB_POSTING_VERSION,
        ...rest,
        ...(occupations === undefined ? {} : { occupations }),
      } as JobPosting;
      const { jobId, version } = await createJobPosting(db, context, { posting });
      await saveJobPeople(db, context, {
        jobId,
        actorPersonId: null,
        people: { owners: [personId], interviewers: [] },
      });
      if (job.publishedDaysAgo === null) {
        drafts += 1;
        continue;
      }
      await publishJobPosting(db, context, CANDIDATE_OR_ENGINE_VIEWER, {
        jobId,
        expectedVersion: version,
      });
      // Backdate through the row itself: the only clock every reader agrees on.
      await db
        .update(jobs)
        .set({ publishedAt: daysAgo(job.publishedDaysAgo) })
        .where(eq(jobs.id, jobId));
      published += 1;
    }
    log(`company ${company.name}: ${company.jobs.length} postings`);
  }
  return { organizations: orgCount, staff: staffCount, published, drafts };
}

async function seedCandidates(
  db: ReturnType<typeof getDb>,
  dataset: Dataset,
  vocabulary: SeedOccupations,
  candidatePasswordHash: string,
): Promise<number> {
  let created = 0;
  for (const candidate of dataset.candidates) {
    // Idempotence keys off `persons.email` (the real uniqueness constraint),
    // not the auth row: an interrupted run can leave a person without one,
    // and the account still has to end up able to sign in.
    const existingPerson = await db
      .select({ id: persons.id })
      .from(persons)
      .where(eq(persons.email, candidate.email))
      .limit(1);

    let personId: string;
    let version = 1;
    let fresh = false;
    if (existingPerson[0] !== undefined) {
      personId = existingPerson[0].id;
    } else {
      // Sign-up shape first (name only), then the full document through the
      // save choke — the same two steps a real registration walks.
      const created0 = await createCandidateProfile(db, {
        identityEmail: candidate.email,
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: candidate.name } },
      });
      personId = created0.personId;
      version = created0.version;
      fresh = true;
    }

    let latest: number = version;
    if (fresh && candidate.onboarded) {
      const desiredOccupations = candidateOccupations(candidate.desiredOccupations, vocabulary);
      const resume = {
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        ...candidate.resume,
        ...(desiredOccupations === undefined ? {} : { desiredOccupations }),
      } as CandidateProfile;
      const saved = await saveCandidateProfile(db, {
        personId,
        resume,
        expectedVersion: latest,
      });
      latest = saved.version;
      if (candidate.intent !== undefined) {
        const intent = await saveIntent(db, {
          personId,
          intent: candidate.intent as Parameters<typeof saveIntent>[1]["intent"],
          expectedVersion: latest,
        });
        latest = intent.version;
      }
      await setPersonTimeZone(db, { personId, timeZone: candidate.timeZone });
      await markPersonOnboarded(db, { personId });
    }

    // Candidate realm auth (the seed-acceptance precedent: better-auth owns
    // these two tables, and there is no server-side sign-up choke to call).
    const existingUser = await db
      .select({ id: candidateAuthUsers.id })
      .from(candidateAuthUsers)
      .where(eq(candidateAuthUsers.email, candidate.email))
      .limit(1);
    if (existingUser[0] === undefined) {
      const [user] = await db
        .insert(candidateAuthUsers)
        .values({
          personId,
          name: candidate.name,
          email: candidate.email,
          emailVerified: true,
        })
        .returning({ id: candidateAuthUsers.id });
      if (user === undefined) throw new Error("candidate auth insert returned no row");
      await db.insert(candidateAuthAccounts).values({
        userId: user.id,
        accountId: user.id,
        providerId: "credential",
        password: candidatePasswordHash,
      });
    }
    created += 1;
    if (created % 25 === 0) log(`candidates: ${created}/${dataset.candidates.length}`);
  }
  return created;
}

/**
 * Fixture addresses are never deliverable (`@example.com` / `@example.jp`),
 * and an environment wired to a real relay would turn every notification
 * into a hard bounce against the shared sending domain. `--suppress-mail`
 * puts every address the dataset creates on the suppression ledger — the
 * send paths' own pre-flight check — so the mail flows still run end to end
 * and stop exactly one step before the wire. Idempotent (upsert on the
 * ledger's anchor); leave it off where a catcher like Mailpit receives mail.
 */
async function suppressFixtureMail(
  db: ReturnType<typeof getDb>,
  dataset: Dataset,
): Promise<number> {
  const addresses = [
    ...dataset.candidates.map((candidate) => candidate.email),
    ...dataset.companies.map((company) => company.staff.email),
  ];
  const eventAt = new Date();
  for (const email of addresses) {
    await recordEmailSuppression(db, {
      email,
      reason: "hard_bounce",
      source: "seed-dev-dataset",
      eventAt,
    });
  }
  return addresses.length;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter((arg, index) => !(index === 0 && arg === "--"));
  const { values } = parseArgs({
    args,
    options: {
      dataset: { type: "string" },
      reset: { type: "boolean" },
      "suppress-mail": { type: "boolean" },
    },
  });
  // The dataset is never a repo file: it carries crawled market data that
  // must stay out of the published tree. The caller says where it lives.
  if (values.dataset === undefined || values.dataset === "") {
    throw new Error("--dataset <path> is required (private file, outside the repository)");
  }
  const dataset = JSON.parse(await readFile(values.dataset, "utf8")) as Dataset;

  const url = process.env.DATABASE_URL;
  if (url === undefined || url === "") throw new Error("DATABASE_URL is required");

  // The write chokes read the edition (a publish composes its notification
  // channels from it even when it notifies nobody), and there is no silent
  // community fallback (ADR-0037). Booted from the process env the way every
  // product process boots — the `seed-acceptance` precedent — and BEFORE the
  // first write, `--reset` included: an `MW_EE_MODULE` that cannot load must
  // not cost the database its rows.
  await loadEdition();
  installNotificationKinds(getExtensionBundle(notificationKindBundleSlot));
  installApiScopes(getExtensionBundle(apiScopeBundleSlot));

  const db = getDb();
  try {
    if (values.reset === true) await resetAppTables(db);

    // The write chokes enqueue through `graphile_worker.add_job`; on a freshly
    // reset database that schema does not exist until a worker boots. Installed
    // AFTER the reset, which drops the schema the queue lives in.
    const pool = new Pool({ connectionString: url });
    pool.on("error", (error) => console.error("queue-install pool error:", error));
    try {
      await runMigrations({ pgPool: pool });
    } finally {
      await pool.end();
    }

    const vocabulary = await resolveSeedOccupations(db, dataset);

    const staffPasswordHash = await hashPassword(dataset.passwords.staff);
    const candidatePasswordHash = await hashPassword(dataset.passwords.candidate);

    const companyStats = await seedCompanies(db, dataset, vocabulary, staffPasswordHash);
    log(
      `employers: ${companyStats.organizations} organizations, ${companyStats.staff} staff accounts, ` +
        `${companyStats.published} published postings, ${companyStats.drafts} drafts`,
    );
    const candidateCount = await seedCandidates(db, dataset, vocabulary, candidatePasswordHash);
    log(`candidates: ${candidateCount} accounts`);
    if (values["suppress-mail"] === true) {
      const suppressed = await suppressFixtureMail(db, dataset);
      log(`mail: ${suppressed} fixture addresses placed on the suppression ledger`);
    }
  } finally {
    await closeDb();
  }
}

await main();
