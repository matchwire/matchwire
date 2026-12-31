import { createHmac, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  closeDb,
  createStaffInvitation,
  getDb,
  jobConditions,
  llmSpendByLaneForDay,
  organizations,
  persons,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  JOB_POSTING_VERSION,
  jobPostingSchema,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { asc, eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resolveStaffAuthSecret } from "../auth/staff.server";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { createPosting } from "../jobs.server";

function startClassifyStub(): Promise<{ server: Server; port: number; calls: { count: number } }> {
  const calls = { count: 0 };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      calls.count += 1;
      res.setHeader("content-type", "application/json");
      const prompt = /The condition:\\n(.*?)\\n\\nClassify/.exec(body)?.[1] ?? "";
      const result = prompt.includes("Exclude applicants seeking fully remote work")
        ? {
            statedValues: ["fully remote"],
            classification: "auto",
            rule: { when: [{ field: "remote", anyOf: ["full"] }] },
          }
        : prompt.includes("Women")
          ? { statedValues: [], classification: "protected", rule: null }
          : {
              statedValues: [],
              classification: "unsupported",
              rule: null,
            };
      res.end(
        JSON.stringify({
          id: "msg_int_stub",
          type: "message",
          role: "assistant",
          model: "int-stub",
          content: [{ type: "text", text: JSON.stringify(result) }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
      );
    });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({ server, port: (server.address() as AddressInfo).port, calls }),
    ),
  );
}

const POSTING = jobPostingSchema.parse({
  schemaVersion: JOB_POSTING_VERSION,
  title: "SRE",
  description: "Keep the service reliable",
  hiringOrganization: { name: "Harukawa" },
});

const INVALID = "There is a problem with your submission.";

let t: TestDb;
let stub: Awaited<ReturnType<typeof startClassifyStub>>;
/** Loaded AFTER the stub env pins, so the agent's provider dials the stub. */
let route: typeof import("./job-brief");
let previousUrl: string | undefined;
let organizationId: string;
let otherOrganizationId: string;
let inviterId: string;

beforeAll(async () => {
  t = await createTestDb();
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
  stub = await startClassifyStub();
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${stub.port}`;
  process.env.ANTHROPIC_API_KEY = "int-stub-key";
  route = await import("./job-brief");
});
afterAll(async () => {
  stub.server.close();
  await closeDb();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  stub.calls.count = 0;
  organizationId = first(
    await t.db
      .insert(organizations)
      .values({ name: "Hiring Company", requireStaffTwoFactor: false })
      .returning(),
  ).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "Other Company" }).returning(),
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

/** Invite + accept + sign in one staff member; returns their cookie. */
async function staffSession(): Promise<string> {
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
  return cookieOf(signedIn.headers);
}

type RowView = { id: string; text: string; classification: string; enabled: boolean };

async function runLoader(jobId: string, cookie: string): Promise<{ jobConditionRows: RowView[] }> {
  const request = new Request(`http://localhost/jobs/${jobId}/brief`, {
    headers: { cookie, "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  const params = { jobId };
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await route.loader({ request, params, context } as never);
    return new Response(null);
  });
  return result as { jobConditionRows: RowView[] };
}

