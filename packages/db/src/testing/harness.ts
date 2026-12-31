import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { eq, sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { runMigrations } from "graphile-worker";
import { Client, escapeIdentifier, Pool } from "pg";
import { ensureCandidacyCore, type EnsureCandidacyResult } from "../candidacies";
import { recordImpressions } from "../impressions";
import { CANDIDATE_OR_ENGINE_VIEWER } from "../job-visibility";
import { recordInterest } from "../interests";
import {
  type ProposeConversationInterviewSlotInput,
  type ProposeInterviewSlotInput,
  proposeConversationInterviewSlot,
  proposeInterviewSlot,
} from "../interview-slots";
import { lockInterestPair } from "../pair-lock";
import { guardPoolReentry, poolReentryGuardEnabled } from "../pool-reentry";
import * as schema from "../schema";
import { futureSlotStart } from "./dates";
import { withTransaction } from "../transaction";
import { JOB_POSTING_VERSION } from "@matchwire/schema";

/**
 * Real-database test harness (ADR-0056). Tests run against a real Postgres
 * (ParadeDB, ADR-0021) — never a mock. Test files are isolated by cloning a
 * migrated + extension-loaded template database, so each file gets a
 * physically separate database and never sees another file's rows.
 *
 * Every database name is additionally keyed per checkout and per run, because
 * every checkout on a machine shares one Postgres and one checkout can hold
 * several runs at once: a name that two runs share lets one run FORCE-DROP
 * the template and the databases of the other mid-run. No run waits for
 * another and no run reads another's databases. See {@link testDatabasePrefix}.
 */

export { recordSelectionCommits } from "./pair-milestones";

export type TestDatabase = NodePgDatabase<typeof schema>;

const here = dirname(fileURLToPath(import.meta.url));
const drizzleDir = join(here, "..", "..", "drizzle");
const bm25IndexSql = join(here, "..", "..", "paradedb", "0001_bm25_index.sql");

/**
 * Per-checkout key for every test-database name. `MW_TEST_DB_KEY`
 * (sanitized escape hatch) wins; otherwise the checkout's web port from
 * `scripts/dev-ports.mjs` — the same per-checkout vocabulary as the e2e
 * `mw_e2e_<port>` databases (ADR-0071). The script is spawned rather than
 * reimplemented so the two derivations cannot drift. Derivation failure
 * throws: silently falling back to an unkeyed
 * name would reintroduce the cross-checkout collision this key exists to
 * prevent. Exported for the DB-free unit tests.
 */
export function deriveTestDatabaseKey(
  envKey: string | undefined,
  spawnWebPort: () => string,
): string {
  if (envKey !== undefined && envKey !== "") {
    const sanitized = envKey.toLowerCase().replace(/[^a-z0-9]/g, "");
    // An explicitly set but unusable key fails loud — falling through to
    // dev-ports would silently ignore the operator's override.
    if (sanitized === "" || sanitized.length > 16) {
      throw new Error(
        `MW_TEST_DB_KEY ${JSON.stringify(envKey)} is invalid: 1-16 [a-z0-9] characters must ` +
          "remain after sanitization (names must stay inside Postgres's 63-char identifier limit)",
      );
    }
    return sanitized;
  }
  let output: string;
  try {
    output = spawnWebPort();
  } catch (error) {
    throw new Error(
      "could not derive the per-checkout test-database key — spawning " +
        "scripts/dev-ports.mjs failed and MW_TEST_DB_KEY is not set. Refusing to fall back " +
        "to an unkeyed name: that would reintroduce cross-checkout FORCE-DROP collisions.",
      { cause: error },
    );
  }
  const port = output.trim();
  if (!/^\d{1,5}$/.test(port)) {
    throw new Error(
      `scripts/dev-ports.mjs printed ${JSON.stringify(output)} instead of a port; ` +
        "cannot key the test-database names (set MW_TEST_DB_KEY to override)",
    );
  }
  return port;
}

/** Walk up from the harness module to the checkout root that owns dev-ports.mjs. */
function findCheckoutRoot(start: string): string {
  let dir = start;
  for (;;) {
    if (existsSync(join(dir, "scripts", "dev-ports.mjs"))) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error(`no scripts/dev-ports.mjs found above ${start}`);
    }
    dir = parent;
  }
}

function spawnDevPortsWeb(): string {
  const root = findCheckoutRoot(here);
  return execFileSync("node", [join(root, "scripts", "dev-ports.mjs"), "web"], {
    cwd: root,
    encoding: "utf8",
  });
}

let cachedKey: string | undefined;

/** Derive the key once per process; every database name in this run shares it. */
function testDatabaseKey(): string {
  cachedKey ??= deriveTestDatabaseKey(process.env.MW_TEST_DB_KEY, spawnDevPortsWeb);
  return cachedKey;
}

/** This checkout's part of every name: `mw_test_<key>_`. */
function checkoutDatabasePrefix(): string {
  return `mw_test_${testDatabaseKey()}_`;
}

/**
 * The variable that carries a run's token from its global setup to its
 * workers and to the processes they start. {@link buildTemplateDatabase}
 * writes it; nothing else does.
 */
const RUN_TOKEN_ENV = "MW_TEST_DB_RUN";

/** A run's token: `r` and six hexadecimal digits. */
const RUN_TOKEN = /^r[0-9a-f]{6}$/;

/**
 * This run's test-database namespace: `mw_test_<key>_<run>_`, the checkout's
 * key and then the token of the run. Every database the harness creates
 * lives under it, and `dropTestDatabases()` drops ONLY it, so two runs in one
 * checkout never touch each other's databases. A test that needs a database
 * of another shape takes it from {@link createScratchDb}, which names it
 * here; one created any other way must build its name on this prefix so that
 * what a crash leaves stays inside the sweep.
 *
 * A process that no global setup of this harness started has no token, and
 * its prefix is the checkout's.
 */
export function testDatabasePrefix(): string {
  const run = process.env[RUN_TOKEN_ENV];
  return run !== undefined && RUN_TOKEN.test(run)
    ? `${checkoutDatabasePrefix()}${run}_`
    : checkoutDatabasePrefix();
}

/**
 * The name of this run's template. A test that starts another process under a
 * namespace of its own hands it this name as `MW_TEST_DB_TEMPLATE`, so that
 * the process clones the template and replays no migration inside the test's
 * time limit (see {@link buildTemplateDatabase}).
 */
export function templateDatabaseName(): string {
  return `${testDatabasePrefix()}template`;
}

/**
 * LIKE pattern matching exactly the names under `prefix`: `_` is a
 * single-character wildcard in LIKE, so without escaping, `mw_test_5173_%`
 * would also match another namespace's `mw_test_5173x…`-shaped names —
 * escape every `_` (backslash is LIKE's default escape). Pure; exported for
 * the DB-free unit tests.
 */
export function testDatabaseLikePattern(prefix: string): string {
  return `${prefix.replaceAll("_", "\\_")}%`;
}
/**
 * The tables that the between-test reset names. Append-only capture tables
 * are among them: their `forbid_mutation` trigger blocks UPDATE/DELETE but
 * deliberately not TRUNCATE, exactly so tests can reset them. Exported so the
 * e2e suite's reset (`apps/web-e2e/helpers/prepare-db.ts`) truncates the same
 * list instead of a hand-kept copy that drifts; keys take the
 * `listSchemaTables()` form (ADR-0225).
 *
 * The reset stays a TRUNCATE: a DELETE leaves the previous test in the search
 * indexes' statistics and in the order a heap returns its rows (ADR-0056). It
 * reaches this list plus everything that references it through a foreign key;
 * `harness.integration.test.ts` is red when a table is in neither that set nor
 * its named exclusions.
 */
