import { defineConfig, type PlaywrightTestConfig } from "@playwright/test";
import { E2E_DATABASE_URL } from "./helpers/db.ts";
import { E2E_EMBEDDINGS_PORT } from "./helpers/embeddings.ts";
import { releaseIdleSocketsBeforeTheServerCloses } from "./helpers/idle-socket.ts";
import { E2E_OUTBOUND_CLOSED } from "./helpers/outbound.ts";
import { VRT_STORAGE_S3 } from "./helpers/storage.ts";
import { VRT_PIXEL_THRESHOLD } from "./helpers/vrt-comparator.ts";
import { VRT_EQUIPPED_ENV, VRT_LEGAL_ENV, VRT_LEGAL_PORT } from "./helpers/vrt-legal.ts";
import { VRT_LOCALE, VRT_PROJECTS } from "./helpers/vrt-inventory.ts";
import { VRT_PAGE_SHOT_TAG, vrtProjectUse } from "./helpers/vrt-projects.ts";

// Visual regression lane for ADR-0097 enforcement layer ④. It uses a separate
// config because real-page shots need a dedicated database, deterministic AI
// stubs, a fixed VRT seed, and captured sessions. Styleguide shots
// remain loader-free and session-less.
//
// Baselines are Linux(CI)-rendered ONLY and live under
// tests/vrt/__screenshots__/ as PR-committed files; macOS runs are advisory
// (darwin renders are gitignored and refused by the platform guard test).
// Updates flow from the failed CI run's artifacts back into the same PR —
// CI never writes baselines itself.

const VRT_PORT = Number(process.env.WEB_E2E_PORT ?? 5173);
const WEB_SERVER_COLD_START_TIMEOUT_MS = 300_000;

// Loaded in every worker, the accessibility lane's included (its
// configuration imports this one): see playwright.config.ts.
releaseIdleSocketsBeforeTheServerCloses();

