import { randomUUID } from "node:crypto";
import {
  closeDb,
  createStaffInvitation,
  getDb,
  getOrgBriefDefaults,
  jobs,
  organizationBriefDefaults,
  organizationBriefDefaultVersions,
  organizations,
  persons,
  saveJobBrief,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import type { OrgMemberRole } from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action, loader } from "./company-tell";
import {
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
  ORG_BRIEF_DEFAULT_ROW_TEXT_MAX,
} from "@matchwire/schema";

/**
 * With a real database (ADR-0056), every `/company/tell` intent round-trips
 * through the org-brief-defaults choke: server-minted row ids, one edit
 * applied to the document read under the write lock, the ADR-0146 refusal with the stable category+expression
 * template (zero writes), and the save banner's behind-count forecast. The
 * row verbs carry the version the page read (D-229): a stale one is a 409
 * with zero writes, a missing or malformed one a 400, and add-row ignores it.
 */

let t: TestDb;
let previousUrl: string | undefined;
let organizationId: string;
let inviterId: string;

beforeAll(async () => {
  t = await createTestDb();
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  await closeDb();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db
      .insert(organizations)
      .values({ name: "Hiring Company", requireStaffTwoFactor: false })
      .returning(),
  ).id;
  inviterId = first(
    await t.db
      .insert(persons)
      .values({
        name: "Inviter",
        email: `inviter-${randomUUID()}@example.com`,
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Inviter" } },
      })
      .returning(),
  ).id;
});

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

async function staffSession(role: OrgMemberRole = "member"): Promise<{ cookie: string }> {
  const email = `staff-${randomUUID()}@example.com`;
  const password = "staff password 123";
  const created = await createStaffInvitation(
    getDb(),
    { organizationId },
    { email, role, invitedByPersonId: inviterId },
  );
  const accepted = await acceptInvitation(new Request("http://localhost/org/invite"), {
    token: created.token,
    name: "Staff Member",
    password,
  });
  if (!accepted.ok) throw new Error("invitation acceptance failed");
  const signedIn = await signInStaff(new Request("http://localhost/org/signin"), {
    email,
    password,
  });
  if (!signedIn.ok) throw new Error("staff sign-in failed");
  return { cookie: cookieOf(signedIn.headers) };
}

type LoaderData = Awaited<ReturnType<typeof loader>>;

async function runLoader(cookie?: string): Promise<LoaderData> {
  const request = new Request("http://localhost/company/tell", {
    headers: cookie === undefined ? {} : { cookie, "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  let result: LoaderData | undefined;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await loader({ request, context, params: {} } as unknown as Parameters<
      typeof loader
    >[0]);
    return new Response(null);
  });
  if (result === undefined) throw new Error("loader returned nothing");
  return result;
}

async function runAction(cookie: string, fields: Record<string, string>): Promise<unknown> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request("http://localhost/company/tell", {
    method: "POST",
    body: form,
    headers: { cookie, "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await action({ request, context, params: {} } as unknown as Parameters<
      typeof action
    >[0]);
    return new Response(null);
  });
  return result;
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;
const dataOf = (result: unknown): Record<string, unknown> =>
  ((result as { data?: Record<string, unknown> }).data ?? result) as Record<string, unknown>;

const thrownBy = async (run: () => Promise<unknown>): Promise<unknown> =>
  run().then(
    () => undefined,
    (e: unknown) => e,
  );

const defaults = async () => await getOrgBriefDefaults(getDb(), { organizationId });

const TELL_CONFLICT_COPY =
  "What to tell as a company was changed somewhere else. Reload the page and try again.";
const ROW_GONE_COPY = "That row no longer exists. Reload the page.";
const INVALID_SUBMISSION_COPY = "There is a problem with your submission.";

async function seedJobWithBrief(): Promise<string> {
  const job = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: "Founding SRE",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "Founding SRE",
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        publishedAt: new Date(),
      })
      .returning(),
  );
  await saveJobBrief(
    getDb(),
    { organizationId },
    {
      jobId: job.id,
      brief: { meetCriteria: "An honest person" },
    },
  );
  return job.id;
}

describe("/company/tell access gate", () => {
  it("redirects an unauthenticated visitor to /org/signin", async () => {
    const thrown = await thrownBy(() => runLoader());
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(302);
  });
});