export const APP_TABLES = [
  "candidate_auth_verifications",
  "staff_auth_verifications",
  // NOT the realm's protected-resource rows (`*_auth_oauth_resources`):
  // `@better-auth/mcp` seeds the canonical MCP URL once per process at init
  // and never retries after a success, so a reset would leave every later
  // `resource` parameter `invalid_target` for the suite's cached instance —
  // the row is configuration, FK-chained to nothing, and stays. The
  // single-use client-assertion ids are FK-less too and reset here.
  "candidate_auth_oauth_client_assertions",
  "staff_auth_oauth_client_assertions",
  "organizations",
  "persons",
  "org_memberships",
  "jobs",
  "job_versions",
  "job_external_publications",
  "job_external_publication_changes",
  // No foreign key to the job, on purpose: the deletion tombstone survives it.
  "job_publication_outbox",
  // No foreign key to the job either: a tombstone's receipt outlives it.
  "job_publication_deliveries",
  "profile_versions",
  "chunks",
  "impressions",
  "interests",
  "availability_signals",
  "match_outcomes",
  "match_cards",
  "requisitions",
  "candidacies",
  "candidacy_transitions",
  "interview_slots",
  "availability_slots",
  "verification_annotations",
  "consent_records",
  "disclosure_policy_records",
  "contact_share_records",
  "legal_acceptances",
  "disclosure_events",
  "notification_deliveries",
  // The CASCADE from organizations/persons never reaches the tables here that
  // have no foreign key, so reset explicitly.
  "org_signup_requests",
  "phone_verification_requests",
  "notification_dedupe",
  "email_deliveries",
  "sms_deliveries",
  "sms_code_sends",
  "email_suppressions",
  "drafting_instructions",
  "threads",
  "thread_topics",
  "thread_participants",
  "messages",
  "thread_workstates",
  "conversation_reply_drafts",
  "interest_note_drafts",
  "conversation_asked_facts",
  "talent_pools",
  "talent_pool_members",
  "trusted_issuers",
  // The occupation vocabulary is FK-chained to nothing, so the
  // CASCADE never reaches it — reset explicitly (tests seed their own subset).
  "occupations",
  "occupation_merges",
  // The daily LLM budget ledger is service-global (ADR-0199): FK-chained to
  // nothing, reset explicitly.
  "llm_spend_ledger",
  "skill_terms",
  "company_terms",
  "cert_terms",
  "job_skill_terms",
  "restricted.protected_attributes",
] as const;

// Matches compose.yaml (`just up`, ADR-0055) and the e2e helper's default —
// so a bare `pnpm --filter <pkg> test:int` (e.g. an agent's non-interactive
// shell, where nothing exported DATABASE_URL) still reaches the local infra
// Postgres instead of failing before connecting.
const DEFAULT_DATABASE_URL = "postgresql://matchwire:matchwire@localhost:5432/matchwire";

const POSTGRES_DEFAULT_PORT = "5432";

/**
 * Read one key out of a `.env` file's text. Line-oriented, `export ` prefix and
 * surrounding quotes tolerated, `#` comment lines skipped — deliberately not a
 * dotenv dependency (the harness ships to every integration lane). Pure;
 * exported for the DB-free unit tests.
 */
export function readDotenvValue(text: string, key: string): string | undefined {
  for (const line of text.split(/\r?\n/)) {
    const match = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=\\s*(.*)$`).exec(line);
    if (!match) continue;
    const raw = (match[1] ?? "").trim();
    const quoted = /^(['"])([\s\S]*)\1$/.exec(raw);
    const value = quoted ? (quoted[2] ?? "") : (raw.split(" #")[0] ?? "").trim();
    if (value !== "") return value;
  }
  return undefined;
}

/** Where the connection URL came from — quoted back in every failure message. */
export type DatabaseUrlSource = "DATABASE_URL" | ".env" | "built-in default";

/**
 * Resolve the base connection URL: `DATABASE_URL` → the repo root `.env` →
 * the built-in default. Reading `.env` closes the asymmetry that made this
 * worth fixing: `just test-int` loaded `.env` (`set dotenv-load`)
 * while a bare `pnpm --filter <pkg> test:int` silently fell through to the
 * hard-coded default, so the two paths could talk to different clusters.
 * The default stays as the last resort — a non-interactive agent shell that
 * exported nothing must still reach local infra. Pure; exported for tests.
 */
export function resolveBaseDatabaseUrl(
  envUrl: string | undefined,
  readEnvFile: () => string | undefined,
): { url: string; source: DatabaseUrlSource } {
  if (envUrl !== undefined && envUrl !== "") {
    return { url: envUrl, source: "DATABASE_URL" };
  }
  const text = readEnvFile();
  const fromFile = text === undefined ? undefined : readDotenvValue(text, "DATABASE_URL");
  if (fromFile !== undefined) {
    return { url: fromFile, source: ".env" };
  }
  return { url: DEFAULT_DATABASE_URL, source: "built-in default" };
}

function readRepoDotenv(): string | undefined {
  try {
    return readFileSync(join(findCheckoutRoot(here), ".env"), "utf8");
  } catch {
    return undefined;
  }
}

let cachedBase: { url: string; source: DatabaseUrlSource } | undefined;

function resolvedBase(): { url: string; source: DatabaseUrlSource } {
  cachedBase ??= resolveBaseDatabaseUrl(process.env.DATABASE_URL, readRepoDotenv);
  return cachedBase;
}

/**
 * The base connection URL this process's harness resolved — the string its
 * template build, clones and teardown all derive from. A test that hands the
 * cluster to another process (a replay's own worker, a spawned script) passes
 * this, never its own `process.env.DATABASE_URL`: the variable is absent in a
 * shell that exported nothing, where the harness has already fallen through
 * to `.env` or the built-in default (ADR-0056).
 */
export function baseDatabaseUrl(): string {
  return resolvedBase().url;
}

/** The URL with its password replaced — failure messages are pasted into issues. */
export function redactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.password !== "") parsed.password = "***";
    return parsed.toString();
  } catch {
    return "<unparseable DATABASE_URL>";
  }
}

/**
 * Wrap a failed admin connection in something a human can act on: the URL it
 * actually dialed (password redacted), where that URL came from, and the
 * recovery path. `28P01` gets its own branch because the failure that cost a
 * day was an UNRELATED Postgres squatting on the port — the
 * credentials were fine, the server was the wrong one, and the raw
 * "password authentication failed" sends you hunting for a password.
 * Pure; exported for the DB-free unit tests.
 */
export function describeConnectionFailure(
  url: string,
  source: DatabaseUrlSource,
  error: unknown,
): string {
  const code = (error as { code?: unknown } | null)?.code;
  const port = (() => {
    try {
      return new URL(url).port || POSTGRES_DEFAULT_PORT;
    } catch {
      return POSTGRES_DEFAULT_PORT;
    }
  })();
  const head =
    `cannot reach the integration-test Postgres at ${redactUrl(url)} ` +
    `(from ${source})${typeof code === "string" ? ` — ${code}` : ""}`;
  const hints =
    code === "28P01"
      ? [
          `the credentials were rejected, which usually means ANOTHER Postgres is listening on port ${port}`,
          `identify it: docker ps --filter publish=${port} — or lsof -nP -iTCP:${port} -sTCP:LISTEN`,
          `if matchwire's ParadeDB is on a different port, set DATABASE_URL (and MW_DB_PORT for compose) to it`,
        ]
      : [
          "start local infra: just up (ADR-0055), then just migrate",
          "if the cluster listens on a non-default port, set DATABASE_URL / MW_DB_PORT",
        ];
  return [head, ...hints.map((hint) => `  - ${hint}`)].join("\n");
}

