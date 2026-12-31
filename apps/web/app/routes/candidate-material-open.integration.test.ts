import { randomUUID } from "node:crypto";
import {
  closeDb,
  createImportSources,
  createStaffInvitation,
  disclosureEvents,
  getDb,
  grantConsent,
  grantMaterialShare,
  jobs,
  matchOutcomes,
  materialConsentRecords,
  organizations,
  persons,
  setMaterialDisclosurePolicy,
  withdrawMaterialShare,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  surfaceForTest,
  type TestDb,
  truncateAll,
} from "@matchwire/db/testing";
import { pastedTextLabel, CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";
import { attachmentDisposition } from "@matchwire/storage";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { loadRoomMaterials, recordAndResolveRoomMaterialTarget } from "../candidates.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { loader as roomLoader } from "./candidate-detail";
import { loader } from "./candidate-material-open";

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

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
        resume,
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

/** Invite + accept + sign in one staff member; returns their cookie and personId. */
async function staffSession(): Promise<{ cookie: string; personId: string }> {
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
  const [person] = await t.db
    .select({ id: persons.id })
    .from(persons)
    .where(eq(persons.email, email));
  if (person === undefined) throw new Error("staff person missing");
  return { cookie: cookieOf(signedIn.headers), personId: person.id };
}

/** Whole-profile full toward the employer org (the R3 floor); context borrows a scratch org. */
async function grantFullVisibility(personId: string): Promise<void> {
  const [scratch] = await t.db
    .insert(organizations)
    .values({ name: `scratch-${randomUUID()}` })
    .returning();
  if (scratch === undefined) throw new Error("scratch org seed failed");
  await grantConsent(getDb(), {
    personId,
    actorPersonId: personId,
    granteeOrganizationId: organizationId,
    level: "full",
  });
}

async function seedCandidateWithUrlMaterial(): Promise<{ personId: string; materialId: string }> {
  const person = first(
    await t.db.insert(persons).values({ name: "Taro Candidate", resume }).returning(),
  );
  const created = await createImportSources(getDb(), {
    personId: person.id,
    sources: [{ kind: "url", ref: "https://portfolio.example/works", label: "Portfolio" }],
  });
  const material = created[0];
  if (material === undefined) throw new Error("material seed failed");
  return { personId: person.id, materialId: material.id };
}

async function seedCandidateWithFileMaterial(): Promise<{ personId: string; materialId: string }> {
  const person = first(
    await t.db.insert(persons).values({ name: "Hana Candidate", resume }).returning(),
  );
  const created = await createImportSources(getDb(), {
    personId: person.id,
    sources: [{ kind: "file_document", ref: "imports/x/y/resume.pdf", label: "Resume.pdf" }],
  });
  const material = created[0];
  if (material === undefined) throw new Error("material seed failed");
  return { personId: person.id, materialId: material.id };
}

async function seedPublishedJob(): Promise<string> {
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: "Founding Engineer",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "Founding Engineer",
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        publishedAt: new Date(),
      })
      .returning(),
  ).id;
}

/** Run the open-route loader as the router would; folds thrown Responses. */
async function runOpen(
  cookie: string | null,
  personId: string,
  sourceId: string,
  search = "",
): Promise<
  | { kind: "redirect"; location: string }
  | { kind: "text"; body: string; contentType: string | null; disposition: string | null }
  | { kind: "status"; status: number }
> {
  const request = new Request(
    `http://localhost/candidates/${personId}/materials/${sourceId}/open${search}`,
    cookie === null ? {} : { headers: { cookie } },
  );
  const context = new RouterContextProvider();
  const params = { personId, sourceId };
  try {
    let result: unknown;
    await i18nextMiddleware({ request, context, params } as never, async () => {
      result = await loader({ request, params, context } as unknown as Parameters<
        typeof loader
      >[0]);
      return new Response(null);
    });
    if (result instanceof Response) {
      const location = result.headers.get("location");
      if (location !== null) return { kind: "redirect", location };
      const contentType = result.headers.get("content-type");
      if (contentType?.startsWith("text/plain") === true) {
        return {
          kind: "text",
          body: await result.text(),
          contentType,
          disposition: result.headers.get("content-disposition"),
        };
      }
      return { kind: "status", status: result.status };
    }
    throw new Error("loader returned no response");
  } catch (thrown) {
    if (thrown instanceof Response) {
      const location = thrown.headers.get("location");
      const isRedirect = thrown.status >= 300 && thrown.status < 400 && location !== null;
      if (isRedirect) {
        return { kind: "redirect", location };
      }
      return { kind: "status", status: thrown.status };
    }
    const status = (thrown as { init?: { status?: number } }).init?.status;
    if (status !== undefined) return { kind: "status", status };
    throw thrown;
  }
}

