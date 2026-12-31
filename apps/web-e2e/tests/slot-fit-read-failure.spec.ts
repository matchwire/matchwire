import { randomUUID } from "node:crypto";
import { expect, type Locator, type Page, test } from "@playwright/test";
import enMessages from "../../web/app/locales/en/messages.json" with { type: "json" };
import enPipeline from "../../web/app/locales/en/pipeline.json" with { type: "json" };
import jaMessages from "../../web/app/locales/ja/messages.json" with { type: "json" };
import jaPipeline from "../../web/app/locales/ja/pipeline.json" with { type: "json" };
import { scenePersonByEmail, seedScenePublishedJob } from "../helpers/candidate-seed";
import { withDb } from "../helpers/db";
import { expectHydrated } from "../helpers/hydration";
import { laneBudget } from "../helpers/lane-budget";
import { collectPageMetrics, pageOverflowPx } from "../helpers/reflow-geometry";
import { personByEmail, signIn, signInStaff, staffSignInWalk } from "../helpers/session";

/**
 * The word under the two propose forms — whether the typed interval sits
 * outside the availability the candidate registered — when its read is cut
 * off (design README §8, D-295). The chat's slot section and the candidacy
 * room keep the page and what was typed, and the note's place says the word
 * could not be checked.
 *
 * Only settled faces are asserted: the line that is shown, the values that
 * stayed, the note it turned into. The draws in between belong to the
 * component's own suite.
 *
 * The walks that fail one read alone route `/org/slot-fit` and nothing else.
 * The walks that cut the line use `context.setOffline` in a context that
 * never routed — a context that routes has its HTTP cache turned off, which
 * is where the app keeps the code it read ahead.
 *
 * Every row is this file's own: its candidate, its staff member, its job and
 * its chat.
 */

// Twice the lane's budget for one test: each walk signs in, and the line-down
// walks wait out the read-ahead of two documents.
test.describe.configure({
  mode: "serial",
  timeout: laneBudget(60_000, process.env.MW_E2E_WEB_SERVER === "prod"),
});
// The seeded availability is written in this zone, and the form reads the device's.
test.use({ timezoneId: "Asia/Tokyo" });

const ZONE = "Asia/Tokyo";
// The pair is made by the first walk and used by the ones after it.
let suffix: string;
let candidateEmail: string;
let staffEmail: string;
let organizationId: string;
let candidatePersonId: string;
let staffPersonId: string;
let jobId: string;
let threadId: string;
let candidacyId: string;

const DAY_MS = 24 * 60 * 60 * 1000;
/** The calendar day `n` days from now in the form's zone; every proposal takes a day of its own. */
function dayPlus(n: number): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(Date.now() + n * DAY_MS));
}

/** A published job, the pair's chat, a mutual pair, and the candidate free 13:00–17:00 every day. */
async function seedEngagement(): Promise<void> {
  await withDb(async (client) => {
    const { subjectToken: candidateToken } = await scenePersonByEmail(candidateEmail);
    const { subjectToken: staffToken } = await scenePersonByEmail(staffEmail);
    jobId = await seedScenePublishedJob({
      organizationId,
      title: `Slot fit ${suffix}`,
      description: "Reliability.",
      orgName: "Acme",
    });
    threadId = (
      await client.query<{ id: string }>(
        `INSERT INTO threads (organization_id, subject_kind, subject_ref)
           VALUES ($1, 'job', $2) RETURNING id`,
        [organizationId, jobId],
      )
    ).rows[0]?.id as string;
    await client.query(
      `INSERT INTO thread_topics (organization_id, thread_id, kind, ref, opened_at)
       SELECT organization_id, id, 'job', subject_ref, created_at FROM threads WHERE id = $1`,
      [threadId],
    );
    await client.query(
      `INSERT INTO thread_participants (organization_id, thread_id, person_id, role)
         VALUES ($1, $2, $3, 'candidate'), ($1, $2, $4, 'employer')`,
      [organizationId, threadId, candidatePersonId, staffPersonId],
    );
    await client.query(
      `INSERT INTO messages (organization_id, thread_id, sender_person_id, body)
         VALUES ($1, $2, $3, 'hello')`,
      [organizationId, threadId, staffPersonId],
    );
    await client.query(
      `INSERT INTO interests
         (organization_id, provenance, occurred_at, actor_token, direction, person_token, job_id, kind)
       VALUES
         ($1, 'provided', now() - interval '2 minutes', $2, 'job_to_person', $3, $4, 'interested'),
         ($1, 'provided', now() - interval '1 minute', $3, 'person_to_job', $3, $4, 'interested')`,
      [organizationId, staffToken, candidateToken, jobId],
    );
    await client.query(
      `INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role)
         VALUES ($1, $2, $3, 'owner')`,
      [organizationId, jobId, staffPersonId],
    );
    for (let n = 1; n <= 30; n++) {
      const day = dayPlus(n);
      await client.query(
        `INSERT INTO availability_slots (person_id, starts_at, ends_at, source)
           VALUES ($1, $2, $3, 'manual')`,
        [candidatePersonId, `${day}T13:00:00+09:00`, `${day}T17:00:00+09:00`],
      );
    }
  });
}