/**
 * Warning text for a cluster that has no `pg_search`. ParadeDB (ADR-0021) ships
 * it and matchwire's search tests need it, so its absence usually means the URL
 * points at some other project's Postgres. A warning, not a hard stop: a plain
 * Postgres + pgvector self-host is a supported way to run the non-search
 * lanes, and failing here would newly break it. Pure; exported for tests.
 */
export function clusterIdentityWarning(url: string): string {
  return (
    `warning: ${redactUrl(url)} has no pg_search available — this may not be matchwire's ` +
    "ParadeDB (ADR-0021/0056). Search/BM25 tests will fail; run `just up` and check " +
    "DATABASE_URL if you did not mean to target a plain Postgres."
  );
}

/** The base connection URL with the database name swapped (host, creds, params preserved). */
export function urlForDatabase(database: string): string {
  const url = new URL(resolvedBase().url);
  url.pathname = `/${database}`;
  return url.toString();
}

/**
 * Run against the maintenance `postgres` database (for CREATE/DROP DATABASE).
 * DDL cannot take identifiers as `$1` parameters, so every database name a
 * caller interpolates goes through `escapeIdentifier` — per-file names fold
 * in VITEST_POOL_ID, which no character-class guard constrains, and an
 * unusual pool id (e.g. hyphenated) would break unquoted DDL.
 */
export async function withAdmin<T>(fn: (pool: Pool) => Promise<T>, timeoutMs?: number): Promise<T> {
  const pool = new Pool({
    connectionString: urlForDatabase("postgres"),
    ...(timeoutMs === undefined
      ? {}
      : { connectionTimeoutMillis: timeoutMs, statement_timeout: timeoutMs }),
  });
  try {
    // Acquire once up front so a CONNECTION failure is reported as itself
    // (wrapped, actionable) rather than as whichever query happened to run
    // first. The client goes straight back to the pool, so `fn` reuses it.
    (await connectAdmin(pool)).release();
    return await fn(pool);
  } finally {
    await pool.end();
  }
}

/**
 * The admin-connection failure, described against the URL actually dialed (the
 * maintenance `postgres` database) rather than the base one.
 */
function adminConnectionError(error: unknown): Error {
  return new Error(
    describeConnectionFailure(urlForDatabase("postgres"), resolvedBase().source, error),
    { cause: error },
  );
}

/** `pool.connect()`, rethrowing connection failures as human-readable ones. */
async function connectAdmin(pool: Pool) {
  try {
    return await pool.connect();
  } catch (error) {
    throw adminConnectionError(error);
  }
}

/**
 * Advisory-lock key of the replays that run the role migrations. Migration
 * 0006 creates two cluster-wide roles and grants to them, and migration 0084
 * revokes the grants and drops the roles. Two such replays at once deadlock
 * on `pg_authid` (40P01), in parallel forks and in parallel checkouts alike,
 * so each one holds this lock. Arbitrary constant; the only requirement is
 * that every replayer uses the same one.
 */
const MIGRATION_REPLAY_LOCK_KEY = 0x6d770084; // "mw" + the role-teardown migration

/** The first and the last migration that name a cluster-wide role. */
const ROLE_MIGRATIONS_START = "0006_rls_dual_mode";
const ROLE_MIGRATIONS_END = "0084_drop_tenant_isolation";

interface JournalEntry {
  tag: string;
  when: number;
}

function readJournal(
  migrationsFolder: string,
): { entries: JournalEntry[] } & Record<string, unknown> {
  const journal = JSON.parse(readFileSync(join(migrationsFolder, "meta", "_journal.json"), "utf8"));
  if (!journal.entries.length) throw new Error("the migration journal is empty");
  return journal;
}

/** The `created_at` of the newest migration `db` records, or null for none. */
async function newestAppliedMigration<TSchema extends Record<string, unknown>>(
  db: NodePgDatabase<TSchema>,
): Promise<number | null> {
  const table = await db.execute<{ present: boolean }>(
    sql`SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS present`,
  );
  if (!first(table.rows).present) return null;
  const newest = await db.execute<{ newest: string | null }>(
    sql`SELECT max(created_at)::text AS newest FROM drizzle.__drizzle_migrations`,
  );
  const value = first(newest.rows).newest;
  return value === null ? null : Number(value);
}

/**
 * Only a known prefix of the shipped chain can take the fast path. Matching
 * names alone cannot establish what a fixture runs. With no known role
 * interval, serialize any pending SQL on the maintenance database.
 */
async function replayRunsRoleMigrations<TSchema extends Record<string, unknown>>(
  db: NodePgDatabase<TSchema>,
  migrationsFolder: string,
): Promise<boolean> {
  const { entries } = readJournal(migrationsFolder);
  const known = readJournal(drizzleDir).entries;
  const start = known.findIndex((entry) => entry.tag === ROLE_MIGRATIONS_START);
  const end = known.findIndex((entry) => entry.tag === ROLE_MIGRATIONS_END);
  const applied = await newestAppliedMigration(db);
  return entries.some(({ tag, when }, index) => {
    if (applied !== null && when <= applied) return false;
    if (start < 0 || end < start || (index >= start && index <= end)) return true;
    if (known[index]?.tag !== tag || known[index]?.when !== when) return true;
    const file = `${tag}.sql`;
    return (
      migrationsFolder !== drizzleDir &&
      !readFileSync(join(migrationsFolder, file)).equals(readFileSync(join(drizzleDir, file)))
    );
  });
}

/**
 * `migrate()` for a test that replays a migration chain into a database of
 * its own. A replay that runs a role migration or unfamiliar SQL holds the
 * replay lock. No migration after 0084 in the old chain names a role, and
 * nothing else in the chain reaches outside its database. A test that
 * replays a chain clipped after 0084 therefore takes its database from
 * `createScratchDb(tag, { afterRoleMigrations: true })` and waits for no
 * other run.
 *
 * The lock is held on the shared maintenance `postgres` database, NOT the
 * scratch database: advisory locks are per-database (the database OID is
 * part of the lock tag), so locks taken in the scratch databases themselves
 * would never conflict. Closing the guard session releases the lock even
 * when `migrate()` throws.
 */
export async function replayMigrations<TSchema extends Record<string, unknown>>(
  db: NodePgDatabase<TSchema>,
  migrationsFolder: string,
): Promise<void> {
  if (await replayRunsRoleMigrations(db, migrationsFolder)) {
    await withMigrationReplayLock(() => migrate(db, { migrationsFolder }));
    return;
  }
  await migrate(db, { migrationsFolder });
}

/** The session with which this process holds the replay lock, when it does. */
let heldReplayLock: Client | undefined;

/**
 * Take the replay lock and resolve to the function that releases it. A test
 * file whose tests must run the role migrations takes the lock in a
 * `beforeAll` with the time limit 0 and releases it in `afterAll`. The wait
 * is for the other runs on the server and counts against no test's limit,
 * and {@link replayMigrations} and {@link withMigrationReplayLock} run under
 * the lock that the process already holds.
 */
export async function acquireMigrationReplayLock(): Promise<() => Promise<void>> {
  if (heldReplayLock !== undefined) throw new Error("this process already holds the replay lock");
  const guard = new Client({
    connectionString: urlForDatabase("postgres"),
    application_name: `mw-replay-lock ${process.pid}`,
  });
  try {
    await guard.connect();
  } catch (error) {
    throw adminConnectionError(error);
  }
  try {
    await guard.query("SELECT pg_advisory_lock($1)", [MIGRATION_REPLAY_LOCK_KEY]);
  } catch (error) {
    await guard.end().catch(() => {});
    throw error;
  }
  heldReplayLock = guard;
  return async () => {
    heldReplayLock = undefined;
    await guard.end();
  };
}

