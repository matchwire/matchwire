import { createHash, randomUUID } from "node:crypto";
import { fstatSync, readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  closeDb,
  createStaffInvitation,
  getDb,
  jobs,
  listImportSources,
  listOrgImportSources,
  organizations,
  persons,
  profileImportSources,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { appendImportFiles, IMPORT_DOCUMENT_MAX_BYTES } from "../lib/import-documents";
import { action as companyAction } from "./company";
import { action as jobBriefAction } from "./job-brief";
import { action as jobNewAction } from "./job-new";
import { action as profileAction } from "./profile";

/**
 * The four import routes' actions over real multipart requests and a real
 * database (ADR-0056): one file, a full batch of ten, a batch with one file
 * over the size limit, and a batch past the count. Each realm keeps the
 * answer it gave before the routes stopped reading the body whole — the
 * candidate's other files register and the one fails on its own row; the
 * company's batch registers nothing and names the file.
 *
 * The object store is stood in for (this lane runs without one): it keeps a
 * digest of what it was handed and, at each store, looks at the temp area —
 * how many files are open there without a name, and whether anything there
 * has one. `TMPDIR` is a directory this file owns, so the look is at nothing
 * but these requests.
 */

const store = vi.hoisted(() => ({
  objects: [] as Array<{ key: string; size: number; digest: string }>,
  /** At each store: the unnamed files open in the temp area, and its named entries. */
  seen: [] as Array<{ unnamed: number; named: string[] }>,
  look: (): { unnamed: number; named: string[] } => ({ unnamed: 0, named: [] }),
}));

vi.mock("@matchwire/storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@matchwire/storage")>();
  return {
    ...actual,
    isStorageConfigured: () => true,
    uploadFile: async (key: string, body: Uint8Array | string) => {
      const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
      const stored = `${key}-${store.objects.length}`;
      store.objects.push({
        key: stored,
        size: bytes.byteLength,
        digest: createHash("sha256").update(bytes).digest("hex"),
      });
      store.seen.push(store.look());
      return { key: stored };
    },
  };
});

const MIB = 1024 * 1024;
const JOB_ID = /^\/jobs\/([0-9a-f-]{36})\/brief$/;

let t: TestDb;
let previousUrl: string | undefined;
let previousTmpdir: string | undefined;
let spoolDir: string;
let organizationId: string;
let inviterId: string;

/** The files this process holds open that have no name left: the reader's spool, and nothing else here. */
function unnamedOpenFiles(): number {
  let count = 0;
  for (const entry of readdirSync("/dev/fd")) {
    try {
      const stat = fstatSync(Number(entry));
      if (stat.isFile() && stat.nlink === 0) count += 1;
    } catch {
      // The descriptor the listing itself used, closed by now.
    }
  }
  return count;
}

beforeAll(async () => {
  t = await createTestDb();
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
  spoolDir = await mkdtemp(join(tmpdir(), "mw-import-batch-test-"));
  previousTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = spoolDir;
  store.look = () => ({ unnamed: unnamedOpenFiles(), named: readdirSync(spoolDir) });
});