async function slotCount(): Promise<number> {
  return await withDb(
    async (client) =>
      (
        await client.query(
          `SELECT s.id FROM interview_slots s
             JOIN candidacies c ON c.id = s.candidacy_id
             JOIN requisitions r ON r.id = c.requisition_id
            WHERE r.job_id = $1 AND c.person_id = $2`,
          [jobId, candidatePersonId],
        )
      ).rowCount ?? 0,
  );
}

/** One propose form: where it lives, its test ids, and its two sentences. */
interface Face {
  url: () => string;
  /** The test-id stem of the form's fields and submit. */
  stem: string;
  note: string;
  form: (page: Page) => Locator;
  /** The rows the form's proposals appear as. */
  rows: (page: Page) => Locator;
  /** What the form says once its proposal went through. */
  sent: string;
  unchecked: { ja: string; en: string };
}

const THREAD: Face = {
  url: () => `/messages/${threadId}`,
  stem: "thread-slot-propose",
  note: "thread-slot-fit-note",
  form: (page) => page.getByTestId("thread-slot-propose-form"),
  rows: (page) => page.getByTestId("thread-slots").locator("> li"),
  sent: enMessages.slots.proposedNote,
  unchecked: { ja: jaMessages.slots.fitUnchecked, en: enMessages.slots.fitUnchecked },
};

const ROOM: Face = {
  url: () => `/jobs/${jobId}/pipeline/${candidacyId}`,
  stem: "slot-propose",
  note: "slot-fit-note",
  form: (page) => page.locator("#propose-slot"),
  rows: (page) => page.locator("[data-testid^='slot-status-']"),
  sent: enPipeline.candidacy.slotProposedNote,
  unchecked: {
    ja: jaPipeline.candidacy.slotFitUnchecked,
    en: enPipeline.candidacy.slotFitUnchecked,
  },
};

const field = (page: Page, face: Face, name: "date" | "start" | "end") =>
  page.getByTestId(`${face.stem}-${name}`);
const note = (page: Page, face: Face) => page.getByTestId(face.note);
const status = (page: Page, face: Face) => page.getByTestId(`${face.note}-status`);

/**
 * Every face the note's place takes from here on, kept in the page: `none`
 * for an empty place. A face that came and went between two looks is in it.
 */
async function watchFaces(page: Page, face: Face): Promise<void> {
  await page.evaluate((testId) => {
    const seen: string[] = [];
    (window as { __mwFaces?: string[] }).__mwFaces = seen;
    const read = () => {
      const shown =
        document.querySelector(`[data-testid='${testId}']`)?.getAttribute("data-face") ?? "none";
      if (seen.at(-1) !== shown) seen.push(shown);
    };
    new MutationObserver(read).observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-face"],
    });
    read();
  }, face.note);
}
const facesSeen = (page: Page) =>
  page.evaluate(() => [...((window as { __mwFaces?: string[] }).__mwFaces ?? [])]);

const FIT_READ = "/org/slot-fit.data";
const isFitRead = (url: string) => new URL(url).pathname === FIT_READ;

/** A switch over the one read: while `cut.on`, it is aborted on the wire and counted. */
async function routeFitRead(page: Page): Promise<{ on: boolean; aborted: number }> {
  const cut = { on: false, aborted: 0 };
  await page.route(`**${FIT_READ}*`, async (route) => {
    if (cut.on) {
      cut.aborted += 1;
      await route.abort("failed");
    } else await route.continue();
  });
  return cut;
}

/** The next answer the server gives the one read — armed before the typing that asks. */
function fitAnswered(page: Page): Promise<unknown> {
  return page.waitForResponse((response) => isFitRead(response.url()) && response.ok());
}

