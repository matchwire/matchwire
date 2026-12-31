import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { seedScenePublishedJob } from "../helpers/candidate-seed";
import { seedApplicationGrant, withDb } from "../helpers/db";
import { expectHydrated } from "../helpers/hydration";
import {
  E2E_STAFF_PASSWORD,
  personByEmail,
  seedStaffAccount,
  signIn,
  signInBoth,
  signInStaff,
} from "../helpers/session";
import { isolateRateLimitBucket } from "../helpers/rate-limit";

// Each scenario signs in from an address of its own (helpers/rate-limit.ts).
test.beforeEach(async ({ page }) => {
  await isolateRateLimitBucket(page);
});

/**
 * Code is read ahead once a document has settled (docs/decisions/0261): the
 * routes without a page everywhere, and every route of the role on screen.
 * So a part of a page first used while the line is down, a move to a page of
 * the same role not opened before, and a send to one never reload the
 * document onto the browser's own error page.
 *
 * Every walk runs in a fresh context, whose browser cache holds a route's
 * code only if the app read it ahead (a sign-in document of the same
 * context may already have; the walked document's own read is then answered
 * from that cache) — the router itself has imported none of it. The line is cut
 * with `context.setOffline`, which stops code files too; aborting `.data`
 * requests would let them through and prove nothing. A mark planted on
 * `window` must survive: a reload that happened to succeed would otherwise
 * pass for the wrong reason, and the part's own read must be seen failing on
 * the wire, so a walk that never reached the router cannot pass either. A
 * walk of a part's read does not assert which face the failed read lands on —
 * that is the landing rule for reads, not this one.
 *
 * Every walk signs in as a person of its own and writes only rows it seeded
 * (the one reply it sends lands on its own thread): the suite's organization
 * is shared with every spec running beside this one.
 *
 * Production lane only: the dev server compiles a module per request, so the
 * app reads nothing ahead there.
 */
test.skip(
  process.env.MW_E2E_WEB_SERVER !== "prod",
  "the read-ahead exists in a production build only",
);

/**
 * Ceilings on what one document reads ahead, before compression. Outside
 * both roles: a few times the set's size, far below one page's code. Inside
 * a role: about a quarter above the set measured on the page named beside
 * it, so one more large page passes and a role grown by another step does not.
 */
const AHEAD_CEILING_BYTES = 16 * 1024;
/** Measured 727 KB on `/jobs`. */
const STAFF_AHEAD_CEILING_BYTES = 900 * 1024;
/** Measured 534 KB on `/conditions`. */
const CANDIDATE_AHEAD_CEILING_BYTES = 660 * 1024;

interface ManifestRoute {
  id: string;
  parentId?: string;
  path?: string;
  module: string;
  hasDefaultExport?: boolean;
}

/** The roles' routes, named here independently of the app's own list. */
const ROLES = {
  staff: {
    layout: "layouts/staff-shell",
    outsideLayout: ["routes/org-decisions", "routes/org-decision-detail"],
  },
  candidate: {
    layout: "layouts/candidate-shell",
    outsideLayout: ["routes/home", "routes/decisions", "routes/decision-detail"],
  },
} as const;

async function manifestRoutes(page: Page): Promise<ManifestRoute[]> {
  return await page.evaluate(() =>
    Object.values(
      (window as unknown as { __reactRouterManifest: { routes: Record<string, ManifestRoute> } })
        .__reactRouterManifest.routes,
    ).map(({ id, parentId, path, module, hasDefaultExport }) => ({
      id,
      parentId,
      path,
      module,
      hasDefaultExport,
    })),
  );
}

/** The routes of `role`: its layout, everything under it, and its pages outside it. */
function routesOf(routes: readonly ManifestRoute[], role: keyof typeof ROLES): ManifestRoute[] {
  const { layout, outsideLayout } = ROLES[role];
  const byId = new Map(routes.map((route) => [route.id, route]));
  const under = (route: ManifestRoute): boolean => {
    for (let at: ManifestRoute | undefined = route; at !== undefined; ) {
      if (at.id === layout) return true;
      at = at.parentId === undefined ? undefined : byId.get(at.parentId);
    }
    return false;
  };
  return routes.filter(
    (route) => under(route) || (outsideLayout as readonly string[]).includes(route.id),
  );
}

