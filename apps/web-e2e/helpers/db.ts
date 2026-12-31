import {
  apiScopeBundleSlot,
  getExtensionBundle,
  loadEdition,
  notificationKindBundleSlot,
} from "@matchwire/edition";
import { installApiScopes, installNotificationKinds, JOB_POSTING_VERSION } from "@matchwire/schema";
import { test } from "@playwright/test";
import { Client } from "pg";

/**
 * E2E database plumbing (ADR-0057). The suite runs against a
 * DEDICATED database (`mw_e2e_<port>` on the ADR-0055 infra Postgres) so it
 * can truncate freely — never the dev `matchwire` database. The name is
 * port-keyed (ADR-0071 per-checkout ports) so parallel worktrees' suites
 * never collide. Deleting a worktree orphans its database — `just
 * e2e-db-sweep` drops the leftovers.
 */

const BASE_URL =
  process.env.DATABASE_URL ?? "postgresql://matchwire:matchwire@localhost:5432/matchwire";

export const E2E_PORT = Number(process.env.WEB_E2E_PORT ?? 5173);

function urlForDatabase(database: string): string {
  const url = new URL(BASE_URL);
  url.pathname = `/${database}`;
  return url.toString();
}

export const E2E_DATABASE_NAME = `mw_e2e_${E2E_PORT}`;
export const E2E_DATABASE_URL = urlForDatabase(E2E_DATABASE_NAME);
export const ADMIN_DATABASE_URL = urlForDatabase("postgres");

/**
 * The pinless regression lane (signin-origin project): its own
 * webServer booted WITHOUT BETTER_AUTH_URL, on its own port-keyed database.
 * Offset chosen clear of the embeddings stub band (+10_000) for every
 * dev-ports.mjs web port (5173 default; 15000–19999 for worktrees and
 * `core-checkout/`); db-sweep
 * protects `port + E2E_NOPIN_PORT_OFFSET` alongside each live worktree port.
 */
export const E2E_NOPIN_PORT_OFFSET = 20_000;
export const E2E_NOPIN_PORT = E2E_PORT + E2E_NOPIN_PORT_OFFSET;
export const E2E_NOPIN_DATABASE_NAME = `mw_e2e_${E2E_NOPIN_PORT}`;
export const E2E_NOPIN_DATABASE_URL = urlForDatabase(E2E_NOPIN_DATABASE_NAME);

/**
 * The brand-override lane: its own webServer booted with `MW_BRAND_*`
 * set, so the non-VRT computed-style assertions run against a real override
 * server while the pinned lane (and every VRT baseline) stays brand-unset.
 * Own port band clear of web (15000–19999), embeddings (+10_000), and nopin
 * (+20_000); it only reads the anonymous /styleguide, so it shares the pinned
 * lane's database instead of adding another one to prepare and sweep.
 */
const E2E_BRAND_PORT_OFFSET = 30_000;
export const E2E_BRAND_PORT = E2E_PORT + E2E_BRAND_PORT_OFFSET;

/** The wire override the brand lane's server boots with. */
export const E2E_BRAND_WIRE = "#10b981";

/**
 * The calendar lane: a webServer booted with a made-up calendar connector
 * client (helpers/calendar-connector.ts), the only one on which a connected
 * person's availability calendar reads its external events. The tests
 * share the pinned database but sign in as separate people. The decision
 * tests also seed jobs, candidacies and interview slots. Offset +35_000:
 * the worktree web band's twin is [50000, 54999], between brand (+30_000)
 * and org-signup (+40_000), and clear of the docs band (+5_000) and the
 * embeddings stub (+10_000).
 */
const E2E_CALENDAR_PORT_OFFSET = 35_000;
export const E2E_CALENDAR_PORT = E2E_PORT + E2E_CALENDAR_PORT_OFFSET;