afterAll(async () => {
  await closeDb();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  if (previousTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = previousTmpdir;
  await rm(spoolDir, { recursive: true, force: true });
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  store.objects.length = 0;
  store.seen.length = 0;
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

async function candidateSession(): Promise<{ cookie: string; personId: string }> {
  const email = `cand-${randomUUID()}@example.com`;
  const result = await signUpCandidate(new Request("http://localhost/signin"), {
    email,
    password: "correct horse battery",
  });
  if (!result.ok) throw new Error("candidate sign-up failed");
  const person = first(
    await t.db.select({ id: persons.id }).from(persons).where(eq(persons.email, email)),
  );
  return { cookie: cookieOf(result.headers), personId: person.id };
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

type Action = (args: never) => Promise<unknown>;

/** One file of a batch: its name, its size, and the byte it is filled with. */
interface Sent {
  name: string;
  size: number;
  fill: number;
}

const sent = (count: number, size: number): Sent[] =>
  Array.from({ length: count }, (_, index) => ({
    name: `doc-${index}.pdf`,
    size,
    fill: index + 1,
  }));

/** Names a part's header cannot carry to the server through a browser unchanged. */
const AWKWARD_NAMES = ["tail\\", "a\\\\b", "one\\slash", 'q"\\', "bell\u0007", "two\nlines"];

const digestOf = ({ size, fill }: Sent) =>
  createHash("sha256").update(new Uint8Array(size).fill(fill)).digest("hex");

/** Run an action on a multipart import registration, as the router would. */
async function register(
  action: Action,
  url: string,
  cookie: string,
  files: Sent[],
  params: Record<string, string> = {},
  { namesInHeaders = false }: { namesInHeaders?: boolean } = {},
): Promise<{ status: number; body: unknown; location: string | null }> {
  const form = new FormData();
  form.set("_action", "register-imports");
  const built = files.map(
    (file) => new File([new Uint8Array(file.size).fill(file.fill)], file.name),
  );
  // The shape the faces sent before names travelled in a field: no names stated.
  if (namesInHeaders) for (const file of built) form.append("file", file);
  else appendImportFiles(form, built);
  const request = new Request(`http://localhost${url}`, {
    method: "POST",
    body: form,
    headers: { cookie, "Accept-Language": "en" },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await action({ request, context, params } as never);
    return new Response(null);
  });
  if (result instanceof Response) {
    return { status: result.status, body: null, location: result.headers.get("Location") };
  }
  const wrapped = result as { type?: string; data?: unknown; init?: { status?: number } | null };
  return wrapped?.type === "DataWithResponseInit"
    ? { status: wrapped.init?.status ?? 200, body: wrapped.data, location: null }
    : { status: 200, body: result, location: null };
}

/** Nothing of a request is left in the temp area: no open unnamed file, no entry. */
function expectTempAreaEmpty() {
  expect(unnamedOpenFiles()).toBe(0);
  expect(readdirSync(spoolDir)).toEqual([]);
}

/** A staff session and a job of its organization to register a brief's sources on. */
async function staffWithJob(): Promise<{ cookie: string; jobId: string }> {
  const { cookie } = await staffSession();
  const form = new FormData();
  form.set("_action", "register-imports");
  form.append("paste", "Job draft");
  const request = new Request("http://localhost/jobs/new", {
    method: "POST",
    body: form,
    headers: { cookie, "Accept-Language": "en" },
  });
  const context = new RouterContextProvider();
  let response: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    response = await jobNewAction({ request, context, params: {} } as never);
    return new Response(null);
  });
  const jobId = JOB_ID.exec((response as Response).headers.get("Location") ?? "")?.[1];
  if (jobId === undefined) throw new Error("the job was not created");
  return { cookie, jobId };
}

describe("the candidate's import batch on /profile", () => {
  it("registers a full batch of ten files, each stored as it was sent and one at a time", async () => {
    const count = 10;
    const { cookie, personId } = await candidateSession();
    const files = sent(count, 2 * MIB);
    const answer = await register(profileAction as Action, "/profile", cookie, files);

    expect(answer).toMatchObject({ status: 200, body: { ok: true, registered: count } });
    const rows = await listImportSources(getDb(), personId);
    expect(rows.map((row) => [row.label, row.status])).toEqual(
      files.map((file) => [file.name, "queued"]),
    );
    expect(store.objects.map(({ size, digest }) => ({ size, digest }))).toEqual(
      files.map((file) => ({ size: file.size, digest: digestOf(file) })),
    );
    expect(rows.map((row) => row.ref)).toEqual(store.objects.map((object) => object.key));
    // While files were being stored, the whole batch sat in the temp area without a name.
    expect(store.seen).toEqual(files.map(() => ({ unnamed: count, named: [] })));
    expectTempAreaEmpty();
  });

  it("registers each file under the name the batch states: backslashes, a quote and a control character kept", async () => {
    const { cookie, personId } = await candidateSession();
    const files = AWKWARD_NAMES.map((name, index) => ({ name, size: 100, fill: index + 1 }));
    const answer = await register(profileAction as Action, "/profile", cookie, files);

    expect(answer).toMatchObject({ status: 200, body: { ok: true, registered: files.length } });
    const rows = await listImportSources(getDb(), personId);
    expect(rows.map((row) => row.label)).toEqual(AWKWARD_NAMES);
    expectTempAreaEmpty();
  });

  it("answers 400 and registers nothing for files whose names the body does not state", async () => {
    const { cookie, personId } = await candidateSession();
    const answer = await register(
      profileAction as Action,
      "/profile",
      cookie,
      sent(2, 1000),
      {},
      { namesInHeaders: true },
    );

    expect(answer).toMatchObject({
      status: 400,
      body: { error: "There is a problem with your submission." },
    });
    expect(await listImportSources(getDb(), personId)).toEqual([]);
    expect(store.objects).toEqual([]);
    expectTempAreaEmpty();
  });

  it("registers the rest of a batch when one file in the middle is over the size limit", async () => {
    const { cookie, personId } = await candidateSession();
    const files = sent(10, MIB);
    files[4] = { name: "big.pdf", size: IMPORT_DOCUMENT_MAX_BYTES + 1, fill: 9 };
    const answer = await register(profileAction as Action, "/profile", cookie, files);

    expect(answer).toMatchObject({ status: 200, body: { ok: true, registered: 10 } });
    const rows = await listImportSources(getDb(), personId);
    expect(rows.map((row) => [row.label, row.status, row.error])).toEqual(
      files.map((file) =>
        file.name === "big.pdf"
          ? ["big.pdf", "failed", "content_too_large"]
          : [file.name, "queued", null],
      ),
    );
    // The file over the limit was never stored.
    expect(store.objects.map(({ digest }) => digest)).toEqual(
      files.filter((file) => file.name !== "big.pdf").map(digestOf),
    );
    expectTempAreaEmpty();
  });

  it("refuses a batch past the count with the batch's own sentence, storing nothing", async () => {
    const { cookie, personId } = await candidateSession();
    const answer = await register(profileAction as Action, "/profile", cookie, sent(12, 1000));

    expect(answer).toEqual({
      status: 400,
      body: { error: "At most 10 sources per batch" },
      location: null,
    });
    expect(await listImportSources(getDb(), personId)).toEqual([]);
    expect(store.objects).toEqual([]);
    expectTempAreaEmpty();
  });
});

describe.each([
  ["/company", "the company's"],
  ["/jobs/new", "a new job's"],
  ["/jobs/:jobId/brief", "a job brief's"],
] as const)("%s — %s import batch", (route, _whose) => {
  /** The session, the action's URL and params, and where the registered rows are read from. */
  async function seat(): Promise<{
    cookie: string;
    action: Action;
    url: string;
    params: Record<string, string>;
    rows: () => Promise<Awaited<ReturnType<typeof listOrgImportSources>>>;
  }> {
    if (route === "/jobs/:jobId/brief") {
      const { cookie, jobId } = await staffWithJob();
      const before = await listOrgImportSources(getDb(), { organizationId }, { jobId });
      return {
        cookie,
        action: jobBriefAction as Action,
        url: `/jobs/${jobId}/brief`,
        params: { jobId },
        rows: async () =>
          (await listOrgImportSources(getDb(), { organizationId }, { jobId })).slice(before.length),
      };
    }
    const { cookie } = await staffSession();
    if (route === "/company") {
      return {
        cookie,
        action: companyAction as Action,
        url: "/company",
        params: {},
        rows: async () => await listOrgImportSources(getDb(), { organizationId }, { jobId: null }),
      };
    }
    return {
      cookie,
      action: jobNewAction as Action,
      url: "/jobs/new",
      params: {},
      rows: async () => {
        const created = await t.db.select({ id: jobs.id }).from(jobs);
        const all = await Promise.all(
          created.map(({ id }) => listOrgImportSources(getDb(), { organizationId }, { jobId: id })),
        );
        return all.flat();
      },
    };
  }

  it("registers a full batch of ten files, each stored as it was sent and one at a time", async () => {
    const count = 10;
    const { cookie, action, url, params, rows } = await seat();
    const files = sent(count, 2 * MIB);
    const answer = await register(action, url, cookie, files, params);

    if (route === "/jobs/new") {
      expect(answer.status).toBe(302);
      expect(answer.location).toMatch(JOB_ID);
    } else {
      expect(answer).toMatchObject({ status: 200, body: { ok: true, registered: count } });
    }
    const registered = await rows();
    expect(registered.map((row) => [row.label, row.status])).toEqual(
      files.map((file) => [file.name, "queued"]),
    );
    expect(store.objects.map(({ size, digest }) => ({ size, digest }))).toEqual(
      files.map((file) => ({ size: file.size, digest: digestOf(file) })),
    );
    expect(registered.map((row) => row.ref)).toEqual(store.objects.map((object) => object.key));
    expect(store.seen).toEqual(files.map(() => ({ unnamed: count, named: [] })));
    expectTempAreaEmpty();
  });

  it("registers each file under the name the batch states: backslashes, a quote and a control character kept", async () => {
    const { cookie, action, url, params, rows } = await seat();
    // A company's batch takes documents only: every name ends in a document's extension.
    const names = AWKWARD_NAMES.map((name) => `${name}.pdf`);
    const files = names.map((name, index) => ({ name, size: 100, fill: index + 1 }));
    const answer = await register(action, url, cookie, files, params);

    expect(answer.status).toBe(route === "/jobs/new" ? 302 : 200);
    expect((await rows()).map((row) => row.label)).toEqual(names);
    expectTempAreaEmpty();
  });

  it("answers 400 and registers nothing for files whose names the body does not state", async () => {
    const { cookie, action, url, params, rows } = await seat();
    const jobsBefore = (await t.db.select({ id: jobs.id }).from(jobs)).length;
    const answer = await register(action, url, cookie, sent(2, 1000), params, {
      namesInHeaders: true,
    });

    expect(answer).toMatchObject({
      status: 400,
      body: { error: "There is a problem with your submission." },
    });
    expect(await rows()).toEqual([]);
    expect(store.objects).toEqual([]);
    expect((await t.db.select({ id: jobs.id }).from(jobs)).length).toBe(jobsBefore);
    expectTempAreaEmpty();
  });

  it.each([
    [
      "one file in the middle is over the size limit",
      () => {
        const files = sent(10, MIB);
        files[4] = { name: "big.pdf", size: IMPORT_DOCUMENT_MAX_BYTES + 1, fill: 9 };
        return files;
      },
      "The file is over the 10 MB limit: big.pdf",
    ],
    ["it is past the count", () => sent(12, 1000), "At most 10 sources per batch"],
  ])("registers nothing of a batch when %s, and says which", async (_what, batch, sentence) => {
    const { cookie, action, url, params, rows } = await seat();
    const jobsBefore = (await t.db.select({ id: jobs.id }).from(jobs)).length;
    const answer = await register(action, url, cookie, batch(), params);

    expect(answer.status).toBe(400);
    expect(answer.body).toMatchObject({ error: sentence });
    expect(await rows()).toEqual([]);
    expect(store.objects).toEqual([]);
    // A refused batch on /jobs/new leaves no draft job behind.
    expect((await t.db.select({ id: jobs.id }).from(jobs)).length).toBe(jobsBefore);
    expectTempAreaEmpty();
  });
});

describe("a body the import routes do not take", () => {
  it("is answered 400 on /company for text fields past the total, with its files let go", async () => {
    const { cookie } = await staffSession();
    const form = new FormData();
    form.set("_action", "register-imports");
    appendImportFiles(form, [new File([new Uint8Array(1000)], "cv.pdf")]);
    for (let index = 0; index < 5; index += 1) form.append("paste", "x".repeat(MIB));
    const request = new Request("http://localhost/company", {
      method: "POST",
      body: form,
      headers: { cookie, "Accept-Language": "en" },
    });
    const context = new RouterContextProvider();
    let result: unknown;
    await i18nextMiddleware({ request, context, params: {} } as never, async () => {
      result = await (companyAction as Action)({ request, context, params: {} } as never);
      return new Response(null);
    });

    expect(result).toMatchObject({
      data: { intent: "", error: "There is a problem with your submission." },
      init: { status: 400 },
    });
    expect(await t.db.select({ id: profileImportSources.id }).from(profileImportSources)).toEqual(
      [],
    );
    expect(await listOrgImportSources(getDb(), { organizationId }, { jobId: null })).toEqual([]);
    expect(store.objects).toEqual([]);
    expectTempAreaEmpty();
  });
});