/** The page is the page: its form under the shell, in the document the mark was planted on. */
async function plantMark(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as { __mwSameDocument?: boolean }).__mwSameDocument = true;
  });
}
async function expectPageKept(page: Page, face: Face): Promise<void> {
  await expect(face.form(page)).toBeVisible();
  await expect(page.getByTestId("shell-header")).toBeVisible();
  expect(
    await page.evaluate(() => (window as { __mwSameDocument?: boolean }).__mwSameDocument === true),
  ).toBe(true);
}

/** The note says "outside" for the interval ending at `end`, and the status region says the same. */
async function expectOutside(page: Page, face: Face, end: string): Promise<void> {
  await expect(note(page, face)).toHaveAttribute("data-face", "outside");
  await expect(note(page, face)).toContainText(end);
  await expect(note(page, face)).toHaveAttribute("aria-hidden", "true");
  await expect(status(page, face)).toHaveText((await note(page, face).textContent()) ?? "");
}

/** The line that the word could not be checked, in the note's place and in the status region. */
async function expectUnchecked(page: Page, face: Face, locale: "ja" | "en" = "en"): Promise<void> {
  await expect(note(page, face)).toHaveAttribute("data-face", "unchecked");
  await expect(note(page, face)).toHaveText(face.unchecked[locale]);
  await expect(note(page, face)).toHaveAttribute("aria-hidden", "true");
  await expect(status(page, face)).toHaveText(face.unchecked[locale]);
  await expect(status(page, face)).toHaveAttribute("role", "status");
  await expect(page.getByTestId(face.stem)).toBeEnabled();
}

/** At the 320 floor the shown line wraps inside the form, and the page does not scroll sideways. */
async function expectHeldAt320(page: Page, face: Face): Promise<void> {
  const wide = page.viewportSize();
  await page.setViewportSize({ width: 320, height: 720 });
  await expect(note(page, face)).toBeVisible();
  const [line, form] = await Promise.all([
    note(page, face).boundingBox(),
    face.form(page).boundingBox(),
  ]);
  if (line === null || form === null) throw new Error("the line or its form has no box");
  expect(line.x).toBeGreaterThanOrEqual(form.x - 1);
  expect(line.x + line.width).toBeLessThanOrEqual(form.x + form.width + 1);
  expect(pageOverflowPx(await page.evaluate(collectPageMetrics))).toBeLessThanOrEqual(1);
  await page.setViewportSize(wide ?? { width: 1280, height: 720 });
}

/**
 * The form with one read failing alone: the line, the values kept, the note
 * it turns into once the read is back, and a send under a failing re-read.
 */
