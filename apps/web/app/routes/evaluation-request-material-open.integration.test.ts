import { randomUUID } from "node:crypto";
import {
  cancelEvaluationRequest,
  closeDb,
  createImportSources,
  createStaffInvitation,
  deleteImportSource,
  disclosureEvents,
  evaluationRequestItems,
  evaluationRequests,
  getDb,
  grantConsent,
  grantMaterialShare,
  impressions,
  jobs,
  materialRequests,
  organizations,
  orgMemberships,
  persons,
  requestEvaluation,
  withdrawConsent,
  withdrawMaterialShare,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  openCandidacyForTest,
  type TestDb,
  truncateAll,
  surfaceForTest,
} from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
  type OrgMemberRole,
  pastedTextLabel,
} from "@matchwire/schema";
import { attachmentDisposition } from "@matchwire/storage";
import type { RouteConfigEntry } from "@react-router/dev/routes";
import { eq } from "drizzle-orm";
import { matchPath, RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import routes from "../routes";
import { loader as hiringTeamLoader } from "./candidate-material-open";
import { action as panelAction, loader as panelLoader } from "./evaluation-request-candidate";
import { action as detailAction, loader as detailLoader } from "./evaluation-request-detail";
import { loader } from "./evaluation-request-material-open";
import { action as listAction, loader as listLoader } from "./evaluation-requests";

const PASTE_BODY = "Work history\n2020 Engineer\n2026 Matchwire";
const NOT_FOUND = { kind: "status", status: 404 } as const;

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
  organizationId = await seedOrganization("Hiring Company");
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

async function seedOrganization(name: string): Promise<string> {
  return first(
    await t.db.insert(organizations).values({ name, requireStaffTwoFactor: false }).returning(),
  ).id;
}

interface Seat {
  cookie: string;
  personId: string;
}

/** Invite + accept + sign in one staff member of `orgId` in `role`. */
async function staffSession(role: OrgMemberRole, orgId = organizationId): Promise<Seat> {
  const email = `staff-${randomUUID()}@example.com`;
  const password = "staff password 123";
  const created = await createStaffInvitation(
    getDb(),
    { organizationId: orgId },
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
  const [person] = await t.db.select().from(persons).where(eq(persons.email, email));
  if (person === undefined) throw new Error("staff person missing");
  const cookie = signedIn.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
  return { cookie, personId: person.id };
}

/** A candidate at whole-profile `full` toward the company, with one pasted material shared with it. */
async function seedCandidateWithSharedPaste(
  name: string,
): Promise<{ personId: string; materialId: string; label: string }> {
  const person = first(
    await t.db
      .insert(persons)
      .values({ name, resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } } })
      .returning(),
  );
  await grantConsent(getDb(), {
    personId: person.id,
    actorPersonId: person.id,
    granteeOrganizationId: organizationId,
    level: "full",
  });
  const label = pastedTextLabel(PASTE_BODY);
  const [material] = await createImportSources(getDb(), {
    personId: person.id,
    sources: [{ kind: "pasted_text", ref: "", label, content: PASTE_BODY }],
  });
  if (material === undefined) throw new Error("material seed failed");
  await grantMaterialShare(getDb(), {
    personId: person.id,
    actorPersonId: person.id,
    materialId: material.id,
    granteeOrganizationId: organizationId,
  });
  return { personId: person.id, materialId: material.id, label };
}

async function seedRequest(
  requesterId: string,
  evaluatorId: string,
  personIds: string[],
): Promise<string> {
  const job = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: "SRE Lead",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "SRE Lead",
          description: "Reliability design.",
          hiringOrganization: { name: "Hiring Company" },
        },
      })
      .returning(),
  );
  // The organization met every candidate on the request's job.
  for (const personId of personIds) {
    await surfaceForTest(t.db, { organizationId, personId, jobId: job.id });
  }
  const { request } = await requestEvaluation(
    getDb(),
    { organizationId },
    { personId: null },
    { jobId: job.id, requesterPersonId: requesterId, evaluatorPersonId: evaluatorId, personIds },
  );
  return request.id;
}

type Served =
  | { kind: "text"; body: string; disposition: string | null }
  | { kind: "redirect"; location: string }
  | { kind: "status"; status: number };

