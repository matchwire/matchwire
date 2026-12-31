import { randomUUID } from "node:crypto";
import {
  closeDb,
  createStaffInvitation,
  getDb,
  organizations,
  persons,
  publishJobPosting,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  JOB_POSTING_VERSION,
  jobPostingSchema,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { createPosting } from "../jobs.server";
import { action, loader } from "./job-settings";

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

/** Invite + accept + sign in one staff member; returns their cookie. */
async function staffSession(role: "member" | "evaluator" = "member"): Promise<string> {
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
  return cookieOf(signedIn.headers);
}

const DRAFT = jobPostingSchema.parse({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Accounting staff",
  description: "Monthly close",
  hiringOrganization: { name: "Harukawa" },
});

async function runLoader(jobId: string, cookie: string): Promise<unknown> {
  const request = new Request(`http://localhost/jobs/${jobId}/settings`, {
    headers: { cookie },
  });
  const context = new RouterContextProvider();
  const params = { jobId };
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await loader({ request, params, context } as unknown as Parameters<typeof loader>[0]);
    return new Response(null);
  });
  return result;
}

describe("settings tab loader (AC4/AC12)", () => {
  it("provides staff with job title and status chip data", async () => {
    const cookie = await staffSession();
    const { jobId } = await createPosting({ organizationId }, DRAFT);
    const loaded = (await runLoader(jobId, cookie)) as {
      title: string;
      published: boolean;
      requisitionState: string;
      hasConvertedHire: boolean;
      metaTitle: string;
    };
    expect(loaded.title).toBe("Accounting staff");
    expect(loaded.published).toBe(false);
    expect(loaded.hasConvertedHire).toBe(false);
    expect(loaded.metaTitle).toContain("matchwire");
  });

  it("redirects both missing and foreign jobs to /jobs", async () => {
    const cookie = await staffSession();
    await expect(runLoader(randomUUID(), cookie)).rejects.toSatisfy((thrown: unknown) => {
      const response = thrown as Response;
      return response.status === 302 && response.headers.get("location") === "/jobs";
    });
  });

  it("denies evaluators with 403 at the full staff check", async () => {
    const cookie = await staffSession("evaluator");
    const { jobId } = await createPosting({ organizationId }, DRAFT);
    await expect(runLoader(jobId, cookie)).rejects.toSatisfy((thrown: unknown) => {
      const data = thrown as { init?: { status?: number } };
      return data.init?.status === 403;
    });
  });
});

async function runAction(
  jobId: string,
  cookie: string,
  fields: Record<string, string>,
): Promise<unknown> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request(`http://localhost/jobs/${jobId}/settings`, {
    method: "POST",
    body: form,
    headers: { cookie, "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  const params = { jobId };
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await action({ request, params, context } as unknown as Parameters<typeof action>[0]);
    return new Response(null);
  });
  return result;
}