export const vrtConfig = {
  testDir: "./tests/vrt",
  testMatch: /\.vrt\.spec\.ts$/,
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  // retries: 0 closes the self-heal trap: with retries, a missing-baseline
  // failure writes the actual as the new expected and the second attempt
  // compares against it — flaky-green with nothing committed. With a single
  // attempt, "missing" only materializes ABSENT baselines (it never
  // overwrites a committed one, and the test still fails), which is what
  // puts correctly-named PNGs into the CI failure artifact for the
  // bootstrap and new-section flows. CI cannot write baselines back to git
  // because its checkout token is read-only.
  retries: 0,
  updateSnapshots: "missing",
  // Primary diagnosis on CI is the text summary the custom reporter prints
  // from THIS step — a per-snapshot `status pixels ratio snapshot` table that
  // survives an artifact store refusing every upload. No `html`
  // reporter: this lane runs with trace/video/screenshot all off, so the
  // report only duplicated test-results/'s PNGs and error bodies, and nobody
  // collected it once playwright-report/ left the failure artifact.
  reporter: process.env.CI ? [["line"], ["./helpers/vrt-diff-summary.ts"]] : "list",
  globalSetup: "./global-setup.vrt.ts",
  snapshotPathTemplate: "{testDir}/__screenshots__/{arg}-{projectName}-{platform}{ext}",
  expect: {
    toHaveScreenshot: {
      // Two tolerances, deliberately set apart. `maxDiffPixels: 0` is the
      // PIXEL COUNT allowance: one counted pixel fails the shot, and
      // pixelmatch's built-in antialiasing detection is the only slack on that
      // axis. `threshold` is the PER-PIXEL colour-distance allowance that
      // decides whether a pixel counts at all; its value and the measurement
      // behind it (count one token step of auxiliary text, absorb the known
      // ≤5/255 render jitter) live in helpers/vrt-comparator.ts. Loosen either
      // only with measured flake evidence.
      maxDiffPixels: 0,
      threshold: VRT_PIXEL_THRESHOLD,
      animations: "disabled",
      caret: "hide",
    },
  },
  use: {
    baseURL: `http://localhost:${VRT_PORT}`,
    ...VRT_LOCALE,
    // Chromium can redraw only the changed part of a tile and keep the rest, so
    // pixels drawn at an earlier scroll position or layout stay in the picture
    // and the shot varies with how far its drive scrolled. This switch makes the
    // browser draw every changed tile in full.
    launchOptions: { args: ["--disable-partial-raster"] },
  },
  // The browser each project renders in is the one definition the axe lane
  // shares (helpers/vrt-projects.ts): desktop 1280×720, tablet 768×1024,
  // mobile 390×844, DPR 1. Each project runs the tests tagged with its
  // viewport's name; tablet tests exist only for the pages that opt in.
  // No dark project runs a real-page picture (VRT_PAGE_SHOT_TAG): the dark
  // scheme is made of `@theme` tokens alone, which the styleguide's dark
  // shots and the axe lane's dark scans already see (ADR-0097). desktop-dark
  // keeps the styleguide's sections and mobile-dark its full-page smoke.
  projects: VRT_PROJECTS.map((project) => ({
    name: project.name,
    grep: new RegExp(`@${project.viewport}`),
    ...(project.theme === "dark" ? { grepInvert: new RegExp(VRT_PAGE_SHOT_TAG) } : {}),
    use: vrtProjectUse(project),
  })),
  webServer: [
    {
      command: `pnpm --filter @matchwire/web dev --port ${VRT_PORT}`,
      url: `http://localhost:${VRT_PORT}/styleguide`,
      reuseExistingServer: false,
      // A cold Linux baseline harvest compiles the complete route graph from
      // a bind-mounted checkout. Keep the startup bound finite, but allow the
      // measured slow path before Playwright starts its own test timeouts.
      timeout: WEB_SERVER_COLD_START_TIMEOUT_MS,
      env: {
        // Real-page shots use the dedicated e2e database and deterministic stub
        // endpoints. A 4xx from the stub is non-retryable, so any
        // incidental seam call degrades instantly instead of stalling a shot;
        // the shell-set values also keep a dev machine's real ANTHROPIC_API_KEY
        // in .env from leaking in — vite loads it with `??=`).
        DATABASE_URL: E2E_DATABASE_URL,
        // Better Auth validates mutating requests against its configured
        // public origin (the e2e config's posture). The candidate
        // sign-in walk POSTs from the browser, so pin the exact VRT server
        // origin — without it a repo-root .env value would win and refuse the
        // origin.
        BETTER_AUTH_URL: `http://localhost:${VRT_PORT}`,
        MW_AUTH_SECRET_CANDIDATE: "e2e-candidate-auth-secret",
        MW_AUTH_SECRET_STAFF: "e2e-staff-auth-secret",
        // The walk signs up a candidate, which assumes the
        // mailer-UNCONFIGURED posture (no requireEmailVerification): pin the
        // SMTP pair empty so a dev machine's Mailpit .env cannot leak in
        // (ADR-0125).
        // Each setup rebuilds its DB; counts held in an external Redis would outlive that reset.
        UPSTASH_REDIS_REST_URL: "",
        UPSTASH_REDIS_REST_TOKEN: "",
        MW_SMTP_URL: "",
        MW_SMTP_FROM: "",
        // The phone row on camera: log driver + pinned allowlist —
        // the shots must not flip with a dev machine's .env (ADR-0125).
        MW_SMS_PROVIDER: "log",
        MW_SMS_ALLOWED_COUNTRIES: "JP",
        MW_SMS_DAILY_LIMIT_PER_PERSON: "1000",
        // The settings-modal notifications baselines pin the push-unconfigured
        // state (email column only): pin the VAPID triple empty so a dev
        // machine's .env cannot flip the shot (ADR-0125).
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
        // The connections tab's baselines pin the calendar-unconfigured and
        // import-source-unconfigured state: pin the three pairs empty so a
        // dev machine's .env cannot flip the shot (ADR-0125).
        MW_CONNECTOR_GOOGLE_CALENDAR_CLIENT_ID: "",
        MW_CONNECTOR_GOOGLE_CALENDAR_CLIENT_SECRET: "",
        MW_CONNECTOR_GOOGLE_DRIVE_CLIENT_ID: "",
        MW_CONNECTOR_GOOGLE_DRIVE_CLIENT_SECRET: "",
        MW_CONNECTOR_NOTION_CLIENT_ID: "",
        MW_CONNECTOR_NOTION_CLIENT_SECRET: "",
        OPENAI_BASE_URL: `http://127.0.0.1:${E2E_EMBEDDINGS_PORT}`,
        OPENAI_API_KEY: "e2e-stub-key",
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${E2E_EMBEDDINGS_PORT}`,
        ANTHROPIC_API_KEY: "e2e-stub-key",
        // Real-page shots render storage-dependent surfaces, and the VRT
        // baselines are the CONFIGURED product's faces: this lane
        // carries the dev object store (compose.yaml, `just up`; the ci.yml
        // vrt job boots the same service), and the seed puts the fixtures the faces
        // render. The e2e config keeps the S3-absent posture
        // (helpers/storage.ts).
        ...VRT_STORAGE_S3,
        // A fetch to a host that is not loopback is refused at once
        // (helpers/outbound.ts).
        ...E2E_OUTBOUND_CLOSED,
      },
    },
    {
      // The legal arm: the SAME app booted with the `MW_LEGAL_*`
      // contract, sharing the VRT database read-only, so the legal consent
      // face renders on a real server and `legal-notice.vrt.spec.ts` shoots
      // it by absolute URL. The community server above stays unconfigured
      // (fail-dark), so every existing baseline keeps its gate-free walk.
      command: `pnpm --filter @matchwire/web dev --port ${VRT_LEGAL_PORT}`,
      url: `http://localhost:${VRT_LEGAL_PORT}/styleguide`,
      reuseExistingServer: false,
      timeout: WEB_SERVER_COLD_START_TIMEOUT_MS,
      env: {
        ...VRT_LEGAL_ENV,
        DATABASE_URL: E2E_DATABASE_URL,
        BETTER_AUTH_URL: `http://localhost:${VRT_LEGAL_PORT}`,
        MW_AUTH_SECRET_CANDIDATE: "e2e-candidate-auth-secret",
        MW_AUTH_SECRET_STAFF: "e2e-staff-auth-secret",
        // Each setup rebuilds its DB; counts held in an external Redis would outlive that reset.
        UPSTASH_REDIS_REST_URL: "",
        UPSTASH_REDIS_REST_TOKEN: "",
        MW_SMS_PROVIDER: "log",
        MW_SMS_ALLOWED_COUNTRIES: "JP",
        MW_SMS_DAILY_LIMIT_PER_PERSON: "1000",
        // The mailer, the push keys, the calendar client and the two import
        // sources' clients, all made-up: this server draws the settings
        // tabs' configured shape for the two personas with belongings, and
        // pins every one of them against a dev machine's .env the way the
        // community server pins them empty.
        ...VRT_EQUIPPED_ENV,
        MW_PUBLIC_BACKEND_URL: "",
        MW_PUBLIC_WEB_URL: "",
        MW_PUBLIC_HELP_URL: "",
        MW_PUBLIC_SUPPORT_URL: "",
        MW_PUBLIC_AI_HELP_URL: "",
        MW_PUBLIC_DOCS_URL: "",
        OPENAI_BASE_URL: `http://127.0.0.1:${E2E_EMBEDDINGS_PORT}`,
        OPENAI_API_KEY: "e2e-stub-key",
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${E2E_EMBEDDINGS_PORT}`,
        ANTHROPIC_API_KEY: "e2e-stub-key",
        // Same dev-object-store posture as the community server above.
        ...VRT_STORAGE_S3,
        ...E2E_OUTBOUND_CLOSED,
      },
    },
  ],
} satisfies PlaywrightTestConfig;

export default defineConfig(vrtConfig);