/** Run one loader as the router would, folding what it returns or throws. */
async function serve(
  run: (args: never) => Promise<unknown>,
  request: Request,
  params: Record<string, string | undefined>,
): Promise<Served | { kind: "data"; value: unknown }> {
  const context = new RouterContextProvider();
  const fold = async (result: unknown, thrown: boolean): Promise<Served | undefined> => {
    if (result instanceof Response) {
      const location = result.headers.get("location");
      if (location !== null) return { kind: "redirect", location };
      if (!result.ok) return { kind: "status", status: result.status };
      return {
        kind: "text",
        body: await result.text(),
        disposition: result.headers.get("content-disposition"),
      };
    }
    const status = (result as { init?: { status?: number } } | null)?.init?.status;
    if (thrown && status !== undefined) return { kind: "status", status };
    return undefined;
  };
  try {
    let result: unknown;
    await i18nextMiddleware({ request, context, params } as never, async () => {
      result = await run({ request, params, context } as never);
      return new Response(null);
    });
    return (await fold(result, false)) ?? { kind: "data", value: result };
  } catch (thrown) {
    const folded = await fold(thrown, true);
    if (folded === undefined) throw thrown;
    return folded;
  }
}

/** The pattern the app registers for a route module — read from `routes.ts`, never retyped. */
function registeredPattern(file: string): string {
  const walk = (entries: RouteConfigEntry[]): string | undefined => {
    for (const entry of entries) {
      if (entry.file === file && entry.path !== undefined) return `/${entry.path}`;
      const nested = entry.children === undefined ? undefined : walk(entry.children);
      if (nested !== undefined) return nested;
    }
    return undefined;
  };
  const pattern = walk(routes as RouteConfigEntry[]);
  if (pattern === undefined) throw new Error(`route not registered: ${file}`);
  return pattern;
}

const MATERIAL_PATTERN = registeredPattern("routes/evaluation-request-material-open.tsx");
const HIRING_TEAM_PATTERN = registeredPattern("routes/candidate-material-open.tsx");

/** Follow a link exactly as given: the app's own route table decides which loader it reaches. */
async function follow(cookie: string | null, href: string): Promise<Served> {
  const url = new URL(href, "http://localhost");
  const request = new Request(url, cookie === null ? {} : { headers: { cookie } });
  const own = matchPath(MATERIAL_PATTERN, url.pathname);
  const hiring = own === null ? matchPath(HIRING_TEAM_PATTERN, url.pathname) : null;
  const matched = own ?? hiring;
  if (matched === null) throw new Error(`no registered material route answers ${href}`);
  const result = await serve(
    (own === null ? hiringTeamLoader : loader) as (args: never) => Promise<unknown>,
    request,
    matched.params,
  );
  if (result.kind === "data") throw new Error("a material route returned loader data");
  return result;
}

interface PanelRow {
  id: string;
  openHref: string;
  downloadHref: string;
}

/** The panel's own read for one seat: its material rows, or the status it refused with. */
async function panelRows(
  cookie: string,
  requestId: string,
  personId: string,
): Promise<PanelRow[] | number> {
  const result = await serve(
    panelLoader as (args: never) => Promise<unknown>,
    new Request(`http://localhost/evaluation-requests/${requestId}/candidates/${personId}`, {
      headers: { cookie, "accept-language": "en" },
    }),
    { requestId, personId },
  );
  if (result.kind === "status") return result.status;
  if (result.kind !== "data") throw new Error("the panel wire returned a response");
  return (result.value as { materials: PanelRow[] }).materials;
}

/** The access rows — `viewed` / `downloaded`; the room read's own `opened` rows are not serves. */
async function accessRows() {
  return (await t.db.select().from(disclosureEvents)).filter(
    (row) => row.materialAction === "viewed" || row.materialAction === "downloaded",
  );
}

