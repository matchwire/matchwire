import { randomUUID } from "node:crypto";
import { ThreadWorkstateRefusedError } from "@matchwire/db";
import { expect, type Page, test } from "@playwright/test";
import { seedScenePublishedJob } from "../helpers/candidate-seed";
import { seedApplicationGrant, withDb } from "../helpers/db";
import { expectHydrated } from "../helpers/hydration";
import { personByEmail, signIn, signInBoth, signOutViaShell } from "../helpers/session";
import {
  delayTabReads,
  expectNoPendingUnderBudget,
  installTabMoveObservers,
  readTabMoveCounts,
  resetTabMoveCounts,
  undelayTabReads,
} from "../helpers/tab-moves";
import { seedThreadWorkstate } from "../helpers/workstate-seed";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

/**
 * Covers the employer inbox's default assignment tab, two-pane URL selection and
 * the narrow one-pane face (D-224),
 * the candidate's name under a full grant, replies, workstate changes,
 * read-only non-participant access, the forged POST's form-error refusal, pane-local 404,
 * and staff authentication. It runs serially because it owns shared database seed.
 */

test.describe.configure({ mode: "serial" });

/**
 * The rail settles after a send: the fetcher's revalidation GET lands and the
 * router goes idle. A click while it is loading is IGNORED by design (one
 * server arrival), so a walk that sends twice waits here between the sends.
 */
async function railIdle(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const router = (
      window as unknown as {
        __reactRouterDataRouter?: {
          state: { revalidation: string; fetchers: Map<string, { state: string }> };
        };
      }
    ).__reactRouterDataRouter;
    if (router === undefined) return false;
    const { state } = router;
    return (
      state.revalidation === "idle" &&
      Array.from(state.fetchers.values()).every((fetcher) => fetcher.state === "idle")
    );
  });
}

/** Page-scoped scrim counter — a true navigation would reset it to undefined. */
async function armScrimCounter(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as { __scrimCount?: number }).__scrimCount = 0;
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          const hasScrim =
            node instanceof HTMLElement &&
            (node.matches('[data-testid="navigation-progress"]') ||
              node.querySelector('[data-testid="navigation-progress"]') !== null);
          if (hasScrim) {
            (window as { __scrimCount?: number }).__scrimCount =
              ((window as { __scrimCount?: number }).__scrimCount ?? 0) + 1;
          }
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
}

const RESUME = JSON.stringify({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Inbox Person" },
});
const suffix = randomUUID().slice(0, 8);
const ownerEmail = `inbox-owner-${suffix}@example.com`;

/** Serial-state carried across tests (fresh contexts per test). */
let organizationId = "";
let ownerId = "";
let candidateId = "";
let threadMine = "";
let threadOther = "";

async function seedPerson(name: string, email: string): Promise<string> {
  return await withDb(async (client) => {
    const result = await client.query<{ id: string }>(
      `INSERT INTO persons (name, email, resume) VALUES ($1, $2, $3) RETURNING id`,
      [name, email, RESUME],
    );
    const id = result.rows[0]?.id;
    if (id === undefined) throw new Error("person seed failed");
    return id;
  });
}

async function seedJob(organization: string, title: string): Promise<string> {
  return await seedScenePublishedJob({
    organizationId: organization,
    title,
    description: "E2E message inbox posting.",
  });
}

/**
 * A job-subject thread (candidate + employer) with ordered seed messages.
 * `origin` seeds the human/agent axis; the sender's participant role
 * on the thread supplies the side. Returns the thread id + message ids in
 * seed order (the fold's runId is the run's FIRST message id).
 */
