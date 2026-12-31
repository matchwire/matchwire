import { defineConfig, devices } from "@playwright/test";
import {
  calendarLaneCommand,
  E2E_CALENDAR_CONNECTOR_MADE_UP,
  E2E_CALENDAR_CONNECTOR_UNSET,
  E2E_CALENDAR_PROVIDER_RECORD,
} from "./helpers/calendar-connector";
import {
  E2E_BRAND_PORT,
  E2E_BRAND_WIRE,
  E2E_CALENDAR_PORT,
  E2E_DATABASE_URL,
  E2E_LEGAL_DATABASE_URL,
  E2E_LEGAL_PORT,
  E2E_NOPIN_DATABASE_URL,
  E2E_NOPIN_PORT,
  E2E_ORG_SIGNUP_DATABASE_URL,
  E2E_ORG_SIGNUP_PORT,
  E2E_PORT,
  E2E_SECOND_COLUMN,
  E2E_SECOND_DATABASE_URL,
  E2E_SECOND_PORT,
} from "./helpers/db";
import { E2E_DEPLOYMENT_PRODUCTION } from "./helpers/deployment";
import { E2E_EMBEDDING_MODEL, E2E_EMBEDDINGS_PORT } from "./helpers/embeddings";
import { releaseIdleSocketsBeforeTheServerCloses } from "./helpers/idle-socket";
import { laneBudget } from "./helpers/lane-budget";
import { E2E_OUTBOUND_CLOSED } from "./helpers/outbound";
import { E2E_STORAGE_UNSET } from "./helpers/storage";

// End-to-end suite (ADR-0057). Playwright drives a real browser against the
// app, which runs against a DEDICATED e2e database (helpers/db.ts) — so the
// server is always started fresh here, never reused from `just dev` (a dev
// server points at the dev database and would corrupt the assertions; stop
// `just dev` before `just test-e2e` if the port is busy).
//
// The `bootstrap` project runs first and proves that sign-in never creates an
// organization implicitly before seeding the shared organization explicitly;
// `bootstrap-second` does the same on the second pinned lane's database.
//
// CI runs the suite against the production bundle:
// `MW_E2E_WEB_SERVER=prod` switches the webServer to `build`'s output via
// the app's own server (port via the PORT env var) so SSR-prod-only
// regressions surface before deployment. Unset (local `just test-e2e`) keeps
// the dev server and HMR.
const useProdWebServer = process.env.MW_E2E_WEB_SERVER === "prod";
const calendarLane = calendarLaneCommand(useProdWebServer);

// The runner loads this file in every worker, which is where the API request
// context's sockets live: a worker lets an idle one go before the web server's
// keep-alive close, so no walk writes a request onto a socket being closed.
releaseIdleSocketsBeforeTheServerCloses();

// How long Playwright waits for one server lane to answer before failing the run.
const WEB_SERVER_BOOT_TIMEOUT_MS = 120_000;

/** What every project of the serial chain's second column carries. */
const secondColumn = {
  metadata: E2E_SECOND_COLUMN,
  use: { ...devices["Desktop Chrome"], baseURL: `http://localhost:${E2E_SECOND_PORT}` },
};

/**
 * Both columns of the serial chain need the same settings except for
 * their ports and databases. The calendar server also starts here and
 * overrides the product link and calendar settings. Each server sets the
 * outbound, storage and deployment pins on its own webServer entry so
 * the pin checks can read each server separately
 * (scripts/e2e-storage-pins.test.mjs, scripts/e2e-deployment-pins.test.mjs).
 */