async function runAction(
  jobId: string,
  cookie: string,
  fields: Record<string, string>,
): Promise<unknown> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request(`http://localhost/jobs/${jobId}/brief`, {
    method: "POST",
    body: form,
    headers: { cookie, "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  const params = { jobId };
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await route.action({ request, params, context } as never);
    return new Response(null);
  });
  return result;
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;
const dataOf = (result: unknown): unknown => (result as { data?: unknown }).data;
const errorOf = (result: unknown): string => (dataOf(result) as { error: string }).error;

/** The stored rows in display order, without the row id and timestamps (the byte-identity comparison). */
async function storedRows(jobId: string) {
  const rows = await t.db
    .select()
    .from(jobConditions)
    .where(eq(jobConditions.jobId, jobId))
    .orderBy(asc(jobConditions.position), asc(jobConditions.id));
  return rows.map(({ id: _id, createdAt: _c, updatedAt: _u, ...rest }) => rest);
}

async function seedJob(owner = organizationId): Promise<string> {
  const { jobId } = await createPosting({ organizationId: owner }, POSTING);
  return jobId;
}

async function addTwoRows(jobId: string, cookie: string): Promise<RowView[]> {
  const added = await runAction(jobId, cookie, {
    _action: "add-job-condition",
    input:
      "Exclude applicants seeking fully remote work\nAt least three years of professional Go experience",
  });
  expect(added).toEqual({ ok: true, saved: "jobConditionAdded" });
  return (await runLoader(jobId, cookie)).jobConditionRows;
}

describe("four job condition actions on /jobs/:jobId/brief", () => {
  it("AC1: splits two sentences, loads ordered facts and ids, toggles only auto rows and restores deleted bytes without translation", async () => {
    const cookie = await staffSession();
    const jobId = await seedJob();

    const rows = await addTwoRows(jobId, cookie);
    expect(stub.calls.count).toBe(2);
    expect(await llmSpendByLaneForDay(getDb(), new Date())).toEqual([
      { lane: "condition_compile", count: 2 },
    ]);
    expect(rows.map((row) => Object.keys(row).sort())).toEqual([
      ["classification", "enabled", "id", "text"],
      ["classification", "enabled", "id", "text"],
    ]);
    expect(rows.map((row) => [row.text, row.classification, row.enabled])).toEqual([
      ["Exclude applicants seeking fully remote work", "auto", true],
      ["At least three years of professional Go experience", "unsupported", true],
    ]);
    const [autoRow, unsupportedRow] = rows as [RowView, RowView];

    // The switch: an auto row flips; a non-auto row is the non-leaky 400.
    const toggled = await runAction(jobId, cookie, {
      _action: "toggle-job-condition",
      rowId: autoRow.id,
      enabled: "0",
    });
    expect(toggled).toEqual({ ok: true, saved: "jobConditionToggled", enabled: false });
    const refused = await runAction(jobId, cookie, {
      _action: "toggle-job-condition",
      rowId: unsupportedRow.id,
      enabled: "0",
    });
    expect(statusOf(refused)).toBe(400);
    expect(errorOf(refused)).toBe(INVALID);
    expect((await runLoader(jobId, cookie)).jobConditionRows.map((row) => row.enabled)).toEqual([
      false,
      true,
    ]);

    // Delete returns the signed snapshot; the row leaves; restore brings it back byte-identical.
    const before = await storedRows(jobId);
    stub.calls.count = 0;
    const deleted = await runAction(jobId, cookie, {
      _action: "delete-job-condition",
      rowId: autoRow.id,
    });
    expect(deleted).toMatchObject({ ok: true, saved: "jobConditionDeleted" });
    const { snapshot, signature } = deleted as { snapshot: unknown; signature: string };
    expect(snapshot).toEqual({
      text: "Exclude applicants seeking fully remote work",
      position: 0,
      classification: "auto",
      enabled: false,
      rule: { when: [{ field: "remote", anyOf: ["full"] }] },
    });
    expect(signature).toMatch(/^[0-9a-f]{64}$/);
    expect((await runLoader(jobId, cookie)).jobConditionRows.map((row) => row.text)).toEqual([
      "At least three years of professional Go experience",
    ]);

    const restored = await runAction(jobId, cookie, {
      _action: "restore-job-condition",
      snapshot: JSON.stringify(snapshot),
      signature,
    });
    expect(restored).toEqual({ ok: true, saved: "jobConditionRestored" });
    expect(await storedRows(jobId)).toEqual(before);
    expect(stub.calls.count).toBe(0);
  });

  it("AC2: rejects modified, unsigned or cross-job snapshots with 400 without inserting rows", async () => {
    const cookie = await staffSession();
    const jobId = await seedJob();
    const otherJobId = await seedJob();
    const [autoRow] = (await addTwoRows(jobId, cookie)) as [RowView, RowView];
    const deleted = (await runAction(jobId, cookie, {
      _action: "delete-job-condition",
      rowId: autoRow.id,
    })) as { snapshot: Record<string, unknown>; signature: string };
    const { snapshot, signature } = deleted;
    const flipped = `${signature[0] === "0" ? "1" : "0"}${signature.slice(1)}`;
    const arms: Array<[string, Record<string, string>]> = [
      ["altered signature", { snapshot: JSON.stringify(snapshot), signature: flipped }],
      [
        "rewritten text",
        {
          snapshot: JSON.stringify({
            ...snapshot,
            text: "At least three years of experience required",
          }),
          signature,
        },
      ],
      ["missing signature", { snapshot: JSON.stringify(snapshot) }],
      ["empty signature", { snapshot: JSON.stringify(snapshot), signature: "" }],
      // Only the one spelling of the digest is a signature: no case folding, no trailing junk.
      [
        "upper-cased signature",
        { snapshot: JSON.stringify(snapshot), signature: signature.toUpperCase() },
      ],
      [
        "signature with a trailing byte",
        { snapshot: JSON.stringify(snapshot), signature: `${signature}a` },
      ],
      // A body past the snapshot ceiling is refused before it is parsed (a deep nest never reaches the stack).
      ["oversized body", { snapshot: "[".repeat(200_000), signature }],
    ];
    stub.calls.count = 0;
    for (const [label, fields] of arms) {
      const result = await runAction(jobId, cookie, {
        _action: "restore-job-condition",
        ...fields,
      });
      expect(statusOf(result), label).toBe(400);
      expect(errorOf(result), label).toBe(INVALID);
    }
    // The same signed snapshot carried to ANOTHER job of the same organization.
    const carried = await runAction(otherJobId, cookie, {
      _action: "restore-job-condition",
      snapshot: JSON.stringify(snapshot),
      signature,
    });
    expect(statusOf(carried)).toBe(400);
    expect(errorOf(carried)).toBe(INVALID);
    expect((await runLoader(jobId, cookie)).jobConditionRows).toHaveLength(1);
    expect((await runLoader(otherJobId, cookie)).jobConditionRows).toHaveLength(0);
    expect(stub.calls.count).toBe(0);

    // The genuine pair still restores — the door is closed to forgeries, not to undo.
    const restored = await runAction(jobId, cookie, {
      _action: "restore-job-condition",
      snapshot: JSON.stringify(snapshot),
      signature,
    });
    expect(restored).toEqual({ ok: true, saved: "jobConditionRestored" });
  });

  it("an undo taken before the tags and `kind` were dropped: a row without a rule is restored, an automatic one is refused", async () => {
    const cookie = await staffSession();
    const jobId = await seedJob();
    /** The undo of the earlier release: its signature covers the snapshot's keys in sorted order. */
    const undo = (snapshot: object) => {
      const body = JSON.stringify(snapshot);
      return runAction(jobId, cookie, {
        _action: "restore-job-condition",
        snapshot: body,
        signature: createHmac("sha256", resolveStaffAuthSecret(process.env))
          .update(`${organizationId}\n${jobId}\n${body}`)
          .digest("hex"),
      });
    };
    const automatic = (rule: object) => ({
      classification: "auto",
      conceptTags: ["remote-work"],
      enabled: true,
      position: 0,
      rule,
      text: "Exclude applicants seeking fully remote work",
    });
    const when = [{ anyOf: ["full"], field: "remote" }];

    const refused = await undo(automatic({ kind: "reject", when }));
    expect(statusOf(refused)).toBe(400);
    expect(errorOf(refused)).toBe(INVALID);
    expect(await storedRows(jobId)).toEqual([]);

    // Only `kind` refuses it: the same snapshot without the field is signed and read the same way.
    expect(await undo(automatic({ when }))).toMatchObject({ ok: true });
    expect(
      await undo({
        classification: "unsupported",
        conceptTags: ["years-of-experience"],
        enabled: true,
        position: 1,
        rule: null,
        text: "At least three years of professional Go experience",
      }),
    ).toEqual({ ok: true, saved: "jobConditionRestored" });
    expect((await storedRows(jobId)).map((row) => [row.classification, row.rule])).toEqual([
      ["auto", { when }],
      ["unsupported", null],
    ]);
    expect(stub.calls.count).toBe(0);
  });

  it("AC3: rejects age limits before translation and classifier-protected text with blockedByClassifier without writing rows", async () => {
    const cookie = await staffSession();
    const jobId = await seedJob();

    const lexicon = await runAction(jobId, cookie, {
      _action: "add-job-condition",
      input: "Exclude applicants seeking fully remote work\n35歳以下",
    });
    expect(statusOf(lexicon)).toBe(400);
    expect(errorOf(lexicon)).toBe(
      "This cannot be saved because it contains criteria that must not be used: “35歳以下”. Rephrase in terms of the applicant's own aptitude, ability, experience, and working conditions.",
    );
    expect(stub.calls.count).toBe(0);
    expect((await runLoader(jobId, cookie)).jobConditionRows).toHaveLength(0);
    expect(await llmSpendByLaneForDay(getDb(), new Date())).toEqual([]);

    const classifier = await runAction(jobId, cookie, {
      _action: "add-job-condition",
      input: "Women",
    });
    expect(statusOf(classifier)).toBe(400);
    expect(errorOf(classifier)).toBe(
      "This cannot be saved because it concerns personal attributes. Rephrase in terms of the applicant's own aptitude, ability, experience, and working conditions.",
    );
    expect(stub.calls.count).toBe(1);
    expect((await runLoader(jobId, cookie)).jobConditionRows).toHaveLength(0);
    // The classifier's own refusal was still one attempt.
    expect(await llmSpendByLaneForDay(getDb(), new Date())).toEqual([
      { lane: "condition_compile", count: 1 },
    ]);
  });

  it("AC4: rejects foreign or malformed job ids identically before translating conditions", async () => {
    const cookie = await staffSession();
    const foreignJobId = await seedJob(otherOrganizationId);
    for (const jobId of [foreignJobId, "not-a-uuid", randomUUID()]) {
      const result = await runAction(jobId, cookie, {
        _action: "add-job-condition",
        input: "Exclude applicants seeking fully remote work",
      });
      expect(statusOf(result), jobId).toBe(400);
      expect(errorOf(result), jobId).toBe(INVALID);
    }
    expect(stub.calls.count).toBe(0);
    expect(await storedRows(foreignJobId)).toEqual([]);
  });
});