/**
 * The org-signup lane: its own webServer booted with
 * `MW_ORG_SELF_SIGNUP=true` + a dummy SMTP config (the gate needs a
 * configured mailer; the completion walk seeds the pending ledger row
 * directly, so no mail is ever delivered). The signup completion CREATES
 * organizations — on its own port-keyed database, so every sole-organization
 * assumption in the pinned chain stays untouched. Own port band clear of
 * web (15000–19999), embeddings (+10_000), nopin (+20_000), and brand
 * (+30_000); db-sweep protects it alongside the other port-keyed twins.
 */
export const E2E_ORG_SIGNUP_PORT_OFFSET = 40_000;
export const E2E_ORG_SIGNUP_PORT = E2E_PORT + E2E_ORG_SIGNUP_PORT_OFFSET;
export const E2E_ORG_SIGNUP_DATABASE_NAME = `mw_e2e_${E2E_ORG_SIGNUP_PORT}`;
export const E2E_ORG_SIGNUP_DATABASE_URL = urlForDatabase(E2E_ORG_SIGNUP_DATABASE_NAME);

/**
 * The legal-consent lane: its own webServer booted with the
 * org-signup lane's env (flag + dummy SMTP) PLUS the `MW_LEGAL_*` document
 * pairs — the only server where the consent step exists, so every entrance's
 * configured arm is walked here while all other lanes stay the unconfigured
 * self-host posture. Its walk creates organizations and appends to the
 * append-only `legal_acceptances` ledger — on its own port-keyed database.
 * Offset +45_000: the worktree web band tops out at 19999, so the lane's
 * band is [60000, 64999] < 65535, clear of every other lane's band (+10k
 * embeddings, +20k nopin, +30k brand, +40k org-signup); db-sweep
 * protects it alongside the other port-keyed twins.
 */
export const E2E_LEGAL_PORT_OFFSET = 45_000;
export const E2E_LEGAL_PORT = E2E_PORT + E2E_LEGAL_PORT_OFFSET;
export const E2E_LEGAL_DATABASE_NAME = `mw_e2e_${E2E_LEGAL_PORT}`;
export const E2E_LEGAL_DATABASE_URL = urlForDatabase(E2E_LEGAL_DATABASE_NAME);

/**
 * The second pinned lane: a webServer with the pinned lane's environment on
 * its own port and its own port-keyed database. The serial chain is two
 * columns (playwright.config.ts holds which project sits in which and why);
 * the second column's projects run here, so one project of each column runs
 * at a time and neither column sees a row the other wrote. Offset +15_000:
 * the worktree web band's twin is [30000, 34999], between the embeddings stub
 * (+10_000) and nopin (+20_000), and clear of the docs band (+5_000) and the
 * VRT lane's legal arm (+25_000, helpers/vrt-legal.ts); db-sweep protects it
 * alongside the other port-keyed twins.
 */
export const E2E_SECOND_PORT_OFFSET = 15_000;
export const E2E_SECOND_PORT = E2E_PORT + E2E_SECOND_PORT_OFFSET;
export const E2E_SECOND_DATABASE_NAME = `mw_e2e_${E2E_SECOND_PORT}`;
export const E2E_SECOND_DATABASE_URL = urlForDatabase(E2E_SECOND_DATABASE_NAME);

/**
 * What a project of the second column carries as its `metadata`, and the one
 * thing `pinnedDatabaseUrl` reads. A project without it is on the pinned lane.
 */
export const E2E_SECOND_COLUMN = { e2ePinnedLane: "second" } as const;

/**
 * The database the running test's project seeds: the second pinned lane's for
 * a project of the second column, the pinned lane's for every other. Read from
 * the project the runner says is running, never from an environment variable
 * a spec could change halfway — a worker process runs one project, so the
 * answer cannot move inside it. Outside a test (global setup, `db:prepare`,
 * the VRT seed) there is no project and the answer is the pinned lane's.
 * Inside a worker a call with no running test would get that same answer
 * whichever column the worker serves, so it is refused instead.
 */