describe("recorded material open route", () => {
  it("excludes a URL with legacy consent from the room and direct route without adding access events", async () => {
    const { personId, materialId } = await seedCandidateWithUrlMaterial();
    await grantFullVisibility(personId);
    const [person] = await t.db
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, personId));
    if (person === undefined) throw new Error("person missing");
    await t.db.insert(materialConsentRecords).values({
      provenance: "provided",
      occurredAt: new Date(),
      personToken: person.subjectToken,
      materialId,
      granteeOrganizationId: organizationId,
      kind: "company_granted",
    });
    const staff = await staffSession();
    const before = (await t.db.select().from(disclosureEvents)).length;
    expect(await loadRoomMaterials({ organizationId }, personId)).toEqual([]);
    expect(await runOpen(staff.cookie, personId, materialId)).toEqual({
      kind: "status",
      status: 404,
    });
    expect(await t.db.select().from(disclosureEvents)).toHaveLength(before);
  });

  it("closed, foreign, absent, and tampered targets answer one identical 404 with nothing recorded", async () => {
    const { personId, materialId } = await seedCandidateWithFileMaterial();
    const staff = await staffSession();
    for (const [pid, sid, label] of [
      [personId, materialId, "closed gate (private, no milestone)"],
      [personId, "00000000-0000-4000-8000-00000000dead", "absent material"],
      ["00000000-0000-4000-8000-00000000dead", materialId, "absent person"],
      [personId, "not-a-uuid", "tampered id"],
    ] as const) {
      expect(await runOpen(staff.cookie, pid, sid), label).toEqual({
        kind: "status",
        status: 404,
      });
    }
    expect(
      (await t.db.select().from(disclosureEvents)).filter(
        (row) => row.materialAction !== null && row.materialAction !== "opened",
      ),
    ).toHaveLength(0);
  });

  it("anonymous callers keep the existing staff auth grammar", async () => {
    const { personId, materialId } = await seedCandidateWithFileMaterial();
    const result = await runOpen(null, personId, materialId);
    // requireFullStaff's session guard: a redirect to sign-in or a 4xx —
    // never a 200 and never a disclosure row.
    expect(result.kind === "redirect" || (result.kind === "status" && result.status >= 400)).toBe(
      true,
    );
    expect(
      (await t.db.select().from(disclosureEvents)).filter((row) => row.materialAction === "viewed"),
    ).toHaveLength(0);
  });
});

describe("stored-file arm over the injected storage seam", () => {
  async function seedFileMaterial(): Promise<{ personId: string; materialId: string }> {
    const person = first(
      await t.db.insert(persons).values({ name: "Hana Candidate", resume }).returning(),
    );
    const created = await createImportSources(getDb(), {
      personId: person.id,
      sources: [{ kind: "file_document", ref: "imports/x/y/resume.pdf", label: "resume.pdf" }],
    });
    const material = created[0];
    if (material === undefined) throw new Error("material seed failed");
    await grantFullVisibility(person.id);
    await grantMaterialShare(getDb(), {
      personId: person.id,
      actorPersonId: person.id,
      materialId: material.id,
      granteeOrganizationId: organizationId,
    });
    return { personId: person.id, materialId: material.id };
  }

  const presignUrl = async (
    key: string,
    ttl?: number,
    options?: { attachmentFilename?: string },
  ): Promise<string> =>
    `https://presigned.example/${key}?ttl=${ttl}&dl=${options?.attachmentFilename ?? ""}`;

  it("serves a presigned GET (TTL 300), records viewed/downloaded, and adds the attachment disposition on download", async () => {
    const { personId, materialId } = await seedFileMaterial();
    const view = await recordAndResolveRoomMaterialTarget(
      { organizationId },
      { personId, sourceId: materialId, download: false },
      { storageConfigured: () => true, presignUrl },
    );
    expect(view).toEqual({
      via: "redirect",
      url: "https://presigned.example/imports/x/y/resume.pdf?ttl=300&dl=",
    });
    const download = await recordAndResolveRoomMaterialTarget(
      { organizationId },
      { personId, sourceId: materialId, download: true },
      { storageConfigured: () => true, presignUrl },
    );
    expect(download).toEqual({
      via: "redirect",
      url: "https://presigned.example/imports/x/y/resume.pdf?ttl=300&dl=resume.pdf",
    });
    const actions = (await t.db.select().from(disclosureEvents))
      .filter((row) => row.materialAction === "viewed" || row.materialAction === "downloaded")
      .map((row) => row.materialAction)
      .sort();
    expect(actions).toEqual(["downloaded", "viewed"]);
    // The room card offers both verbs for a stored file under storage …
    const withStorage = await loadRoomMaterials({ organizationId }, personId, {
      storageConfigured: () => true,
    });
    expect(withStorage[0]).toMatchObject({
      openHref: `/candidates/${personId}/materials/${materialId}/open`,
      downloadHref: `/candidates/${personId}/materials/${materialId}/open?download=1`,
    });
    // … and neither verb (metadata-only card) without storage; the serve
    // refuses with nothing recorded.
    const withoutStorage = await loadRoomMaterials({ organizationId }, personId, {
      storageConfigured: () => false,
    });
    expect(withoutStorage[0]).toMatchObject({ openHref: null, downloadHref: null });
    const refused = await recordAndResolveRoomMaterialTarget(
      { organizationId },
      { personId, sourceId: materialId, download: false },
      { storageConfigured: () => false, presignUrl },
    );
    expect(refused).toBeNull();
    expect(
      (await t.db.select().from(disclosureEvents)).filter(
        (row) => row.materialAction === "viewed" || row.materialAction === "downloaded",
      ),
    ).toHaveLength(2);
  });
});