/**
 * The replay lock around any way of running the role migrations other than
 * {@link replayMigrations}; the migrate script spawned as a child process is
 * the same exposure.
 */
export async function withMigrationReplayLock<T>(fn: () => Promise<T>): Promise<T> {
  if (heldReplayLock !== undefined) return await fn();
  const release = await acquireMigrationReplayLock();
  try {
    return await fn();
  } finally {
    await release();
  }
}

/**
 * Cache the prefix through the last role migration, or just the first
 * entry in a new chain. Checkouts with the same migrations share a base.
 */
function roleEraDatabase(): { name: string; entries: JournalEntry[] } {
  const journal = readJournal(drizzleDir);
  const end = journal.entries.findIndex((entry) => entry.tag === ROLE_MIGRATIONS_END);
  const entries = journal.entries.slice(0, Math.max(1, end + 1));
  const hash = createHash("sha256");
  for (const entry of entries) {
    hash.update(`${entry.tag}\n${entry.when}\n`);
    hash.update(readFileSync(join(drizzleDir, `${entry.tag}.sql`)));
  }
  return { name: `mw_test_roles_${hash.digest("hex").slice(0, 12)}`, entries };
}

async function databaseIsThere(admin: Pool, name: string): Promise<boolean> {
  const { rows } = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
  return rows.length > 0;
}

/**
 * Build the base once per server in global setup, under the replay lock
 * and outside any time limit. Templates and opted-in scratch databases
 * clone the base. The database appears under its
 * name only when it is complete: it is built under another name and renamed.
 */