export function pinnedDatabaseUrl(): string {
  let metadata: Record<string, unknown>;
  try {
    metadata = test.info().project.metadata;
  } catch (error) {
    if (process.env.TEST_WORKER_INDEX === undefined) return E2E_DATABASE_URL;
    throw new Error(
      "pinnedDatabaseUrl() was called in a Playwright worker with no test running, so the project — and with it the database — is unknown. Call it from a test or a hook.",
      { cause: error },
    );
  }
  return databaseUrlForProject(metadata);
}

/** The project→database rule `pinnedDatabaseUrl` applies, apart from the runner. */
export function databaseUrlForProject(metadata: Record<string, unknown>): string {
  return metadata.e2ePinnedLane === E2E_SECOND_COLUMN.e2ePinnedLane
    ? E2E_SECOND_DATABASE_URL
    : E2E_DATABASE_URL;
}

/**
 * Run `fn` with a connected client against the given database URL. The seeds
 * that build a world through `@matchwire/db`'s writers do so in the same
 * function as their guard reads here, and those writers' after-commit
 * announcements read the edition — so the runner process boots a DECIDED
 * edition first: community, pinned with an empty env (the seed is not a
 * consumption anyone reacts to, and no worker runs beside the suite), with
 * the vocabularies installed next the way every product boot does. The load
 * is single-flight and the installs are idempotent, so every call pays one
 * read after the first.
 */
export async function withDbAt<T>(
  connectionString: string,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  await loadEdition({ env: {} });
  installNotificationKinds(getExtensionBundle(notificationKindBundleSlot));
  installApiScopes(getExtensionBundle(apiScopeBundleSlot));
  const client = new Client({ connectionString });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/** Run `fn` with a connected client against the running project's pinned-lane database. */
export async function withDb<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  return await withDbAt(pinnedDatabaseUrl(), fn);
}

/**
 * The application-derived grant a RAW candidacy seed owes (ADR-0200): the
 * migration-0159 parity for e2e worlds. A candidacy can only arise from an
 * application, and applying writes the `granted`/`full` consent event — a
 * seed that inserts `candidacies` directly must seed that grant too, or the
 * world it builds is one the shipped system cannot produce.
 */
export async function seedApplicationGrant(
  client: Client,
  organizationId: string,
  personId: string,
): Promise<void> {
  await client.query(
    `INSERT INTO consent_records
       (provenance, occurred_at, person_token, grantee_organization_id, kind, level)
     SELECT 'provided', now(), p.subject_token, $1, 'granted', 'full'
     FROM persons p WHERE p.id = $2`,
    [organizationId, personId],
  );
}

/**
 * Make the organization have met the candidate: one of its jobs drew them (a
 * card the sweep released unanswered). The candidate room opens, and a pool
 * add and shortlist accept, only such a candidate. The card rides the
 * organization's oldest job that every staff member sees, or a draft job made
 * for it when the organization has none yet.
 */
export async function surfaceCandidate(organizationId: string, personId: string): Promise<void> {
  await withDb(async (client) => {
    const existing = await client.query<{ id: string }>(
      `SELECT id FROM jobs WHERE organization_id = $1 AND NOT assignee_only
       ORDER BY created_at LIMIT 1`,
      [organizationId],
    );
    let jobId = existing.rows[0]?.id;
    if (jobId === undefined) {
      const created = await client.query<{ id: string }>(
        `INSERT INTO jobs (organization_id, title, posting) VALUES ($1, $2, $3) RETURNING id`,
        [
          organizationId,
          "Drawn Job",
          JSON.stringify({
            schemaVersion: JOB_POSTING_VERSION,
            title: "Drawn Job",
            description: "E2E job that drew the candidates.",
            hiringOrganization: { name: "matchwire" },
          }),
        ],
      );
      jobId = created.rows[0]?.id;
    }
    if (jobId === undefined) throw new Error("surfacing job seed failed");
    await client.query(
      `INSERT INTO match_cards (person_id, job_id, organization_id, round, position, released_at)
       VALUES ($1, $2, $3, 1, 0, now())`,
      [personId, jobId, organizationId],
    );
  });
}
