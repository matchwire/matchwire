import { randomUUID } from "node:crypto";
import {
  closeDb,
  createStaffInvitation,
  getDb,
  getEffectiveJobBriefRecord,
  jobs,
  organizations,
  persons,
  saveJobBrief,
  saveOrgBriefDefaults,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { JOB_POSTING_VERSION, type JobPosting, CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action as briefAction, loader as briefLoader } from "./job-brief";
import { action as tellAction, loader as tellLoader } from "./job-tell";

let t: TestDb;
let previousUrl: string | undefined;
let organizationId: string;
let jobId: string;
let inviterId: string;

const posting = {
  schemaVersion: JOB_POSTING_VERSION,
  title: "Founding SRE",
  description: "Build the marketplace.",
  hiringOrganization: { name: "Hiring Company" },
} as JobPosting;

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
  await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  organizationId = first(
    await t.db
      .insert(organizations)
      .values({ name: "Hiring Company", requireStaffTwoFactor: false })
      .returning(),
  ).id;
  jobId = first(
    await t.db.insert(jobs).values({ organizationId, title: posting.title, posting }).returning(),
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

async function staffSession(): Promise<{ cookie: string }> {
  const email = `staff-${randomUUID()}@example.com`;
  const password = "staff password 123";
  const created = await createStaffInvitation(
    getDb(),
    { organizationId },
    { email, role: "member", invitedByPersonId: inviterId },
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

type RouteFn = (args: never) => Promise<unknown> | unknown;

async function runRoute(fn: RouteFn, cookie: string, path: string, form?: FormData) {
  const request = new Request(`http://localhost${path}`, {
    method: form === undefined ? "GET" : "POST",
    body: form,
    headers: { cookie, "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  const params = { jobId };
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await fn({ request, context, params } as never);
    return new Response(null);
  });
  return result;
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;
const dataOf = (result: unknown): Record<string, unknown> =>
  ((result as { data?: Record<string, unknown> }).data ?? result) as Record<string, unknown>;

const context = () => ({ organizationId });

let mwRowCounter = 0;
function mwRowId(): string {
  mwRowCounter += 1;
  return `00000000-0000-4000-9100-${String(mwRowCounter).padStart(12, "0")}`;
}

function overrideForm(rowId: string, mode: string, text?: string): FormData {
  const form = new FormData();
  form.set("_action", "save-org-override");
  form.set("rowId", rowId);
  form.set("mode", mode);
  if (text !== undefined) form.set("text", text);
  return form;
}

async function seedDefaultsV1(): Promise<{ meetRow: string; avoidRow: string }> {
  const meetRow = mwRowId();
  const avoidRow = mwRowId();
  await saveOrgBriefDefaults(t.db, context(), {
    doc: {
      rows: [
        { id: meetRow, category: "meet", text: "Meet self-starters" },
        { id: avoidRow, category: "avoid", text: "Pressure through comparisons" },
      ],
    },
  });
  return { meetRow, avoidRow };
}

type TellLoaderData = { orgRows: Array<Record<string, unknown>> };
type BriefLoaderData = {
  orgDefaultsPanel: {
    toVersion: number;
    changes: Array<Record<string, unknown>>;
    effectiveChanges: boolean;
    impact: { total: number } | null;
  } | null;
  tellOrgLine: string | null;
};

describe("tell page provenance + override verb", () => {
  it("renders pinned rows with their three states and writes replace/suppress/inherit deviations", async () => {
    const { cookie } = await staffSession();
    const { meetRow, avoidRow } = await seedDefaultsV1();
    await saveJobBrief(t.db, context(), { jobId, brief: { meetCriteria: "An honest person" } });

    let data = (await runRoute(tellLoader, cookie, `/jobs/${jobId}/tell`)) as TellLoaderData;
    expect(data.orgRows).toHaveLength(2);
    expect(data.orgRows[0]).toMatchObject({
      id: meetRow,
      field: "meetCriteria",
      state: "inherited",
      recheck: false,
      categoryLabel: "Whom we commonly want to meet",
    });
    expect(data.orgRows[1]).toMatchObject({ id: avoidRow, field: "talkingPoints" });

    // replace: the deviation lands, the version moves, the state reads overridden
    const replaced = await runRoute(
      tellAction,
      cookie,
      `/jobs/${jobId}/tell`,
      overrideForm(meetRow, "replace", "Meet candidates with SRE experience for this job"),
    );
    expect(replaced).toMatchObject({ ok: true, org: true });
    // The answer names the version the write left — the tell form's next save claims it.
    expect((replaced as { version?: number }).version).toBe(
      (await getEffectiveJobBriefRecord(getDb(), context(), jobId))?.version,
    );
    data = (await runRoute(tellLoader, cookie, `/jobs/${jobId}/tell`)) as TellLoaderData;
    expect(data.orgRows[0]).toMatchObject({
      state: "overridden",
      overrideText: "Meet candidates with SRE experience for this job",
    });
    let record = await getEffectiveJobBriefRecord(getDb(), context(), jobId);
    expect(record?.version).toBe(2);
    expect(record?.effective.meetCriteria).toBe(
      "Meet candidates with SRE experience for this job\n\nAn honest person",
    );

    await runRoute(tellAction, cookie, `/jobs/${jobId}/tell`, overrideForm(avoidRow, "suppress"));
    data = (await runRoute(tellLoader, cookie, `/jobs/${jobId}/tell`)) as TellLoaderData;
    expect(data.orgRows[1]).toMatchObject({ state: "suppressed" });
    record = await getEffectiveJobBriefRecord(getDb(), context(), jobId);
    expect(record?.effective.talkingPoints).toBeNull();

    await runRoute(tellAction, cookie, `/jobs/${jobId}/tell`, overrideForm(meetRow, "inherit"));
    data = (await runRoute(tellLoader, cookie, `/jobs/${jobId}/tell`)) as TellLoaderData;
    expect(data.orgRows[0]).toMatchObject({ state: "inherited", overrideText: null });
  });

  it("refuses a foreign rowId (400, English copy) and a lint-violating override (stable template) — zero writes", async () => {
    const { cookie } = await staffSession();
    const { meetRow } = await seedDefaultsV1();
    await saveJobBrief(t.db, context(), { jobId, brief: { meetCriteria: "An honest person" } });
    const before = await getEffectiveJobBriefRecord(getDb(), context(), jobId);

    const foreign = await runRoute(
      tellAction,
      cookie,
      `/jobs/${jobId}/tell`,
      overrideForm(mwRowId(), "replace", "Rewrite"),
    );
    expect(statusOf(foreign)).toBe(400);
    expect(dataOf(foreign).error).toBe("That row no longer exists. Reload the page.");

    const dirty = await runRoute(
      tellAction,
      cookie,
      `/jobs/${jobId}/tell`,
      overrideForm(meetRow, "replace", "35歳以下に会う"),
    );
    expect(statusOf(dirty)).toBe(400);
    expect(String(dataOf(dirty).error)).toContain("35歳以下");
    expect(String(dataOf(dirty).error)).toContain("meeting bar");

    const empty = await runRoute(
      tellAction,
      cookie,
      `/jobs/${jobId}/tell`,
      overrideForm(meetRow, "replace", "   "),
    );
    expect(statusOf(empty)).toBe(400);
    expect(await getEffectiveJobBriefRecord(getDb(), context(), jobId)).toEqual(before);
  });

  it("marks revised/removed rows for recheck while the pin sits behind", async () => {
    const { cookie } = await staffSession();
    const { meetRow } = await seedDefaultsV1();
    await saveJobBrief(t.db, context(), { jobId, brief: { meetCriteria: "An honest person" } });
    await saveOrgBriefDefaults(t.db, context(), {
      doc: {
        rows: [{ id: meetRow, category: "meet", text: "Meet people who visit customer sites" }],
      },
    });
    const data = (await runRoute(tellLoader, cookie, `/jobs/${jobId}/tell`)) as TellLoaderData;
    // Both pinned rows carry the mark: one revised, one removed.
    expect(data.orgRows.map((row) => row.recheck)).toEqual([true, true]);
  });
});

describe("workspace recheck panel + adopt", () => {
  it("the panel exists ONLY while the pin is behind; adopting moves it and folds the panel", async () => {
    const { cookie } = await staffSession();
    await seedDefaultsV1();
    await saveJobBrief(t.db, context(), { jobId, brief: { meetCriteria: "An honest person" } });

    // pin = current v1 → no panel, but the standing inherit line shows.
    let brief = (await runRoute(briefLoader, cookie, `/jobs/${jobId}/brief`)) as BriefLoaderData;
    expect(brief.orgDefaultsPanel).toBeNull();
    expect(brief.tellOrgLine).toBe("Inheriting 2 company default lines (0 overridden)");

    // v2 adds a decline row → the pin (1) sits behind, the panel and line rise.
    await saveOrgBriefDefaults(t.db, context(), {
      doc: {
        rows: [{ id: mwRowId(), category: "decline", text: "Decline passive candidates" }],
      },
    });
    brief = (await runRoute(briefLoader, cookie, `/jobs/${jobId}/brief`)) as BriefLoaderData;
    expect(brief.orgDefaultsPanel).not.toBeNull();
    expect(brief.orgDefaultsPanel?.toVersion).toBe(2);
    expect(brief.orgDefaultsPanel?.effectiveChanges).toBe(true);
    expect(brief.orgDefaultsPanel?.impact).toEqual({ total: 0, positive: 0, even: 0, weak: 0 });
    expect(
      brief.orgDefaultsPanel?.changes.map((change) => [change.kind, change.categoryLabel]),
    ).toEqual([
      ["added", "Whom we commonly decline"],
      ["removed", "Whom we commonly want to meet"],
      ["removed", "Expressions we never use"],
    ]);

    // adopt closes the loop atomically: version++, rejudge enqueued, surfaces fold.
    const form = new FormData();
    form.set("_action", "adopt-org-defaults");
    form.set("toVersion", "2");
    const adopted = await runRoute(briefAction, cookie, `/jobs/${jobId}/brief`, form);
    expect(adopted).toMatchObject({ ok: true, adoptedVersion: 2, effectiveChanged: true });
    const tasks = await t.db.execute(sql`SELECT j.task_identifier FROM graphile_worker.jobs j`);
    expect(
      (tasks.rows as Array<{ task_identifier: string }>).map((row) => row.task_identifier),
    ).toContain("agent:job_fit_rejudge");
    brief = (await runRoute(briefLoader, cookie, `/jobs/${jobId}/brief`)) as BriefLoaderData;
    expect(brief.orgDefaultsPanel).toBeNull();
  });

  it("a stale toVersion answers the 409 reload copy and writes nothing", async () => {
    const { cookie } = await staffSession();
    const { meetRow } = await seedDefaultsV1();
    await saveJobBrief(t.db, context(), { jobId, brief: { meetCriteria: "An honest person" } });
    await saveOrgBriefDefaults(t.db, context(), {
      doc: {
        rows: [{ id: meetRow, category: "meet", text: "Meet people who visit customer sites" }],
      },
    });
    const before = await getEffectiveJobBriefRecord(getDb(), context(), jobId);
    const form = new FormData();
    form.set("_action", "adopt-org-defaults");
    form.set("toVersion", "1");
    const stale = await runRoute(briefAction, cookie, `/jobs/${jobId}/brief`, form);
    expect(statusOf(stale)).toBe(409);
    expect(dataOf(stale).error).toBe("The company defaults moved on. Reload the page.");
    expect(await getEffectiveJobBriefRecord(getDb(), context(), jobId)).toEqual(before);
  });

  it("an adoption every override neutralizes moves the pin only and reports effectiveChanged: false", async () => {
    const { cookie } = await staffSession();
    const row = mwRowId();
    await saveOrgBriefDefaults(t.db, context(), {
      doc: { rows: [{ id: row, category: "meet", text: "Old sentence" }] },
    });
    await saveJobBrief(t.db, context(), { jobId, brief: { meetCriteria: "An honest person" } });
    await runRoute(
      tellAction,
      (await staffSession()).cookie,
      `/jobs/${jobId}/tell`,
      overrideForm(row, "replace", "Sentence for this job"),
    );
    await saveOrgBriefDefaults(t.db, context(), {
      doc: { rows: [{ id: row, category: "meet", text: "New sentence" }] },
    });
    const panel = (await runRoute(briefLoader, cookie, `/jobs/${jobId}/brief`)) as BriefLoaderData;
    expect(panel.orgDefaultsPanel?.effectiveChanges).toBe(false);
    expect(panel.orgDefaultsPanel?.impact).toBeNull();
    expect(panel.orgDefaultsPanel?.changes[0]).toMatchObject({
      kind: "revised",
      unaffected: true,
    });
    const form = new FormData();
    form.set("_action", "adopt-org-defaults");
    form.set("toVersion", "2");
    const adopted = await runRoute(briefAction, cookie, `/jobs/${jobId}/brief`, form);
    expect(adopted).toMatchObject({ ok: true, effectiveChanged: false });
    const record = await getEffectiveJobBriefRecord(getDb(), context(), jobId);
    expect(record?.orgDefaultsVersion).toBe(2);
    const tasks = await t.db.execute(sql`SELECT j.task_identifier FROM graphile_worker.jobs j`);
    expect(
      (tasks.rows as Array<{ task_identifier: string }>).map((row) => row.task_identifier),
    ).not.toContain("agent:job_fit_rejudge");
  });
});