export async function ensureRoleEraDatabase(): Promise<string> {
  const { name, entries } = roleEraDatabase();
  if (await withAdmin((admin) => databaseIsThere(admin, name))) return name;
  await withMigrationReplayLock(async () => {
    const building = `${name}_build`;
    const folder = mkdtempSync(join(tmpdir(), "mw-role-era-"));
    try {
      const done = await withAdmin(async (admin) => {
        if (await databaseIsThere(admin, name)) return true;
        // Only the holder of the replay lock builds, so a database under the
        // build name is what a builder that died left.
        await forceDropDatabase(admin, building);
        await admin.query(`CREATE DATABASE ${escapeIdentifier(building)}`);
        return false;
      });
      if (done) return;
      mkdirSync(join(folder, "meta"));
      writeFileSync(
        join(folder, "meta", "_journal.json"),
        JSON.stringify({ ...readJournal(drizzleDir), entries }),
      );
      for (const { tag } of entries) {
        symlinkSync(join(drizzleDir, `${tag}.sql`), join(folder, `${tag}.sql`));
      }
      const pool = new Pool({ connectionString: urlForDatabase(building) });
      pool.on("error", (error) => console.error("role-era pool error:", error));
      try {
        await migrate(drizzle(pool), { migrationsFolder: folder });
      } finally {
        await pool.end();
      }
      await withAdmin((admin) => renameDatabase(admin, building, name));
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
  return name;
}

/**
 * Rename a database that no session should still use. Postgres refuses the
 * rename (55006) while any backend is connected, and pg-pool's `end()`
 * resolves before its sockets finish closing. So this waits for the backends
 * to leave, and on a refusal ends the ones that remain and asks again, the
 * same number of times as {@link forceDropDatabase} asks. The last refusal,
 * and any other error, is thrown as Postgres reported it. Exported for the
 * harness's own tests, which shorten the wait.
 */
export async function renameDatabase(
  admin: Pool,
  from: string,
  to: string,
  waitMs = DROP_WAIT_MS,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    await waitForNoBackends(admin, from, waitMs);
    try {
      await admin.query(
        `ALTER DATABASE ${escapeIdentifier(from)} RENAME TO ${escapeIdentifier(to)}`,
      );
      return;
    } catch (error) {
      if (!isDatabaseInUse(error) || attempt >= FORCED_DROP_ATTEMPTS) {
        throw error;
      }
      await admin.query(
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
        [from],
      );
    }
  }
}

/**
 * First key of the run mark. The two-key form of an advisory lock shares no
 * key space with the one-key replay lock above.
 */
const RUN_LOCK_CLASS = 0x6d770056; // "mw" + the harness decision

/** The mark of the run in this process, from its global setup to its teardown. */
let runLock: Client | undefined;

function runLockKey(prefix: string): number {
  return createHash("sha256").update(prefix).digest().readUInt32BE(0) >>> 1;
}

/**
 * Mark the namespace `prefix` as a live run's and resolve to the session
 * that holds the mark, or to undefined when a live run already holds it. The
 * mark is a session lock on the maintenance `postgres` database, held by a
 * connection of the run's main process. Ending that connection removes it, so
 * the databases of a run that died read as nobody's and the next run drops
 * them ({@link dropDeadRuns}). Nothing waits for a mark. Exported for the
 * harness's own tests.
 */
export async function markRun(prefix: string): Promise<Client | undefined> {
  const session = new Client({
    connectionString: urlForDatabase("postgres"),
    application_name: `mw-integration-run ${process.pid}`,
  });
  // The session idles for the whole run. If the server ends it, the mark is
  // gone with it; the run goes on and must not die of the lost connection.
  session.on("error", (error) => console.error("run mark session error:", error));
  try {
    await session.connect();
  } catch (error) {
    throw adminConnectionError(error);
  }
  try {
    const { rows } = await session.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock($1, $2) AS locked",
      [RUN_LOCK_CLASS, runLockKey(prefix)],
    );
    if (first(rows).locked) return session;
  } catch (error) {
    await session.end().catch(() => {});
    throw error;
  }
  await session.end();
  return undefined;
}

/** A name under a run's namespace, and that namespace. */
const RUN_DATABASE = /^(mw_test_[a-z0-9]{1,16}_r[0-9a-f]{6}_)/;

/**
 * The run namespace that a database name lies under, or `undefined` for a
 * name that carries no run token. A token is `r` and six hexadecimal digits,
 * so a name that the harness wrote before runs had namespaces, such as
 * `mw_test_<key>_refusal_<pid>_…` of a run that is still going in a checkout
 * on that harness, is never read as a dead run's. Pure; exported for the unit
 * tests.
 */
export function runNamespaceOf(datname: string): string | undefined {
  return RUN_DATABASE.exec(datname)?.[1];
}

/**
 * Drop what dead runs left on the server: every database under the namespace
 * of a run whose mark nobody holds, in this checkout and in any other, and
 * every database under this checkout's prefix that carries no run token (the
 * names of the harness before runs had namespaces). A live run holds its
 * mark, so its databases stay. `own` is the caller's namespace. Exported for
 * the harness's own tests.
 */
export async function dropDeadRuns(own: string): Promise<void> {
  const session = new Client({ connectionString: urlForDatabase("postgres") });
  try {
    await session.connect();
  } catch (error) {
    throw adminConnectionError(error);
  }
  try {
    await withAdmin(async (admin) => {
      const { rows } = await admin.query<{ datname: string }>(
        "SELECT datname FROM pg_database WHERE datname LIKE $1 ORDER BY datname",
        [testDatabaseLikePattern("mw_test_")],
      );
      const checkout = checkoutDatabasePrefix();
      const byRun = new Map<string, string[]>();
      for (const { datname } of rows) {
        const run = runNamespaceOf(datname);
        if (run === own) continue;
        if (run !== undefined) {
          byRun.set(run, [...(byRun.get(run) ?? []), datname]);
        } else if (datname.startsWith(checkout)) {
          await forceDropDatabase(admin, datname);
        }
      }
      for (const [run, names] of byRun) {
        const key = [RUN_LOCK_CLASS, runLockKey(run)];
        const { rows: tried } = await session.query<{ locked: boolean }>(
          "SELECT pg_try_advisory_lock($1, $2) AS locked",
          key,
        );
        if (!first(tried).locked) continue;
        try {
          for (const name of names) await forceDropDatabase(admin, name);
        } finally {
          await session.query("SELECT pg_advisory_unlock($1, $2)", key);
        }
      }
    });
  } finally {
    await session.end();
  }
}

/**
 * Give this process a run namespace of its own and mark it. The token is new
 * for every call, also in a process that inherited one: a process that a
 * test starts and that runs a global setup is a run of its own.
 */
async function claimRunNamespace(): Promise<Client> {
  for (;;) {
    process.env[RUN_TOKEN_ENV] = `r${randomBytes(8).toString("hex").slice(0, 6)}`;
    const session = await markRun(testDatabasePrefix());
    if (session !== undefined) return session;
  }
}

/**
 * Build the migrated, extension-loaded template ONCE (Vitest globalSetup). Every
 * worker clones this, so the expensive migrate + `pg_search` index build happens
 * a single time. The run takes a namespace of its own here and holds its mark
 * until `dropTestDatabases()`; a lane's setup drops what dead runs left on the
 * way.
 *
 * The template clones the cached base ({@link ensureRoleEraDatabase}) and
 * applies any pending migrations.
 *
 * With `MW_TEST_DB_TEMPLATE` set the template is a clone of the one it names,
 * which the run that starts this process has already built. A replay waits for the
 * one replay lock of the server, behind every other checkout's, and a child
 * that a test starts would spend that test's time limit on the wait
 * (ADR-0056). A name that is no template of this harness is refused, and a
 * template that does not exist is Postgres's error: neither falls back to a
 * replay.
 */
export async function buildTemplateDatabase(): Promise<void> {
  const built = process.env.MW_TEST_DB_TEMPLATE;
  if (built !== undefined && !/^mw_test_[a-z0-9]{1,16}_(r[0-9a-f]{6}_)?template$/.test(built)) {
    throw new Error(`MW_TEST_DB_TEMPLATE ${JSON.stringify(built)} is no template of this harness`);
  }
  runLock ??= await claimRunNamespace();
  const template = templateDatabaseName();
  if (built !== undefined) {
    // A process that a test started: it clones and sweeps nothing, because
    // its set-up counts against that test's time limit.
    await acquireDatabase(template, built, undefined);
    return;
  }
  await withAdmin(async (admin) => {
    // Identity check before any DROP or CREATE DATABASE: warn (never create
    // silently wrong expectations) when the cluster has no pg_search, i.e. it
    // is probably not matchwire's ParadeDB.
    const { rows } = await admin.query(
      "SELECT 1 FROM pg_available_extensions WHERE name = 'pg_search'",
    );
    if (rows.length === 0) {
      console.warn(clusterIdentityWarning(resolvedBase().url));
    }
  });
  await dropDeadRuns(testDatabasePrefix());
  const roleEra = await ensureRoleEraDatabase();
  await acquireDatabase(template, roleEra, undefined);

  const pool = new Pool({ connectionString: urlForDatabase(template) });
  // graphile-worker's runMigrations warns on pools without pool AND
  // per-client error handlers; this pool is template-build-scoped, so a
  // log is all we need.
  pool.on("error", (error) => console.error("template pool error:", error));
  pool.on("connect", (client) => {
    client.on("error", (error) => console.error("template client error:", error));
  });
  try {
    await replayMigrations(drizzle(pool, { schema }), drizzleDir);
    // The BM25 index needs `pg_search` (ParadeDB, ADR-0021); it survives the
    // template clone, so build it once here rather than per clone.
    await pool.query(readFileSync(bm25IndexSql, "utf8"));
    // Write choke points enqueue via raw SQL `graphile_worker.add_job` inside
    // their own transaction, so no lazy
    // install path remains, so the queue schema must pre-exist in every
    // test database. Installed once here; the clones inherit it.
    await runMigrations({ pgPool: pool });
  } finally {
    // Close before any worker clones — a template cannot have live connections.
    await pool.end();
  }
}

/**
 * Drop the template and any leftover per-file databases (Vitest teardown).
 * Restricted to this run's `testDatabasePrefix()` namespace: a wider sweep
 * here would FORCE-DROP the databases of another run mid-run.
 */
export async function dropTestDatabases(): Promise<void> {
  const pattern = testDatabaseLikePattern(testDatabasePrefix());
  try {
    await withAdmin(async (admin) => {
      const { rows } = await admin.query<{ datname: string }>(
        "SELECT datname FROM pg_database WHERE datname LIKE $1",
        [pattern],
      );
      for (const { datname } of rows) {
        await forceDropDatabase(admin, datname);
      }
    });
  } finally {
    // The run is over: its mark goes.
    const held = runLock;
    runLock = undefined;
    await held?.end();
  }
}

export interface TestDb {
  db: TestDatabase;
  /** Connection string for the cloned database. */
  url: string;
  /**
   * The harness-owned pg pool behind `db`. Exposed for the harness's own
   * teardown tests and for {@link recordingDb}; product tests should
   * otherwise only need `db`.
   */
  pool: Pool;
  /**
   * A handle on a SECOND pool of the same database: another process, as the
   * database sees it. A test that plays a concurrent party — a write or a
   * read made while a transaction it opened on `db` is still open, a lock
   * wait counted from outside — plays it here, never on `db`: inside a
   * transaction of `db`'s pool, one more connection of that pool is what the
   * lane's re-entry guard refuses. Opened on first use.
   */
  readonly other: TestDatabase;
  /** Close the pools and drop the cloned database. */
  drop(): Promise<void>;
}

let localCounter = 0;

/**
 * Per-file database name. The counter alone is NOT unique across files —
 * Vitest module isolation resets it per file within a worker — so a random
 * suffix keeps a new file's pre-create `DROP … WITH (FORCE)` from killing a
 * previous file's residual connections. The name must stay under
 * `testDatabasePrefix()`: the globalSetup sweep drops leftovers via that
 * prefix's underscore-escaped LIKE. Exported for tests.
 */
export function testDatabaseName(workerId: string, pid: number, counter: number): string {
  return `${testDatabasePrefix()}${workerId}_${pid}_${counter}_${randomBytes(4).toString("hex")}`;
}

/** Postgres "terminating connection due to administrator command". */
function isAdminTermination(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && (error as { code?: unknown }).code === "57P01"
  );
}

const DROP_WAIT_MS = 5_000;
const DROP_POLL_MS = 50;
const CLEANUP_ADMIN_TIMEOUT_MS = 30000;
const FORCED_DROP_ATTEMPTS = 3;

/** Postgres "database is being accessed by other users". */
function isDatabaseInUse(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && (error as { code?: unknown }).code === "55006"
  );
}

/**
 * One line naming who was still connected to `database` when its forced drop
 * was refused. The query text is left out: who was there and what it was
 * waiting on is the evidence, and a statement can carry fixture data.
 */
async function forcedDropRefusal(admin: Pool, database: string, attempt: number): Promise<string> {
  const head = `forced drop of ${database} refused (55006), attempt ${attempt} of ${FORCED_DROP_ATTEMPTS}`;
  try {
    const { rows } = await admin.query(
      `SELECT pid, backend_type, state, wait_event_type, wait_event, backend_start, state_change
       FROM pg_stat_activity WHERE datname = $1 ORDER BY pid`,
      [database],
    );
    return `${head}; sessions: ${JSON.stringify(rows)}`;
  } catch (error) {
    return `${head}; sessions unreadable: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * The harness's one `DROP DATABASE … WITH (FORCE)`. FORCE signals the other
 * backends and then waits five seconds for them to leave; a backend that has
 * not answered by then makes Postgres refuse the drop (55006) although it is
 * already terminating. So a refusal is sent again, a fixed number of times —
 * each attempt is one more five-second wait on the server — and every refusal
 * leaves one warning line with the sessions seen at that moment. The last
 * refusal, and any other error, is thrown as Postgres reported it.
 */
async function forceDropDatabase(admin: Pool, database: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${escapeIdentifier(database)} WITH (FORCE)`);
      return;
    } catch (error) {
      if (!isDatabaseInUse(error)) {
        throw error;
      }
      console.warn(await forcedDropRefusal(admin, database, attempt));
      if (attempt >= FORCED_DROP_ATTEMPTS) {
        throw error;
      }
    }
  }
}

