import { type Browser, chromium, expect, type Page } from "@playwright/test";
import { E2E_PORT } from "./helpers/db.ts";
import {
  gotoToleratingAbort,
  reloadToleratingAbort,
  retryUntilLanded,
} from "./helpers/navigation.ts";
import { E2E_PASSWORD, signInStaff, staffSignInWalk } from "./helpers/session.ts";
import { startEmbeddingsStub } from "./helpers/embeddings.ts";
import { prepareE2eDatabase } from "./helpers/prepare-db.ts";
import { rm } from "node:fs/promises";
import { setupVrtWorld } from "./helpers/vrt-setup.ts";
import {
  seedVrtFindWorld,
  seedVrtGatedStaffWorld,
  seedVrtMarketWorld,
  seedVrtMatchCorpus,
  seedVrtSearchWorld,
  VRT_CANDIDATE_EMAIL,
  VRT_CANDIDATE_STORAGE_STATE,
  VRT_EVALUATOR_EMAIL,
  VRT_EVALUATOR_NAME,
  VRT_EVALUATOR_STORAGE_STATE,
  VRT_FIND_STAFF_EMAIL,
  VRT_FIND_STORAGE_STATE,
  VRT_GATED_STAFF_EMAIL,
  VRT_GATED_STAFF_STORAGE_STATE,
  VRT_MATERIAL_CANDIDATE_EMAIL,
  VRT_MATERIAL_CANDIDATE_STORAGE_STATE,
  VRT_2FA_CODE_EMAIL,
  VRT_2FA_CODE_STORAGE_STATE,
  VRT_2FA_ON_EMAIL,
  VRT_2FA_ON_STORAGE_STATE,
  VRT_2FA_SETUP_EMAIL,
  VRT_2FA_SETUP_STORAGE_STATE,
  armVrt2faCodeStartPass,
  enableVrt2faOnPersona,
  equipVrtOrgAdmin,
  VRT_ONBOARDING_EMAIL,
  VRT_ONBOARDING_MATERIAL_EMAIL,
  VRT_ONBOARDING_MATERIAL_STORAGE_STATE,
  VRT_ONBOARDING_STORAGE_STATE,
  VRT_ORG_ADMIN_EMAIL,
  VRT_ORG_ADMIN_NAME,
  VRT_ORG_ADMIN_STORAGE_STATE,
  VRT_PHONE_AUTH_EMAIL,
  VRT_PHONE_AUTH_STORAGE_STATE,
  VRT_PHONE_CODE_EMAIL,
  VRT_PHONE_CODE_STORAGE_STATE,
  VRT_PHONE_FULL_EMAIL,
  VRT_PHONE_FULL_STORAGE_STATE,
  VRT_SEARCH_CANDIDATE_EMAIL,
  VRT_SEARCH_STORAGE_STATE,
  VRT_STAFF_EMAIL,
  VRT_STAFF_NAME,
  VRT_STORAGE_STATE,
} from "./helpers/vrt-seed.ts";
import { VRT_LOCALE, VRT_STABLE_REALMS } from "./helpers/vrt-inventory.ts";

const setupContext = { baseURL: `http://localhost:${E2E_PORT}`, ...VRT_LOCALE };

/**
 * Prepare the dedicated e2e database, seed the deterministic VRT world,
 * start the embeddings/Anthropic stub so incidental AI calls fail fast,
 * then walk the real sign-in flows once per realm and persist the sessions
 * as storageState — page shots reuse them instead of repeating the sign-in
 * per test. Order matters: the staff walk resolves "the" organization with
 * LIMIT 1, so the candidate organization is seeded only AFTER the staff
 * session is captured. Playwright starts the webServer during plugin setup
 * (before this file runs), so the dev server is already listening; it
 * tolerates the database appearing after boot (per-request connections).
 */

/**
 * Entry routes that touch each realm's server auth graph on a cold Vite dep
 * cache. A dep the client optimizer first registers mid-session broadcasts a
 * full page reload, which aborts whatever navigation is in flight — plain
 * HTTP fetches (the webServer readiness probe) never register client deps,
 * so only a real browser walk can flush the discovery. Reviewable inventory
 * like the screenshot mask list: append the entry route of any page whose
 * first paint starts flaking on a cold cache.
 */