describe("the paste arm is delivered inline, and only after its access row", () => {
  const PASTE_BODY = 'Work history "2025–26 summary"\n2020 Engineer\n2026 Matchwire';

  /**
   * The one kind an agent can register that is ALSO gate-eligible. Its `ref`
   * is the empty string by construction, so it is served from the `content`
   * column and never touches object storage.
   */
  async function seedSharedPasteMaterial(
    content = PASTE_BODY,
  ): Promise<{ personId: string; materialId: string }> {
    const person = first(
      await t.db.insert(persons).values({ name: "Saburo Candidate", resume }).returning(),
    );
    const created = await createImportSources(getDb(), {
      personId: person.id,
      sources: [{ kind: "pasted_text", ref: "", label: pastedTextLabel(content), content }],
    });
    const material = created[0];
    if (material === undefined) throw new Error("material seed failed");
    await grantFullVisibility(person.id);
    await grantMaterialShare(getDb(), {
      personId: person.id,
      actorPersonId: person.id,
      materialId: material.id,
      granteeOrganizationId: organizationId,
    });
    return { personId: person.id, materialId: material.id };
  }

  async function materialActions(): Promise<(string | null)[]> {
    return (await t.db.select().from(disclosureEvents))
      .filter((row) => row.materialAction !== null)
      .map((row) => row.materialAction);
  }

  it("offers both verbs WITHOUT object storage and serves the body verbatim after a viewed row", async () => {
    const { personId, materialId } = await seedSharedPasteMaterial();
    const staff = await staffSession();
    const views = await loadRoomMaterials({ organizationId }, personId, {
      storageConfigured: () => false,
    });
    expect(views).toHaveLength(1);
    expect(views[0]).toMatchObject({
      id: materialId,
      kind: "pasted_text",
      openHref: `/candidates/${personId}/materials/${materialId}/open`,
      downloadHref: `/candidates/${personId}/materials/${materialId}/open?download=1`,
    });
    // The card's key set by IDENTITY: the disclosure read now carries the paste
    // body, and `toMatchObject` would wave a new key straight through. This
    // binds the KEY channel only — a body smuggled INSIDE an allowed key
    // (`label: row.content`) still crosses, and what forbids that is
    // `DisclosedMaterial.content`'s rule, not this assertion.
    expect(Object.keys(views[0] ?? {}).sort()).toEqual([
      "createdAt",
      "downloadHref",
      "id",
      "kind",
      "label",
      "openHref",
    ]);
    expect(await materialActions()).toEqual(["opened"]);
    const opened = await runOpen(staff.cookie, personId, materialId);
    // Round-trip equality, not `not.toBeNull()`: an empty body would pass that.
    expect(opened).toEqual({
      kind: "text",
      body: PASTE_BODY,
      contentType: "text/plain; charset=utf-8",
      disposition: null,
    });
    expect(await materialActions()).toEqual(["opened", "viewed"]);
  });

  it("records `downloaded` and keeps a non-ASCII, quote-carrying label off the header grammar", async () => {
    const { personId, materialId } = await seedSharedPasteMaterial();
    const staff = await staffSession();
    const downloaded = await runOpen(staff.cookie, personId, materialId, "?download=1");
    expect(downloaded).toMatchObject({ kind: "text", body: PASTE_BODY });
    const disposition =
      downloaded.kind === "text" ? (downloaded.disposition ?? "") : "no disposition";
    expect(disposition).toBe(attachmentDisposition(pastedTextLabel(PASTE_BODY)));
    // The raw label carries a quote and non-ASCII; neither reaches the header.
    expect(disposition).not.toContain('"2025–26 summary"');
    expect(new Headers({ "content-disposition": disposition }).get("content-disposition")).toBe(
      disposition,
    );
    expect(await materialActions()).toEqual(["opened", "downloaded"]);
  });

  it("serves nothing and records nothing once the share is withdrawn", async () => {
    const { personId, materialId } = await seedSharedPasteMaterial();
    const staff = await staffSession();
    await withdrawMaterialShare(getDb(), {
      personId,
      actorPersonId: personId,
      materialId,
      granteeOrganizationId: organizationId,
    });
    expect(
      await recordAndResolveRoomMaterialTarget(
        { organizationId },
        { personId, sourceId: materialId, download: false },
        { storageConfigured: () => true },
      ),
    ).toBeNull();
    expect(await runOpen(staff.cookie, personId, materialId)).toEqual({
      kind: "status",
      status: 404,
    });
    expect(await materialActions()).toEqual(["opened"]);
  });
});