async function walkCutRead(page: Page, face: Face, day: string, draft: string | null) {
  const date = field(page, face, "date");
  const start = field(page, face, "start");
  const end = field(page, face, "end");
  const phone = page.getByTestId(`${face.stem}-contact-phone`);
  const contactNote = page.getByTestId(`${face.stem}-contact-note`);
  const reply = page.getByTestId("reply-body");
  const cut = await routeFitRead(page);
  await plantMark(page);
  await watchFaces(page, face);
  const sentToast = page.getByTestId("toast").filter({ hasText: face.sent });

  // 10:00–11:00 is before the registered 13:00–17:00.
  await date.fill(day);
  await start.fill("10:00");
  await end.fill("11:00");
  await phone.fill("0312345678");
  await contactNote.fill("front desk");
  if (draft !== null) await reply.fill(draft);
  await expectOutside(page, face, "11:00");

  const expectTypedKept = async (endValue: string) => {
    await expect(date).toHaveValue(day);
    await expect(end).toHaveValue(endValue);
    await expect(phone).toHaveValue("0312345678");
    await expect(contactNote).toHaveValue("front desk");
    if (draft !== null) await expect(reply).toHaveValue(draft);
  };

  // The read fails alone; the person moves the end.
  cut.on = true;
  // The field is brought into view first, so the typing itself moves nothing.
  await end.scrollIntoViewIfNeeded();
  const scrolledTo = await page.evaluate(() => window.scrollY);
  await end.fill("11:30");
  await expectUnchecked(page, face);
  expect(cut.aborted).toBe(1);
  await expect(end).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBe(scrolledTo);
  await expectTypedKept("11:30");
  await expectPageKept(page, face);
  await expectHeldAt320(page, face);

  // The read is back: the next interval typed is answered, outside.
  cut.on = false;
  let answered = fitAnswered(page);
  await end.fill("11:45");
  await answered;
  await expectOutside(page, face, "11:45");

  // An interval inside the availability, first under a failing read, then answered: nothing is shown.
  cut.on = true;
  await start.fill("13:00");
  await end.fill("14:00");
  await expectUnchecked(page, face);
  cut.on = false;
  answered = fitAnswered(page);
  await end.fill("14:30");
  await answered;
  await expect(note(page, face)).toHaveCount(0);
  await expect(status(page, face)).toHaveText("");

  // The note is shown again; the read behind the next send fails, and the send goes through.
  await end.fill("11:00");
  answered = fitAnswered(page);
  await start.fill("10:00");
  await answered;
  await expectOutside(page, face, "11:00");
  const shown = (await note(page, face).textContent()) ?? "";
  const rowsBefore = await face.rows(page).count();
  const slotsBefore = await slotCount();
  const abortedBefore = cut.aborted;
  // An earlier send's word has left, so the one seen next is this send's.
  await expect(sentToast).toHaveCount(0);
  const facesBefore = (await facesSeen(page)).length;
  cut.on = true;
  await page.getByTestId(face.stem).click();
  await expect(sentToast).toHaveCount(1);
  // The page's own re-read drew the new row, and the word's re-read was cut behind the same send.
  await expect(face.rows(page)).toHaveCount(rowsBefore + 1);
  await expect.poll(() => cut.aborted).toBe(abortedBefore + 1);
  expect(await slotCount()).toBe(slotsBefore + 1);
  await expect(note(page, face)).toHaveAttribute("data-face", "outside");
  await expect(note(page, face)).toHaveText(shown);
  await expect(status(page, face)).toHaveText(shown);
  await expectPageKept(page, face);
  /**
   * The settled end of the walk: with the read back, one more interval is
   * typed and answered — long after every cut re-read was drawn — and the
   * place never took the line for any of them in between.
   */
  const settle = async () => {
    cut.on = false;
    const last = fitAnswered(page);
    await end.fill("11:15");
    await last;
    await expectOutside(page, face, "11:15");
    const since = (await facesSeen(page)).slice(facesBefore);
    expect(since).not.toContain("unchecked");
    // The record is this document's, and it saw the last answer arrive.
    expect(since.at(-1)).toBe("outside");
  };
  return { cut, shown, settle };
}

test("Conversation keeps edits and allows proposals and replies when slot checks fail and recover (AC1, AC4, AC5)", async ({
  page,
}) => {
  suffix = randomUUID().slice(0, 8);
  candidateEmail = `slot-fit-candidate-${suffix}@example.com`;
  staffEmail = `slot-fit-staff-${suffix}@example.com`;
  await signIn(page, candidateEmail, "Slot Fit Candidate");
  const candidate = await personByEmail(candidateEmail);
  candidatePersonId = candidate.id;
  organizationId = candidate.organizationId;
  await signInStaff(page, staffEmail, "Slot Fit Staff");
  staffPersonId = (await personByEmail(staffEmail)).id;
  await seedEngagement();

  await page.goto(THREAD.url());
  await expectHydrated(page);
  await expect(THREAD.form(page).locator('input[name="timeZone"]')).toHaveValue(ZONE);
  // The first proposal opens the pair's selection record: the room exists after it.
  await field(page, THREAD, "date").fill(dayPlus(2));
  await field(page, THREAD, "start").fill("14:00");
  await field(page, THREAD, "end").fill("14:30");
  await page.getByTestId("thread-slot-propose").click();
  await expect(THREAD.rows(page)).toHaveCount(1);
  candidacyId = await withDb(
    async (client) =>
      (
        await client.query<{ id: string }>(
          `SELECT c.id FROM candidacies c JOIN requisitions r ON r.id = c.requisition_id
            WHERE r.job_id = $1 AND c.person_id = $2`,
          [jobId, candidatePersonId],
        )
      ).rows[0]?.id as string,
  );
  expect(candidacyId).toBeTruthy();

  const draft = `half-written reply ${suffix}`;
  const { cut, shown, settle } = await walkCutRead(page, THREAD, dayPlus(3), draft);

  // The reply written beside the form is still there; sent under the same failing re-read, it arrives.
  const reply = page.getByTestId("reply-body");
  await expect(reply).toHaveValue(draft);
  const abortedBefore = cut.aborted;
  await page.getByTestId("reply-submit").click();
  await expect(page.getByTestId("message-thread-pane").getByText(draft)).toBeVisible();
  await expect(reply).toHaveValue("");
  await expect.poll(() => cut.aborted).toBe(abortedBefore + 1);
  await expect(note(page, THREAD)).toHaveText(shown);
  await expect(status(page, THREAD)).toHaveText(shown);
  await expectPageKept(page, THREAD);
  await settle();
});