const WARMUP_ROUTES = ["/signin", "/org/signin", "/org/ready"] as const;

/**
 * Visit every warmup route in a throwaway context until one full pass
 * completes without an aborted navigation. A re-optimization can finish
 * AFTER a goto succeeds and shoot down the NEXT navigation, so the stop
 * condition is a clean pass (≈ the previous pass surfaced no new dep —
 * revisiting the same route set cannot discover more), not per-route
 * success. Runs before any session walk so the session state stays clean
 * and screenshot timing is untouched.
 */
async function warmUpDevServer(browser: Browser): Promise<void> {
  const context = await browser.newContext(setupContext);
  const page = await context.newPage();
  try {
    const maxPasses = 10;
    for (let pass = 0; pass < maxPasses; pass += 1) {
      let clean = true;
      for (const route of WARMUP_ROUTES) {
        try {
          // Shorter than the 30s default so a pathological stall fails fast;
          // a timed-out pass simply retries with warmer compile caches.
          await page.goto(route, { timeout: 10_000 });
        } catch {
          clean = false;
        }
      }
      if (clean) return;
    }
    throw new Error(
      `vrt warmup: navigations kept aborting after ${maxPasses} passes over ${WARMUP_ROUTES.join(", ")}`,
    );
  } finally {
    await context.close();
  }
}

/** Walk /signin for a seeded candidate account and persist its session. */
export async function captureCandidateSession(
  browser: Browser,
  email: string,
  storagePath: string,
  assertLanded?: () => Promise<void>,
): Promise<void> {
  const context = await browser.newContext(setupContext);
  const page: Page = await context.newPage();
  // Prime the cold-compile entry: on a fresh Vite boot, a late compile can
  // replace the document AFTER the fill, so the click would submit an empty
  // required form and stay on /signin. Reload once compiled, then retry the
  // fill+submit — the form is a plain server-action POST, so a settled
  // document always lands. The prime itself tolerates ERR_ABORTED: a
  // re-optimization can finish after the warmup's clean pass and abort this
  // very navigation.
  await gotoToleratingAbort(page, "/signin");
  await reloadToleratingAbort(page);
  // Home redirects candidates who have not finished onboarding to /profile.
  const landing = new RegExp(`^${setupContext.baseURL}/(?:profile)?$`);
  let submitted = false;
  await retryUntilLanded(
    page,
    async () => {
      await gotoToleratingAbort(page, "/signin");
      // The preceding submit can sign the candidate in after the wait expires.
      // Let waitForURL confirm the redirect before saving this session.
      const url = page.url();
      if (submitted && landing.test(url)) return;
      if (url !== `${setupContext.baseURL}/signin`) {
        throw new Error("Unexpected destination during candidate sign-in");
      }
      await page.getByTestId("signin-email").fill(email);
      await page.getByTestId("signin-password").fill(E2E_PASSWORD);
      // Submit the SSR form natively. On a resource-constrained Linux
      // baseline harvest, React Router can still report the cold navigation
      // as busy after the settled document is usable, which keeps the visual
      // button disabled forever. This setup walk owns valid fixture values
      // and intentionally performs the same document POST the no-JS path
      // uses, so it must not depend on hydration finishing first.
      await page.getByTestId("signin-submit").evaluate((button) => {
        const form = (button as HTMLButtonElement).form;
        if (form === null) throw new Error("candidate sign-in submit has no form");
        form.submit();
      });
      submitted = true;
    },
    landing,
    { assertLanded },
  );
  await context.storageState({ path: storagePath });
  await context.close();
}