/** The pages that are no route of the role, by module: a module the role serves too is the role's. */
function pagesOutside(
  routes: readonly ManifestRoute[],
  role: readonly ManifestRoute[],
): ManifestRoute[] {
  const served = new Set(role.map((route) => route.module));
  return routes.filter(
    (route) => route.hasDefaultExport === true && route.id !== "root" && !served.has(route.module),
  );
}

async function bytesOf(page: Page, hrefs: Iterable<string>): Promise<number> {
  let bytes = 0;
  for (const href of hrefs) {
    const response = await page.request.get(href);
    expect(response.ok(), href).toBe(true);
    bytes += (await response.body()).byteLength;
  }
  return bytes;
}

const isAsset = (url: string) => new URL(url).pathname.startsWith("/assets/");
const moduleOf = (name: string) => new RegExp(`^/assets/${name}-[\\w-]+\\.js$`);

/**
 * The files the app read ahead on this page: its `fetch` requests for
 * assets. The router and the document load code as scripts, never by
 * `fetch`, so the request type tells the two apart.
 */
function readAheadOf(page: Page): Set<string> {
  // A set: the walks ask whether a file was read, not how often.
  const read = new Set<string>();
  page.on("requestfinished", (request) => {
    if (request.resourceType() === "fetch" && isAsset(request.url())) {
      read.add(new URL(request.url()).pathname);
    }
  });
  return read;
}

/**
 * Arm on a blank page, before the walked document is opened; the returned
 * wait resolves once the app has read the named route's module ahead and
 * every read-ahead request has come back, with none started for a moment
 * after. Only a request that began after arming and came back whole counts:
 * a document left behind may still have reads in flight, and an aborted one
 * of the same name proves nothing about the document under the walk. The
 * page's `networkidle` is no such wait: it is reached once, usually before
 * the idle turn the read-ahead starts in, and stays reached while two
 * hundred requests leave.
 */
function readAheadSettles(page: Page, moduleName: string): () => Promise<void> {
  const open = new Set<unknown>();
  let seen = false;
  let lastMoved = Date.now();
  const ours = (request: { resourceType(): string; url(): string }) =>
    request.resourceType() === "fetch" && isAsset(request.url());
  page.on("request", (request) => {
    if (!ours(request)) return;
    open.add(request);
    lastMoved = Date.now();
  });
  page.on("requestfinished", (request) => {
    if (!open.delete(request)) return;
    lastMoved = Date.now();
    if (moduleOf(moduleName).test(new URL(request.url()).pathname)) seen = true;
  });
  page.on("requestfailed", (request) => {
    if (open.delete(request)) lastMoved = Date.now();
  });
  return async () => {
    await expect
      .poll(() => seen && open.size === 0 && Date.now() - lastMoved >= 500, { timeout: 20_000 })
      .toBe(true);
  };
}

/**
 * Leave whatever document the sign-in left open, so none of its requests is
 * in flight when a walk starts listening.
 */
async function leaveDocument(page: Page): Promise<void> {
  await page.goto("about:blank");
}

/**
 * Open `path` and wait until the read-ahead has gone over the wire and come
 * back whole — the named route's module among it. Then plant the document mark.
 */
async function openAndSettle(page: Page, path: string, moduleName: string): Promise<void> {
  await leaveDocument(page);
  const settled = readAheadSettles(page, moduleName);
  await page.goto(path);
  await expectHydrated(page);
  await settled();
  await page.evaluate(() => {
    (window as { __mwSameDocument?: boolean }).__mwSameDocument = true;
  });
}

/** The part's read of `dataPath` that fails once the line is cut — armed before the action. */
function failedRead(page: Page, dataPath: RegExp): Promise<unknown> {
  return page.waitForEvent("requestfailed", (request) =>
    dataPath.test(new URL(request.url()).pathname),
  );
}

/** The tab still shows the document the mark was planted on, not the browser's error page. */
async function expectSameDocument(page: Page, face: "shell" | "any" = "shell"): Promise<void> {
  // Long enough for the router's reload and the reload's own failure to have replaced the tab.
  await page.waitForTimeout(2500);
  expect(page.url()).not.toMatch(/^chrome-error:/);
  expect(
    await page.evaluate(() => (window as { __mwSameDocument?: boolean }).__mwSameDocument === true),
  ).toBe(true);
  // A move whose load failed is drawn by the root's boundary, without the shell.
  if (face === "shell") await expect(page.getByTestId("shell-header")).toBeVisible();
}