test("Selection room keeps edits and allows proposals when slot checks fail and recover (AC2, AC4, AC5)", async ({
  page,
}) => {
  await staffSignInWalk(page, staffEmail);
  await page.goto(ROOM.url());
  await expectHydrated(page);
  const { settle } = await walkCutRead(page, ROOM, dayPlus(4), null);
  await settle();
});

/**
 * Arm before the document is opened; the returned wait resolves once the app
 * has read the code of the route that answers the word ahead — its module and
 * its `clientLoader`'s — and no read-ahead request has moved for a moment.
 */
function fitCodeReadAhead(page: Page): () => Promise<void> {
  const open = new Set<unknown>();
  const seen = new Set<string>();
  let lastMoved = Date.now();
  const ours = (request: { resourceType(): string; url(): string }) =>
    request.resourceType() === "fetch" && new URL(request.url()).pathname.startsWith("/assets/");
  page.on("request", (request) => {
    if (!ours(request)) return;
    open.add(request);
    lastMoved = Date.now();
  });
  page.on("requestfinished", (request) => {
    if (!open.delete(request)) return;
    lastMoved = Date.now();
    const file = /^\/assets\/(org-slot-fit(?:-client-loader)?)-[\w-]+\.js$/.exec(
      new URL(request.url()).pathname,
    );
    if (file?.[1] !== undefined) seen.add(file[1]);
  });
  page.on("requestfailed", (request) => {
    if (open.delete(request)) lastMoved = Date.now();
  });
  return async () => {
    // The poll's own value says what it is still waiting for.
    await expect
      .poll(
        () =>
          seen.size === 2 && open.size === 0 && Date.now() - lastMoved >= 500
            ? "read ahead"
            : `read so far: [${[...seen].join(", ")}], ${open.size} in flight`,
        { timeout: 20_000 },
      )
      .toBe("read ahead");
  };
}

/** The form first used with the line down: the line; with the line back, the note. */
async function walkLineDown(page: Page, face: Face, day: string, locale: "ja" | "en") {
  await page.goto("about:blank");
  const codeRead = fitCodeReadAhead(page);
  await page.goto(face.url());
  await expectHydrated(page);
  await codeRead();
  await plantMark(page);

  await page.context().setOffline(true);
  await field(page, face, "date").fill(day);
  await field(page, face, "start").fill("10:00");
  await field(page, face, "end").fill("11:00");
  await expectUnchecked(page, face, locale);
  await expect(field(page, face, "end")).toHaveValue("11:00");
  await expectPageKept(page, face);
  await expectHeldAt320(page, face);

  await page.context().setOffline(false);
  const answered = fitAnswered(page);
  await field(page, face, "end").fill("11:30");
  await answered;
  await expectOutside(page, face, "11:30");
  await expectPageKept(page, face);
}

test.describe("with the line down", () => {
  // Keep Japanese coverage for the 320px offline warning.
  test.use({ locale: "ja-JP" });
  // The dev server compiles a module per request, so nothing is read ahead
  // there and a route first used offline has no code to answer with.
  test.skip(
    process.env.MW_E2E_WEB_SERVER !== "prod",
    "the read-ahead exists in a production build only",
  );

  test("Japanese offline notices fit both pages at 320px and recover after editing (AC3, AC5)", async ({
    page,
  }) => {
    await staffSignInWalk(page, staffEmail);
    await walkLineDown(page, THREAD, dayPlus(5), "ja");
    await walkLineDown(page, ROOM, dayPlus(6), "ja");
  });

  test("English offline notices fit both pages at 320px (AC5)", async ({ browser, baseURL }) => {
    const context = await browser.newContext({
      baseURL,
      locale: "en-US",
      timezoneId: ZONE,
    });
    const page = await context.newPage();
    try {
      await staffSignInWalk(page, staffEmail);
      await walkLineDown(page, THREAD, dayPlus(7), "en");
      await walkLineDown(page, ROOM, dayPlus(8), "en");
    } finally {
      await context.close();
    }
  });
});