describe("a résumé row of the evaluation panel opens for whoever the panel opens for", () => {
  it("seat by seat: the link the panel returned serves the body and leaves one row; a seat the panel refuses gets the same 404 and leaves none", async () => {
    const requester = await staffSession("member");
    const evaluator = await staffSession("evaluator");
    const admin = await staffSession("admin");
    const otherEvaluator = await staffSession("evaluator");
    const unrelatedMember = await staffSession("member");
    const otherOrganizationId = await seedOrganization("Different Company");
    const outsider = await staffSession("admin", otherOrganizationId);
    const candidate = await seedCandidateWithSharedPaste("Ichiro Candidate");
    const otherCandidate = await seedCandidateWithSharedPaste("Jiro Applicant");
    const requestId = await seedRequest(requester.personId, evaluator.personId, [
      candidate.personId,
    ]);
    // The other evaluator holds a request of their own — for another candidate.
    const otherRequestId = await seedRequest(requester.personId, otherEvaluator.personId, [
      otherCandidate.personId,
    ]);

    const seats: Array<{ name: string; seat: Seat; opens: boolean }> = [
      { name: "the requester (a hiring-team member)", seat: requester, opens: true },
      { name: "the evaluator-role member who holds the request", seat: evaluator, opens: true },
      { name: "an admin who is not party to the request", seat: admin, opens: true },
      {
        name: "an evaluator-role member who holds another request",
        seat: otherEvaluator,
        opens: false,
      },
      {
        name: "a hiring-team member unrelated to the request",
        seat: unrelatedMember,
        opens: false,
      },
      { name: "an admin of another organization", seat: outsider, opens: false },
    ];
    // The links a refused seat pastes are the ones that worked for the requester.
    let working: PanelRow | undefined;
    for (const { name, seat, opens } of seats) {
      const before = (await accessRows()).length;
      const rows = await panelRows(seat.cookie, requestId, candidate.personId);
      if (!opens) {
        if (working === undefined) throw new Error("no working link was captured");
        expect(rows, `${name}: panel`).toBe(404);
        expect(await follow(seat.cookie, working.openHref), `${name}: open`).toEqual(NOT_FOUND);
        expect(await follow(seat.cookie, working.downloadHref), `${name}: download`).toEqual(
          NOT_FOUND,
        );
        expect(await accessRows(), `${name}: rows`).toHaveLength(before);
        continue;
      }
      if (typeof rows === "number") throw new Error(`${name}: the panel refused with ${rows}`);
      expect(
        rows.map((row) => row.id),
        `${name}: panel rows`,
      ).toEqual([candidate.materialId]);
      const row = rows[0];
      if (row === undefined) throw new Error("unreachable");
      working ??= row;
      expect(await follow(seat.cookie, row.openHref), `${name}: open`).toEqual({
        kind: "text",
        body: PASTE_BODY,
        disposition: null,
      });
      expect(await follow(seat.cookie, row.downloadHref), `${name}: download`).toEqual({
        kind: "text",
        body: PASTE_BODY,
        disposition: attachmentDisposition(candidate.label),
      });
      const added = (await accessRows()).slice(before);
      expect(added.map((event) => event.materialAction).sort(), `${name}: rows`).toEqual([
        "downloaded",
        "viewed",
      ]);
      for (const event of added) {
        expect(event.granteeOrganizationId).toBe(organizationId);
        expect(event.materialId).toBe(candidate.materialId);
      }
    }
    if (working === undefined) throw new Error("no working link was captured");

    // No existence oracle: a seat the panel refuses reads the status of a
    // request that does not exist at all.
    const before = (await accessRows()).length;
    const absent = working.openHref.replace(requestId, randomUUID());
    for (const seat of [requester, otherEvaluator, outsider]) {
      expect(await follow(seat.cookie, absent)).toEqual(NOT_FOUND);
    }
    // The other evaluator's own request is no key to this candidate either.
    expect(
      await follow(otherEvaluator.cookie, working.openHref.replace(requestId, otherRequestId)),
    ).toEqual(NOT_FOUND);
    // Signed out: the staff session's own redirect, never a body.
    const anonymous = await follow(null, working.openHref);
    expect(anonymous.kind).toBe("redirect");
    expect(await accessRows()).toHaveLength(before);
  });

  it("stays inside the request: a candidate outside its items, another candidate's material, tampered ids and a deleted material answer the same 404 with nothing recorded", async () => {
    const requester = await staffSession("member");
    const evaluator = await staffSession("evaluator");
    const candidate = await seedCandidateWithSharedPaste("Ichiro Candidate");
    const outside = await seedCandidateWithSharedPaste("Hana Outside");
    const requestId = await seedRequest(requester.personId, evaluator.personId, [
      candidate.personId,
    ]);
    const rows = await panelRows(evaluator.cookie, requestId, candidate.personId);
    if (typeof rows === "number" || rows[0] === undefined) throw new Error("no panel row");
    const href = rows[0].openHref;
    const targets = [
      [
        "a candidate outside the items, with their own shared material",
        href
          .replace(candidate.personId, outside.personId)
          .replace(candidate.materialId, outside.materialId),
      ],
      [
        "an item's candidate with another candidate's material",
        href.replace(candidate.materialId, outside.materialId),
      ],
      ["a tampered material id", href.replace(candidate.materialId, "not-a-uuid")],
      ["a tampered candidate id", href.replace(candidate.personId, "not-a-uuid")],
      ["a tampered request id", href.replace(requestId, "not-a-uuid")],
    ] as const;
    for (const seat of [evaluator, requester]) {
      for (const [label, target] of targets) {
        expect(await follow(seat.cookie, target), label).toEqual(NOT_FOUND);
        expect(await follow(seat.cookie, `${target}?download=1`), label).toEqual(NOT_FOUND);
      }
    }
    await deleteImportSource(getDb(), {
      personId: candidate.personId,
      sourceId: candidate.materialId,
    });
    expect(await follow(evaluator.cookie, href), "a deleted material").toEqual(NOT_FOUND);
    expect(await accessRows()).toHaveLength(0);
  });

  it("the disclosure gate closes it for every seat: a withdrawn share, then a withdrawn whole-profile grant, drop the row from the panel and 404 the link that used to work", async () => {
    const requester = await staffSession("member");
    const evaluator = await staffSession("evaluator");
    const shareWithdrawn = await seedCandidateWithSharedPaste("Ichiro Candidate");
    const grantWithdrawn = await seedCandidateWithSharedPaste("Jiro Applicant");
    const requestId = await seedRequest(requester.personId, evaluator.personId, [
      shareWithdrawn.personId,
      grantWithdrawn.personId,
    ]);
    const links = new Map<string, PanelRow>();
    for (const candidate of [shareWithdrawn, grantWithdrawn]) {
      const rows = await panelRows(evaluator.cookie, requestId, candidate.personId);
      if (typeof rows === "number" || rows[0] === undefined) throw new Error("no panel row");
      links.set(candidate.personId, rows[0]);
      expect(await follow(evaluator.cookie, rows[0].openHref)).toMatchObject({ kind: "text" });
    }
    expect(await accessRows()).toHaveLength(2);
    await withdrawMaterialShare(getDb(), {
      personId: shareWithdrawn.personId,
      actorPersonId: shareWithdrawn.personId,
      materialId: shareWithdrawn.materialId,
      granteeOrganizationId: organizationId,
    });
    await withdrawConsent(getDb(), {
      personId: grantWithdrawn.personId,
      actorPersonId: grantWithdrawn.personId,
      granteeOrganizationId: organizationId,
    });
    for (const candidate of [shareWithdrawn, grantWithdrawn]) {
      const link = links.get(candidate.personId);
      if (link === undefined) throw new Error("unreachable");
      for (const seat of [evaluator, requester]) {
        expect(await panelRows(seat.cookie, requestId, candidate.personId)).toEqual([]);
        expect(await follow(seat.cookie, link.openHref)).toEqual(NOT_FOUND);
        expect(await follow(seat.cookie, link.downloadHref)).toEqual(NOT_FOUND);
      }
    }
    expect(await accessRows()).toHaveLength(2);
  });

  it("writes the row the hiring-team route writes, and the hiring-team route still refuses the evaluator seat", async () => {
    const requester = await staffSession("member");
    const evaluator = await staffSession("evaluator");
    const candidate = await seedCandidateWithSharedPaste("Ichiro Candidate");
    const requestId = await seedRequest(requester.personId, evaluator.personId, [
      candidate.personId,
    ]);
    const hiringTeamHref = HIRING_TEAM_PATTERN.replace(":personId", candidate.personId).replace(
      ":sourceId",
      candidate.materialId,
    );
    // The evaluator seat at the hiring-team route: 403 as before, nothing recorded.
    expect(await follow(evaluator.cookie, hiringTeamHref)).toEqual({ kind: "status", status: 403 });
    expect(await follow(evaluator.cookie, `${hiringTeamHref}?download=1`)).toEqual({
      kind: "status",
      status: 403,
    });
    expect(await accessRows()).toHaveLength(0);

    expect(await follow(requester.cookie, hiringTeamHref)).toMatchObject({ kind: "text" });
    const rows = await panelRows(evaluator.cookie, requestId, candidate.personId);
    if (typeof rows === "number" || rows[0] === undefined) throw new Error("no panel row");
    expect(await follow(evaluator.cookie, rows[0].openHref)).toMatchObject({ kind: "text" });
    const [viaHiringTeam, viaPanel, ...rest] = await accessRows();
    expect(rest).toEqual([]);
    const recorded = (row: typeof viaHiringTeam) => {
      if (row === undefined) throw new Error("an access row is missing");
      const { id: _id, occurredAt: _occurredAt, createdAt: _createdAt, ...columns } = row;
      return columns;
    };
    expect(recorded(viaPanel)).toEqual(recorded(viaHiringTeam));
  });

  it("follows the panel on a canceled request: the row opens exactly when the panel still draws it", async () => {
    const requester = await staffSession("member");
    const evaluator = await staffSession("evaluator");
    const candidate = await seedCandidateWithSharedPaste("Ichiro Candidate");
    const requestId = await seedRequest(requester.personId, evaluator.personId, [
      candidate.personId,
    ]);
    const live = await panelRows(evaluator.cookie, requestId, candidate.personId);
    if (typeof live === "number" || live[0] === undefined) throw new Error("no panel row");
    await cancelEvaluationRequest(
      getDb(),
      { organizationId },
      { requestId, actorPersonId: requester.personId },
    );
    for (const seat of [evaluator, requester]) {
      const before = (await accessRows()).length;
      const rows = await panelRows(seat.cookie, requestId, candidate.personId);
      const drawn = typeof rows !== "number" && rows.length === 1;
      const served = await follow(seat.cookie, live[0].openHref);
      expect(served.kind === "text").toBe(drawn);
      expect(await accessRows()).toHaveLength(before + (drawn ? 1 : 0));
    }
  });
});