async function seedThread(input: {
  organizationId: string;
  candidateId: string;
  employerId: string;
  jobId: string;
  messages: Array<{ senderId: string; body: string; origin?: "human" | "agent" }>;
}): Promise<{ threadId: string; messageIds: string[] }> {
  return await withDb(async (client) => {
    const thread = await client.query<{ id: string }>(
      `INSERT INTO threads (organization_id, subject_kind, subject_ref) VALUES ($1, 'job', $2) RETURNING id`,
      [input.organizationId, input.jobId],
    );
    const threadId = thread.rows[0]?.id;
    if (threadId === undefined) throw new Error("thread seed failed");
    // The chat's first topic opens at its birth (one chat per candidate, jobs as topics).
    await client.query(
      `INSERT INTO thread_topics (organization_id, thread_id, kind, ref, opened_at)
       SELECT organization_id, id, 'job', subject_ref, created_at FROM threads WHERE id = $1`,
      [threadId],
    );
    await client.query(
      `INSERT INTO thread_participants (organization_id, thread_id, person_id, role)
       VALUES ($1, $2, $3, 'candidate'), ($1, $2, $4, 'employer')`,
      [input.organizationId, threadId, input.candidateId, input.employerId],
    );
    // The seated staff member owns the job: the company's voice in the chat is
    // the job's staff and the admins who can see it, and the seeded
    // sign-in is a plain member.
    await client.query(
      `INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role)
       VALUES ($1, $2, $3, 'owner') ON CONFLICT DO NOTHING`,
      [input.organizationId, input.jobId, input.employerId],
    );
    const messageIds: string[] = [];
    for (const [index, message] of input.messages.entries()) {
      // Explicit, strictly increasing timestamps keep the (created_at, id)
      // total order deterministic across same-millisecond inserts.
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO messages (organization_id, thread_id, sender_person_id, origin, body, created_at)
         VALUES ($1, $2, $3, $4, $5, now() - make_interval(secs => $6)) RETURNING id`,
        [
          input.organizationId,
          threadId,
          message.senderId,
          message.origin ?? "human",
          message.body,
          input.messages.length - index,
        ],
      );
      const id = inserted.rows[0]?.id;
      if (id === undefined) throw new Error("message seed failed");
      messageIds.push(id);
    }
    return { threadId, messageIds };
  });
}

async function seedAgreementTopic(input: {
  threadId: string;
  candidateId: string;
  employerId: string;
  minutesLater: number;
}): Promise<string> {
  return await withDb(async (client) => {
    const agreement = await client.query<{ id: string }>(
      `INSERT INTO agreements
         (organization_id, person_id, thread_id, origin, recorded_by_person_id, recorded_at, answer, answered_at)
       SELECT organization_id, $2, id, 'chat', $3,
              created_at + ($4 - 1) * interval '1 minute', 'proceed', created_at + $4 * interval '1 minute'
         FROM threads WHERE id = $1 RETURNING id`,
      [input.threadId, input.candidateId, input.employerId, input.minutesLater],
    );
    const agreementId = agreement.rows[0]?.id;
    if (agreementId === undefined) throw new Error("agreement seed failed");
    await client.query(
      `INSERT INTO thread_topics (organization_id, thread_id, kind, ref, opened_at)
       SELECT organization_id, id, 'agreement', $2, created_at + $3 * interval '1 minute'
         FROM threads WHERE id = $1`,
      [input.threadId, agreementId, input.minutesLater],
    );
    await client.query(
      `UPDATE threads SET subject_kind = 'agreement', subject_ref = $2, updated_at = now() WHERE id = $1`,
      [input.threadId, agreementId],
    );
    return agreementId;
  });
}

async function messageCountOf(threadId: string): Promise<number> {
  return await withDb(
    async (client) =>
      (
        await client.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM messages WHERE thread_id = $1",
          [threadId],
        )
      ).rows[0]?.n ?? 0,
  );
}

test("By default /messages shows assigned threads, their count and a placeholder", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await signInBoth(page, ownerEmail, "Inbox Owner");
  const owner = await personByEmail(ownerEmail);
  organizationId = owner.organizationId;
  ownerId = owner.id;
  // The seed writes the roster row, as every product door onto the staff roster does:
  // a staff account without it is a state the product does not leave behind, and
  // `saveThreadWorkstate`'s roster check refuses self-assignment against it.
  candidateId = await seedPerson("Alex Candidate", `inbox-candidate-${suffix}@example.com`);
  const jobId = await seedJob(organizationId, `Inbox Mine ${suffix}`);

  // This thread is assigned to the viewer; latest-message sender does not determine the tab.
  const mine = await seedThread({
    organizationId,
    candidateId,
    employerId: ownerId,
    jobId,
    messages: [
      { senderId: ownerId, body: "I am reaching out after reading your profile." },
      { senderId: candidateId, body: "Thanks. I would like to hear more." },
    ],
  });
  threadMine = mine.threadId;
  await seedThreadWorkstate({ organizationId, threadId: threadMine, assigneePersonId: ownerId });

  // The seed above goes through `saveThreadWorkstate`, so the roster gate the UI
  // meets guards the fixture too — assert that from the seed side, which is the
  // one thing the DB lane's refusal coverage cannot show. `candidateId` is a real
  // person with no `org_memberships` row: exactly the shape the writer refuses.
  // ONE assertion, and it carries the unexpected error itself into the diff when
  // the rejection is not the refusal. The refusal writes NOTHING, and the tab
  // count and assignee assertions below are the witness for that — had it landed,
  // For you (1) would read For you (0).
  const refusal = await seedThreadWorkstate({
    organizationId,
    threadId: threadMine,
    assigneePersonId: candidateId,
  }).then(
    () => "no refusal: the seed accepted a non-member assignee",
    (error: unknown) => (error instanceof ThreadWorkstateRefusedError ? error.reason : error),
  );
  expect(refusal).toBe("assignee_not_found");

  // This open thread belongs to another staff participant and is absent from the
  // viewer's assignment tab.
  const staffId = await seedPerson("Acme Staff", `inbox-staff-${suffix}@example.com`);
  const other = await seedThread({
    organizationId,
    candidateId,
    employerId: staffId,
    jobId,
    messages: [{ senderId: staffId, body: "A note from the hiring team." }],
  });
  threadOther = other.threadId;

  await page.goto("/messages");
  // The assignment tab is default and carries `aria-current`.
  await expect(page.getByTestId("tab-mine")).toHaveAttribute("aria-current", "page");
  // Counts are part of tab copy, so assert the complete label.
  // copy-free: the tab includes the live assignment count.
  await expect(page.getByTestId("tab-mine")).toContainText("For you (1)");
  await expect(page.getByTestId("messages-list")).toBeVisible();
  await expect(page.getByTestId(`thread-${threadMine}`)).toBeVisible();
  await expect(page.getByTestId(`thread-${threadOther}`)).toHaveCount(0);
  // Wide layout shows an unselected placeholder in the detail pane.
  await expect(page.getByTestId("thread-pane-placeholder")).toBeVisible();
});

test("Tabs stay interactive during 300ms loads and the underline moves before the URL changes", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await signInBoth(page, ownerEmail, "Inbox Owner");
  await page.goto("/messages");
  await expect(page.getByTestId("tab-mine")).toHaveAttribute("aria-current", "page");
  await expect(page.getByTestId(`thread-${threadMine}`)).toBeVisible();
  await expect(page.getByTestId("messages-lens")).toHaveAttribute("aria-busy", "false");
  await expectHydrated(page);
  await installTabMoveObservers(page, {
    busyTestId: "messages-lens",
    triggerSelector: '[data-testid="message-tabs"] a',
  });
  await delayTabReads(page);

  // The pressed tab's underline moves before the read returns.
  await page.getByTestId("tab-all").click();
  await expect(page.getByTestId("tab-all")).toHaveAttribute("aria-current", "page");
  await expect(page).toHaveURL(/\/messages\?tab=all$/);
  await expect(page.getByTestId("messages-lens")).toHaveAttribute("aria-busy", "false");
  await expect(page.getByTestId(`thread-${threadOther}`)).toBeVisible();
  await page.getByTestId("tab-mine").click();
  await expect(page.getByTestId("tab-mine")).toHaveAttribute("aria-current", "page");
  await expect(page).toHaveURL(/\/messages$/);
  await expect(page.getByTestId("messages-lens")).toHaveAttribute("aria-busy", "false");
  await expect(page.getByTestId(`thread-${threadOther}`)).toHaveCount(0);
  await page.getByTestId("tab-all").click();
  await expect(page).toHaveURL(/\/messages\?tab=all$/);
  await expect(page.getByTestId("messages-lens")).toHaveAttribute("aria-busy", "false");
  await expect(page.getByTestId(`thread-${threadOther}`)).toBeVisible();

  const delayed = await readTabMoveCounts(page);
  expect(delayed).toBeDefined();
  expect(delayed?.scrims).toBe(0);
  expect(delayed?.busy).toBeGreaterThanOrEqual(3);
  expect(delayed?.pending).toBeGreaterThanOrEqual(1);
  expect(delayed?.underlineFirst).toBeGreaterThanOrEqual(3);
  expect(delayed?.disabledWhileBusy).toBe(0);
  await expect(page.getByTestId("tab-pending")).toHaveCount(0);
  await expect(page.locator('[data-testid="message-tabs"] a[aria-busy]')).toHaveCount(0);

  // The control round: the same switches with no delay show neither the
  // scrim nor the pending face.
  await undelayTabReads(page);
  await resetTabMoveCounts(page);
  await page.getByTestId("tab-mine").click();
  await expect(page).toHaveURL(/\/messages$/);
  await expect(page.getByTestId("messages-lens")).toHaveAttribute("aria-busy", "false");
  await page.getByTestId("tab-all").click();
  await expect(page).toHaveURL(/\/messages\?tab=all$/);
  await expect(page.getByTestId("messages-lens")).toHaveAttribute("aria-busy", "false");
  const undelayed = await readTabMoveCounts(page);
  expect(undelayed).toBeDefined();
  expect(undelayed?.scrims).toBe(0);
  expectNoPendingUnderBudget(undelayed);
  expect(undelayed?.disabledWhileBusy).toBe(0);
});

test("At 390px the list collapses, Tab skips it and Back restores the original list", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await signInBoth(page, ownerEmail, "Inbox Owner");
  await page.setViewportSize({ width: 390, height: 844 });

  // Nothing selected: the list alone.
  await page.goto("/messages?tab=all");
  await expect(page.getByTestId("messages-list-pane")).toBeVisible();
  await expect(page.getByTestId("thread-pane")).toBeHidden();
  await page.getByTestId(`thread-link-${threadMine}`).click();
  await expect(page).toHaveURL(new RegExp(`/messages/${threadMine}\\?tab=all$`));

  // AC1: the thread alone, its heading inside the first view.
  await expect(page.getByTestId("message-thread-pane")).toBeVisible();
  await expect(page.getByTestId("messages-list-pane")).toBeHidden();
  await expect(page.getByTestId("skip-to-thread")).toBeHidden();
  const heading = await page.getByTestId("thread-candidate").boundingBox();
  expect(heading?.y ?? Number.NEGATIVE_INFINITY).toBeGreaterThanOrEqual(0);
  expect(heading?.y ?? Number.POSITIVE_INFINITY).toBeLessThan(844);

  // AC2: from the page top to the reply box, every stop is the shell's header
  // or the thread pane's — none in the folded list — and the first stop past
  // the shell is the way back.
  await page.goto(`/messages/${threadMine}?tab=all`);
  await expectHydrated(page);
  const stops: string[] = [];
  for (let press = 0; press < 40 && stops.at(-1) !== "thread:reply-body"; press++) {
    await page.keyboard.press("Tab");
    stops.push(
      await page.evaluate(() => {
        const active = document.activeElement;
        if (!(active instanceof HTMLElement)) return "none";
        const region =
          active.closest('[data-testid="messages-list-pane"]') !== null
            ? "list"
            : active.closest('[data-testid="thread-pane"]') !== null
              ? "thread"
              : active.closest('[data-testid="shell-header"]') !== null ||
                  active.dataset.testid === "shell-skip-link"
                ? "shell"
                : "other";
        return `${region}:${active.dataset.testid ?? active.tagName}`;
      }),
    );
  }
  expect(stops.at(-1)).toBe("thread:reply-body");
  expect(stops.filter((stop) => !stop.startsWith("shell:") && !stop.startsWith("thread:"))).toEqual(
    [],
  );
  expect(stops.find((stop) => !stop.startsWith("shell:"))).toBe("thread:back-to-messages");

  // AC3: the skip link's next Tab stop is the way back.
  await page.goto(`/messages/${threadMine}?tab=all`);
  await expectHydrated(page);
  await page.keyboard.press("Tab");
  await expect(page.getByTestId("shell-skip-link")).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await expect(page.getByTestId("back-to-messages")).toBeFocused();

  // AC4: the way back returns to the list it came from.
  await page.getByTestId("back-to-messages").click();
  await expect(page).toHaveURL(/\/messages\?tab=all$/);
  await expect(page.getByTestId("tab-all")).toHaveAttribute("aria-current", "page");
  await expect(page.getByTestId("messages-list-pane")).toBeVisible();
  await expect(page.getByTestId("thread-pane")).toBeHidden();
});

/** The region and testid of the active element, as the 390 walk names them. */
async function activeStop(page: Page): Promise<string> {
  return await page.evaluate(() => {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement)) return "none";
    const region =
      active.closest('[data-testid="messages-list-pane"]') !== null
        ? "list"
        : active.closest('[data-testid="thread-pane"]') !== null
          ? "thread"
          : active.closest('[data-testid="shell-header"]') !== null ||
              active.dataset.testid === "shell-skip-link"
            ? "shell"
            : "other";
    return `${region}:${active.dataset.testid ?? active.tagName}`;
  });
}

/** Tab from the current focus until the reply box; the stops passed, the reply box last. */
async function tabToReply(page: Page): Promise<string[]> {
  const stops: string[] = [];
  for (let press = 0; press < 80 && stops.at(-1) !== "thread:reply-body"; press++) {
    await page.keyboard.press("Tab");
    stops.push(await activeStop(page));
  }
  expect(stops.at(-1)).toBe("thread:reply-body");
  return stops;
}

test("At 1280px the skip link focuses the selected thread regardless of list length", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await signInBoth(page, ownerEmail, "Inbox Owner");
  await page.setViewportSize({ width: 1280, height: 900 });

  // AC1: shell skip link → Tab → the thread skip link, visible at the list's
  // top-left → Enter → focus on the thread pane → Tab → inside the pane.
  await page.goto(`/messages/${threadMine}?tab=all`);
  await expectHydrated(page);
  await expect(page.getByTestId("messages-list-pane")).toBeVisible();
  const skip = page.getByTestId("skip-to-thread");
  await expect(skip).toHaveCount(1);
  // Unfocused it is the 1px sr-only box: Playwright counts a 1×1 element as
  // visible, so measure the box rather than asking `toBeHidden`.
  const idle = await skip.boundingBox();
  expect(idle?.width ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(1);
  expect(idle?.height ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(1);
  await page.keyboard.press("Tab");
  await expect(page.getByTestId("shell-skip-link")).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await expect(skip).toBeFocused();
  await expect(skip).toBeVisible();
  const list = await page.getByTestId("messages-list-pane").boundingBox();
  const box = await skip.boundingBox();
  expect(Math.abs((box?.x ?? Number.NaN) - (list?.x ?? Number.NaN))).toBeLessThanOrEqual(1);
  expect(Math.abs((box?.y ?? Number.NaN) - (list?.y ?? Number.NaN))).toBeLessThanOrEqual(1);
  await page.keyboard.press("Enter");
  expect(await page.evaluate(() => document.activeElement?.id)).toBe("thread-pane");
  await page.keyboard.press("Tab");
  expect(await activeStop(page)).toMatch(/^thread:/);

  // AC2: the skip path reaches the reply box in the same count on the two-row
  // view (?tab=all) and the one-row view (For you). The straight walk
  // still stops once per row, so the two-row face has more list stops.
  const viaSkip = async (url: string): Promise<number> => {
    await page.goto(url);
    await expectHydrated(page);
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
    await expect(page.getByTestId("skip-to-thread")).toBeFocused();
    await page.keyboard.press("Enter");
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("thread-pane");
    const stops = await tabToReply(page);
    expect(stops.filter((stop) => stop.startsWith("list:"))).toEqual([]);
    return stops.length;
  };
  const straightListStops = async (url: string): Promise<number> => {
    await page.goto(url);
    await expectHydrated(page);
    return (await tabToReply(page)).filter((stop) => stop.startsWith("list:")).length;
  };
  const twoRows = `/messages/${threadMine}?tab=all`;
  const oneRow = `/messages/${threadMine}`;
  expect(await viaSkip(twoRows)).toBe(await viaSkip(oneRow));
  const straightTwo = await straightListStops(twoRows);
  const straightOne = await straightListStops(oneRow);
  expect(straightTwo).toBeGreaterThan(straightOne);
  // Both straight walks pass the skip link itself and the five tabs first.
  expect(straightOne).toBeGreaterThanOrEqual(1 + 5 + 1);

  // AC3: no thread selected, no second skip link.
  await page.goto("/messages?tab=all");
  await expectHydrated(page);
  await expect(page.getByTestId("messages-list-pane")).toBeVisible();
  await expect(page.getByTestId("skip-to-thread")).toHaveCount(0);
});

test("a candidate's message under a full grant carries the candidate's name", async ({ page }) => {
  test.setTimeout(240_000);
  await signInBoth(page, ownerEmail, "Inbox Owner");
  const foldCandidateId = await seedPerson(
    "Jamie Chen",
    `inbox-fold-candidate-${suffix}@example.com`,
  );
  // Sender labels carry the candidate's name only under a full grant
  // (ADR-0200); this world has the person's explicit consent.
  await withDb(async (client) => {
    await seedApplicationGrant(client, organizationId, foldCandidateId);
  });
  const jobId = await seedJob(organizationId, `Inbox Actors ${suffix}`);
  const { threadId, messageIds } = await seedThread({
    organizationId,
    candidateId: foldCandidateId,
    employerId: ownerId,
    jobId,
    messages: [{ senderId: foldCandidateId, body: "Nice to meet you." }],
  });
  const [m1] = messageIds;

  await page.goto(`/messages/${threadId}`);
  await expect(page.getByTestId("message-thread-pane")).toBeVisible();
  // copy-free: the full grant reveals the seeded name.
  await expect(page.getByTestId(`message-${m1}`)).toContainText("Jamie Chen");
});

test("reply, status, assign/unassign update the pane and the tab counts", async ({ page }) => {
  test.setTimeout(240_000);
  await signInBoth(page, ownerEmail, "Inbox Owner");

  await page.goto(`/messages/${threadMine}`);
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await armScrimCounter(page);
  const settledUrl = page.url();
  await page.getByTestId("reply-body").fill("Let us talk. I will send a few times.");
  await page.getByTestId("reply-submit").click();
  await expect(page.getByTestId("thread-messages")).toContainText(
    // copy-free: the recruiter typed this reply.
    "Let us talk. I will send a few times.",
  );
  await expect(page.getByTestId("reply-body")).toHaveValue("");
  await expect(page.getByTestId("reply-status")).toHaveText("Your reply was sent.");
  await expect(page.getByTestId("toast")).toHaveCount(0);
  const before = await messageCountOf(threadMine);
  expect(before).toBe(3);

  // Changing workstate disables the newly current status action and
  // confirms with the verb-specific toast. Pressed from the keyboard, the
  // hand keeps the focus as the current status until the person moves on:
  // Tab goes to its neighbour, and the way back skips it.
  const inProgress = page.getByTestId("set-status-in_progress");
  await inProgress.focus();
  await page.keyboard.press("Enter");
  // copy-free: the toast inserts the localized status label.
  await expect(
    page.getByTestId("toast").filter({ hasText: "Marked as In progress." }),
  ).toBeVisible();
  await expect(page.getByTestId("thread-status")).toHaveText("In progress");
  await expect(inProgress).toBeDisabled();
  await railIdle(page);
  await expect(inProgress).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByTestId("set-status-closed")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(page.getByTestId("set-status-open")).toBeFocused();
  await expect(inProgress).toBeDisabled();

  // The reply→status walk stayed on the rail: no scrim, URL unmoved.
  expect(page.url()).toBe(settledUrl);
  expect(await page.evaluate(() => (window as { __scrimCount?: number }).__scrimCount)).toBe(0);

  // Self-assignment adds the thread to the assignment tab.
  await page.goto(`/messages/${threadOther}`);
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await armScrimCounter(page);
  await page.getByTestId("assign-self").click();
  // Wait for the updated state before checking the toast so an early message cannot hide a
  // stale screen.
  // copy-free: the assignee has the seeded name.
  await expect.soft(page.getByTestId("thread-assignee")).toContainText("Inbox Owner");
  // copy-free: the initial comes from the seeded name Inbox Owner.
  await expect
    .soft(page.getByTestId("thread-assignee").getByTestId("person-chip-initial"))
    .toHaveText("I");
  // `toHaveText([])` rather than `toHaveCount(0)`: an empty expected LIST puts
  // the Banner's own words in the failure diff, so the log carries the REASON
  // ("The member chosen to handle this chat could not be found in the organization.") and not merely that something was there.
  await expect.soft(page.getByTestId("message-error")).toHaveText([]);
  await expect(
    page.getByTestId("toast").filter({ hasText: "You are now handling this chat." }),
  ).toBeVisible();
  await expect(page.getByTestId("unassign-self")).toBeVisible();
  expect(await page.evaluate(() => (window as { __scrimCount?: number }).__scrimCount)).toBe(0);
  await page.goto("/messages");
  // Count the threads visible through ownership as well as direct assignment.
  // copy-free: the tab includes the live assignment count.
  await expect(page.getByTestId("tab-mine")).toContainText("For you (3)");
  await expect(page.getByTestId(`thread-${threadOther}`)).toBeVisible();
  // copy-free: the assignee has the seeded name.
  await expect(page.getByTestId(`assignee-${threadOther}`)).toContainText("Inbox Owner");
  await expect(
    page.getByTestId(`assignee-${threadOther}`).getByTestId("person-chip-image"),
  ).toHaveCount(0);

  // Unassignment removes it from the assignment tab.
  await page.goto(`/messages/${threadOther}`);
  await page.getByTestId("unassign-self").click();
  await expect(page.getByTestId("thread-assignee")).toContainText("Unassigned");
  await page.goto("/messages");
  // copy-free: the tab includes the live assignment count.
  await expect(page.getByTestId("tab-mine")).toContainText("For you (2)");
  await expect(page.getByTestId(`thread-${threadOther}`)).toHaveCount(0);
});

test("A failed send shows an inline error and keeps the draft for retry", async ({ page }) => {
  test.setTimeout(240_000);
  await signInBoth(page, ownerEmail, "Inbox Owner");
  await page.goto(`/messages/${threadMine}`);
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  const before = await messageCountOf(threadMine);
  const statusBefore = await page.getByTestId("thread-status").textContent();

  // Cut the line to the thread's single-fetch endpoint entirely — the POST
  // and any GET behind it: a failed send must not re-read the page (that
  // read would fail too and take the shell's boundary with it).
  let cut = true;
  await page.route("**/messages/*.data*", async (route) => {
    if (cut) await route.abort("failed");
    else await route.continue();
  });

  // AC1: a workstate change with a draft reply in the composer.
  await page.getByTestId("reply-body").fill("This is my draft reply.");
  await page.getByTestId("set-status-closed").click();
  const banner = page.getByTestId("message-error");
  await expect(banner).toBeVisible();
  await expect(banner).toHaveAttribute("role", "alert");
  await expect(banner).toContainText("Could not send. Check your connection and try again.");
  await expect(page.getByTestId("message-error-retry")).toBeVisible();
  // The face stayed — no boundary, the record and the draft intact.
  await expect(page.getByTestId("message-thread-pane")).toBeVisible();
  await expect(page.getByTestId("thread-messages")).toBeVisible();
  await expect(page.getByTestId("message-thread-pane")).not.toContainText("Back to home");
  await expect(page.getByTestId("messages-list-pane")).toBeVisible();
  // copy-free: the reply is user input.
  await expect(page.getByTestId("reply-body")).toHaveValue("This is my draft reply.");
  await expect(page.getByTestId("thread-status")).toHaveText(statusBefore ?? "");
  await expect(page.getByTestId("toast")).toHaveCount(0);
  await railIdle(page);

  // AC2: the reply itself — same face, the body kept. The second cut-off
  // POST is the reply's own, not the status walk's leftover.
  const replyCut = page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      request.url().includes(`/messages/${threadMine}.data`) &&
      request.postData()?.includes("reply") === true,
  );
  await page.getByTestId("reply-submit").click();
  await replyCut;
  await expect(banner).toContainText("Could not send");
  // copy-free: the reply is user input.
  await expect(page.getByTestId("reply-body")).toHaveValue("This is my draft reply.");
  await expect(page.getByTestId("message-thread-pane")).not.toContainText("Back to home");
  await expect(page.getByTestId("messages-list-pane")).toBeVisible();
  expect(await messageCountOf(threadMine)).toBe(before);
  await railIdle(page);

  // The line comes back: the retry sends the same reply, which lands in the
  // record, clears the composer and the Banner.
  cut = false;
  await page.getByTestId("message-error-retry").click();
  // copy-free: the reply is user input.
  await expect(page.getByTestId("thread-messages")).toContainText("This is my draft reply.");
  await expect(page.getByTestId("reply-body")).toHaveValue("");
  await expect(page.getByTestId("message-error")).toHaveCount(0);
  expect(await messageCountOf(threadMine)).toBe(before + 1);
});

test("teammate who is neither the job's staff nor an admin: condition note, forced reply refused as a form error; made an owner, the reply box opens; 404 in the pane, signed-out bounce", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const teamSuffix = randomUUID().slice(0, 8);

  // The participant was seeded separately from the signed-in member.
  const teammateEmail = `inbox-teammate-${teamSuffix}@example.com`;
  await signInBoth(page, teammateEmail, "Inbox Teammate");
  const teammate = await personByEmail(teammateEmail);
  const staffId = await seedPerson("Acme Taylor", `inbox-staff2-${teamSuffix}@example.com`);
  const soloCandidateId = await seedPerson(
    "Another Candidate",
    `inbox-candidate2-${teamSuffix}@example.com`,
  );
  const jobId = await seedJob(teammate.organizationId, `Inbox Teammate ${teamSuffix}`);
  const { threadId } = await seedThread({
    organizationId: teammate.organizationId,
    candidateId: soloCandidateId,
    employerId: staffId,
    jobId,
    messages: [{ senderId: staffId, body: "A note from the hiring team." }],
  });

  // Read-only conversation: the reply box is replaced by the explanatory note.
  await page.goto(`/messages/${threadId}`);
  // copy-free: the staff message is seeded.
  await expect(page.getByTestId("thread-messages")).toContainText("A note from the hiring team.");
  await expect(page.getByTestId("reply-locked-note")).toBeVisible();
  await expect(page.getByTestId("reply-body")).toHaveCount(0);

  // A forced submit with no rendered form hits the seam refusal as a form
  // error — never a 500. The seam's zero writes and zero deliveries are
  // packages/db's messaging test.
  const forced = await page.request.post(`/messages/${threadId}`, {
    form: { _action: "reply", body: "Sending without an assignment." },
  });
  expect(forced.status()).toBe(400);

  // Staffing the job is what gives the voice (ADR-0149's one sharing verb):
  // made an owner, the same teammate — still no participant row — gets the
  // reply box and their reply lands under their own name.
  await withDb((client) =>
    client.query(
      `INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role)
       VALUES ($1, $2, $3, 'owner')`,
      [teammate.organizationId, jobId, teammate.id],
    ),
  );
  await page.goto(`/messages/${threadId}`);
  await expect(page.getByTestId("reply-locked-note")).toHaveCount(0);
  // copy-free: the reply is user input.
  await page.getByTestId("reply-body").fill("I am replying as the assigned staff member.");
  await page.getByTestId("reply-submit").click();
  // copy-free: the reply is user input.
  await expect(page.getByTestId("thread-messages")).toContainText(
    "I am replying as the assigned staff member.",
  );
  // copy-free: the sender has the seeded name.
  await expect(page.getByTestId("thread-messages")).toContainText("Inbox Teammate");
  expect(await messageCountOf(threadId)).toBe(2);

  // The pane's own boundary renders one
  // identical 404 for garbage and nonexistent ids — the list survives.
  await page.goto("/messages/not-a-uuid");
  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
  await expect(page.getByTestId("messages-list-pane")).toBeVisible();
  await page.goto(`/messages/${randomUUID()}`);
  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();

  // Route protection: signed out, both routes bounce to the STAFF sign-in
  // with the refused destination carried as returnTo.
  await page.goto("/messages");
  await signOutViaShell(page);
  await page.goto("/messages");
  await expect(page).toHaveURL("/org/signin?returnTo=%2Fmessages");
  await page.goto(`/messages/${threadId}`);
  await expect(page).toHaveURL(
    `/org/signin?returnTo=${encodeURIComponent(`/messages/${threadId}`)}`,
  );
});

test("After the candidate agrees, the company proposes a slot under the agreement without a job", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await signInBoth(page, ownerEmail, "Inbox Owner");
  const agreedCandidateId = await seedPerson(
    "Casey Green",
    `inbox-agreed-candidate-${suffix}@example.com`,
  );
  const jobA = await seedJob(organizationId, `Inbox Agreed A ${suffix}`);
  const { threadId } = await seedThread({
    organizationId,
    candidateId: agreedCandidateId,
    employerId: ownerId,
    jobId: jobA,
    messages: [{ senderId: ownerId, body: "I am writing about job A." }],
  });
  await seedAgreementTopic({
    threadId,
    candidateId: agreedCandidateId,
    employerId: ownerId,
    minutesLater: 5,
  });

  await page.goto(`/messages/${threadId}`);
  await expect(page.getByTestId("message-thread-pane")).toBeVisible();
  await expect(page.getByTestId("thread-slot-section")).toBeVisible();
  await expect(page.getByTestId("thread-slot-propose-form")).toBeVisible();
  await expect(page.getByTestId("thread-slot-locked-note")).toHaveCount(0);
  await expect(page.getByTestId("thread-slot-propose-form")).toContainText(
    "Leave these empty and the candidate receives no day-of contact.",
  );
  const day = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  await page.getByTestId("thread-slot-propose-date").fill(day);
  await page.getByTestId("thread-slot-propose-start").fill("14:00");
  await page.getByTestId("thread-slot-propose").click();
  await expect(page.getByTestId("thread-slots").locator("li")).toHaveCount(1);
  await expect(page.getByTestId("thread-slots")).toContainText("Proposed");
  // The slot hangs off a seat that names the agreement and no job.
  const seat = await withDb(
    async (client) =>
      (
        await client.query<{ job_id: string | null; agreement_id: string | null }>(
          `SELECT r.job_id, r.agreement_id FROM interview_slots s
             JOIN candidacies c ON c.id = s.candidacy_id
             JOIN requisitions r ON r.id = c.requisition_id
            WHERE c.person_id = $1`,
          [agreedCandidateId],
        )
      ).rows,
  );
  expect(seat).toEqual([{ job_id: null, agreement_id: expect.any(String) }]);
});

async function seedAgreedSeatWithDoneSlot(input: {
  agreementId: string;
  candidateId: string;
}): Promise<{ candidacyId: string; slotId: string }> {
  return await withDb(async (client) => {
    const seat = await client.query<{ id: string; organization_id: string }>(
      `INSERT INTO requisitions (organization_id, agreement_id)
       SELECT organization_id, id FROM agreements WHERE id = $1 RETURNING id, organization_id`,
      [input.agreementId],
    );
    const seatRow = seat.rows[0];
    if (seatRow === undefined) throw new Error("seat seed failed");
    const candidacy = await client.query<{ id: string }>(
      `INSERT INTO candidacies
         (organization_id, requisition_id, person_id, state, applied_at, state_changed_at)
       VALUES ($1, $2, $3, 'applied', now() - interval '2 days', now() - interval '2 days')
       RETURNING id`,
      [seatRow.organization_id, seatRow.id, input.candidateId],
    );
    const candidacyId = candidacy.rows[0]?.id;
    if (candidacyId === undefined) throw new Error("candidacy seed failed");
    const slot = await client.query<{ id: string }>(
      `INSERT INTO interview_slots
         (organization_id, candidacy_id, starts_at, ends_at, status, candidate_response, responded_at, confirmed_at)
       VALUES ($1, $2, now() - interval '3 hours', now() - interval '2 hours', 'confirmed', 'accepted',
               now() - interval '1 day', now() - interval '1 day') RETURNING id`,
      [seatRow.organization_id, candidacyId],
    );
    const slotId = slot.rows[0]?.id;
    if (slotId === undefined) throw new Error("slot seed failed");
    return { candidacyId, slotId };
  });
}

test("Passing an interview keeps selection active while declining records the reason and ends selection without a pipeline link", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await signInBoth(page, ownerEmail, "Inbox Owner");
  // Seat A passes.
  const passCandidateId = await seedPerson("Casey Pass", `inbox-stance-pass-${suffix}@example.com`);
  const jobA = await seedJob(organizationId, `Inbox Stance A ${suffix}`);
  const { threadId: passThreadId } = await seedThread({
    organizationId,
    candidateId: passCandidateId,
    employerId: ownerId,
    jobId: jobA,
    messages: [{ senderId: ownerId, body: "I am writing about job A." }],
  });
  const passAgreementId = await seedAgreementTopic({
    threadId: passThreadId,
    candidateId: passCandidateId,
    employerId: ownerId,
    minutesLater: 5,
  });
  const pass = await seedAgreedSeatWithDoneSlot({
    agreementId: passAgreementId,
    candidateId: passCandidateId,
  });

  await page.goto(`/messages/${passThreadId}`);
  await expect(page.getByTestId("message-thread-pane")).toBeVisible();
  await expect(page.getByTestId("thread-slot-stance")).toContainText("Selection started");
  await expect(page.getByTestId("thread-pipeline-link")).toHaveCount(0);
  await expect(page.getByTestId(`thread-slot-verdict-${pass.slotId}`)).toHaveCount(0);
  await page.getByTestId(`thread-slot-verdict-passed-${pass.slotId}`).click();
  await expect(page.getByTestId("toast")).toBeVisible();
  await expect
    .poll(async () =>
      withDb(async (client) =>
        (
          await client.query<{ employer_verdict: string | null; state: string }>(
            `SELECT s.employer_verdict, c.state FROM interview_slots s
               JOIN candidacies c ON c.id = s.candidacy_id WHERE s.id = $1`,
            [pass.slotId],
          )
        ).rows.map((row) => [row.employer_verdict, row.state]),
      ),
    )
    .toEqual([["passed", "applied"]]);
  // A verdict, not a stage decision: no decision record, and the row now
  // says the pair while the hand is gone.
  expect(
    await withDb(
      async (client) =>
        (
          await client.query<{ n: number }>(
            "SELECT count(*)::int AS n FROM candidacy_decision_records WHERE candidacy_id = $1",
            [pass.candidacyId],
          )
        ).rows[0]?.n,
    ),
  ).toBe(0);
  await expect(page.getByTestId(`thread-slot-verdict-${pass.slotId}`)).toContainText("Passed (");
  await expect(page.getByTestId(`thread-slot-verdict-passed-${pass.slotId}`)).toHaveCount(0);
  await expect(page.getByTestId("thread-slot-stance")).toContainText("Selection started");

  // Seat B receives a decline with a reason.
  const declineCandidateId = await seedPerson(
    "Casey Decline",
    `inbox-stance-decline-${suffix}@example.com`,
  );
  const jobB = await seedJob(organizationId, `Inbox Stance B ${suffix}`);
  const { threadId: declineThreadId } = await seedThread({
    organizationId,
    candidateId: declineCandidateId,
    employerId: ownerId,
    jobId: jobB,
    messages: [{ senderId: ownerId, body: "I am writing about job B." }],
  });
  const declineAgreementId = await seedAgreementTopic({
    threadId: declineThreadId,
    candidateId: declineCandidateId,
    employerId: ownerId,
    minutesLater: 5,
  });
  const decline = await seedAgreedSeatWithDoneSlot({
    agreementId: declineAgreementId,
    candidateId: declineCandidateId,
  });
  await page.goto(`/messages/${declineThreadId}`);
  // The decline hand opens a form in component state — a click before
  // hydration is a no-op, so wait for the shell's beacon as the rail walks do.
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await page.getByTestId(`thread-slot-decline-open-${decline.slotId}`).click();
  await expect(page.getByTestId(`thread-slot-decline-confirm-${decline.slotId}`)).toBeDisabled();
  await page.getByTestId("decision-decline-kind-requirements_unmet").check();
  await page.getByTestId(`thread-slot-decline-confirm-${decline.slotId}`).click();
  await expect
    .poll(async () =>
      withDb(async (client) =>
        (
          await client.query<{ state: string }>("SELECT state FROM candidacies WHERE id = $1", [
            decline.candidacyId,
          ])
        ).rows.map((row) => row.state),
      ),
    )
    .toEqual(["declined"]);
  expect(
    await withDb(async (client) =>
      (
        await client.query<{ job_id: string | null; agreement_id: string | null; kind: string }>(
          "SELECT job_id, agreement_id, kind FROM match_declines WHERE agreement_id = $1",
          [declineAgreementId],
        )
      ).rows.map((row) => [row.job_id, row.agreement_id, row.kind]),
    ),
  ).toEqual([[null, declineAgreementId, "requirements_unmet"]]);
  await expect(page.getByTestId("thread-slot-stance")).toContainText("Passed");
  await expect(page.getByTestId(`thread-slot-verdict-${decline.slotId}`)).toContainText("Declined");
  await expect(page.getByTestId(`thread-slot-verdict-passed-${decline.slotId}`)).toHaveCount(0);
  await expect(page.getByTestId("thread-pipeline-link")).toHaveCount(0);
});

test("Proposing a job from chat adds one history entry and gives the proposed job its own match card", async ({
  page,
}) => {
  test.setTimeout(240_000);
  // The candidate signs up first so the walk can return to their side; the
  // engine's eligibility predicate admits them only with profile material
  // and a desired location (the proposal's own gate).
  const candidateEmail = `inbox-propose-candidate-${suffix}@example.com`;
  await signIn(page, candidateEmail, "Jordan Candidate");
  const proposeCandidate = await personByEmail(candidateEmail);
  await withDb((client) =>
    client.query(`UPDATE persons SET resume = resume || $2::jsonb WHERE id = $1`, [
      proposeCandidate.id,
      JSON.stringify({
        work: [{ name: "Acme", position: "Developer", provenance: "provided" }],
        desiredLocations: ["JP-13"],
      }),
    ]),
  );
  await signInBoth(page, ownerEmail, "Inbox Owner");
  const jobA = await seedJob(organizationId, `Inbox Propose A ${suffix}`);
  const jobB = await seedJob(organizationId, `Inbox Propose B ${suffix}`);
  const { threadId } = await seedThread({
    organizationId,
    candidateId: proposeCandidate.id,
    employerId: ownerId,
    jobId: jobA,
    messages: [{ senderId: ownerId, body: "I am writing about job A." }],
  });
  // The pair's premise (ADR-0143): the candidate said interested to job A.
  await withDb((client) =>
    client.query(
      `INSERT INTO interests
         (organization_id, provenance, occurred_at, actor_token, direction, person_token, job_id, kind)
       SELECT $1, 'provided', now() - interval '1 minute', p.subject_token, 'person_to_job', p.subject_token, $2, 'interested'
         FROM persons p WHERE p.id = $3`,
      [organizationId, jobA, proposeCandidate.id],
    ),
  );

  await page.goto(`/messages/${threadId}`);
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await expect(page.getByTestId("thread-messages")).toBeVisible();
  // The hand sits after the record and before the reply; the picker opens
  // in place (the candidate detail page's card), no message field.
  await expect(page.getByTestId("room-propose")).toHaveCount(0);
  await page.getByTestId("thread-propose-open").click();
  await expect(page.getByTestId("room-propose")).toBeVisible();
  await expect(page.getByTestId(`room-propose-check-${jobB}`)).toBeEnabled();
  await page.getByTestId(`room-propose-check-${jobB}`).check();
  let cut = true;
  await page.route("**/messages/*.data*", async (route) => {
    if (cut && route.request().method() === "POST") await route.abort("failed");
    else await route.continue();
  });
  await page.getByTestId("room-propose-submit").click();
  await expect(page.getByTestId("message-error")).toContainText("Could not send");
  await expect(page.getByTestId("room-propose")).toBeVisible();
  await expect(page.getByTestId(`room-propose-check-${jobB}`)).toBeChecked();
  await expect(page.getByTestId("toast")).toHaveCount(0);
  cut = false;
  await page.getByTestId("room-propose-submit").click();
  await expect(page.getByTestId("toast")).toContainText(
    // copy-free: the toast includes the seeded job title.
    `Proposed: Inbox Propose B ${suffix}.`,
  );
  // One proposal, one line in the record (D-046); the picker closed and
  // reopens with the row's standing state.
  // The {name} is the candidate's disclosure-stage label (a handle before the
  // name is shared), so the assertion reads the sentence around it.
  await expect(
    page
      .getByTestId("thread-messages")
      // copy-free: the history includes the seeded staff name and job title.
      .getByText(`Inbox Owner proposed Inbox Propose B ${suffix}.`),
  ).toHaveCount(1);
  await expect(page.getByTestId("thread-messages")).toContainText(
    // copy-free: the candidate name precedes this suffix.
    /It reached .+'s Decisions\./,
  );
  await expect(page.getByTestId("room-propose")).toHaveCount(0);
  await page.getByTestId("thread-propose-open").click();
  await expect(page.getByTestId(`room-propose-waiting-${jobB}`)).toBeVisible();
  await expect(page.getByTestId(`room-propose-check-${jobB}`)).toBeDisabled();

  // The candidate's chat carries the same line with the ring to Decisions,
  // and the proposed job stands on the person's match card (product canon §3 4./6.).
  // The room and the ring belong to the candidate's session (disjoint realms,
  // ADR-0098), so leave the staff realm and sign in as the candidate.
  await signOutViaShell(page);
  await expect(page).toHaveURL(/\/org\/signin/);
  await signIn(page, candidateEmail, "Jordan Candidate");
  await page.goto(`/conversations/${threadId}`);
  await expect(page.getByTestId("conversation-messages")).toContainText(
    // copy-free: the history includes the seeded job title.
    `The company proposed Inbox Propose B ${suffix}. It reached your Decisions.`,
  );
  // The proposal leaves the chat's topic where it was: no answer was given,
  // and none renders here (D-057).
  await expect(page.getByTestId("conversation-topic")).toHaveText(
    // copy-free: the topic includes the seeded job title.
    `Topic: Inbox Propose A ${suffix}`,
  );
  await expect(page.getByTestId("sys-proposed-ring")).toHaveAttribute(
    "href",
    "/decisions?tab=match",
  );
  await page.getByTestId("sys-proposed-ring").click();
  await expect(page).toHaveURL(
    (url) => url.pathname === "/decisions" && url.search === "?tab=match",
  );
  await expect(page.getByTestId(`decision-card-match-${jobB}`)).toBeVisible();
});