async function seedSessions(browser: Browser): Promise<void> {
  await warmUpDevServer(browser);
  const context = await browser.newContext(setupContext);
  const page = await context.newPage();
  await signInStaff(page, VRT_STAFF_EMAIL, VRT_STAFF_NAME);
  // A cold, fully-parallel Vite dev boot can finish shell hydration before
  // the onboarding route namespace has settled. Prime that one observed cold
  // entry, then require translated page copy on the settled document. This
  // keeps retries at zero and prevents a stable raw-key render from becoming
  // a screenshot mismatch. Abort-tolerant: a late re-optimization
  // can abort this goto even after the warmup's clean pass.
  await gotoToleratingAbort(page, "/org/ready");
  await reloadToleratingAbort(page);
  await expect(
    page.getByTestId("org-ready").getByRole("heading", { name: "You're ready", exact: true }),
  ).toBeVisible();
  await context.storageState({ path: VRT_STORAGE_STATE });
  await context.close();

  // The org chapter viewer: the staff world's requester person holds
  // the admin seat (seedVrtWorld). signInStaff seeds his auth rows through
  // seedStaffAccount, whose LIMIT 1 organization resolution is only correct RIGHT
  // HERE — while the staff world is still the sole organization.
  const adminContext = await browser.newContext(setupContext);
  const adminPage = await adminContext.newPage();
  await signInStaff(adminPage, VRT_ORG_ADMIN_EMAIL, VRT_ORG_ADMIN_NAME);
  await adminContext.storageState({ path: VRT_ORG_ADMIN_STORAGE_STATE });
  await adminContext.close();
  // His belongings hang off the staff auth row the walk above just created
  // (the passkeys, the connected AIs), so they are seeded here, not with
  // the staff world.
  await equipVrtOrgAdmin();

  // The evaluator seat (D-191): the staff world's interview-origin evaluator
  // holds an `evaluator` membership (vrt-seed), so the same sole-organization
  // moment signs him in for the evaluator's decisions shot.
  const evaluatorContext = await browser.newContext(setupContext);
  const evaluatorPage = await evaluatorContext.newPage();
  await signInStaff(evaluatorPage, VRT_EVALUATOR_EMAIL, VRT_EVALUATOR_NAME);
  await evaluatorContext.storageState({ path: VRT_EVALUATOR_STORAGE_STATE });
  await evaluatorContext.close();

  // The candidate chapter: second organization + the two candidate sessions
  // (main onboarded candidate; not-yet-onboarded /ready candidate).
  await VRT_STABLE_REALMS.candidate.seed();
  await captureCandidateSession(browser, VRT_CANDIDATE_EMAIL, VRT_CANDIDATE_STORAGE_STATE);
  await captureCandidateSession(browser, VRT_ONBOARDING_EMAIL, VRT_ONBOARDING_STORAGE_STATE);
  // The unonboarded persona WITH material (one work entry, one
  // desired location) — the other arm of the two onboarding footers.
  await captureCandidateSession(
    browser,
    VRT_ONBOARDING_MATERIAL_EMAIL,
    VRT_ONBOARDING_MATERIAL_STORAGE_STATE,
  );
  await captureCandidateSession(
    browser,
    VRT_MATERIAL_CANDIDATE_EMAIL,
    VRT_MATERIAL_CANDIDATE_STORAGE_STATE,
  );
  // The phone-row personas: one session per fixed account state.
  await captureCandidateSession(browser, VRT_PHONE_FULL_EMAIL, VRT_PHONE_FULL_STORAGE_STATE);
  await captureCandidateSession(browser, VRT_PHONE_AUTH_EMAIL, VRT_PHONE_AUTH_STORAGE_STATE);
  await captureCandidateSession(browser, VRT_PHONE_CODE_EMAIL, VRT_PHONE_CODE_STORAGE_STATE);
  // The SMS-2FA personas: one session per fixed account state.
  // “Yu Ono” is captured UNARMED (a 2FA-on account cannot pass the real
  // /signin walk — the password leg lands on the SMS challenge), then the
  // factor is armed; the captured session row survives the flip.
  await captureCandidateSession(browser, VRT_2FA_ON_EMAIL, VRT_2FA_ON_STORAGE_STATE);
  await enableVrt2faOnPersona();
  await captureCandidateSession(browser, VRT_2FA_CODE_EMAIL, VRT_2FA_CODE_STORAGE_STATE);
  // The code stage answers only a session that passed the start: the pass
  // names the session just captured.
  await armVrt2faCodeStartPass();
  await captureCandidateSession(browser, VRT_2FA_SETUP_EMAIL, VRT_2FA_SETUP_STORAGE_STATE);
  // “Kan Ono” has NO captured session: its drive session-rotates, so each
  // project's shot signs in fresh over its own dedicated persona.
  // The search/job/thread chapter: third organization + its own candidate
  // session (candidate sign-in resolves by email, so extra organizations are safe
  // here — only the STAFF walk above needs the sole-organization world).
  await seedVrtSearchWorld();
  await captureCandidateSession(browser, VRT_SEARCH_CANDIDATE_EMAIL, VRT_SEARCH_STORAGE_STATE);
  // The find chapter: fourth organization + its own staff session. The auth
  // rows are seeded directly against the fourth organization's id (vrt-seed) —
  // signInStaff's seedStaffAccount would LIMIT 1 onto the wrong organization — so
  // this reuses the shared seed-less walk, the real /org/signin, which
  // resolves staff by email (cold-boot resilient like every walk).
  await seedVrtFindWorld();
  const findContext = await browser.newContext(setupContext);
  const findPage = await findContext.newPage();
  await staffSignInWalk(findPage, VRT_FIND_STAFF_EMAIL);
  // A directly-seeded membership is not invitation-born, so the landing is the
  // staff home `/org` exactly (the walk's shared landing regex also admits the
  // invited path).
  await expect(findPage).toHaveURL(/\/org$/);
  await findContext.storageState({ path: VRT_FIND_STORAGE_STATE });
  await findContext.close();

  // The gated-staff chapter: fifth organization ENFORCING 2FA with a
  // TOTP-less admin (auth rows seeded directly, the find-world posture). The
  // held session's landing IS the shell-less onboarding page — home gates
  // its staff branch too, so `/` is not a side door — and the
  // shots reuse the same `/org/onboarding` render (2FA step + waive +
  // signout escape).
  await seedVrtGatedStaffWorld();
  const gatedContext = await browser.newContext(setupContext);
  const gatedPage = await gatedContext.newPage();
  // The sign-in lands on the staff home `/org`, a restorable staff
  // destination, so the gate's bounce carries it back as returnTo.
  await staffSignInWalk(gatedPage, VRT_GATED_STAFF_EMAIL, /\/org\/onboarding\?returnTo=%2Forg$/);
  await gatedContext.storageState({ path: VRT_GATED_STAFF_STORAGE_STATE });
  await gatedContext.close();
}