describe("/company/tell editor intents", () => {
  it("add-row mints the id server-side, trims the text, and reports the behind count", async () => {
    const { cookie } = await staffSession();
    const jobId = await seedJobWithBrief();
    expect(jobId).toBeTruthy();
    const result = await runAction(cookie, {
      intent: "add-row",
      category: "meet",
      text: "  Meet self-starters  ",
    });
    expect(result).toMatchObject({ ok: true, intent: "add-row", behindCount: 1 });
    const current = await defaults();
    expect(current?.version).toBe(1);
    expect(current?.doc.rows).toHaveLength(1);
    expect(current?.doc.rows[0]).toMatchObject({ category: "meet", text: "Meet self-starters" });
    expect(current?.doc.rows[0]?.id).toMatch(/^[0-9a-f-]{36}$/);
    const clean = await runAction(cookie, {
      intent: "update-row",
      rowId: current?.doc.rows[0]?.id ?? "",
      text: "Meet self-starters",
      expectedVersion: "1",
    });
    // An identical text is a no-change save: still ok, count unchanged.
    expect(clean).toMatchObject({ ok: true, behindCount: 1 });
  });

  it("update-row rewrites the text in place (id survives); delete-row removes the row", async () => {
    const { cookie } = await staffSession();
    await runAction(cookie, { intent: "add-row", category: "salary", text: "Up to JPY 9 million" });
    const before = await defaults();
    const rowId = before?.doc.rows[0]?.id ?? "";
    await expect(
      runAction(cookie, {
        intent: "update-row",
        rowId,
        text: "Up to JPY 9.5 million",
        expectedVersion: "1",
      }),
    ).resolves.toMatchObject({ ok: true });
    const revised = await defaults();
    expect(revised?.version).toBe(2);
    expect(revised?.doc.rows[0]).toMatchObject({ id: rowId, text: "Up to JPY 9.5 million" });
    await expect(
      runAction(cookie, { intent: "delete-row", rowId, expectedVersion: "2" }),
    ).resolves.toMatchObject({ ok: true });
    const after = await defaults();
    expect(after?.version).toBe(3);
    expect(after?.doc.rows).toEqual([]);
  });

  it("a stale rowId answers the rowGone copy with 400 and no write", async () => {
    const { cookie } = await staffSession();
    await runAction(cookie, { intent: "add-row", category: "meet", text: "Self-starters" });
    const result = await runAction(cookie, {
      intent: "update-row",
      rowId: randomUUID(),
      text: "Updated sentence",
      expectedVersion: "1",
    });
    expect(statusOf(result)).toBe(400);
    expect(dataOf(result).error).toBe(ROW_GONE_COPY);
    expect((await defaults())?.version).toBe(1);
  });

  it("an empty text refuses before any write", async () => {
    const { cookie } = await staffSession();
    const result = await runAction(cookie, { intent: "add-row", category: "meet", text: "   " });
    expect(statusOf(result)).toBe(400);
    await expect(defaults()).resolves.toBeNull();
  });

  it("a prohibited expression refuses 400 with the category label + expression — zero writes", async () => {
    const { cookie } = await staffSession();
    const result = await runAction(cookie, {
      intent: "add-row",
      category: "decline",
      text: "国籍は問わないが年齢制限あり",
    });
    expect(statusOf(result)).toBe(400);
    const message = String(dataOf(result).error);
    expect(message).toContain("Whom we commonly decline");
    expect(message).toContain("国籍");
    expect(message).toContain("年齢制限");
    await expect(defaults()).resolves.toBeNull();
  });

  it("loader returns the document with its version for the grouped sections", async () => {
    const { cookie } = await staffSession();
    await runAction(cookie, {
      intent: "add-row",
      category: "avoid",
      text: "Pressure through comparisons",
    });
    const data = await runLoader(cookie);
    expect(data.version).toBe(1);
    expect(data.rows).toHaveLength(1);
    expect(data.rows[0]).toMatchObject({ category: "avoid", text: "Pressure through comparisons" });
  });
});

/**
 * The row verbs' optimistic lock (D-229): `update-row` and `delete-row`
 * carry the version the page read; a moved version is a 409 with the
 * `tellConflict` copy and zero writes, a missing or malformed one a 400
 * `invalidSubmission`, and `add-row` carries none (a stale add still lands).
 */