/**
 * Wait (bounded by `waitMs`) until `pg_stat_activity` shows no backends for
 * `database`. pg-pool's `end()` resolves before its sockets finish closing, so
 * an immediate `DROP DATABASE … WITH (FORCE)` can FATAL-terminate (57P01) a
 * client mid-teardown. After this wait the FORCE is
 * a no-op in the normal path; on timeout we fall through and let FORCE act as
 * the backstop for a genuinely leaked connection.
 */
async function waitForNoBackends(admin: Pool, database: string, waitMs: number): Promise<void> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const { rows } = await admin.query<{ pending: string }>(
      "SELECT count(*) AS pending FROM pg_stat_activity WHERE datname = $1",
      [database],
    );
    if (rows[0]?.pending === "0" || Date.now() >= deadline) {
      return;
    }
    await sleep(DROP_POLL_MS);
  }
}

export interface CreateTestDbOptions {
  /** Bound acquisition and fixture SQL for deadline-owned quality worlds. */
  timeoutMs?: number;
  /**
   * Override for the bounded graceful wait before the FORCE backstop.
   * Only the harness's own teardown tests need this — their assertions
   * discriminate the graceful path from the backstop by making the wait
   * either far larger or far smaller than the paths' real latencies, which
   * absolute wall-clock windows around the 5 s default cannot do under
   * parallel sweep load. Product tests must not pass it.
   */
  dropWaitMs?: number;
}

function resolveTestDbOptions(options: CreateTestDbOptions | undefined) {
  const dropWaitMs = options?.dropWaitMs ?? DROP_WAIT_MS;
  const timeoutMs = options?.timeoutMs;
  if (
    timeoutMs !== undefined &&
    (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000)
  )
    throw new Error("invalid test database timeout");
  const workerId = process.env.VITEST_POOL_ID ?? "0";
  return { dropWaitMs, timeoutMs, workerId };
}

/**
 * Create `name` — a clone of `template`, or an empty database without one.
 * The name is owned before CREATE is sent: a lost acknowledgement or a
 * failing admin-pool close can leave a committed database without a handle.
 */
async function acquireDatabase(
  name: string,
  template: string | undefined,
  timeoutMs: number | undefined,
): Promise<void> {
  const source = template === undefined ? "" : ` TEMPLATE ${escapeIdentifier(template)}`;
  try {
    await withAdmin(async (admin) => {
      await forceDropDatabase(admin, name);
      await admin.query(`CREATE DATABASE ${escapeIdentifier(name)}${source}`);
    }, timeoutMs);
  } catch (error) {
    try {
      await withAdmin(
        (admin) => forceDropDatabase(admin, name),
        timeoutMs === undefined ? undefined : CLEANUP_ADMIN_TIMEOUT_MS,
      );
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "test database acquisition cleanup failed");
    }
    throw error;
  }
}

/**
 * The pool a test holds on a database the harness will FORCE-drop. The drop
 * can still FATAL-terminate (57P01) a client whose socket is closing after
 * `pool.end()` resolved, and pg-pool re-emits that as a pool "error" —
 * unhandled, it fails a run whose tests all passed. Swallow exactly 57P01 (it
 * can only mean test-teardown termination) and log everything else, mirroring
 * the template-pool handlers above.
 */
function guardedPool(name: string, timeoutMs: number | undefined): Pool {
  const pool = new Pool({
    connectionString: urlForDatabase(name),
    ...(timeoutMs === undefined
      ? {}
      : { connectionTimeoutMillis: timeoutMs, statement_timeout: timeoutMs }),
  });
  pool.on("error", (error) => {
    if (!isAdminTermination(error)) {
      console.error("test db pool error:", error);
    }
  });
  pool.on("connect", (client) => {
    client.on("error", (error) => {
      if (!isAdminTermination(error)) {
        console.error("test db client error:", error);
      }
    });
  });
  return pool;
}

/** End the pool, wait (bounded) for its backends to leave, then drop. */
async function dropGuarded(
  pool: Pool,
  name: string,
  dropWaitMs: number,
  timeoutMs: number | undefined,
): Promise<void> {
  await pool.end();
  await withAdmin(
    async (admin) => {
      await waitForNoBackends(admin, name, dropWaitMs);
      await forceDropDatabase(admin, name);
    },
    timeoutMs === undefined ? undefined : CLEANUP_ADMIN_TIMEOUT_MS,
  );
}

/**
 * Clone the template into a fresh database of the calling file's own
 * (ADR-0056). Physical isolation, so files never collide. Call in `beforeAll`,
 * then `drop()` in `afterAll`.
 */
export async function createTestDb(options?: CreateTestDbOptions): Promise<TestDb> {
  const { dropWaitMs, timeoutMs, workerId } = resolveTestDbOptions(options);
  const name = testDatabaseName(workerId, process.pid, localCounter++);
  await acquireDatabase(name, templateDatabaseName(), timeoutMs);
  const open = (): { db: TestDatabase; pool: Pool } => {
    const pool = guardedPool(name, timeoutMs);
    const db = drizzle(pool, { schema });
    if (poolReentryGuardEnabled()) guardPoolReentry(pool, db);
    return { db, pool };
  };
  const { db, pool } = open();
  let other: { db: TestDatabase; pool: Pool } | undefined;

  return {
    db,
    url: urlForDatabase(name),
    pool,
    get other() {
      other ??= open();
      return other.db;
    },
    drop: async () => {
      // The database is dropped even when the second pool does not end.
      try {
        await other?.pool.end();
      } finally {
        await dropGuarded(pool, name, dropWaitMs, timeoutMs);
      }
    },
  };
}

export interface ScratchDb {
  /** The database's name, under {@link testDatabasePrefix}. */
  name: string;
  /** Connection string for the database. */
  url: string;
  /** The harness-owned pool on it; `drop()` ends it, so the test never does. */
  pool: Pool;
  /** Close the pool and drop the database. */
  drop(): Promise<void>;
}

/**
 * A database of the caller's own for a test that replays a clipped migration
 * chain itself: EMPTY by default, with no template and no migration. With
 * `afterRoleMigrations` it clones the cached base through 0084 in the old
 * chain or through the first migration in a new chain. A test that needs
 * to replay any of those migrations needs the
 * empty database. Its pool and `drop()`
 * are {@link createTestDb}'s, so a test never writes its own `DROP DATABASE`.
 * `tag` only makes a leftover readable in `pg_database`; the name stays under
 * `testDatabasePrefix()` (the globalSetup sweep reclaims it) and its random
 * suffix keeps two calls apart. `dropWaitMs` is for the harness's own
 * teardown tests, as on {@link CreateTestDbOptions}.
 */