function pinnedLaneEnv(port: number, databaseUrl: string): Record<string, string> {
  return {
    ...(useProdWebServer ? { PORT: String(port) } : {}),
    // Keep the main suite pinned (BETTER_AUTH_URL also anchors mailed
    // absolute URLs — the deployed-with-SMTP posture). The pinless
    // request-derived-trust face lives on the pinless lane.
    BETTER_AUTH_URL: `http://localhost:${port}`,
    // Exercise request-origin discovery without inheriting a developer's
    // deployed public origin (ADR-0125).
    MW_PUBLIC_WEB_URL: "",
    DATABASE_URL: databaseUrl,
    // The consent step must not exist on this lane: pin the MW_LEGAL_*
    // pairs empty so a dev machine's exported values cannot configure an
    // "unconfigured" arm (ADR-0125 — pin, never inherit).
    MW_LEGAL_TERMS_URL: "",
    MW_LEGAL_TERMS_VERSION: "",
    MW_LEGAL_PRIVACY_URL: "",
    MW_LEGAL_PRIVACY_VERSION: "",
    MW_AUTH_SECRET_CANDIDATE: "e2e-candidate-auth-secret",
    MW_AUTH_SECRET_STAFF: "e2e-staff-auth-secret",
    // The suite's sign-ups assume the mailer-UNCONFIGURED posture (no
    // requireEmailVerification): pin the SMTP pair empty so a dev
    // machine's Mailpit .env cannot leak in and stall every candidate
    // sign-up on verification (ADR-0125).
    MW_SMTP_URL: "",
    MW_SMTP_FROM: "",
    // The phone row's configured face: the log driver sends
    // nothing outward; allowlist/daily-limit pinned so a dev machine's.env cannot flip the
    // select or refuse the journey (ADR-0125).
    MW_SMS_PROVIDER: "log",
    MW_SMS_ALLOWED_COUNTRIES: "JP",
    MW_SMS_DAILY_LIMIT_PER_PERSON: "1000",
    // The notifications tab renders its push column only when VAPID is
    // configured: pin the triple empty so a dev machine's .env cannot
    // flip the rendered state (ADR-0125).
    MW_VAPID_PUBLIC_KEY: "",
    MW_VAPID_PRIVATE_KEY: "",
    MW_VAPID_SUBJECT: "",
    // The connect surfaces render the derived MCP URL / docs links (and the
    // codex snippet embeds the real URL) only when the public origins are
    // configured: pin them empty so a dev machine's .env cannot flip the
    // rendered state (ADR-0125).
    MW_PUBLIC_BACKEND_URL: "",
    MW_PUBLIC_HELP_URL: "",
    MW_PUBLIC_SUPPORT_URL: "",
    MW_PUBLIC_AI_HELP_URL: "",
    MW_PUBLIC_DOCS_URL: "",
    // Both serial columns show the product link on the landing page.
    // The calendar server clears this value. Servers that do not use
    // this helper leave the setting to their environment.
    MW_MARKETING_SITE_URL: "https://matchwire.ai",
    // Free-word search embeds the query at request time; point the real
    // embed path at the deterministic stub (started in global-setup).
    OPENAI_BASE_URL: `http://127.0.0.1:${E2E_EMBEDDINGS_PORT}`,
    OPENAI_API_KEY: "e2e-stub-key",
    // Pinned, never inherited (ADR-0125): every seeded chunk row records this
    // id, and a dev shell exporting another `EMBEDDING_MODEL` would make the
    // whole seed stale.
    EMBEDDING_MODEL: E2E_EMBEDDING_MODEL,
    // Pin the Anthropic seams for application drafts and natural-language
    // query interpretation at the stub's 404 face so every call degrades
    // instantly and deterministically (a 4xx
    // is non-retryable; a refused port would ride the SDK's ~6s retry
    // backoff and outlast 5s expect timeouts). No real LLM call, no
    // network, no dev-machine ANTHROPIC_API_KEY leaking in via the
    // repo-root .env (vite loads it with `??=`, so these shell-set
    // values win).
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${E2E_EMBEDDINGS_PORT}`,
    ANTHROPIC_API_KEY: "e2e-stub-key",
    // The calendar integration must not exist on this lane: its specs
    // walk the connections tab's unavailable face (ADR-0125 — pin, never
    // inherit). The configured face lives on the calendar lane.
    ...E2E_CALENDAR_CONNECTOR_UNSET,
    // The social-absence face expects the env-unset posture: pin every
    // candidate OAuth pair empty (reads as unconfigured) so an
    // operator's local .env cannot leak provider buttons into /signin.
    MW_OAUTH_GOOGLE_CLIENT_ID: "",
    MW_OAUTH_GOOGLE_CLIENT_SECRET: "",
    MW_OAUTH_FACEBOOK_CLIENT_ID: "",
    MW_OAUTH_FACEBOOK_CLIENT_SECRET: "",
    MW_OAUTH_LINKEDIN_CLIENT_ID: "",
    MW_OAUTH_LINKEDIN_CLIENT_SECRET: "",
  };
}

export default defineConfig({
  testDir: "./tests",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  // The late serial journeys walk one-way doors inside their own run: `org`
  // and `staff-auth` move the sole organization's ADMIN SET past the
  // last-admin guard, `consent` and `mutual-band` write append-only consent
  // records that only a TRUNCATE resets, and `deletion` erases persons.
  // Retrying re-enters those walks in the state they just created, which
  // cannot reproduce the original attempt — so fail once and retain
  // diagnostic artifacts.
  retries: 0,
  // Both timeouts come from one lane budget (helpers/lane-budget.ts holds the
  // rationale); the prod arguments are Playwright's own defaults, so CI's
  // behavior is unchanged.
  expect: { timeout: laneBudget(5_000, useProdWebServer) },
  timeout: laneBudget(30_000, useProdWebServer),
  // Print failure details and totals before artifact upload so the job log alone can
  // explain a failure.
  reporter: process.env.CI ? [["line"], ["./helpers/e2e-failure-summary.ts"]] : "list",
  use: {
    baseURL: `http://localhost:${E2E_PORT}`,
    // Ordinary journeys follow the English catalog; a spec that reads another locale sets its own.
    locale: "en-US",
    screenshot: "only-on-failure",
    // With retries pinned to 0, `on-first-retry` would never fire — in CI
    // the failure trace is the primary diagnostic (uploaded as an artifact
    // by e2e.yml), so retain it on failure there; locally keep the cheap
    // default (a local failure is re-runnable interactively).
    trace: process.env.CI ? "retain-on-failure" : "on-first-retry",
  },
  globalSetup: "./global-setup.ts",
  projects: [
    {
      // Use the server without a configured auth URL to test request-derived origins in
      // both realms. Isolate its data from the other sign-in flows.
      name: "signin-origin",
      testMatch: /signin-origin\.spec\.ts/,
      fullyParallel: false,
      use: {
        ...devices["Desktop Chrome"],
        baseURL: `http://localhost:${E2E_NOPIN_PORT}`,
      },
    },
    {
      // Run after sign-in because both projects share the server and database. The
      // missing SMS provider must hide phone settings.
      name: "settings-phone-degrade",
      testMatch: /settings-phone-degrade\.spec\.ts/,
      dependencies: ["signin-origin"],
      fullyParallel: false,
      use: {
        ...devices["Desktop Chrome"],
        baseURL: `http://localhost:${E2E_NOPIN_PORT}`,
      },
    },
    {
      // Test the custom brand through computed styles on an isolated server. Visual
      // baselines use the default brand.
      name: "brand",
      testMatch: /tests\/brand\.spec\.ts/,
      fullyParallel: false,
      use: {
        ...devices["Desktop Chrome"],
        baseURL: `http://localhost:${E2E_BRAND_PORT}`,
      },
    },
    {
      // Signup creates organizations. Use a separate database to preserve the
      // single-organization assumptions of other projects.
      name: "org-signup",
      testMatch: /tests\/org-signup\.spec\.ts/,
      fullyParallel: false,
      use: {
        ...devices["Desktop Chrome"],
        baseURL: `http://localhost:${E2E_ORG_SIGNUP_PORT}`,
      },
    },
    {
      // The magic-link tests share the org-signup server and database.
      // The server's mailer configuration makes the entry visible.
      // This project runs after org-signup to avoid racing its setup.
      // The test seeds the link directly. Verification sends no mail, so the
      // dummy SMTP server stays idle.
      name: "signin-magic-link",
      // This server also enables the password reset and self sign-up pages.
      // The public-job acceptance walk registers through the magic link, so
      // it rides here too.
      testMatch:
        /tests\/(signin-magic-link|entrance-catalog-signup-lane|entrance-cls-signup-lane|public-job-acceptance)\.spec\.ts/,
      dependencies: ["org-signup"],
      fullyParallel: false,
      use: {
        ...devices["Desktop Chrome"],
        baseURL: `http://localhost:${E2E_ORG_SIGNUP_PORT}`,
      },
    },
    {
      // Use the server with configured legal documents and SMS delivery to exercise the
      // first session in order.
      name: "legal",
      testMatch: /tests\/legal-acceptance\.spec\.ts/,
      fullyParallel: false,
      use: {
        ...devices["Desktop Chrome"],
        baseURL: `http://localhost:${E2E_LEGAL_PORT}`,
      },
    },
    {
      // The calendar lane: its webServer (last entry below) is the only one
      // booted with a calendar connector client — made-up values — so the
      // availability calendars' read of a connected person's external events
      // exists here and nowhere else. The walk signs in its own person on
      // the pinned lane's database, which `bootstrap` has given its
      // organization; it writes that person's rows, and for the decision
      // panel's walk its own published jobs, their candidates and slots in that
      // organization, as the parallel `chromium` specs do, before the serial
      // chain's first column (`job-lifecycle` waits for it).
      name: "calendar-connected",
      testMatch: /tests\/calendar-connected\.spec\.ts/,
      dependencies: ["bootstrap"],
      fullyParallel: false,
      use: {
        ...devices["Desktop Chrome"],
        baseURL: `http://localhost:${E2E_CALENDAR_PORT}`,
      },
    },
    {
      name: "bootstrap",
      testMatch: /bootstrap\.spec\.ts/,
      fullyParallel: false,
      use: { ...devices["Desktop Chrome"] },
    },
    {
      name: "chromium",
      testIgnore: [
        // The VRT lane (ADR-0097 layer ④) lives under tests/vrt/
        // with its own config (playwright.vrt.config.ts) — never part of
        // the e2e suite or its DB-backed global-setup.
        /tests\/vrt\//,
        // The axe lane shares VRT's deterministic seed/session inventory and
        // runs only through playwright.axe.config.ts.
        /tests\/axe\//,
        // The signin-origin project has its own server and database so it
        // can exercise sign-in without a pinned origin.
        /signin-origin\.spec\.ts/,
        // The phone-degrade face runs on the same pinless lane.
        /settings-phone-degrade\.spec\.ts/,
        // The brand lane runs against its own MW_BRAND_WIRE-configured
        // webServer (the brand project above), never the pinned one.
        /tests\/brand\.spec\.ts/,
        // The org-signup lane runs against its own flag-enabled
        // webServer + database (the org-signup project above).
        /tests\/org-signup\.spec\.ts/,
        // The magic-link walk runs on the org-signup lane's mailer-configured
        // server (the signin-magic-link project above), never the pinned one.
        /tests\/signin-magic-link\.spec\.ts/,
        /tests\/entrance-catalog-signup-lane\.spec\.ts/,
        /tests\/entrance-cls-signup-lane\.spec\.ts/,
        /tests\/public-job-acceptance\.spec\.ts/,
        // The legal-consent walk runs against its own
        // MW_LEGAL_*-configured webServer (the legal project above).
        /tests\/legal-acceptance\.spec\.ts/,
        // The calendar walk runs against its own connector-configured
        // webServer (the calendar-connected project above).
        /tests\/calendar-connected\.spec\.ts/,
        /bootstrap\.spec\.ts/,
        /tests\/job-lifecycle\.spec\.ts/,
        /intent\.spec\.ts/,
        /search\.spec\.ts/,
        /verification\.spec\.ts/,
        /pools\.spec\.ts/,
        /applications\.spec\.ts/,
        /tests\/reports\.spec\.ts/,
        /ready\.spec\.ts/,
        /engagements\.spec\.ts/,
        /tests\/settings\.spec\.ts/,
        /conversations\.spec\.ts/,
        /pipeline\.spec\.ts/,
        /app-shell\.spec\.ts/,
        /messages-inbox\.spec\.ts/,
        /i18n-final\.spec\.ts/,
        /decisions-staff\.spec\.ts/,
        /tests\/report\.spec\.ts/,
        /org-settings\.spec\.ts/,
        /company-conflict\.spec\.ts/,
        /evaluation-requests\.spec\.ts/,
        /staff-home\.spec\.ts/,
        /r12-walk\.spec\.ts/,
        /org\.spec\.ts/,
        /staff-auth\.spec\.ts/,
        /staff-sso\.spec\.ts/,
        /realm-gates\.spec\.ts/,
        /consent\.spec\.ts/,
        /mutual-band\.spec\.ts/,
        /decisions-match\.spec\.ts/,
        /decisions-matched\.spec\.ts/,
        /deletion\.spec\.ts/,
      ],
      dependencies: ["bootstrap"],
      use: { ...devices["Desktop Chrome"] },
    },
    // ── The serial chain, in two columns ────────────────────────────────────
    //
    // The projects below each own state that is global to a database: one
    // truncates the jobs table, one counts every published job, several move
    // the sole organization's admin set, the last ones create a second
    // organization and erase persons. They cannot run beside one another on
    // one database, so they are chained by `dependencies` — in TWO chains,
    // each on its own database and its own server:
    //
    //   first column   the pinned lane, behind `chromium` and
    //                  `calendar-connected`: job-lifecycle → verification →
    //                  pools → applications → reports → ready → pipeline →
    //                  app-shell → messages-inbox → i18n-final →
    //                  decisions-staff → report → org-settings →
    //                  (company-conflict, evaluation-requests) →
    //                  decisions-matched
    //   second column  the second pinned lane (helpers/db.ts), behind its own
    //                  `bootstrap-second`: interest → search → engagements →
    //                  settings → conversations → staff-home → r12-walk →
    //                  org → staff-auth → staff-sso → realm-gates → consent →
    //                  mutual-band → decisions-match → deletion
    //
    // The runner starts every project of one dependency depth together and
    // waits for all of them before the next depth, so one project of each
    // column runs at a time, one per worker. No project depends on the other
    // column: a failed test in one leaves the other running to its end (a
    // worker that dies outright still stops every later depth).
    //
    // One project reads a row an earlier project wrote, beyond the
    // organization `bootstrap` seeds (the eighth point below). The rest of
    // what the order carries is "nobody before me on this database has left
    // X", each met by the project that first needs it:
    //
    //   1. The talent pool is empty.
    //   2. The organization has no admin.
    //   3. The organization has no pending invitation.
    //   4. The organization is the only one: `consent`, `mutual-band` and
    //      `decisions-match` are the projects that add more, and they sit
    //      behind every sole-organization sign-in of their column.
    //   5. `deletion` is the last project on its database.
    //   6. `search` counts the published jobs in its frame exactly, so it runs
    //      before `r12-walk`, which leaves one there.
    //   7. `messages-inbox` reaches its row within a bounded number of Tab
    //      presses, so the organization's threads are still few when it runs.
    //   8. `decisions-matched` opens the organization's decision log and reads
    //      its list, which is drawn only when the log holds a record. It
    //      writes none; the record is the colleague's selection record
    //      `evaluation-requests` seeds, which stays readable while that
    //      colleague's membership does. So `decisions-matched` runs on the
    //      database `evaluation-requests` ran on, after it.
    //
    // The eighth is why the two named
    // projects share a column. A project may change column or place only
    // where all eight stay true; within that, which column it sits in is a
    // matter of balancing the two — a depth lasts as long as the longer of
    // its two projects.
    {
      // The posting journey truncates the organization-wide jobs table for its
      // empty-list arm, so it must run serially after every parallel spec
      // that seeds published jobs. The calendar walk shares this database
      // and signs its own member in: the first column starts behind it too.
      name: "job-lifecycle",
      testMatch: /tests\/job-lifecycle\.spec\.ts/,
      dependencies: ["chromium", "calendar-connected"],
      fullyParallel: false,
      use: { ...devices["Desktop Chrome"] },
    },
    {
      // The verification journey seeds persons and an organization membership
      // directly, so it runs in its own serial project.
      name: "verification",
      testMatch: /verification\.spec\.ts/,
      dependencies: ["job-lifecycle"],
      fullyParallel: false,
      use: { ...devices["Desktop Chrome"] },
    },
    {
      // The talent-pool journey seeds persons and a published job directly,
      // so it runs in its own serial project.
      name: "pools",
      testMatch: /pools\.spec\.ts/,
      dependencies: ["verification"],
      fullyParallel: false,
      use: { ...devices["Desktop Chrome"] },
    },
    {
      // The application journey seeds a published job directly and reads that
      // job's view records as empty, so it runs in its own serial project,
      // before `app-shell` opens the unfiltered search.
      name: "applications",
      testMatch: /applications\.spec\.ts/,
      dependencies: ["pools"],
      fullyParallel: false,
      use: { ...devices["Desktop Chrome"] },
    },
    {
      // The candidate report journey seeds published jobs and backdated
      // candidacies directly, so it runs in its own serial project.
      name: "reports",
      testMatch: /tests\/reports\.spec\.ts/,
      dependencies: ["applications"],
      fullyParallel: false,
      use: { ...devices["Desktop Chrome"] },
    },
    {
      // The onboarding-final journey writes profile work entries and stamps
      // persons.onboarded_at, so it runs in its own serial project.
      name: "ready",
      testMatch: /ready\.spec\.ts/,
      dependencies: ["reports"],
      fullyParallel: false,
      use: { ...devices["Desktop Chrome"] },
    },
    {
      // The employer pipeline journey seeds jobs, requisitions, candidacies
      // and interview slots directly, so it runs in its own serial project.
      name: "pipeline",
      testMatch: /pipeline\.spec\.ts/,
      dependencies: ["ready"],
      fullyParallel: false,
      use: { ...devices["Desktop Chrome"] },
    },
    {
      // The app-shell journey walks navigation, the theme and realm switching
      // in both realms' shells, and opens the candidate search with no
      // filter, which stamps a view on the newest published jobs — so it
      // stays serial, behind `applications`.
      name: "app-shell",
      testMatch: /app-shell\.spec\.ts/,
      dependencies: ["pipeline"],
      fullyParallel: false,
      use: { ...devices["Desktop Chrome"] },
    },
    {
      // The employer message-inbox journey seeds threads and messages
      // directly, so it runs in its own serial project.
      name: "messages-inbox",
      testMatch: /messages-inbox\.spec\.ts/,
      dependencies: ["app-shell"],
      fullyParallel: false,
      use: { ...devices["Desktop Chrome"] },
    },
    {
      // The final i18n acceptance shares one fixture across four
      // locales and both auth realms. Keep it serial, after the inbox seed
      // journey and before the staff-decision seed journey.
      name: "i18n-final",
      testMatch: /i18n-final\.spec\.ts/,
      dependencies: ["messages-inbox"],
      fullyParallel: false,
      use: { ...devices["Desktop Chrome"] },
    },
    {
      // The staff inline-decision journey seeds jobs, candidacies, interview
      // slots and availability directly and walks the signed-in member's
      // decision queue, so it runs in its own serial project.
      name: "decisions-staff",
      testMatch: /decisions-staff\.spec\.ts/,
      dependencies: ["i18n-final"],
      fullyParallel: false,
      use: { ...devices["Desktop Chrome"] },
    },
    {
      // The employer report journey truncates the organization-wide jobs table for
      // its day-one arm, so it runs after every suite on this database whose
      // seeds need live jobs.
      name: "report",
      testMatch: /tests\/report\.spec\.ts/,
      dependencies: ["decisions-staff"],
      fullyParallel: false,
      use: { ...devices["Desktop Chrome"] },
    },
    {
      // The org-settings journey seeds webhook endpoints, API
      // credentials, and availability slots directly, and briefly holds an
      // admin seat (demoted back in-suite) — its own serial project.
      name: "org-settings",
      testMatch: /org-settings\.spec\.ts/,
      dependencies: ["report"],
      fullyParallel: false,
      use: { ...devices["Desktop Chrome"] },
    },
    {
      // The two-tab company-profile conflict walk writes the sole seeded
      // organization's company profile, which the org-settings journey also
      // writes and asserts on — its own serial project, sequenced after it.
      name: "company-conflict",
      testMatch: /company-conflict\.spec\.ts/,
      dependencies: ["org-settings"],
      fullyParallel: false,
      use: { ...devices["Desktop Chrome"] },
    },
    {
      // The evaluation-request journey seeds an evaluator-role
      // membership + request items directly — its own serial project, at
      // the same depth as `company-conflict`.
      name: "evaluation-requests",
      testMatch: /evaluation-requests\.spec\.ts/,
      dependencies: ["org-settings"],
      fullyParallel: false,
      use: { ...devices["Desktop Chrome"] },
    },
    {
      // The company's matched candidates: seeds standing match
      // cards on jobs the signed-in owner holds and reads the organization's
      // ledger counts and its shared decision log, so it runs in its own
      // serial project. It closes the first column, behind
      // `evaluation-requests`, whose colleague's record is the row that makes
      // the log's list render (the eighth point above).
      name: "decisions-matched",
      testMatch: /decisions-matched\.spec\.ts/,
      dependencies: ["evaluation-requests"],
      fullyParallel: false,
      use: { ...devices["Desktop Chrome"] },
    },
    {
      // The second column's own `bootstrap`: the same spec against the
      // second pinned lane, so that database too gets its organization from
      // the explicit seed after the no-organization sign-in is proven on it.
      name: "bootstrap-second",
      testMatch: /bootstrap\.spec\.ts/,
      fullyParallel: false,
      ...secondColumn,
    },
    {
      // The `/intent` deep link's redirect, walked by one signed-up person.
      // It opens the second column beside `chromium`.
      name: "interest",
      testMatch: /intent\.spec\.ts/,
      dependencies: ["bootstrap-second"],
      fullyParallel: false,
      ...secondColumn,
    },
    {
      // The discovery journey seeds published jobs and chunks directly and
      // counts every published job in its frame, so it runs in its own
      // serial project, before any project that leaves one there.
      name: "search",
      testMatch: /search\.spec\.ts/,
      dependencies: ["interest"],
      fullyParallel: false,
      ...secondColumn,
    },
    {
      // The engagement-ledger journey seeds candidacies, scout threads, and
      // mutual pairs directly, so it runs in its own serial project.
      name: "engagements",
      testMatch: /engagements\.spec\.ts/,
      dependencies: ["search"],
      fullyParallel: false,
      ...secondColumn,
    },
    {
      // The settings-shell journey writes availability slots and intent
      // signals for its own candidates, so it runs in its own serial project.
      name: "settings",
      testMatch: /tests\/settings\.spec\.ts/,
      dependencies: ["engagements"],
      fullyParallel: false,
      ...secondColumn,
    },
    {
      // The conversation-inbox journey seeds threads and messages directly, so it
      // runs in its own serial project.
      name: "conversations",
      testMatch: /conversations\.spec\.ts/,
      dependencies: ["settings"],
      fullyParallel: false,
      ...secondColumn,
    },
    {
      // staff-home seeds organization-wide board data and mirrors the
      // organization-wide published-job predicate, so it runs in its own
      // serial project.
      name: "staff-home",
      testMatch: /staff-home\.spec\.ts/,
      dependencies: ["conversations"],
      fullyParallel: false,
      ...secondColumn,
    },
    {
      // The R12 cross-surface walk crosses the employer lane in ONE session
      // (room → match row → candidate room → Interested → shortlist) and leaves
      // an organization-wide watchlist membership and a published job
      // behind, so it runs in its own serial project, after `search`.
      name: "r12-walk",
      testMatch: /r12-walk\.spec\.ts/,
      dependencies: ["staff-home"],
      fullyParallel: false,
      ...secondColumn,
    },
    {
      // The organization settings journey seeds memberships directly. The
      // member list is organization-global, so it runs in its own serial project.
      name: "org",
      testMatch: /org\.spec\.ts/,
      dependencies: ["r12-walk"],
      // The two journeys share the sole organization's ADMIN SET (the last-admin
      // guard is organization-global), so they must not interleave.
      fullyParallel: false,
      ...secondColumn,
    },
    {
      // The staff-realm journey invites and accepts staff accounts and
      // registers TOTP/passkeys — its own serial project with its own seed
      // (it shares the sole organization's ADMIN SET with the org journey).
      name: "staff-auth",
      testMatch: /staff-auth\.spec\.ts/,
      dependencies: ["org"],
      fullyParallel: false,
      ...secondColumn,
    },
    {
      // Tenant-IdP SSO: the /org/auth registration surface and the
      // /org/signin email-first routing branch (SSO vs password fallback).
      // Seeds an admin membership directly on the sole organization, so it stays
      // serial next to its staff-auth neighbor.
      name: "staff-sso",
      testMatch: /staff-sso\.spec\.ts/,
      dependencies: ["staff-auth"],
      fullyParallel: false,
      ...secondColumn,
    },
    {
      // The realm-gate sweep uses fresh contexts to hit every
      // face's representatives by URL, plus the organization-global 2FA flag
      // (flipped ON via UI, cleared in-suite) — its own serial project.
      name: "realm-gates",
      testMatch: /realm-gates\.spec\.ts/,
      dependencies: ["staff-sso"],
      fullyParallel: false,
      ...secondColumn,
    },
    {
      // The consent journey seeds a second organization directly, which would
      // break earlier suites' sole-organization assumptions. It therefore runs after
      // suites that use grantee directories or organization-global lists.
      name: "consent",
      testMatch: /consent\.spec\.ts/,
      dependencies: ["realm-gates"],
      fullyParallel: false,
      ...secondColumn,
    },
    {
      // The mutual-band journey seeds a cross-organization counterpart in a second
      // organization (traceless-denial arm), which would break every
      // sole-organization candidate sign-in running beside it — the consent
      // posture: late serial, sweep-before, delete-own-org-after.
      name: "mutual-band",
      testMatch: /mutual-band\.spec\.ts/,
      dependencies: ["consent"],
      fullyParallel: false,
      ...secondColumn,
    },
    {
      // The match-round walks seed one company per matched job —
      // organizations that stay in the database (their exposure rows
      // are capture), so the file runs after every suite on it that reads the
      // organization set: the sole-organization sign-ins and the
      // `bootstrap-admin` walk (staff-auth), the consent/mutual-band posture.
      // Deletion still closes the column after it.
      name: "decisions-match",
      testMatch: /decisions-match\.spec\.ts/,
      dependencies: ["mutual-band"],
      fullyParallel: false,
      ...secondColumn,
    },
    {
      // The deletion journey erases persons and owns the
      // organization-global admin set for the last-admin refusal — strictly the
      // LAST project of its column: it deletes only identities it seeded, but
      // sweeps consent's and mutual-band's leftover second orgs (sole-organization
      // sign-in) and the leftover memberships, so nothing may assert after it
      // on that database.
      name: "deletion",
      testMatch: /deletion\.spec\.ts/,
      dependencies: ["decisions-match"],
      fullyParallel: false,
      ...secondColumn,
    },
  ],
  webServer: [
    {
      // prod: the built server bundle under apps/web/server.ts (`@matchwire/web`'s
      // `start` — NODE_ENV=production, port from the PORT env below); e2e.yml
      // builds the bundle in a prior step. Default: the dev server, unchanged.
      command: useProdWebServer
        ? "pnpm --filter @matchwire/web start"
        : `pnpm --filter @matchwire/web dev --port ${E2E_PORT}`,
      url: `http://localhost:${E2E_PORT}`,
      reuseExistingServer: false,
      timeout: WEB_SERVER_BOOT_TIMEOUT_MS,
      // Include server output so unexpected development reloads remain visible alongside
      // browser failures.
      stdout: "pipe",
      env: {
        ...pinnedLaneEnv(E2E_PORT, E2E_DATABASE_URL),
        // A fetch to a host that is not loopback is refused at once
        // (helpers/outbound.ts).
        ...E2E_OUTBOUND_CLOSED,
        ...E2E_STORAGE_UNSET,
        ...E2E_DEPLOYMENT_PRODUCTION,
      },
    },
    {
      // The second pinned lane: the pinned entry's environment on its own
      // port and its own port-keyed database (helpers/db.ts). The serial
      // chain's second column runs here.
      command: useProdWebServer
        ? "pnpm --filter @matchwire/web start"
        : `pnpm --filter @matchwire/web dev --port ${E2E_SECOND_PORT}`,
      url: `http://localhost:${E2E_SECOND_PORT}`,
      reuseExistingServer: false,
      timeout: WEB_SERVER_BOOT_TIMEOUT_MS,
      stdout: "pipe",
      env: {
        ...pinnedLaneEnv(E2E_SECOND_PORT, E2E_SECOND_DATABASE_URL),
        ...E2E_OUTBOUND_CLOSED,
        ...E2E_STORAGE_UNSET,
        ...E2E_DEPLOYMENT_PRODUCTION,
      },
    },
    {
      // Leave the auth URL unset so the server derives its public origin from the
      // request. Use a dedicated port and database.
      command: useProdWebServer
        ? "pnpm --filter @matchwire/web start"
        : `pnpm --filter @matchwire/web dev --port ${E2E_NOPIN_PORT}`,
      url: `http://localhost:${E2E_NOPIN_PORT}`,
      reuseExistingServer: false,
      timeout: WEB_SERVER_BOOT_TIMEOUT_MS,
      stdout: "pipe",
      env: {
        ...(useProdWebServer ? { PORT: String(E2E_NOPIN_PORT) } : {}),
        // Playwright merges process.env under this block and `just` recipes
        // auto-load the repo .env — an operator's local pin would silently
        // re-pin this lane. Empty string reads as unset on better-auth's
        // `env.BETTER_AUTH_URL || …` chain, so this stays pinless everywhere.
        BETTER_AUTH_URL: "",
        DATABASE_URL: E2E_NOPIN_DATABASE_URL,
        // The consent step must not exist on this lane: pin the MW_LEGAL_*
        // pairs empty so a dev machine's exported values cannot configure an
        // "unconfigured" arm (ADR-0125 — pin, never inherit).
        MW_LEGAL_TERMS_URL: "",
        MW_LEGAL_TERMS_VERSION: "",
        MW_LEGAL_PRIVACY_URL: "",
        MW_LEGAL_PRIVACY_VERSION: "",
        MW_AUTH_SECRET_CANDIDATE: "e2e-candidate-auth-secret",
        MW_AUTH_SECRET_STAFF: "e2e-staff-auth-secret",
        // Same mailer-unset pin as the pinned entry.
        MW_SMTP_URL: "",
        MW_SMTP_FROM: "",
        // The phone row must not exist on this lane: pin the SMS provider
        // empty so a dev machine's .env cannot configure it (ADR-0125).
        MW_SMS_PROVIDER: "",
        // Same VAPID-unset pin as the pinned entry.
        MW_VAPID_PUBLIC_KEY: "",
        MW_VAPID_PRIVATE_KEY: "",
        MW_VAPID_SUBJECT: "",
        // The connect surfaces render the derived MCP URL / docs links (and the
        // codex snippet embeds the real URL) only when the public origins are
        // configured: pin them empty so a dev machine's .env cannot flip the
        // rendered state (ADR-0125).
        MW_PUBLIC_BACKEND_URL: "",
        MW_PUBLIC_WEB_URL: "",
        MW_PUBLIC_HELP_URL: "",
        MW_PUBLIC_SUPPORT_URL: "",
        MW_PUBLIC_AI_HELP_URL: "",
        MW_PUBLIC_DOCS_URL: "",
        OPENAI_BASE_URL: `http://127.0.0.1:${E2E_EMBEDDINGS_PORT}`,
        OPENAI_API_KEY: "e2e-stub-key",
        // Pinned, never inherited (ADR-0125): every seeded chunk row records this
        // id, and a dev shell exporting another `EMBEDDING_MODEL` would make the
        // whole seed stale.
        EMBEDDING_MODEL: E2E_EMBEDDING_MODEL,
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${E2E_EMBEDDINGS_PORT}`,
        ANTHROPIC_API_KEY: "e2e-stub-key",
        ...E2E_OUTBOUND_CLOSED,
        ...E2E_STORAGE_UNSET,
        ...E2E_DEPLOYMENT_PRODUCTION,
      },
    },
    {
      // Limit brand overrides to this server. The anonymous style guide needs no shared
      // fixture changes.
      command: useProdWebServer
        ? "pnpm --filter @matchwire/web start"
        : `pnpm --filter @matchwire/web dev --port ${E2E_BRAND_PORT}`,
      url: `http://localhost:${E2E_BRAND_PORT}`,
      reuseExistingServer: false,
      timeout: WEB_SERVER_BOOT_TIMEOUT_MS,
      stdout: "pipe",
      env: {
        ...(useProdWebServer ? { PORT: String(E2E_BRAND_PORT) } : {}),
        MW_BRAND_WIRE: E2E_BRAND_WIRE,
        BETTER_AUTH_URL: `http://localhost:${E2E_BRAND_PORT}`,
        DATABASE_URL: E2E_DATABASE_URL,
        // The consent step must not exist on this lane: pin the MW_LEGAL_*
        // pairs empty so a dev machine's exported values cannot configure an
        // "unconfigured" arm (ADR-0125 — pin, never inherit).
        MW_LEGAL_TERMS_URL: "",
        MW_LEGAL_TERMS_VERSION: "",
        MW_LEGAL_PRIVACY_URL: "",
        MW_LEGAL_PRIVACY_VERSION: "",
        MW_AUTH_SECRET_CANDIDATE: "e2e-candidate-auth-secret",
        MW_AUTH_SECRET_STAFF: "e2e-staff-auth-secret",
        // Same mailer-unset pin as the pinned entry.
        MW_SMTP_URL: "",
        MW_SMTP_FROM: "",
        // The phone row must not exist on this lane: pin the SMS provider
        // empty so a dev machine's .env cannot configure it (ADR-0125).
        MW_SMS_PROVIDER: "",
        // Same VAPID-unset pin as the pinned entry.
        MW_VAPID_PUBLIC_KEY: "",
        MW_VAPID_PRIVATE_KEY: "",
        MW_VAPID_SUBJECT: "",
        // The connect surfaces render the derived MCP URL / docs links (and the
        // codex snippet embeds the real URL) only when the public origins are
        // configured: pin them empty so a dev machine's .env cannot flip the
        // rendered state (ADR-0125).
        MW_PUBLIC_BACKEND_URL: "",
        MW_PUBLIC_WEB_URL: "",
        MW_PUBLIC_HELP_URL: "",
        MW_PUBLIC_SUPPORT_URL: "",
        MW_PUBLIC_AI_HELP_URL: "",
        MW_PUBLIC_DOCS_URL: "",
        OPENAI_BASE_URL: `http://127.0.0.1:${E2E_EMBEDDINGS_PORT}`,
        OPENAI_API_KEY: "e2e-stub-key",
        // Pinned, never inherited (ADR-0125): every seeded chunk row records this
        // id, and a dev shell exporting another `EMBEDDING_MODEL` would make the
        // whole seed stale.
        EMBEDDING_MODEL: E2E_EMBEDDING_MODEL,
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${E2E_EMBEDDINGS_PORT}`,
        ANTHROPIC_API_KEY: "e2e-stub-key",
        ...E2E_OUTBOUND_CLOSED,
        ...E2E_STORAGE_UNSET,
        ...E2E_DEPLOYMENT_PRODUCTION,
      },
    },
    {
      // Enable self-signup only for the relevant projects so the disabled path is still
      // exercised. The tests supply tokens without relying on successful mail delivery.
      command: useProdWebServer
        ? "pnpm --filter @matchwire/web start"
        : `pnpm --filter @matchwire/web dev --port ${E2E_ORG_SIGNUP_PORT}`,
      url: `http://localhost:${E2E_ORG_SIGNUP_PORT}`,
      reuseExistingServer: false,
      timeout: WEB_SERVER_BOOT_TIMEOUT_MS,
      stdout: "pipe",
      env: {
        ...(useProdWebServer ? { PORT: String(E2E_ORG_SIGNUP_PORT) } : {}),
        MW_ORG_SELF_SIGNUP: "true",
        MW_SMTP_URL: "smtp://127.0.0.1:1",
        MW_SMTP_FROM: "matchwire <auth@example.test>",
        // The phone row must not exist on this lane: pin the SMS provider
        // empty so a dev machine's .env cannot configure it (ADR-0125).
        MW_SMS_PROVIDER: "",
        // Same VAPID-unset pin as the pinned entry.
        MW_VAPID_PUBLIC_KEY: "",
        MW_VAPID_PRIVATE_KEY: "",
        MW_VAPID_SUBJECT: "",
        // The connect surfaces render the derived MCP URL / docs links (and the
        // codex snippet embeds the real URL) only when the public origins are
        // configured: pin them empty so a dev machine's .env cannot flip the
        // rendered state (ADR-0125).
        MW_PUBLIC_BACKEND_URL: "",
        MW_PUBLIC_WEB_URL: "",
        MW_PUBLIC_HELP_URL: "",
        MW_PUBLIC_SUPPORT_URL: "",
        MW_PUBLIC_AI_HELP_URL: "",
        MW_PUBLIC_DOCS_URL: "",
        BETTER_AUTH_URL: `http://localhost:${E2E_ORG_SIGNUP_PORT}`,
        DATABASE_URL: E2E_ORG_SIGNUP_DATABASE_URL,
        // The consent step must not exist on this lane: pin the MW_LEGAL_*
        // pairs empty so a dev machine's exported values cannot configure an
        // "unconfigured" arm (ADR-0125 — pin, never inherit).
        MW_LEGAL_TERMS_URL: "",
        MW_LEGAL_TERMS_VERSION: "",
        MW_LEGAL_PRIVACY_URL: "",
        MW_LEGAL_PRIVACY_VERSION: "",
        MW_AUTH_SECRET_CANDIDATE: "e2e-candidate-auth-secret",
        MW_AUTH_SECRET_STAFF: "e2e-staff-auth-secret",
        OPENAI_BASE_URL: `http://127.0.0.1:${E2E_EMBEDDINGS_PORT}`,
        OPENAI_API_KEY: "e2e-stub-key",
        // Pinned, never inherited (ADR-0125): every seeded chunk row records this
        // id, and a dev shell exporting another `EMBEDDING_MODEL` would make the
        // whole seed stale.
        EMBEDDING_MODEL: E2E_EMBEDDING_MODEL,
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${E2E_EMBEDDINGS_PORT}`,
        ANTHROPIC_API_KEY: "e2e-stub-key",
        ...E2E_OUTBOUND_CLOSED,
        ...E2E_STORAGE_UNSET,
        ...E2E_DEPLOYMENT_PRODUCTION,
      },
    },
    {
      // Configure the legal document pairs here so unrelated signup tests do not
      // encounter a consent step. Keep the SMS setup available for subsequent enrollment.
      command: useProdWebServer
        ? "pnpm --filter @matchwire/web start"
        : `pnpm --filter @matchwire/web dev --port ${E2E_LEGAL_PORT}`,
      url: `http://localhost:${E2E_LEGAL_PORT}`,
      reuseExistingServer: false,
      timeout: WEB_SERVER_BOOT_TIMEOUT_MS,
      stdout: "pipe",
      env: {
        ...(useProdWebServer ? { PORT: String(E2E_LEGAL_PORT) } : {}),
        MW_LEGAL_TERMS_URL: "https://legal.example/terms",
        MW_LEGAL_TERMS_VERSION: "rev-initial",
        MW_LEGAL_PRIVACY_URL: "https://legal.example/privacy",
        MW_LEGAL_PRIVACY_VERSION: "rev-initial",
        MW_ORG_SELF_SIGNUP: "true",
        MW_SMTP_URL: "smtp://127.0.0.1:1",
        MW_SMTP_FROM: "matchwire <auth@example.test>",
        // The SMS-2FA sheet's tap: the log driver sends nothing
        // outward; allowlist/daily-limit pinned so a dev machine's .env
        // cannot flip the select or refuse the journey (ADR-0125).
        MW_SMS_PROVIDER: "log",
        MW_SMS_ALLOWED_COUNTRIES: "JP",
        MW_SMS_DAILY_LIMIT_PER_PERSON: "1000",
        // The one configured provider: renders the social button (the
        // register arm's block carries no consent box); never dialed. Deliberately low-entropy values —
        // a plausible-looking dummy trips the secret scan.
        MW_OAUTH_GOOGLE_CLIENT_ID: "dummy",
        MW_OAUTH_GOOGLE_CLIENT_SECRET: "dummy",
        MW_OAUTH_FACEBOOK_CLIENT_ID: "",
        MW_OAUTH_FACEBOOK_CLIENT_SECRET: "",
        MW_OAUTH_LINKEDIN_CLIENT_ID: "",
        MW_OAUTH_LINKEDIN_CLIENT_SECRET: "",
        // Same VAPID-unset pin as the pinned entry.
        MW_VAPID_PUBLIC_KEY: "",
        MW_VAPID_PRIVATE_KEY: "",
        MW_VAPID_SUBJECT: "",
        // The connect surfaces render the derived MCP URL / docs links (and the
        // codex snippet embeds the real URL) only when the public origins are
        // configured: pin them empty so a dev machine's .env cannot flip the
        // rendered state (ADR-0125).
        MW_PUBLIC_BACKEND_URL: "",
        MW_PUBLIC_WEB_URL: "",
        MW_PUBLIC_HELP_URL: "",
        MW_PUBLIC_SUPPORT_URL: "",
        MW_PUBLIC_AI_HELP_URL: "",
        MW_PUBLIC_DOCS_URL: "",
        BETTER_AUTH_URL: `http://localhost:${E2E_LEGAL_PORT}`,
        DATABASE_URL: E2E_LEGAL_DATABASE_URL,
        MW_AUTH_SECRET_CANDIDATE: "e2e-candidate-auth-secret",
        MW_AUTH_SECRET_STAFF: "e2e-staff-auth-secret",
        OPENAI_BASE_URL: `http://127.0.0.1:${E2E_EMBEDDINGS_PORT}`,
        OPENAI_API_KEY: "e2e-stub-key",
        // Pinned, never inherited (ADR-0125): every seeded chunk row records this
        // id, and a dev shell exporting another `EMBEDDING_MODEL` would make the
        // whole seed stale.
        EMBEDDING_MODEL: E2E_EMBEDDING_MODEL,
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${E2E_EMBEDDINGS_PORT}`,
        ANTHROPIC_API_KEY: "e2e-stub-key",
        ...E2E_OUTBOUND_CLOSED,
        ...E2E_STORAGE_UNSET,
        ...E2E_DEPLOYMENT_PRODUCTION,
      },
    },
    {
      // The calendar server shares the first column's database and uses its
      // own port. Clear MW_MARKETING_SITE_URL explicitly: omitting this
      // override would show the inherited product link on the home page.
      // The connector uses fake credentials and serves Google's endpoints
      // locally (helpers/calendar-connector.ts), so these tests reach no
      // external calendar service.
      command: calendarLane.command,
      url: `http://localhost:${E2E_CALENDAR_PORT}`,
      reuseExistingServer: false,
      timeout: WEB_SERVER_BOOT_TIMEOUT_MS,
      stdout: "pipe",
      env: {
        ...pinnedLaneEnv(E2E_CALENDAR_PORT, E2E_DATABASE_URL),
        MW_MARKETING_SITE_URL: "",
        ...calendarLane.env,
        MW_E2E_CALENDAR_PROVIDER_RECORD: E2E_CALENDAR_PROVIDER_RECORD,
        ...E2E_CALENDAR_CONNECTOR_MADE_UP,
        ...E2E_OUTBOUND_CLOSED,
        ...E2E_STORAGE_UNSET,
        ...E2E_DEPLOYMENT_PRODUCTION,
      },
    },
  ],
});