/** Like `runAction`, for a form with repeated fields (the dialog's `kinds[]`). */
async function runActionForm(jobId: string, cookie: string, form: FormData): Promise<unknown> {
  const request = new Request(`http://localhost/jobs/${jobId}/settings`, {
    method: "POST",
    body: form,
    headers: { cookie, "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  const params = { jobId };
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await action({ request, params, context } as unknown as Parameters<typeof action>[0]);
    return new Response(null);
  });
  return result;
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;
const dataOf = (result: unknown): unknown => (result as { data?: unknown }).data;

/** Meets every statutory publication requirement. */
const PUBLISHABLE = jobPostingSchema.parse({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Accounting staff",
  description: "Monthly close",
  hiringOrganization: { name: "Harukawa" },
  jobLocation: "JP-13",
  baseSalary: { currency: "JPY", min: 5_000_000, unit: "YEAR" },
  laborConditions: {
    placeOfWork: "Tokyo headquarters",
    placeOfWorkChangeScope: "Company-designated locations",
    workScopeChange: "Duties assigned by the company",
    contractPeriod: { type: "indefinite" },
    probation: { exists: false },
    workingHours: {
      start: "09:00",
      end: "18:00",
      breakMinutes: 60,
      overtime: false,
      holidays: "Weekends and public holidays",
    },
    socialInsurance: ["health_insurance", "employees_pension"],
    smokingPolicy: { measures: "no_smoking_indoors" },
  },
});

async function publishedJob(): Promise<string> {
  const { jobId } = await createPosting({ organizationId }, PUBLISHABLE);
  await publishJobPosting(
    getDb(),
    { organizationId },
    { side: "staff", personId: null },
    { jobId, expectedVersion: 1 },
  );
  return jobId;
}

describe("requisition transitions from settings", () => {
  it("moves from open to on_hold and back through the shared transition and updates requisitionState", async () => {
    const cookie = await staffSession();
    const jobId = await publishedJob();
    // The answer echoes the target so the completion toast can name it.
    expect(await runAction(jobId, cookie, { intent: "requisition", to: "on_hold" })).toEqual({
      ok: true,
      to: "on_hold",
    });
    expect(await runLoader(jobId, cookie)).toMatchObject({ requisitionState: "on_hold" });
    expect(await runAction(jobId, cookie, { intent: "requisition", to: "open" })).toEqual({
      ok: true,
      to: "open",
    });
    expect(await runLoader(jobId, cookie)).toMatchObject({ requisitionState: "open" });
  });

  it("rejects open-to-open with the pipeline message and returns 400 for invalid targets or intents", async () => {
    const cookie = await staffSession();
    const jobId = await publishedJob();
    const refused = await runAction(jobId, cookie, { intent: "requisition", to: "open" });
    expect(statusOf(refused)).toBe(400);
    expect(dataOf(refused)).toEqual({ error: "The requisition can't be moved to this status." });
    expect(statusOf(await runAction(jobId, cookie, { intent: "requisition", to: "garbage" }))).toBe(
      400,
    );
    expect(statusOf(await runAction(jobId, cookie, { intent: "republish" }))).toBe(400);
  });
});

describe("evaluation form criteria", () => {
  const addText = (label: string) => ({
    intent: "evaluation-aspect-add",
    stage: "interview",
    type: "text",
    label,
  });

  it("adds typed interview criteria, removes by index and rejects duplicate, empty, long or invalid stage entries", async () => {
    const cookie = await staffSession();
    const { jobId } = await createPosting({ organizationId }, DRAFT);
    expect(await runLoader(jobId, cookie)).toMatchObject({ form: { doc: [], interview: [] } });
    expect(await runAction(jobId, cookie, addText(" Collaboration "))).toEqual({
      ok: true,
      intent: "evaluation-aspect-add",
      aspect: "Collaboration",
    });
    expect(await runLoader(jobId, cookie)).toMatchObject({
      form: { doc: [], interview: [{ type: "text", label: "Collaboration", required: false }] },
    });
    const duplicate = await runAction(jobId, cookie, addText("Collaboration"));
    expect(statusOf(duplicate)).toBe(400);
    expect(dataOf(duplicate)).toEqual({ error: "“Collaboration” is already an aspect." });
    const blank = await runAction(jobId, cookie, addText("  "));
    expect(statusOf(blank)).toBe(400);
    expect(dataOf(blank)).toEqual({ error: "Enter the aspect's question." });
    expect(statusOf(await runAction(jobId, cookie, addText("a".repeat(61))))).toBe(400);
    expect(
      statusOf(
        await runAction(jobId, cookie, {
          ...addText("Collaboration on the application"),
          stage: "screening",
        }),
      ),
    ).toBe(400);
    expect(
      await runAction(jobId, cookie, {
        intent: "evaluation-aspect-remove",
        stage: "interview",
        index: "0",
        label: "Collaboration",
      }),
    ).toEqual({ ok: true, intent: "evaluation-aspect-remove", aspect: "Collaboration" });
    expect(await runLoader(jobId, cookie)).toMatchObject({ form: { doc: [], interview: [] } });
  });

  it("accepts multiple options for choice and multi, rejects single or unexpected options and loads typed document criteria", async () => {
    const cookie = await staffSession();
    const { jobId } = await createPosting({ organizationId }, DRAFT);
    const choiceForm = (label: string, options: string[], type = "choice") => {
      const form = new FormData();
      form.set("intent", "evaluation-aspect-add");
      form.set("stage", "interview");
      form.set("type", type);
      form.set("label", label);
      for (const option of options) form.append("option", option);
      return form;
    };
    expect(
      await runActionForm(jobId, cookie, choiceForm("Depth of experience", ["Yes", "No"])),
    ).toEqual({
      ok: true,
      intent: "evaluation-aspect-add",
      aspect: "Depth of experience",
    });
    expect(
      await runActionForm(
        jobId,
        cookie,
        choiceForm("Strengths", ["Technical skills", "Teamwork", "Execution"], "multi"),
      ),
    ).toEqual({ ok: true, intent: "evaluation-aspect-add", aspect: "Strengths" });
    const single = await runActionForm(jobId, cookie, choiceForm("One option", ["Only"]));
    expect(statusOf(single)).toBe(400);
    expect(dataOf(single)).toEqual({ error: "Enter at least 2 options." });
    expect(
      statusOf(
        await runActionForm(jobId, cookie, choiceForm("Too many", ["a", "b", "c", "d", "e", "f"])),
      ),
    ).toBe(400);
    expect(
      statusOf(await runActionForm(jobId, cookie, choiceForm("Free text", ["Extra"], "text"))),
    ).toBe(400);
    const docForm = new FormData();
    docForm.set("intent", "evaluation-aspect-add");
    docForm.set("stage", "doc");
    docForm.set("type", "text");
    docForm.set("label", "Depth of experience");
    expect(await runActionForm(jobId, cookie, docForm)).toEqual({
      ok: true,
      intent: "evaluation-aspect-add",
      aspect: "Depth of experience",
    });
    expect(await runLoader(jobId, cookie)).toMatchObject({
      form: {
        doc: [{ type: "text", label: "Depth of experience", required: false }],
        interview: [
          { type: "choice", label: "Depth of experience", options: ["Yes", "No"] },
          {
            type: "multi",
            label: "Strengths",
            options: ["Technical skills", "Teamwork", "Execution"],
          },
        ],
      },
    });
  });

  it("replaces by index, rejects label collisions and invalid indices and reorders with move", async () => {
    const cookie = await staffSession();
    const { jobId } = await createPosting({ organizationId }, DRAFT);
    for (const label of ["One", "Two", "Three"]) {
      expect(await runAction(jobId, cookie, addText(label))).toMatchObject({ ok: true });
    }
    expect(
      await runAction(jobId, cookie, {
        intent: "evaluation-aspect-update",
        stage: "interview",
        index: "1",
        type: "text",
        label: "Two renamed",
      }),
    ).toEqual({ ok: true, intent: "evaluation-aspect-update", aspect: "Two renamed" });
    const collision = await runAction(jobId, cookie, {
      intent: "evaluation-aspect-update",
      stage: "interview",
      index: "0",
      type: "text",
      label: "Three",
    });
    expect(statusOf(collision)).toBe(400);
    expect(dataOf(collision)).toEqual({ error: "“Three” is already an aspect." });
    expect(
      await runAction(jobId, cookie, {
        intent: "evaluation-aspect-move",
        stage: "interview",
        from: "2",
        to: "0",
      }),
    ).toMatchObject({ ok: true, intent: "evaluation-aspect-move" });
    expect(await runLoader(jobId, cookie)).toMatchObject({
      form: { interview: [{ label: "Three" }, { label: "One" }, { label: "Two renamed" }] },
    });
    expect(
      statusOf(
        await runAction(jobId, cookie, {
          intent: "evaluation-aspect-remove",
          stage: "interview",
          index: "3",
        }),
      ),
    ).toBe(400);
    expect(
      statusOf(
        await runAction(jobId, cookie, {
          intent: "evaluation-aspect-move",
          stage: "interview",
          from: "0",
          to: "3",
        }),
      ),
    ).toBe(400);
    expect(
      statusOf(
        await runAction(jobId, cookie, {
          intent: "evaluation-aspect-remove",
          stage: "interview",
          index: "-1",
        }),
      ),
    ).toBe(400);
  });

  it("returns 403 for evaluators on all five actions", async () => {
    const cookie = await staffSession("evaluator");
    const { jobId } = await createPosting({ organizationId }, DRAFT);
    const bodies: Record<string, string>[] = [
      addText("Collaboration"),
      {
        intent: "evaluation-aspect-update",
        stage: "interview",
        index: "0",
        type: "text",
        label: "x",
      },
      { intent: "evaluation-aspect-remove", stage: "interview", index: "0" },
      { intent: "evaluation-aspect-move", stage: "interview", from: "0", to: "1" },
      {
        intent: "evaluation-aspect-restore",
        stage: "interview",
        index: "0",
        type: "text",
        label: "x",
      },
    ];
    for (const body of bodies) {
      await expect(runAction(jobId, cookie, body)).rejects.toSatisfy((thrown: unknown) => {
        const data = thrown as { init?: { status?: number } };
        return data.init?.status === 403;
      });
    }
  });

  describe("restoring deleted criteria with add and move", () => {
    const addAt = async (jobId: string, cookie: string, labels: string[]) => {
      for (const label of labels) {
        expect(await runAction(jobId, cookie, addText(label))).toMatchObject({ ok: true });
      }
    };
    const restoreForm = (index: string, label: string, options?: string[]) => {
      const form = new FormData();
      form.set("intent", "evaluation-aspect-restore");
      form.set("stage", "interview");
      form.set("index", index);
      form.set("type", options === undefined ? "text" : "choice");
      form.set("label", label);
      form.set("required", "true");
      for (const option of options ?? []) form.append("option", option);
      return form;
    };
    const interviewOf = async (jobId: string, cookie: string) =>
      ((await runLoader(jobId, cookie)) as { form: { interview: unknown[] } }).form.interview;

    it("appends then restores the original index, type, options and required flag", async () => {
      const cookie = await staffSession();
      const { jobId } = await createPosting({ organizationId }, DRAFT);
      await addAt(jobId, cookie, ["One", "Two", "Three"]);
      expect(
        await runAction(jobId, cookie, {
          intent: "evaluation-aspect-remove",
          stage: "interview",
          index: "1",
          label: "Two",
        }),
      ).toMatchObject({ ok: true });
      expect(
        await runActionForm(jobId, cookie, restoreForm("1", "Two", ["First half", "Second half"])),
      ).toEqual({
        ok: true,
        intent: "evaluation-aspect-restore",
        aspect: "Two",
      });
      expect(await interviewOf(jobId, cookie)).toEqual([
        { type: "text", label: "One", required: false },
        { type: "choice", label: "Two", required: true, options: ["First half", "Second half"] },
        { type: "text", label: "Three", required: false },
      ]);
    });

    it("appends when the original index exceeds the shortened list", async () => {
      const cookie = await staffSession();
      const { jobId } = await createPosting({ organizationId }, DRAFT);
      await addAt(jobId, cookie, ["One", "Two"]);
      // The seat the toast remembered (index 5) no longer exists: append.
      expect(await runActionForm(jobId, cookie, restoreForm("5", "Return"))).toMatchObject({
        ok: true,
      });
      expect(await interviewOf(jobId, cookie)).toMatchObject([
        { label: "One" },
        { label: "Two" },
        { label: "Return" },
      ]);
    });

    it("rejects restored label collisions with duplicate 400 without changing the list", async () => {
      const cookie = await staffSession();
      const { jobId } = await createPosting({ organizationId }, DRAFT);
      await addAt(jobId, cookie, ["One", "Two"]);
      const refused = await runActionForm(jobId, cookie, restoreForm("0", "Two"));
      expect(statusOf(refused)).toBe(400);
      expect(dataOf(refused)).toEqual({ error: "“Two” is already an aspect." });
      expect(await interviewOf(jobId, cookie)).toMatchObject([{ label: "One" }, { label: "Two" }]);
    });

    it("rejects restoration at ten entries with the capacity message", async () => {
      const cookie = await staffSession();
      const { jobId } = await createPosting({ organizationId }, DRAFT);
      await addAt(
        jobId,
        cookie,
        Array.from({ length: 10 }, (_, i) => `Aspect ${i + 1}`),
      );
      // The add itself refuses the eleventh with the SAME sentence…
      const eleventh = await runAction(jobId, cookie, addText("Eleven"));
      expect(statusOf(eleventh)).toBe(400);
      expect(dataOf(eleventh)).toEqual({ error: "Up to 10 aspects." });
      // …and so does the restore composition (its add arm hits the ceiling).
      const refused = await runActionForm(jobId, cookie, restoreForm("3", "Return"));
      expect(statusOf(refused)).toBe(400);
      expect(dataOf(refused)).toEqual({ error: "Up to 10 aspects." });
    });
  });
});