export async function createScratchDb(
  tag: string,
  options?: Pick<CreateTestDbOptions, "dropWaitMs"> & { afterRoleMigrations?: boolean },
): Promise<ScratchDb> {
  const dropWaitMs = options?.dropWaitMs ?? DROP_WAIT_MS;
  const name = `${testDatabasePrefix()}${tag}_${process.pid}_${randomBytes(4).toString("hex")}`;
  // Postgres truncates a longer identifier silently, and the name the pool
  // dials would then differ from the one that was created.
  if (Buffer.byteLength(name) > 63) {
    throw new Error(`scratch database name ${JSON.stringify(name)} exceeds 63 bytes`);
  }
  const source = options?.afterRoleMigrations ? await ensureRoleEraDatabase() : undefined;
  await acquireDatabase(name, source, undefined);
  const pool = guardedPool(name, undefined);
  return {
    name,
    url: urlForDatabase(name),
    pool,
    drop: () => dropGuarded(pool, name, dropWaitMs, undefined),
  };
}

/**
 * A second handle over the SAME pool that records every SQL string it emits.
 *
 * The seam for "this read runs once per person, not once per organization"
 * assertions: how many times a walk issues a read is a property
 * of the emitted SQL, and the alternative — a counting seam on the production
 * signature — would be a parameter no product caller wants, existing only to
 * be observed. Pass the returned `db` wherever the code under test takes an
 * `AnyDb`; `queries` fills in call order, so a test can assert both a count
 * and an ordering against other statements in the same run.
 *
 * Rows written through it are the same rows: `t.db` and this handle share the
 * pool and the database.
 */
export function recordingDb(pool: Pool): { db: TestDatabase; queries: string[] } {
  const queries: string[] = [];
  const db = drizzle(pool, {
    schema,
    logger: {
      logQuery(query) {
        queries.push(query);
      },
    },
  });
  return { db, queries };
}

/** Reset app tables between tests within a file (fast; no re-clone). */
export async function truncateAll(db: TestDatabase): Promise<void> {
  await db.execute(sql.raw(`TRUNCATE ${APP_TABLES.join(", ")} RESTART IDENTITY CASCADE`));
}

/**
 * One-line seed for the interest premise's exposure arm (ADR-0143): a
 * person-direction serving row through the single impressions writer,
 * stamping the served job as `context.jobId`. A test that writes the
 * employer's proposal (`offered`) where no other arm of the premise stands
 * seeds this first. `jobId: null` seeds a STAMP-LESS row (the browse/pool
 * shape that must never form a pair).
 */
export async function seedEngineExposure(
  db: TestDatabase,
  context: { organizationId: string },
  input: { personToken: string; jobId: string | null },
): Promise<void> {
  await recordImpressions(db, context, [
    {
      viewerToken: randomUUID(),
      itemKind: "person",
      itemRef: input.personToken,
      surface: input.jobId === null ? "web:talent-pool" : "web:candidate-match",
      rank: 0,
      setHash: "engine-exposure-seed",
      rankerVersion: "test-ranker",
      provenance: "observed",
      occurredAt: new Date(),
      ...(input.jobId === null ? {} : { context: { jobId: input.jobId } }),
    },
  ]);
}

/** The three states in which a job is not recruiting. */
export const STOPPED_STATES = ["on_hold", "filled", "closed"] as const;

/** Write a job's recruitment state as a row, past the lifecycle's edges. */
export async function setRecruitmentForTest(
  db: TestDatabase,
  job: { organizationId: string; jobId: string },
  state: "open" | (typeof STOPPED_STATES)[number],
): Promise<void> {
  await db
    .insert(schema.requisitions)
    .values({ organizationId: job.organizationId, jobId: job.jobId, state })
    .onConflictDoUpdate({
      target: [schema.requisitions.organizationId, schema.requisitions.jobId],
      set: { state },
    });
}

/**
 * One job of `organizationId` with a minimal valid posting — the axis a
 * job-attributed row (a webhook endpoint, ADR-0187) needs before it can
 * exist. Returns the job id; `overrides` reach the row (`assigneeOnly`,
 * `publishedAt`, a title).
 */
export async function seedJob(
  db: TestDatabase,
  organizationId: string,
  overrides: { title?: string; assigneeOnly?: boolean; publishedAt?: Date | null } = {},
): Promise<string> {
  const title = overrides.title ?? "SRE";
  return first(
    await db
      .insert(schema.jobs)
      .values({
        organizationId,
        title,
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title,
          description: "Run the platform.",
          hiringOrganization: { name: "matchwire" },
        },
        ...(overrides.assigneeOnly !== undefined && { assigneeOnly: overrides.assigneeOnly }),
        ...(overrides.publishedAt !== undefined && { publishedAt: overrides.publishedAt }),
      })
      .returning(),
  ).id;
}

/**
 * Make a person SURFACED to an organization (`isPersonSurfacedToOrganization`)
 * with the least visible of the three records: one engine-drawn match card
 * on one of the organization's jobs that the daily sweep already released
 * unanswered. A released card sits in no open list, decision or count, so
 * the seed changes nothing a pool or room test observes except that the
 * person may now be added and their candidate room opens for every staff
 * member who can see the job. A test that adds a person to a pool or the
 * watchlist, or opens their room, calls this first, because a person the
 * organization never met is refused.
 * `jobId` names the organization's job; without one, a fresh job of the
 * organization is seeded.
 */
export async function surfaceForTest(
  db: TestDatabase,
  input: { organizationId: string; personId: string; jobId?: string },
): Promise<void> {
  const jobId = input.jobId ?? (await seedJob(db, input.organizationId));
  const drawnAt = new Date();
  await db.insert(schema.matchCards).values({
    personId: input.personId,
    jobId,
    organizationId: input.organizationId,
    drawnAt,
    round: 1,
    position: 0,
    releasedAt: drawnAt,
  });
}

/**
 * One selection record at `applied` on a (person, job) pair, opened through
 * the record's ONE opening core (`ensureCandidacyCore`) — the seed for a
 * test that needs a candidacy standing without walking the canon's
 * entrance (exposure → proposal → interest → chat → slot proposal). Writes
 * `requisitions` (ensure) and `candidacies` only: no `interests` row, no
 * material ask, no consent event, no queue row (the job's fit re-judge is
 * the entrance's row, enqueued behind its consent locks), no
 * notification — the core's contract.
 * The employer is the job's own organization, read from the row. A
 * standing ACTIVE candidacy on the pair is reused (`opened: false`).
 */
export async function openCandidacyForTest(
  db: TestDatabase,
  input: {
    personId: string;
    jobId: string;
    occurredAt?: Date;
  },
): Promise<EnsureCandidacyResult> {
  const job = first(
    await db
      .select({ organizationId: schema.jobs.organizationId })
      .from(schema.jobs)
      .where(eq(schema.jobs.id, input.jobId))
      .limit(1),
  );
  return withTransaction(db, (tx) =>
    ensureCandidacyCore(
      tx,
      { organizationId: job.organizationId },
      {
        personId: input.personId,
        seat: { kind: "job", jobId: input.jobId },
        occurredAt: input.occurredAt ?? new Date(),
      },
    ),
  );
}

/**
 * The canon's match reach on a (person, job) pair, for a test that needs the
 * pair MUTUAL — the candidate's own `interested` and the employer's proposal
 * (`job_to_person` × `offered`), through the one interests writer, so the
 * mutual transition fires exactly what production fires (the outcome row,
 * the ADR-0159 auto-opens under the person's policies with trigger
 * `mutual_interest`, the declared material asks, the mutual notifications).
 * Call it AFTER {@link openCandidacyForTest} when the record must stand
 * first, or before it. The conversation thread opens in either order, if
 * `employerToken` names another person and the pair has no open thread. The
 * default token names nobody, so it opens none: the db seam records the
 * actor, membership is the boundary's check.
 */