export default async function globalSetup(): Promise<() => Promise<void>> {
  return setupVrtWorld(
    async (retain) => {
      await prepareE2eDatabase();
      const embeddingsStub = await startEmbeddingsStub();
      retain(
        () =>
          new Promise<void>((resolve, reject) => {
            embeddingsStub.close((error) => (error ? reject(error) : resolve()));
          }),
      );
      await VRT_STABLE_REALMS.staff.seed();
      const browser = await chromium.launch();
      try {
        await seedSessions(browser);
      } finally {
        await browser.close();
      }

      // The market-rate chapter: five organizations with in-window
      // postings and scout sends, so the market-rate card beside `/reports`' market
      // tiles and `/report`'s market card clears its floors and the unframed candidate's
      // counts move by forty. After every session walk (the staff walk's LIMIT 1
      // organization resolution above must never see these organizations) and
      // before the match corpus (nothing here is chunked, so the warm ignores it).
      await seedVrtMarketWorld();

      // The match corpus: chunks over the staff world's full room and
      // the search world's seeker + jobs, then the real precompute warm — after
      // EVERY world exists (the warm walks every chunked owner) and before the
      // clock freezes (the warm's computed_at prints nowhere).
      await seedVrtMatchCorpus();
    },
    async () => {
      await Promise.all(
        [
          VRT_STORAGE_STATE,
          VRT_ORG_ADMIN_STORAGE_STATE,
          VRT_EVALUATOR_STORAGE_STATE,
          VRT_CANDIDATE_STORAGE_STATE,
          VRT_ONBOARDING_STORAGE_STATE,
          VRT_ONBOARDING_MATERIAL_STORAGE_STATE,
          VRT_MATERIAL_CANDIDATE_STORAGE_STATE,
          VRT_PHONE_FULL_STORAGE_STATE,
          VRT_PHONE_AUTH_STORAGE_STATE,
          VRT_PHONE_CODE_STORAGE_STATE,
          VRT_2FA_ON_STORAGE_STATE,
          VRT_2FA_CODE_STORAGE_STATE,
          VRT_2FA_SETUP_STORAGE_STATE,
          VRT_SEARCH_STORAGE_STATE,
          VRT_FIND_STORAGE_STATE,
          VRT_GATED_STAFF_STORAGE_STATE,
        ].map((file) => rm(file, { force: true })),
      );
    },
  );
}