/**
 * The same entrances for a session whose `org_memberships` row is gone — a
 * state no product verb reaches (removing a member deletes their sign-in in
 * the same transaction), produced here by deleting the row in SQL. The
 * request ledger judges membership itself, so every entrance answers such a
 * session exactly as it answers a member with no part in the request, and
 * nothing is recorded.
 */
describe("a session without a membership row reads the evaluation surface as a member outside the request does", () => {
  type Answer = { status: number; body?: unknown };

  /** One entrance's answer as a seat could observe it: the status, and what a 200 or a refusal said. */
  async function answerOf(
    run: unknown,
    request: Request,
    params: Record<string, string | undefined> = {},
  ): Promise<Answer> {
    const served = await serve(run as (args: never) => Promise<unknown>, request, params);
    if (served.kind === "status") return { status: served.status };
    if (served.kind === "redirect") return { status: 302, body: served.location };
    if (served.kind === "text") return { status: 200, body: served.body };
    const wrapped = served.value as { init?: { status?: number }; data?: unknown } | null;
    return wrapped?.init?.status === undefined
      ? { status: 200, body: served.value }
      : { status: wrapped.init.status, body: wrapped.data };
  }

  const post = (cookie: string, path: string, fields: Record<string, string>) =>
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { cookie, "accept-language": "en" },
      body: new URLSearchParams(fields),
    });
  const get = (cookie: string, path: string) =>
    new Request(`http://localhost${path}`, { headers: { cookie, "accept-language": "en" } });

  /** Every row an entrance of this surface could leave behind. */
  async function recorded() {
    return {
      impressions: await t.db.select().from(impressions),
      access: await accessRows(),
      asks: await t.db.select().from(materialRequests),
      requests: await t.db.select().from(evaluationRequests),
      items: await t.db.select().from(evaluationRequestItems),
    };
  }

  it("the page, the panel, the résumé ask, the material link, the list, the save and the cancel: the same answers, and no row written", async () => {
    const requester = await staffSession("member");
    const evaluator = await staffSession("evaluator");
    const bystander = await staffSession("member");
    // The résumé ask files only for a candidate whose record opens nothing yet.
    const asked = {
      personId: first(
        await t.db
          .insert(persons)
          .values({
            name: "Ichiro Candidate",
            resume: {
              schemaVersion: CANDIDATE_PROFILE_VERSION,
              basics: { name: "Ichiro Candidate" },
            },
          })
          .returning(),
      ).id,
    };
    const candidate = await seedCandidateWithSharedPaste("Jiro Applicant");
    const requestId = await seedRequest(requester.personId, evaluator.personId, [
      asked.personId,
      candidate.personId,
    ]);
    const { jobId } = first(
      await t.db
        .select({ jobId: evaluationRequests.jobId })
        .from(evaluationRequests)
        .where(eq(evaluationRequests.id, requestId)),
    );
    if (jobId === null) throw new Error("the request names no job");
    for (const person of [asked, candidate]) {
      await openCandidacyForTest(t.db, { personId: person.personId, jobId });
    }
    const page = `/evaluation-requests/${requestId}`;
    const panel = (personId: string) => `${page}/candidates/${personId}`;

    /** Walk every entrance as one seat, against the candidate nobody has asked yet. */
    const walk = async (seat: Seat, link: PanelRow) => ({
      page: (await answerOf(detailLoader, get(seat.cookie, page), { requestId })).status,
      panel: (
        await answerOf(panelLoader, get(seat.cookie, panel(candidate.personId)), {
          requestId,
          personId: candidate.personId,
        })
      ).status,
      resumeAsk: await answerOf(
        panelAction,
        post(seat.cookie, panel(candidate.personId), { _action: "request-resume" }),
        { requestId, personId: candidate.personId },
      ),
      open: await follow(seat.cookie, link.openHref),
      download: await follow(seat.cookie, link.downloadHref),
      lists: await Promise.all(
        ["received", "sent"].map(async (tab) => {
          const { body } = await answerOf(
            listLoader,
            get(seat.cookie, `/evaluation-requests?tab=${tab}`),
          );
          const list = body as { entries: unknown[]; total: number };
          return { entries: list.entries.length, total: list.total };
        }),
      ),
      save: await answerOf(
        detailAction,
        post(seat.cookie, page, {
          _action: "save-evaluation",
          personId: candidate.personId,
          grade: "A",
          note: "Forbidden evaluation",
        }),
        { requestId },
      ),
      cancel: await answerOf(
        listAction,
        post(seat.cookie, "/evaluation-requests", { _action: "cancel", requestId, _panel: "1" }),
      ),
    });

    // While both are members the surface is open: the panel hands the
    // evaluator a working link, and the résumé ask files for the candidate
    // who has shared nothing.
    const rows = await panelRows(evaluator.cookie, requestId, candidate.personId);
    if (typeof rows === "number" || rows[0] === undefined) throw new Error("no panel row");
    const link = rows[0];
    expect(await follow(evaluator.cookie, link.openHref)).toMatchObject({ kind: "text" });
    expect(
      await answerOf(
        panelAction,
        post(evaluator.cookie, panel(asked.personId), { _action: "request-resume" }),
        { requestId, personId: asked.personId },
      ),
    ).toMatchObject({ status: 200 });
    expect(await t.db.select().from(materialRequests)).toHaveLength(1);

    await t.db.delete(orgMemberships).where(eq(orgMemberships.personId, requester.personId));
    await t.db.delete(orgMemberships).where(eq(orgMemberships.personId, evaluator.personId));
    const before = await recorded();

    const outside = await walk(bystander, link);
    expect(outside).toMatchObject({
      page: 404,
      panel: 404,
      resumeAsk: { status: 404 },
      open: NOT_FOUND,
      download: NOT_FOUND,
      lists: [
        { entries: 0, total: 0 },
        { entries: 0, total: 0 },
      ],
      save: { status: 404 },
      cancel: { status: 400 },
    });
    expect(await walk(evaluator, link), "the evaluator without a row").toEqual(outside);
    expect(await walk(requester, link), "the requester without a row").toEqual(outside);

    expect(await recorded()).toEqual(before);
  });
});