export async function reachMutualForTest(
  db: TestDatabase,
  input: { personId: string; jobId: string; employerToken?: string; occurredAt?: Date },
): Promise<Awaited<ReturnType<typeof recordInterest>>> {
  const person = first(
    await db
      .select({ subjectToken: schema.persons.subjectToken })
      .from(schema.persons)
      .where(eq(schema.persons.id, input.personId))
      .limit(1),
  );
  const job = first(
    await db
      .select({ organizationId: schema.jobs.organizationId })
      .from(schema.jobs)
      .where(eq(schema.jobs.id, input.jobId))
      .limit(1),
  );
  const context = { organizationId: job.organizationId };
  const occurredAt = input.occurredAt ?? new Date();
  await recordInterest(db, context, {
    actorToken: person.subjectToken,
    direction: "person_to_job",
    kind: "interested",
    personToken: person.subjectToken,
    jobId: input.jobId,
    occurredAt,
  });
  return await recordInterest(db, context, {
    actorToken: input.employerToken ?? randomUUID(),
    direction: "job_to_person",
    kind: "offered",
    personToken: person.subjectToken,
    jobId: input.jobId,
    occurredAt: new Date(occurredAt.getTime() + 1),
    // The seed forges the organization's answer with no staff member behind
    // it, so it states no staff face: the pair is reached whoever sees the job.
    viewer: CANDIDATE_OR_ENGINE_VIEWER,
  });
}

/**
 * A mutual pair that the company separated with its own `declined`, as rows
 * from before `recordInterest` refused that verb on a mutual pair hold it. The
 * product writes no such row any more, so the seed inserts it: the clock, the
 * engagement page and the lists still read the old ones.
 */
export async function dissolveMutualForTest(
  db: TestDatabase,
  input: {
    personId: string;
    jobId: string;
    employerToken?: string;
    rationale?: string;
    occurredAt?: Date;
  },
): Promise<void> {
  const person = first(
    await db
      .select({ subjectToken: schema.persons.subjectToken })
      .from(schema.persons)
      .where(eq(schema.persons.id, input.personId))
      .limit(1),
  );
  const job = first(
    await db
      .select({ organizationId: schema.jobs.organizationId })
      .from(schema.jobs)
      .where(eq(schema.jobs.id, input.jobId))
      .limit(1),
  );
  await db.insert(schema.interests).values({
    organizationId: job.organizationId,
    provenance: "provided",
    occurredAt: input.occurredAt ?? new Date(),
    actorToken: input.employerToken ?? randomUUID(),
    direction: "job_to_person",
    personToken: person.subjectToken,
    jobId: input.jobId,
    kind: "declined",
    rationale: input.rationale ?? null,
  });
}

/**
 * The propose chokes refuse a start at or before now (`InterviewSlotInPastError`),
 * so a test that needs an interview already begun or done — the verdict seat,
 * the debrief reminders and the past slot chip — cannot seed it through them.
 * These seeds take the choke's own input and walk the production path for
 * everything but the clock: the row is proposed one day ahead (the fixed
 * `futureSlotStart` instant) and then backdated in place to the requested
 * interval, the way the acceptance seed moves a slot into the past.
 * `interview_slots` is mutable working state, so the rewrite is an ordinary
 * update; the returned slot carries the backdated instants. A future
 * `startsAt` goes straight through the choke, so a seed whose instant varies
 * per case can call this unconditionally.
 */
export async function seedInterviewSlotForTest(
  db: TestDatabase,
  context: Parameters<typeof proposeInterviewSlot>[1],
  input: ProposeInterviewSlotInput,
): Promise<schema.InterviewSlot> {
  return backdatedSlot(db, input, (ahead) => proposeInterviewSlot(db, context, ahead));
}

/** The conversation entrance's twin of {@link seedInterviewSlotForTest}. */
export async function seedConversationInterviewSlotForTest(
  db: TestDatabase,
  context: Parameters<typeof proposeConversationInterviewSlot>[1],
  input: ProposeConversationInterviewSlotInput,
): Promise<schema.InterviewSlot> {
  return backdatedSlot(db, input, (ahead) => proposeConversationInterviewSlot(db, context, ahead));
}

async function backdatedSlot<Input extends { startsAt: Date; endsAt?: Date }>(
  db: TestDatabase,
  input: Input,
  propose: (input: Input) => Promise<schema.InterviewSlot>,
): Promise<schema.InterviewSlot> {
  if (input.startsAt.getTime() > Date.now()) return await propose(input);
  const aheadStart = futureSlotStart(1);
  const length =
    input.endsAt === undefined ? undefined : input.endsAt.getTime() - input.startsAt.getTime();
  const slot = await propose({
    ...input,
    startsAt: aheadStart,
    ...(length === undefined ? {} : { endsAt: new Date(aheadStart.getTime() + length) }),
  });
  await db
    .update(schema.interviewSlots)
    .set({ startsAt: input.startsAt, endsAt: input.endsAt ?? null })
    .where(eq(schema.interviewSlots.id, slot.id));
  return { ...slot, startsAt: input.startsAt, endsAt: input.endsAt ?? null };
}

/**
 * Run `writers` queued IN ORDER behind one pair's lock (`lockInterestPair`):
 * a holder transaction takes the lock, each writer is started only once the
 * one before it is waiting on an advisory lock, then the holder lets go and
 * Postgres hands the lock down the queue in that order. The deterministic
 * form of "two writers arrived at once" — a race started with `Promise.all`
 * pins nothing. A writer that never queues fails the run by name, and the
 * holder is released either way, so a red run reports its own assertion
 * rather than a held lock. Counts waiters in the test's own database.
 */
export async function queueBehindPairLock<
  const Writers extends readonly (() => Promise<unknown>)[],
>(
  db: TestDatabase,
  pair: { organizationId: string; personToken: string },
  writers: Writers,
): Promise<{
  [Index in keyof Writers]: PromiseSettledResult<Awaited<ReturnType<Writers[Index]>>>;
}> {
  const waiters = async (): Promise<number> => {
    const result = await db.execute(
      sql`SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database()
            AND wait_event_type = 'Lock' AND wait_event = 'advisory'`,
    );
    return Number(result.rows[0]?.n ?? 0);
  };
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let lockTaken: () => void = () => {};
  const taken = new Promise<void>((resolve) => {
    lockTaken = resolve;
  });
  const holder = db.transaction(async (tx) => {
    await lockInterestPair(tx, pair.organizationId, pair.personToken);
    lockTaken();
    await held;
  });
  // A holder that fails before it holds the lock reports itself, not a hang.
  await Promise.race([taken, holder]);
  const started: Promise<unknown>[] = [];
  try {
    for (const [index, writer] of writers.entries()) {
      started.push(writer());
      const deadline = Date.now() + 10_000;
      while ((await waiters()) < index + 1) {
        if (Date.now() > deadline) {
          throw new Error(`writer ${index + 1} never queued behind the pair lock`);
        }
        await sleep(10);
      }
    }
  } finally {
    release();
    await Promise.allSettled(started);
    await holder;
  }
  return (await Promise.allSettled(started)) as {
    [Index in keyof Writers]: PromiseSettledResult<Awaited<ReturnType<Writers[Index]>>>;
  };
}

// Relative-date helpers for real-clock tests (ADR-0140) — re-exported
// here because the `./testing` subpath resolves to this module.
export { futureSlotStart, icsUtcStamp, utcNoonOf } from "./dates";
// The occupation rows a fixture's hard-coded numbers need (the save chokes
// refuse a number that names no row) — re-exported for the same reason.
export { seedOccupationRows } from "./occupation-rows";
// How a test makes a write to a connection row fail with a token in it.
export { REFUSED_TOKEN_CONSTRAINT, whileAccessTokenRefused } from "./refused-token";

/** First row, asserting the query returned one (narrows away `undefined`). */
export function first<T>(rows: T[]): T {
  const row = rows[0];
  if (row === undefined) {
    throw new Error("expected at least one row");
  }
  return row;
}