async function seedMembershipRole(
  organizationId: string,
  personId: string,
  role: "admin" | "member",
): Promise<void> {
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO org_memberships (organization_id, person_id, role, onboarded_at)
         VALUES ($1, $2, $3, now())
       ON CONFLICT (organization_id, person_id) DO UPDATE SET role = EXCLUDED.role`,
      [organizationId, personId, role],
    );
  });
}

test("A document without a role preloads only pageless routes within budget", async ({ page }) => {
  const read = readAheadOf(page);
  const settled = readAheadSettles(page, "api-companies");
  await page.goto("/signin");
  await settled();

  const routes = await manifestRoutes(page);
  const marked = (path: string) => routes.find((route) => route.path === path)?.hasDefaultExport;
  expect(marked("api/companies")).toBe(false);
  expect(marked("org/profile")).toBe(true);

  // Every route without a page had its module read, and no page's module was.
  const pageless = routes.filter((route) => route.hasDefaultExport === false);
  const pages = routes.filter((route) => route.hasDefaultExport === true);
  expect(pageless.length).toBeGreaterThan(0);
  expect(pages.length).toBeGreaterThan(0);
  expect(pageless.filter((route) => !read.has(route.module))).toEqual([]);
  expect(pages.filter((route) => read.has(route.module))).toEqual([]);
  // The read leaves no preload behind (a failed one would poison the module map).
  await expect(page.locator('link[rel="modulepreload"][href*="/assets/api-"]')).toHaveCount(0);
  expect(await bytesOf(page, read)).toBeLessThanOrEqual(AHEAD_CEILING_BYTES);
});

test("Staff preload all staff routes within budget and skip candidate and unrelated pages", async ({
  page,
}) => {
  await signInStaff(page, `offline-code-range-${randomUUID().slice(0, 8)}@example.com`);
  await leaveDocument(page);
  const read = readAheadOf(page);
  await openAndSettle(page, "/jobs", "org-profile");

  const routes = await manifestRoutes(page);
  const staff = routesOf(routes, "staff");
  expect(staff.map((route) => route.id)).toEqual(
    expect.arrayContaining(["routes/org-home", "routes/org-decisions", "routes/job-room"]),
  );
  // The layout and the open page arrived with the document; everything else of the role was read.
  const shown = ["layouts/staff-shell", "routes/jobs"];
  expect(staff.filter((route) => !shown.includes(route.id) && !read.has(route.module))).toEqual([]);
  // The other role's pages, and the pages outside both, stay unread. (The
  // two roles' decisions pages are one module under two ids.)
  const others = pagesOutside(routes, staff);
  expect(others.map((route) => route.id)).toEqual(
    expect.arrayContaining(["routes/profile", "routes/home", "routes/signin", "routes/public-job"]),
  );
  expect(others.filter((route) => read.has(route.module))).toEqual([]);
  await expect(page.locator('link[rel="modulepreload"][href*="/assets/org-profile-"]')).toHaveCount(
    0,
  );
  expect(await bytesOf(page, read)).toBeLessThanOrEqual(STAFF_AHEAD_CEILING_BYTES);
});

test("Candidates preload all candidate routes within budget and skip staff and unrelated pages", async ({
  page,
}) => {
  await signIn(page);
  await leaveDocument(page);
  const read = readAheadOf(page);
  await openAndSettle(page, "/conditions", "search");

  const routes = await manifestRoutes(page);
  const candidate = routesOf(routes, "candidate");
  expect(candidate.map((route) => route.id)).toEqual(
    expect.arrayContaining(["routes/home", "routes/decisions", "routes/search"]),
  );
  const shown = ["layouts/candidate-shell", "routes/conditions"];
  expect(candidate.filter((route) => !shown.includes(route.id) && !read.has(route.module))).toEqual(
    [],
  );
  const others = pagesOutside(routes, candidate);
  expect(others.map((route) => route.id)).toEqual(
    expect.arrayContaining(["routes/jobs", "routes/org-home", "routes/signin"]),
  );
  expect(others.filter((route) => read.has(route.module))).toEqual([]);
  expect(await bytesOf(page, read)).toBeLessThanOrEqual(CANDIDATE_AHEAD_CEILING_BYTES);
});

test("Data saver restricts staff preloads to pageless routes", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, "connection", {
      configurable: true,
      get: () => ({ saveData: true }),
    });
  });
  await signInStaff(page, `offline-code-saver-${randomUUID().slice(0, 8)}@example.com`);
  await leaveDocument(page);
  const read = readAheadOf(page);
  await openAndSettle(page, "/jobs", "api-companies");
  expect(
    await page.evaluate(
      () => (navigator as { connection?: { saveData?: boolean } }).connection?.saveData,
    ),
  ).toBe(true);

  const routes = await manifestRoutes(page);
  const pageless = routes.filter((route) => route.hasDefaultExport === false);
  const pages = routes.filter((route) => route.hasDefaultExport === true);
  expect(pageless.filter((route) => !read.has(route.module))).toEqual([]);
  expect(pages.filter((route) => read.has(route.module))).toEqual([]);
  expect(await bytesOf(page, read)).toBeLessThanOrEqual(AHEAD_CEILING_BYTES);
});

/** The app's own face for a page that could not be loaded, with its hand to load it again. */
async function expectLoadFailedFace(page: Page): Promise<void> {
  await expect(
    page.getByText("The page could not be loaded. Check your connection and try again."),
  ).toBeVisible();
  await expect(page.getByRole("link", { name: "Reload" })).toBeVisible();
}

test("Offline candidate navigation reaches the app error in the same document", async ({
  page,
  context,
}) => {
  await signIn(page);
  await openAndSettle(page, "/conditions", "search");
  await context.setOffline(true);
  const attempted = failedRead(page, /^\/search\.data$/);
  await page.getByTestId("shell-nav").locator('a[href="/search"]').click();
  await attempted;
  await expectSameDocument(page, "any");
  await expectLoadFailedFace(page);
});

/**
 * Signing in moves from a screen outside both roles into the role without a
 * new document. The role's code is read then, not only when a document opens
 * inside the role — or the commonest way in would never be covered. The mark
 * is planted on the sign-in screen and must still be there after the move.
 */
test("The sign-in document preloads staff code before offline navigation", async ({
  page,
  context,
}) => {
  // The account is seeded, never signed in before: this context's cache holds
  // no page of the role, so the move below rests on the read made after sign-in.
  const email = `offline-code-entry-${randomUUID().slice(0, 8)}@example.com`;
  await withDb((client) => seedStaffAccount(client, email, "Offline Code Entry"));

  const settled = readAheadSettles(page, "jobs");
  await page.goto("/org/signin");
  await expect(page.getByTestId("org-signin-email")).toBeVisible();
  await page.evaluate(() => {
    (window as { __mwSameDocument?: boolean }).__mwSameDocument = true;
  });
  // The entrance frame publishes data-hydrated. Here we retry until the
  // password step opens instead. The marker above lets us check that the
  // same document survives sign-in and the subsequent navigation.
  await expect(async () => {
    await page.getByTestId("org-signin-email").fill(email);
    await page.getByTestId("org-signin-continue").click();
    await expect(page.getByTestId("org-signin-password")).toBeVisible({ timeout: 2_000 });
  }).toPass();
  await page.getByTestId("org-signin-password").fill(E2E_STAFF_PASSWORD);
  await page.getByTestId("org-signin-submit").click();
  await page.waitForURL(/\/org$|\/org\/ready$/);
  await expectHydrated(page);
  await settled();

  await context.setOffline(true);
  const attempted = failedRead(page, /^\/jobs\.data$/);
  await page.getByTestId("shell-nav").locator('a[href="/jobs"]').click();
  await attempted;
  await expectSameDocument(page, "any");
  await expectLoadFailedFace(page);
});

/** A staff member of this walk's own, with a job they own and a thread the candidate spoke last on. */
async function seedReplyCard(page: Page): Promise<{ threadId: string }> {
  const suffix = randomUUID().slice(0, 8);
  const email = `offline-code-reply-${suffix}@example.com`;
  await signInStaff(page, email, "Offline Code Staff");
  const staff = await personByEmail(email);
  return await withDb(async (client) => {
    const jobId = await seedScenePublishedJob({
      organizationId: staff.organizationId,
      title: `Offline Code reply ${suffix}`,
      description: "E2E offline code posting.",
    });
    const name = "Offline Candidate";
    const person = await client.query<{ id: string }>(
      "INSERT INTO persons (name, email, resume) VALUES ($1, $2, $3) RETURNING id",
      [
        name,
        `offline-code-reply-candidate-${suffix}@example.com`,
        JSON.stringify({ schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } }),
      ],
    );
    const candidateId = person.rows[0]?.id;
    if (candidateId === undefined) throw new Error("seed failed");
    await client.query(
      `INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role)
       VALUES ($1, $2, $3, 'owner') ON CONFLICT DO NOTHING`,
      [staff.organizationId, jobId, staff.id],
    );
    const thread = await client.query<{ id: string }>(
      `INSERT INTO threads (organization_id, subject_kind, subject_ref) VALUES ($1, 'job', $2) RETURNING id`,
      [staff.organizationId, jobId],
    );
    const threadId = thread.rows[0]?.id;
    if (threadId === undefined) throw new Error("thread seed failed");
    await client.query(
      `INSERT INTO thread_topics (organization_id, thread_id, kind, ref, opened_at)
       SELECT organization_id, id, 'job', subject_ref, created_at FROM threads WHERE id = $1`,
      [threadId],
    );
    await client.query(
      `INSERT INTO thread_participants (organization_id, thread_id, person_id, role)
       VALUES ($1, $2, $3, 'candidate'), ($1, $2, $4, 'employer')`,
      [staff.organizationId, threadId, candidateId, staff.id],
    );
    await seedApplicationGrant(client, staff.organizationId, candidateId);
    await client.query(
      `INSERT INTO messages (organization_id, thread_id, sender_person_id, origin, body)
       VALUES ($1, $2, $3, 'human', 'When are you available next week?')`,
      [staff.organizationId, threadId, candidateId],
    );
    return { threadId };
  });
}

/**
 * The staff home's reply posts to the decisions page, a page of the role
 * outside its layout. With its code read ahead, a send cut off in transit
 * lands on the send-failed rule: the home stays, what was typed stays, the
 * person is told, and the same send goes through once the line is back.
 */
test("An offline reply stays on the staff home page and sends after reconnection", async ({
  page,
  context,
}) => {
  const { threadId } = await seedReplyCard(page);
  await openAndSettle(page, "/org", "org-profile");
  const card = page.getByTestId(`decision-card-reply-${threadId}`);
  await expect(card).toBeVisible();
  const reply = `How about Tuesday afternoon? ${threadId.slice(0, 8)}`;
  await card.getByTestId("decision-reply-body").fill(reply);
  try {
    await context.setOffline(true);
    const attempted = failedRead(page, /^\/org\/decisions\.data$/);
    await card.getByTestId("decision-reply-send").click();
    await attempted;
    await expectSameDocument(page);
    await expect(page).toHaveURL(/\/org$/);
    await expect(card).toBeVisible();
    await expect(card.getByTestId("decision-reply-body")).toHaveValue(reply);
    await expect(
      page
        .getByTestId("toast")
        .filter({ hasText: "Could not send. Check your connection and try again." }),
    ).toBeVisible();
    await expect(page.getByText("The page could not be loaded")).toHaveCount(0);
    // Still down, the card's chat panel is opened for the first time: the
    // read's route answers a failed read with code of its own, read ahead
    // like the rest, so the panel says so and the home and the reply stay.
    const cutRead = failedRead(page, new RegExp(`^/messages/${threadId}/window\\.data$`));
    await card.getByTestId("decision-open").click();
    await cutRead;
    // The panel saying so is the route's own code at work; no wait for a reload is owed.
    await expect(page.getByTestId("decision-chat-read-failed")).toBeVisible();
    expect(
      await page.evaluate(
        () => (window as { __mwSameDocument?: boolean }).__mwSameDocument === true,
      ),
    ).toBe(true);
    await expect(card.getByTestId("decision-reply-body")).toHaveValue(reply);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("decision-chat-panel")).toHaveCount(0);
    // The same for the card's job chip, pressed for the first time: the job
    // reference opens and says so inside, on the same document.
    const cutReference = failedRead(page, /^\/jobs\/[^/]+\/reference\.data$/);
    await card.getByTestId("job-ref-chip").click();
    await cutReference;
    await expect(page.getByTestId("job-reference-read-failed")).toBeVisible();
    expect(
      await page.evaluate(
        () => (window as { __mwSameDocument?: boolean }).__mwSameDocument === true,
      ),
    ).toBe(true);
    await expect(card.getByTestId("decision-reply-body")).toHaveValue(reply);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("job-reference-panel")).toHaveCount(0);
  } finally {
    await context.setOffline(false);
  }
  await card.getByTestId("decision-reply-send").click();
  await expect(page.getByTestId("toast").filter({ hasText: "Reply sent" })).toBeVisible();
  await expect(card).toHaveCount(0);
});

/**
 * The evaluation page's detail panel lives in the URL (`?open=`), so opening
 * it is a move as well as a read. With the line down the move re-reads
 * neither the frame nor the page, and the panel's read answers its failure
 * with code of its own: the frame, the page and the note typed into it stay,
 * the panel says so inside, and it closes again.
 */
test("Opening evaluation details offline preserves navigation and notes and allows dismissal", async ({
  page,
  context,
}) => {
  const suffix = randomUUID().slice(0, 8);
  const email = `offline-code-evaluation-${suffix}@example.com`;
  await signInStaff(page, email, "Offline Code Evaluator");
  const staff = await personByEmail(email);
  const { requestId, candidateId } = await withDb(async (client) => {
    const jobId = await seedScenePublishedJob({
      organizationId: staff.organizationId,
      title: `Offline Code evaluation ${suffix}`,
      description: "E2E offline code posting.",
    });
    const name = "Offline Reviewee";
    const person = await client.query<{ id: string }>(
      "INSERT INTO persons (name, email, resume) VALUES ($1, $2, $3) RETURNING id",
      [
        name,
        `offline-code-evaluation-candidate-${suffix}@example.com`,
        JSON.stringify({ schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } }),
      ],
    );
    const request = await client.query<{ id: string }>(
      `INSERT INTO evaluation_requests
         (organization_id, job_id, requester_person_id, evaluator_person_id, origin)
       VALUES ($1, $2, NULL, $3, 'interview') RETURNING id`,
      [staff.organizationId, jobId, staff.id],
    );
    const ids = { requestId: request.rows[0]?.id, candidateId: person.rows[0]?.id };
    if (ids.requestId === undefined || ids.candidateId === undefined)
      throw new Error("seed failed");
    await client.query(
      `INSERT INTO evaluation_request_items (organization_id, request_id, person_id)
       VALUES ($1, $2, $3)`,
      [staff.organizationId, ids.requestId, ids.candidateId],
    );
    return { requestId: ids.requestId, candidateId: ids.candidateId };
  });

  await openAndSettle(page, `/evaluation-requests/${requestId}`, "evaluation-request-candidate");
  const note = page.getByTestId(`evaluation-note-${candidateId}`);
  const typed = `half-typed note ${suffix}`;
  await note.fill(typed);
  try {
    await context.setOffline(true);
    const cutRead = failedRead(
      page,
      new RegExp(`^/evaluation-requests/${requestId}/candidates/${candidateId}\\.data$`),
    );
    await page.getByTestId(`candidate-open-${candidateId}`).click();
    await cutRead;
    await expect(page.getByTestId("evaluation-candidate-read-failed")).toBeVisible();
    await expectSameDocument(page);
    await expect(page).toHaveURL(new RegExp(`open=${candidateId}`));
    await expect(note).toHaveValue(typed);
    await expect(page.getByText("The page could not be loaded")).toHaveCount(0);
    // Still down, the panel closes: the closing move reads nothing either.
    await page.getByTestId("evaluation-candidate-panel").getByTestId("slide-over-close").click();
    await expect(page.getByTestId("evaluation-candidate-panel")).toHaveCount(0);
    await expect(page).not.toHaveURL(/open=/);
    await expectSameDocument(page);
    await expect(note).toHaveValue(typed);
  } finally {
    await context.setOffline(false);
  }
});

test("Typing a company name offline for the first time keeps the document", async ({
  page,
  context,
}) => {
  const adminEmail = `offline-code-admin-${randomUUID().slice(0, 8)}@example.com`;
  await signInBoth(page, adminEmail, "Offline Code Admin");
  const admin = await personByEmail(adminEmail);
  await seedMembershipRole(admin.organizationId, admin.id, "admin");
  try {
    await openAndSettle(page, "/org/profile", "api-companies");
    await context.setOffline(true);
    const attempted = failedRead(page, /^\/api\/companies\.data$/);
    await page.getByTestId("org-rename-input").click();
    await page.keyboard.type("Offline");
    await attempted;
    await expectSameDocument(page);
  } finally {
    await context.setOffline(false);
    // The suite's one organization goes back to "no admin yet" (the `org` journey opens on it).
    await seedMembershipRole(admin.organizationId, admin.id, "member");
  }
});

test("Opening the job switcher offline for the first time keeps the document", async ({
  page,
  context,
}) => {
  await signInBoth(page);
  await openAndSettle(page, "/company", "api-job-switcher");
  await context.setOffline(true);
  const attempted = failedRead(page, /^\/api\/job-switcher\.data$/);
  await page.getByTestId("job-switcher-trigger").click();
  await attempted;
  await expectSameDocument(page);
});

test("Opening settings offline for the first time keeps the document", async ({
  page,
  context,
}) => {
  await signInBoth(page);
  await openAndSettle(page, "/company", "api-org-settings-account");
  await context.setOffline(true);
  const attempted = failedRead(page, /^\/api\/org-settings-account\.data$/);
  await page.getByTestId("shell-context-trigger").click();
  await page.getByTestId("shell-settings").click();
  await attempted;
  await expectSameDocument(page);
});

test("Typing a candidate skill offline for the first time keeps the document", async ({
  page,
  context,
}) => {
  await signIn(page);
  await openAndSettle(page, "/profile", "api-skills");
  await page.getByTestId("skills-add").click();
  const input = page.getByTestId("skills-bulk-input");
  await expect(input).toBeVisible();
  // The profile guards unsaved edits on unload; were the router to reload,
  // the browser would ask first — accept, so a reload is seen as one.
  page.on("dialog", (dialog) => void dialog.accept().catch(() => {}));
  await context.setOffline(true);
  const attempted = failedRead(page, /^\/api\/skills\.data$/);
  await input.click();
  await page.keyboard.type("Ty");
  await attempted;
  await expectSameDocument(page);
});

/**
 * A read-ahead that fails must leave nothing behind: with the line back, the
 * part's first use fetches the code as it always did. (A failed
 * `modulepreload` would stay in the module map and turn this very use into a
 * document reload.)
 */
test("A missed preload lets the job switcher load after reconnection without reloading", async ({
  page,
}) => {
  await signInBoth(page);
  let dropped = 0;
  await page.route("**/assets/api-job-switcher-*.js", async (route) => {
    if (route.request().resourceType() === "fetch") {
      dropped += 1;
      await route.abort("failed");
    } else await route.continue();
  });
  // Another route's module tells the read-ahead has run; the switcher's own was dropped —
  // two files, the route's module and the chunk of the `clientLoader` it answers a failed read with.
  await openAndSettle(page, "/company", "api-companies");
  expect(dropped).toBe(2);

  const fetchedAsScript = new Set<string>();
  page.on("response", (response) => {
    const path = new URL(response.url()).pathname;
    if (
      response.request().resourceType() === "script" &&
      moduleOf("api-job-switcher").test(path) &&
      response.ok()
    ) {
      fetchedAsScript.add(path);
    }
  });
  const code = page.waitForResponse(
    (response) =>
      response.request().resourceType() === "script" &&
      moduleOf("api-job-switcher").test(new URL(response.url()).pathname),
  );
  const answered = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/job-switcher.data",
  );
  await page.getByTestId("job-switcher-trigger").click();
  expect((await code).ok()).toBe(true);
  expect((await answered).ok()).toBe(true);
  // Both dropped files came back the ordinary way, as scripts.
  expect(fetchedAsScript.size).toBe(2);
  await expect(page.getByTestId("job-switcher-input")).toBeVisible();
  await expectSameDocument(page);
});
