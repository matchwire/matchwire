import {
  E2E_LEGAL_DATABASE_NAME,
  E2E_LEGAL_DATABASE_URL,
  E2E_NOPIN_DATABASE_NAME,
  E2E_NOPIN_DATABASE_URL,
  E2E_ORG_SIGNUP_DATABASE_NAME,
  E2E_ORG_SIGNUP_DATABASE_URL,
  E2E_SECOND_DATABASE_NAME,
  E2E_SECOND_DATABASE_URL,
} from "../helpers/db.ts";
import { prepareE2eDatabase } from "../helpers/prepare-db.ts";

/**
 * Standalone e2e DB pre-step (`db:prepare`). CI runs this before
 * `playwright test`: Playwright may boot the webServer before global-setup
 * has created the database, and unlike the dev server's warn-and-continue,
 * the prod bundle (`NODE_ENV=production`) fail-hards on a missing database —
 * a hazard every run on a fresh service container would hit. global-setup
 * re-runs the same idempotent function, so local `just test-e2e` (which
 * skips this pre-step) is unchanged.
 */
await prepareE2eDatabase();
// The pinless lane's twin database — its prod-bundle webServer
// fail-hards on a missing database exactly like the pinned lane's.
await prepareE2eDatabase({ name: E2E_NOPIN_DATABASE_NAME, url: E2E_NOPIN_DATABASE_URL });
// The org-signup lane's twin — its prod-bundle webServer fail-hards
// on a missing database exactly like the other lanes'.
await prepareE2eDatabase({
  name: E2E_ORG_SIGNUP_DATABASE_NAME,
  url: E2E_ORG_SIGNUP_DATABASE_URL,
});
// The legal-consent lane's twin — its prod-bundle webServer
// fail-hards on a missing database exactly like the other lanes'.
await prepareE2eDatabase({ name: E2E_LEGAL_DATABASE_NAME, url: E2E_LEGAL_DATABASE_URL });
// The second pinned lane's twin — the serial chain's second column runs on
// it, and its prod-bundle webServer fail-hards on a missing database too.
await prepareE2eDatabase({ name: E2E_SECOND_DATABASE_NAME, url: E2E_SECOND_DATABASE_URL });
console.log("e2e databases prepared");