describe("/company/tell row verbs carry the page version", () => {
  async function seedOneRow(cookie: string): Promise<string> {
    await runAction(cookie, { intent: "add-row", category: "meet", text: "Original text" });
    const current = await defaults();
    expect(current?.version).toBe(1);
    return current?.doc.rows[0]?.id ?? "";
  }

  it("AC1: update-row with the read version saves; the same version again is 409 with zero writes", async () => {
    const { cookie } = await staffSession();
    const rowId = await seedOneRow(cookie);
    await expect(
      runAction(cookie, { intent: "update-row", rowId, text: "Sentence A", expectedVersion: "1" }),
    ).resolves.toMatchObject({ ok: true });
    expect((await defaults())?.version).toBe(2);

    const stale = await runAction(cookie, {
      intent: "update-row",
      rowId,
      text: "Sentence B",
      expectedVersion: "1",
    });
    expect(statusOf(stale)).toBe(409);
    expect(dataOf(stale)).toEqual({ intent: "update-row", error: TELL_CONFLICT_COPY });
    const after = await defaults();
    expect(after?.version).toBe(2);
    expect(after?.doc.rows[0]).toMatchObject({ id: rowId, text: "Sentence A" });
  });

  it("AC2: a stale delete-row is the same 409 and the row stays; the current version deletes it", async () => {
    const { cookie } = await staffSession();
    const rowId = await seedOneRow(cookie);
    await runAction(cookie, {
      intent: "update-row",
      rowId,
      text: "Sentence A",
      expectedVersion: "1",
    });
    const stale = await runAction(cookie, { intent: "delete-row", rowId, expectedVersion: "1" });
    expect(statusOf(stale)).toBe(409);
    expect(dataOf(stale).error).toBe(TELL_CONFLICT_COPY);
    const kept = await defaults();
    expect(kept?.version).toBe(2);
    expect(kept?.doc.rows).toHaveLength(1);

    await expect(
      runAction(cookie, { intent: "delete-row", rowId, expectedVersion: "2" }),
    ).resolves.toMatchObject({ ok: true });
    const after = await defaults();
    expect(after?.version).toBe(3);
    expect(after?.doc.rows).toEqual([]);
  });

  it("AC3: a missing or non-integer expectedVersion on the row verbs is 400 invalidSubmission with zero writes; add-row ignores it", async () => {
    const { cookie } = await staffSession();
    const rowId = await seedOneRow(cookie);
    const attempts: Array<Record<string, string>> = [
      { intent: "update-row", rowId, text: "Updated sentence" },
      { intent: "update-row", rowId, text: "Updated sentence", expectedVersion: "abc" },
      { intent: "update-row", rowId, text: "Updated sentence", expectedVersion: "-1" },
      { intent: "update-row", rowId, text: "Updated sentence", expectedVersion: "1.5" },
      { intent: "delete-row", rowId },
      { intent: "delete-row", rowId, expectedVersion: "abc" },
    ];
    for (const fields of attempts) {
      const result = await runAction(cookie, fields);
      expect(statusOf(result), JSON.stringify(fields)).toBe(400);
      expect(dataOf(result).error, JSON.stringify(fields)).toBe(INVALID_SUBMISSION_COPY);
    }
    const untouched = await defaults();
    expect(untouched?.version).toBe(1);
    expect(untouched?.doc.rows[0]).toMatchObject({ id: rowId, text: "Original text" });

    // add-row carries no version: without one, and with a stale one, it lands.
    await expect(
      runAction(cookie, { intent: "add-row", category: "salary", text: "Up to JPY 9 million" }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      runAction(cookie, {
        intent: "add-row",
        category: "avoid",
        text: "Pressure through comparisons",
        expectedVersion: "0",
      }),
    ).resolves.toMatchObject({ ok: true });
    const grown = await defaults();
    expect(grown?.version).toBe(3);
    expect(grown?.doc.rows).toHaveLength(3);
  });

  it("AC4: a gone rowId with a stale version is the 409, not rowGone; with the current version it is the 400 rowGone", async () => {
    const { cookie } = await staffSession();
    const rowId = await seedOneRow(cookie);
    await runAction(cookie, { intent: "delete-row", rowId, expectedVersion: "1" });
    expect((await defaults())?.version).toBe(2);

    const stale = await runAction(cookie, {
      intent: "update-row",
      rowId,
      text: "Updated sentence",
      expectedVersion: "1",
    });
    expect(statusOf(stale)).toBe(409);
    expect(dataOf(stale).error).toBe(TELL_CONFLICT_COPY);

    const gone = await runAction(cookie, {
      intent: "update-row",
      rowId,
      text: "Updated sentence",
      expectedVersion: "2",
    });
    expect(statusOf(gone)).toBe(400);
    expect(dataOf(gone).error).toBe(ROW_GONE_COPY);
    expect((await defaults())?.version).toBe(2);
  });
});

/**
 * An edit also sends the row's text when it began (D-432): the page reads
 * again after any save of its own, so the version alone lets a sentence typed
 * over an older read replace one its writer never saw.
 */
describe("/company/tell an edit over a row it never read", () => {
  async function seedEditedRow(cookie: string): Promise<string> {
    await runAction(cookie, { intent: "add-row", category: "meet", text: "Original text" });
    const rowId = (await defaults())?.doc.rows[0]?.id ?? "";
    await runAction(cookie, {
      intent: "update-row",
      rowId,
      text: "Sentence A",
      expectedVersion: "1",
    });
    expect((await defaults())?.version).toBe(2);
    return rowId;
  }

  it("the current version with openedText other than the row's text is the 409 with zero writes", async () => {
    const { cookie } = await staffSession();
    const rowId = await seedEditedRow(cookie);
    const result = await runAction(cookie, {
      intent: "update-row",
      rowId,
      text: "Sentence B",
      expectedVersion: "2",
      openedText: "Original text",
    });
    expect(statusOf(result)).toBe(409);
    expect(dataOf(result)).toEqual({ intent: "update-row", error: TELL_CONFLICT_COPY });
    const after = await defaults();
    expect(after?.version).toBe(2);
    expect(after?.doc.rows[0]).toMatchObject({ id: rowId, text: "Sentence A" });
  });

  it("openedText that reads as the row's text saves — posted CRLF and surrounding blanks included — and none is judged by the version alone", async () => {
    const { cookie } = await staffSession();
    await runAction(cookie, {
      intent: "add-row",
      category: "meet",
      text: "First line\nSecond line",
    });
    const rowId = (await defaults())?.doc.rows[0]?.id ?? "";
    await expect(
      runAction(cookie, {
        intent: "update-row",
        rowId,
        text: "Rewritten sentence",
        expectedVersion: "1",
        openedText: "  First line\r\nSecond line\r\n",
      }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      runAction(cookie, { intent: "update-row", rowId, text: "Again", expectedVersion: "2" }),
    ).resolves.toMatchObject({ ok: true });
    const after = await defaults();
    expect(after?.version).toBe(3);
    expect(after?.doc.rows[0]).toMatchObject({ id: rowId, text: "Again" });
  });

  it("a gone row with the current version and an openedText is still the 400 rowGone, not the 409", async () => {
    const { cookie } = await staffSession();
    const rowId = await seedEditedRow(cookie);
    await runAction(cookie, { intent: "delete-row", rowId, expectedVersion: "2" });
    const gone = await runAction(cookie, {
      intent: "update-row",
      rowId,
      text: "Sentence B",
      expectedVersion: "3",
      openedText: "Original text",
    });
    expect(statusOf(gone)).toBe(400);
    expect(dataOf(gone).error).toBe(ROW_GONE_COPY);
  });

  it("an openedText longer than any stored row posted back is 400 invalidSubmission with zero writes (ADR-0153)", async () => {
    const { cookie } = await staffSession();
    const rowId = await seedEditedRow(cookie);
    const result = await runAction(cookie, {
      intent: "update-row",
      rowId,
      text: "Sentence B",
      expectedVersion: "2",
      openedText: "€".repeat(ORG_BRIEF_DEFAULT_ROW_TEXT_MAX * 2 + 1),
    });
    expect(statusOf(result)).toBe(400);
    expect(dataOf(result).error).toBe(INVALID_SUBMISSION_COPY);
    const after = await defaults();
    expect(after?.version).toBe(2);
    expect(after?.doc.rows[0]).toMatchObject({ id: rowId, text: "Sentence A" });
  });
});

describe("/company/tell saves arriving together", () => {
  async function lockWaiterCount(): Promise<number> {
    const result = await t.db.execute(
      sql`SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND wait_event IN ('transactionid', 'tuple')`,
    );
    return Number(result.rows[0]?.n ?? 0);
  }
  async function waitForLockWaiters(expected: number): Promise<void> {
    const deadline = Date.now() + 15_000;
    while ((await lockWaiterCount()) < expected) {
      if (Date.now() > deadline) throw new Error(`lock waiters never reached ${expected}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  /**
   * Run the saves in the given order behind a held row lock. A wait that
   * times out still releases the holder and settles every started save, so
   * a failing run reports its own assertion rather than a held lock.
   */
  async function inOrder(
    cookie: string,
    saves: ReadonlyArray<Record<string, string>>,
  ): Promise<unknown[]> {
    let release = (): void => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = (): void => {};
    const holding = new Promise<void>((resolve) => {
      held = resolve;
    });
    const holder = t.db.transaction(async (tx) => {
      await tx
        .select({ version: organizationBriefDefaults.version })
        .from(organizationBriefDefaults)
        .where(eq(organizationBriefDefaults.organizationId, organizationId))
        .for("update");
      held();
      await released;
    });
    await holding;
    const started: Array<Promise<unknown>> = [];
    try {
      for (const fields of saves) {
        started.push(runAction(cookie, fields));
        await waitForLockWaiters(started.length);
      }
    } finally {
      release();
      await holder;
      await Promise.allSettled(started);
    }
    return await Promise.all(started);
  }
  async function seedRows(cookie: string, texts: readonly string[]): Promise<string[]> {
    for (const text of texts) {
      await runAction(cookie, { intent: "add-row", category: "meet", text });
    }
    return (await defaults())?.doc.rows.map((row) => row.id) ?? [];
  }
  const storedTexts = async (): Promise<string[]> =>
    (await defaults())?.doc.rows.map((row) => row.text) ?? [];

  it("AC1: an edit lands first, an add second — both answer ok and both are stored", async () => {
    const { cookie } = await staffSession();
    const [rowId = ""] = await seedRows(cookie, ["Original text"]);
    const [edit, add] = await inOrder(cookie, [
      { intent: "update-row", rowId, text: "Rewritten sentence", expectedVersion: "1" },
      { intent: "add-row", category: "salary", text: "Added line" },
    ]);
    expect(edit).toMatchObject({ ok: true, intent: "update-row" });
    expect(add).toMatchObject({ ok: true, intent: "add-row" });
    expect(await storedTexts()).toEqual(["Rewritten sentence", "Added line"]);
  });

  it("AC2: an add lands first, an edit second — the add is stored and the edit is the 409 with zero writes", async () => {
    const { cookie } = await staffSession();
    const [rowId = ""] = await seedRows(cookie, ["Original text"]);
    const [add, edit] = await inOrder(cookie, [
      { intent: "add-row", category: "salary", text: "Added line" },
      { intent: "update-row", rowId, text: "Rewritten sentence", expectedVersion: "1" },
    ]);
    expect(add).toMatchObject({ ok: true, intent: "add-row" });
    expect(statusOf(edit)).toBe(409);
    expect(dataOf(edit)).toEqual({ intent: "update-row", error: TELL_CONFLICT_COPY });
    expect(await storedTexts()).toEqual(["Original text", "Added line"]);
    expect((await defaults())?.version).toBe(2);
  });

  it("AC3: two adds land together — both answer ok and both rows are stored", async () => {
    const { cookie } = await staffSession();
    await seedRows(cookie, ["Original text"]);
    const results = await inOrder(cookie, [
      { intent: "add-row", category: "salary", text: "First person line" },
      { intent: "add-row", category: "avoid", text: "Second person line" },
    ]);
    for (const result of results) expect(result).toMatchObject({ ok: true, intent: "add-row" });
    expect(await storedTexts()).toEqual([
      "Original text",
      "First person line",
      "Second person line",
    ]);
  });

  it("AC4: a delete lands first, an add second — the deleted row stays deleted and the added row is stored", async () => {
    const { cookie } = await staffSession();
    const [, rowId = ""] = await seedRows(cookie, ["Sentence to keep", "Sentence to remove"]);
    const [remove, add] = await inOrder(cookie, [
      { intent: "delete-row", rowId, expectedVersion: "2" },
      { intent: "add-row", category: "salary", text: "Added line" },
    ]);
    expect(remove).toMatchObject({ ok: true, intent: "delete-row" });
    expect(add).toMatchObject({ ok: true, intent: "add-row" });
    expect(await storedTexts()).toEqual(["Sentence to keep", "Added line"]);
  });

  it("AC5: two first adds on an organization that never saved — both answer ok and both rows are stored, every round", async () => {
    const { cookie } = await staffSession();
    for (let round = 0; round < 20; round += 1) {
      await t.db.delete(organizationBriefDefaultVersions);
      await t.db.delete(organizationBriefDefaults);
      const results = await Promise.all([
        runAction(cookie, { intent: "add-row", category: "meet", text: "First person line" }),
        runAction(cookie, { intent: "add-row", category: "avoid", text: "Second person line" }),
      ]);
      for (const result of results) {
        expect(result, `round ${round}`).toMatchObject({ ok: true, intent: "add-row" });
      }
      expect((await storedTexts()).sort(), `round ${round}`).toEqual([
        "First person line",
        "Second person line",
      ]);
      expect((await defaults())?.version, `round ${round}`).toBe(2);
    }
  }, 120_000);
});