describe("the R3 whole-profile floor on the employer read", () => {
  it("a milestone-reached, policy-open pair BELOW whole-profile full lists nothing and serves one identical 404", async () => {
    const { personId, materialId } = await seedCandidateWithFileMaterial();
    // Applying now writes the whole-profile full grant itself (ADR-0200), so
    // the below-full milestone pair is built from the pair's mutual outcome
    // instead of an application; the policy widen then re-evaluates the
    // auto-open against the R3 floor.
    const person = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
    await t.db.insert(matchOutcomes).values({
      provenance: "observed",
      occurredAt: new Date(),
      organizationId,
      personToken: person.subjectToken,
      jobId: await seedPublishedJob(),
      kind: "mutual_interest",
    });
    await setMaterialDisclosurePolicy(getDb(), {
      personId,
      actorPersonId: personId,
      materialId,
      policy: "on_match",
    });
    expect(await loadRoomMaterials({ organizationId }, personId)).toEqual([]);
    const staff = await staffSession();
    expect(await runOpen(staff.cookie, personId, materialId)).toEqual({
      kind: "status",
      status: 404,
    });
    expect(
      (await t.db.select().from(disclosureEvents)).filter((row) => row.materialAction !== null),
    ).toHaveLength(0);
  });
});

describe("room loader lists only what the gate opens", () => {
  it("loadRoomMaterials returns opened materials only; the room view rides them", async () => {
    const { personId, materialId } = await seedCandidateWithFileMaterial();
    // A second, still-private material must not appear.
    await createImportSources(getDb(), {
      personId,
      sources: [{ kind: "url", ref: "https://second.example/private", label: "Private URL" }],
    });
    expect(await loadRoomMaterials({ organizationId }, personId)).toEqual([]);
    await grantFullVisibility(personId);
    await grantMaterialShare(getDb(), {
      personId,
      actorPersonId: personId,
      materialId,
      granteeOrganizationId: organizationId,
    });
    const views = await loadRoomMaterials({ organizationId }, personId, {
      storageConfigured: () => true,
    });
    expect(views).toHaveLength(1);
    expect(views[0]).toMatchObject({
      id: materialId,
      kind: "file_document",
      openHref: `/candidates/${personId}/materials/${materialId}/open`,
      downloadHref: `/candidates/${personId}/materials/${materialId}/open?download=1`,
    });

    // The room loader carries the same list on its view. The room opens
    // only for a candidate one of the organization's jobs drew.
    await surfaceForTest(t.db, { organizationId, personId });
    const staff = await staffSession();
    const request = new Request(`http://localhost/candidates/${personId}`, {
      headers: { cookie: staff.cookie },
    });
    const context = new RouterContextProvider();
    const params = { personId };
    let result: unknown;
    await i18nextMiddleware({ request, context, params } as never, async () => {
      result = await roomLoader({ request, params, context } as unknown as Parameters<
        typeof roomLoader
      >[0]);
      return new Response(null);
    });
    const view =
      (result as { data?: { view?: { materials?: unknown[] } } }).data?.view ??
      (result as { view?: { materials?: unknown[] } }).view;
    expect(view?.materials).toHaveLength(1);
  });
});
