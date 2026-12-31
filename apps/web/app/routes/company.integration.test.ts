import { randomUUID } from "node:crypto";
import {
  closeDb,
  createStaffInvitation,
  getCompanyProfile,
  getCompanyProfileRecord,
  getDb,
  organizationKnownNames,
  organizations,
  persons,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  COMPANY_PROFILE_VERSION,
  type OrgMemberRole,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { checkRewriteRateLimit, rewriteText } from "../rewrite.server";
import { action, loader } from "./company";

// Exercise the rewrite action for real while mocking only the key-dependent
// LLM seam and Redis-backed rate limiter.
vi.mock("../rewrite.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../rewrite.server")>();
  return { ...actual, rewriteText: vi.fn(), checkRewriteRateLimit: vi.fn() };
});
const rewriteTextMock = vi.mocked(rewriteText);
const rateLimitMock = vi.mocked(checkRewriteRateLimit);

/**
 * With a real database (ADR-0056), every intent round-trips through the company
 * profile choke points. Delete then restore preserves order, unsafe links fail
 * before writes, and admin-only organization renames use the dedicated rename
 * choke point. Evaluators receive typed 403 responses on reads and writes.
 * Every company-document write carries the version the page read
 * (`expectedVersion`): a stale one is the 409 with `company:errors.conflict`
 * and zero writes, a missing or malformed one the 400, and the intents that
 * do not touch the document (rename, known names, rewrite) need none. The
 * two forms that replace content also send what they opened on: with the
 * right version, a target that reads otherwise is the same 409.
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

/** Invite + accept + sign in one staff member; returns their cookie. */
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
  const request = new Request("http://localhost/company", {
    headers: cookie === undefined ? {} : { cookie },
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
  const request = new Request("http://localhost/company", {
    method: "POST",
    body: form,
    headers: { cookie },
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

const errorOf = (result: unknown): string | undefined =>
  (result as { data?: { error?: string } }).data?.error;

const thrownBy = async (run: () => Promise<unknown>): Promise<unknown> =>
  run().then(
    () => undefined,
    (e: unknown) => e,
  );

const profile = async () => await getCompanyProfile(getDb(), { organizationId });
const docVersion = async () =>
  (await getCompanyProfileRecord(getDb(), { organizationId }))?.version ?? 0;

/** A company-document write as the page sends it: the current version rides along. */
async function runWrite(cookie: string, fields: Record<string, string>): Promise<unknown> {
  return await runAction(cookie, { expectedVersion: String(await docVersion()), ...fields });
}

describe("/company access gates", () => {
  it("redirects an unauthenticated visitor to /org/signin", async () => {
    const thrown = await thrownBy(() => runLoader());
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(302);
    expect((thrown as Response).headers.get("location")).toBe("/org/signin?returnTo=%2Fcompany");
  });

  it("evaluator gets the typed 403 on loader AND action (requireFullStaff)", async () => {
    const { cookie } = await staffSession("evaluator");
    const thrownLoader = await thrownBy(() => runLoader(cookie));
    expect(statusOf(thrownLoader)).toBe(403);
    const thrownAction = await thrownBy(() =>
      runAction(cookie, { intent: "save-intro", intro: "x" }),
    );
    expect(statusOf(thrownAction)).toBe(403);
  });

  it("rename (empty house): admin writes through renameOrg — organizations.name changes, no profile row appears", async () => {
    const { cookie } = await staffSession("admin");
    const result = await runAction(cookie, { intent: "rename", name: "Aoba Instruments Ltd." });
    expect(result).toEqual({ ok: true, intent: "rename" });
    const [org] = await t.db
      .select({ name: organizations.name })
      .from(organizations)
      .where(eq(organizations.id, organizationId));
    expect(org?.name).toBe("Aoba Instruments Ltd.");
    // The name never enters the company-profile document; organizations owns it.
    expect(await profile()).toBeNull();
  });

  it("rename by a non-admin member refuses with 403 and writes nothing", async () => {
    const { cookie } = await staffSession("member");
    const result = await runAction(cookie, { intent: "rename", name: "Takeover" });
    expect(statusOf(result)).toBe(403);
    const [org] = await t.db
      .select({ name: organizations.name })
      .from(organizations)
      .where(eq(organizations.id, organizationId));
    expect(org?.name).toBe("Hiring Company");
  });
});

describe("/company intents round-trip", () => {
  it("save-intro → getCompanyProfile returns the document; trim-empty drops the field", async () => {
    const { cookie } = await staffSession();
    const intro = "### About us\nOur small team simplifies order processing.";
    expect(await runWrite(cookie, { intent: "save-intro", intro })).toEqual({
      ok: true,
      intent: "save-intro",
    });
    expect(await profile()).toEqual({ schemaVersion: COMPANY_PROFILE_VERSION, intro });
    const loaded = await runLoader(cookie);
    expect(loaded.intro).toBe(intro);
    expect(loaded.profileExists).toBe(true);

    // Trim-empty prunes intro (nonempty-optional) — the row itself remains.
    expect(await runWrite(cookie, { intent: "save-intro", intro: "  " })).toEqual({
      ok: true,
      intent: "save-intro",
    });
    expect(await profile()).toEqual({ schemaVersion: COMPANY_PROFILE_VERSION });
    expect((await runLoader(cookie)).profileExists).toBe(true);
  });

  it("add/update/delete/restore-fact: each write reads back; restore puts the row at its original index", async () => {
    const { cookie } = await staffSession();
    for (const [label, value] of [
      ["Founded", "2013"],
      ["Headcount", "About 60 people"],
      ["Office", "Sendai"],
    ] as const) {
      expect(await runWrite(cookie, { intent: "add-fact", label, value })).toEqual({
        ok: true,
        intent: "add-fact",
      });
    }
    expect((await profile())?.facts).toEqual([
      { label: "Founded", value: "2013" },
      { label: "Headcount", value: "About 60 people" },
      { label: "Office", value: "Sendai" },
    ]);

    // A fact is label + value only: a `source` field in the form is not read
    // (D-156), so the saved row never carries the key.
    expect(
      await runWrite(cookie, {
        intent: "update-fact",
        index: "1",
        label: "Headcount",
        value: "About 80 people",
        source: "Company website",
      }),
    ).toEqual({ ok: true, intent: "update-fact" });
    expect((await profile())?.facts?.[1]).toEqual({ label: "Headcount", value: "About 80 people" });

    // Optimistic delete hands back the undo material (row + index)…
    const deleted = await runWrite(cookie, { intent: "delete-fact", index: "1" });
    expect(deleted).toEqual({
      ok: true,
      intent: "delete-fact",
      deleted: { label: "Headcount", value: "About 80 people" },
      index: 1,
    });
    expect((await profile())?.facts).toEqual([
      { label: "Founded", value: "2013" },
      { label: "Office", value: "Sendai" },
    ]);

    // …and restore-fact reinserts at the original position.
    expect(
      await runWrite(cookie, {
        intent: "restore-fact",
        index: "1",
        label: "Headcount",
        value: "About 80 people",
      }),
    ).toEqual({ ok: true, intent: "restore-fact" });
    expect((await profile())?.facts).toEqual([
      { label: "Founded", value: "2013" },
      { label: "Headcount", value: "About 80 people" },
      { label: "Office", value: "Sendai" },
    ]);

    // Deleting the LAST remaining rows prunes the field entirely.
    for (const index of ["2", "1", "0"]) {
      await runWrite(cookie, { intent: "delete-fact", index });
    }
    expect(await profile()).toEqual({ schemaVersion: COMPANY_PROFILE_VERSION });
  });

  it("delete-fact on a stale index refuses typed with no write", async () => {
    const { cookie } = await staffSession();
    await runWrite(cookie, { intent: "add-fact", label: "Founded", value: "2013" });
    const result = await runWrite(cookie, { intent: "delete-fact", index: "5" });
    expect(statusOf(result)).toBe(400);
    expect((await profile())?.facts).toHaveLength(1);
  });

  it("add-fact without label/value refuses before any write (empty house stays empty)", async () => {
    const { cookie } = await staffSession();
    const result = await runWrite(cookie, {
      intent: "add-fact",
      label: " ",
      value: "",
    });
    expect(statusOf(result)).toBe(400);
    expect(await profile()).toBeNull();
  });

  it("add-link refuses non-https with no write, saves https with the host as label (a posted label is ignored), keys duplicates by URL, and delete-link removes", async () => {
    const { cookie } = await staffSession();
    for (const url of ["http://example.co.jp", "example.co.jp", "ftp://example.co.jp", ""]) {
      const refused = await runWrite(cookie, { intent: "add-link", url });
      expect(statusOf(refused), url).toBe(400);
      // The refusal belongs to the URL field (D-216 (h)): it renders under the row, not in the Banner.
      expect((refused as { data?: unknown }).data, url).toMatchObject({
        intent: "add-link",
        field: "url",
      });
    }
    expect(await profile()).toBeNull();

    // A stray label field changes nothing: the contract's label is the host.
    expect(
      await runWrite(cookie, {
        intent: "add-link",
        label: "Careers page",
        url: "https://example.co.jp/careers",
      }),
    ).toEqual({ ok: true, intent: "add-link" });
    // Same host, other pages: each is its own link.
    for (const url of ["https://example.co.jp/blog", "https://example.co.jp"]) {
      expect(await runWrite(cookie, { intent: "add-link", url }), url).toEqual({
        ok: true,
        intent: "add-link",
      });
    }
    // The same URL respelled — the exact string, an upper-case host, the root
    // with its trailing slash — is one link (`normalizeLinkUrl`, the candidate
    // editor's key: `URL.href`, which lower-cases the host and spells the root
    // with a slash but keeps a path's own trailing slash and `www.`).
    for (const url of [
      "https://example.co.jp/careers",
      "https://EXAMPLE.co.jp/careers",
      "https://example.co.jp/",
    ]) {
      const refused = await runWrite(cookie, { intent: "add-link", url });
      expect(statusOf(refused), url).toBe(400);
      expect(errorOf(refused), url).toBe("This link is already listed.");
    }
    expect((await profile())?.links).toEqual([
      { label: "example.co.jp", url: "https://example.co.jp/careers" },
      { label: "example.co.jp", url: "https://example.co.jp/blog" },
      { label: "example.co.jp", url: "https://example.co.jp" },
    ]);
    const loaded = await runLoader(cookie);
    expect(loaded.links).toHaveLength(3);

    expect(await runWrite(cookie, { intent: "delete-link", index: "0" })).toEqual({
      ok: true,
      intent: "delete-link",
    });
    expect((await profile())?.links).toEqual([
      { label: "example.co.jp", url: "https://example.co.jp/blog" },
      { label: "example.co.jp", url: "https://example.co.jp" },
    ]);
  });

  it("add/update-fact refuse fold-equal labels (case/width/whitespace-run) as duplicate; restore stays unguarded and the restored duplicate row saves with its label unchanged", async () => {
    const { cookie } = await staffSession();
    await runWrite(cookie, {
      intent: "add-fact",
      label: "Team principles",
      value: "Three principles",
    });
    await runWrite(cookie, { intent: "add-fact", label: "Founded", value: "2013" });
    // Same normalizeForIdentity key: exact, whitespace-run, and case/width
    // respellings — refused with the facts copy, nothing written.
    for (const label of [
      "Team principles",
      "Team　principles",
      "Team  principles",
      "ｆｏｕｎｄｅｄ",
      "FOUNDED",
    ]) {
      const refused = await runWrite(cookie, {
        intent: "add-fact",
        label,
        value: "x",
      });
      expect(statusOf(refused), label).toBe(400);
      expect(errorOf(refused), label).toBe("A row with the same item already exists.");
    }
    expect((await profile())?.facts).toHaveLength(2);

    // update-fact: colliding with ANOTHER row's key refuses; keeping the own
    // key (value edit only) saves.
    const collided = await runWrite(cookie, {
      intent: "update-fact",
      index: "1",
      label: "Team　principles",
      value: "2013",
    });
    expect(statusOf(collided)).toBe(400);
    expect(
      await runWrite(cookie, {
        intent: "update-fact",
        index: "1",
        label: "Founded",
        value: "2014",
      }),
    ).toEqual({ ok: true, intent: "update-fact" });

    // Undo restore is never duplicate-guarded: delete row 0, let a fold-equal
    // sibling take its key, then restore the deleted row anyway.
    await runWrite(cookie, { intent: "delete-fact", index: "0" });
    expect(
      await runWrite(cookie, {
        intent: "add-fact",
        label: "Team　principles",
        value: "Revised",
      }),
    ).toEqual({ ok: true, intent: "add-fact" });
    expect(
      await runWrite(cookie, {
        intent: "restore-fact",
        index: "0",
        label: "Team principles",
        value: "Three principles",
      }),
    ).toEqual({ ok: true, intent: "restore-fact" });
    expect((await profile())?.facts).toEqual([
      { label: "Team principles", value: "Three principles" },
      { label: "Founded", value: "2014" },
      { label: "Team　principles", value: "Revised" },
    ]);
    // Both fold-equal rows stay visible and editable: the self-key exception
    // lets each save with its label unchanged.
    expect((await runLoader(cookie)).facts).toHaveLength(3);
    expect(
      await runWrite(cookie, {
        intent: "update-fact",
        index: "2",
        label: "Team　principles",
        value: "Second edition",
      }),
    ).toEqual({ ok: true, intent: "update-fact" });
  });

  it("add-link's duplicate key is the URL, never the label: fold-equal or identical host labels on different URLs all save", async () => {
    const { cookie } = await staffSession();
    // Three links on one host: each gets the host as its label, and the
    // identical labels do not collide because the key is the normalized URL.
    for (const url of [
      "https://example.co.jp/careers",
      "https://example.co.jp/jobs",
      "https://example.co.jp/",
    ]) {
      expect(await runWrite(cookie, { intent: "add-link", label: "Careers", url }), url).toEqual({
        ok: true,
        intent: "add-link",
      });
    }
    expect((await profile())?.links?.map((link) => link.label)).toEqual([
      "example.co.jp",
      "example.co.jp",
      "example.co.jp",
    ]);
    // A respelling of an existing URL is the same link, whatever label rides along.
    const respelled = await runWrite(cookie, {
      intent: "add-link",
      label: "ｃａｒｅｅｒｓ",
      url: "https://EXAMPLE.CO.JP/careers",
    });
    expect(statusOf(respelled)).toBe(400);
    expect(errorOf(respelled)).toBe("This link is already listed.");
    expect((await profile())?.links).toHaveLength(3);
  });

  it("saving the intro never disturbs facts or links in other sections", async () => {
    const { cookie } = await staffSession();
    await runWrite(cookie, { intent: "add-fact", label: "Founded", value: "2013" });
    await runWrite(cookie, { intent: "add-link", label: "", url: "https://example.co.jp" });
    await runWrite(cookie, { intent: "save-intro", intro: "A small team." });
    expect(await profile()).toEqual({
      schemaVersion: COMPANY_PROFILE_VERSION,
      intro: "A small team.",
      facts: [{ label: "Founded", value: "2013" }],
      links: [{ label: "example.co.jp", url: "https://example.co.jp" }],
    });
  });
});

describe("/company optimistic lock", () => {
  const staleIntro = { intent: "save-intro", intro: "Sentence B." };

  it("a stale expectedVersion on save-intro is the 409 with the conflict copy and the document stays — the other tab's save wins", async () => {
    const { cookie } = await staffSession();
    // Tab A reads version 0, saves (→ 1). Tab B still holds 0.
    expect(
      await runAction(cookie, { intent: "save-intro", intro: "Sentence A.", expectedVersion: "0" }),
    ).toEqual({ ok: true, intent: "save-intro" });
    expect(await docVersion()).toBe(1);
    const stale = await runAction(cookie, {
      intent: "save-intro",
      intro: "Sentence B.",
      expectedVersion: "0",
    });
    expect(statusOf(stale)).toBe(409);
    expect(errorOf(stale)).toBe(
      "The company information was changed somewhere else. Reload the page and try again.",
    );
    expect((await profile())?.intro).toBe("Sentence A.");
    expect(await docVersion()).toBe(1);
    // The same stale version pressed again is the same 409 — no silent overwrite path.
    expect(statusOf(await runAction(cookie, { ...staleIntro, expectedVersion: "0" }))).toBe(409);
    expect((await profile())?.intro).toBe("Sentence A.");
  });

  it("every document-writing intent refuses a stale version with the same 409 and zero writes (update/delete-fact, add/delete-link, apply-import-entries)", async () => {
    const { cookie } = await staffSession();
    await runWrite(cookie, { intent: "add-fact", label: "Founded", value: "2013" });
    await runWrite(cookie, { intent: "add-link", url: "https://example.co.jp" });
    const before = await profile();
    const version = await docVersion();
    const stale = String(version - 1);
    const cases: Array<Record<string, string>> = [
      { intent: "add-fact", label: "Office", value: "Sendai" },
      { intent: "update-fact", index: "0", label: "Founded", value: "2014" },
      { intent: "restore-fact", index: "0", label: "Headcount", value: "10 people" },
      { intent: "delete-fact", index: "0" },
      { intent: "add-link", url: "https://example.co.jp/careers" },
      { intent: "delete-link", index: "0" },
      { intent: "apply-import-entries", items: JSON.stringify([{ entryKey: "intro" }]) },
    ];
    for (const fields of cases) {
      const result = await runAction(cookie, { ...fields, expectedVersion: stale });
      expect(statusOf(result), fields.intent).toBe(409);
      expect(errorOf(result), fields.intent).toBe(
        "The company information was changed somewhere else. Reload the page and try again.",
      );
    }
    expect(await profile()).toEqual(before);
    expect(await docVersion()).toBe(version);
  });

  it("a missing or malformed expectedVersion on a document write is the 400 with zero writes; rename, known names and rewrite need none", async () => {
    const { cookie } = await staffSession("admin");
    for (const expectedVersion of [undefined, "", "abc", "-1", "1.5"]) {
      const fields: Record<string, string> = { intent: "save-intro", intro: "x" };
      if (expectedVersion !== undefined) fields.expectedVersion = expectedVersion;
      const result = await runAction(cookie, fields);
      expect(statusOf(result), String(expectedVersion)).toBe(400);
      expect(errorOf(result), String(expectedVersion)).toBe(
        "There is a problem with your submission.",
      );
    }
    expect(await profile()).toBeNull();
    for (const intent of ["add-fact", "delete-fact", "add-link", "delete-link"]) {
      const result = await runAction(cookie, {
        intent,
        label: "a",
        value: "b",
        index: "0",
        url: "https://example.co.jp",
      });
      expect(statusOf(result), intent).toBe(400);
    }
    expect(await profile()).toBeNull();

    // The intents outside the document: no version field, as before.
    expect(await runAction(cookie, { intent: "rename", name: "Unversioned rename" })).toEqual({
      ok: true,
      intent: "rename",
    });
    expect(
      await runAction(cookie, { intent: "add-known-name", name: "Former name" }),
    ).toMatchObject({
      ok: true,
      intent: "add-known-name",
    });
  });

  it("the right expectedVersion saves and the loader's version advances by one per write", async () => {
    const { cookie } = await staffSession();
    expect((await runLoader(cookie)).version).toBe(0);
    expect(
      await runAction(cookie, { intent: "save-intro", intro: "First.", expectedVersion: "0" }),
    ).toEqual({ ok: true, intent: "save-intro" });
    expect((await runLoader(cookie)).version).toBe(1);
    expect(
      await runAction(cookie, {
        intent: "add-fact",
        label: "Founded",
        value: "2013",
        expectedVersion: "1",
      }),
    ).toEqual({ ok: true, intent: "add-fact" });
    expect((await runLoader(cookie)).version).toBe(2);
    // The version the page just read lets the next edit through.
    expect(
      await runAction(cookie, { intent: "save-intro", intro: "Second.", expectedVersion: "2" }),
    ).toEqual({ ok: true, intent: "save-intro" });
    expect((await runLoader(cookie)).version).toBe(3);
    expect((await profile())?.intro).toBe("Second.");
  });
});

/**
 * A page that read again holds the current version under a form opened on an
 * older read. The version passes; what the form opened on does not.
 */
describe("/company: a save over content the open form never read", () => {
  const CONFLICT =
    "The company information was changed somewhere else. Reload the page and try again.";

  it("save-intro with the current version is the 409 with zero writes while openedIntro is not the stored introduction, pressed once or again", async () => {
    const { cookie } = await staffSession();
    await runWrite(cookie, { intent: "save-intro", intro: "Sentence A." });
    const version = await docVersion();
    for (const openedIntro of ["", "Initial text."]) {
      for (const _press of [1, 2]) {
        const refused = await runWrite(cookie, {
          intent: "save-intro",
          intro: "Sentence B.",
          openedIntro,
        });
        expect(statusOf(refused), openedIntro).toBe(409);
        expect(errorOf(refused), openedIntro).toBe(CONFLICT);
      }
    }
    expect((await profile())?.intro).toBe("Sentence A.");
    expect(await docVersion()).toBe(version);
  });

  it("save-intro passes when openedIntro is the stored introduction — none yet, CRLF breaks and outer blanks included — and when the field is absent", async () => {
    const { cookie } = await staffSession();
    const ok = { ok: true, intent: "save-intro" };
    // No introduction yet: the form opened empty.
    expect(
      await runWrite(cookie, {
        intent: "save-intro",
        intro: "First line.\nSecond line.",
        openedIntro: "",
      }),
    ).toEqual(ok);
    // A browser posts the hidden field's breaks as CRLF.
    expect(
      await runWrite(cookie, {
        intent: "save-intro",
        intro: "Rewritten text.",
        openedIntro: "  First line.\r\nSecond line.\r\n",
      }),
    ).toEqual(ok);
    // A page loaded before the forms sent the field: the version alone.
    expect(
      await runWrite(cookie, { intent: "save-intro", intro: "Submission without a field." }),
    ).toEqual(ok);
    expect((await profile())?.intro).toBe("Submission without a field.");
  });

  it("update-fact with the current version is the 409 with zero writes while the row there is not the one the form opened on — its value moved, or another fact took its place", async () => {
    const { cookie } = await staffSession();
    await runWrite(cookie, { intent: "add-fact", label: "Founded", value: "2013" });
    await runWrite(cookie, { intent: "add-fact", label: "Office", value: "Sendai" });
    const before = await profile();
    const version = await docVersion();
    const edit = { intent: "update-fact", index: "0", label: "Founded", value: "2015" };
    const cases: Array<[string, Record<string, string>]> = [
      ["the value moved", { openedLabel: "Founded", openedValue: "2012" }],
      ["another fact is there", { openedLabel: "Headcount", openedValue: "40 people" }],
      ["the label moved", { openedLabel: "Established", openedValue: "2013" }],
    ];
    for (const [name, opened] of cases) {
      const refused = await runWrite(cookie, { ...edit, ...opened });
      expect(statusOf(refused), name).toBe(409);
      expect(errorOf(refused), name).toBe(CONFLICT);
    }
    expect(await profile()).toEqual(before);
    expect(await docVersion()).toBe(version);
    // A row that is gone stays the row-gone 400, whatever the form opened on.
    const gone = await runWrite(cookie, {
      ...edit,
      index: "5",
      openedLabel: "Founded",
      openedValue: "2013",
    });
    expect(statusOf(gone)).toBe(400);
    expect(errorOf(gone)).toBe("That row no longer exists. Reload the page.");
  });

  it("update-fact passes when the row is the one the form opened on, and when either opened field is absent", async () => {
    const { cookie } = await staffSession();
    await runWrite(cookie, { intent: "add-fact", label: "Founded", value: "2013" });
    const ok = { ok: true, intent: "update-fact" };
    expect(
      await runWrite(cookie, {
        intent: "update-fact",
        index: "0",
        label: "Founded",
        value: "2014",
        openedLabel: " Founded ",
        openedValue: "2013",
      }),
    ).toEqual(ok);
    // One opened field alone is no reading of the row: the version alone.
    expect(
      await runWrite(cookie, {
        intent: "update-fact",
        index: "0",
        label: "Founded",
        value: "2015",
        openedLabel: "Another field",
      }),
    ).toEqual(ok);
    expect(
      await runWrite(cookie, {
        intent: "update-fact",
        index: "0",
        label: "Founded",
        value: "2015",
        openedValue: "Another value",
      }),
    ).toEqual(ok);
    expect(
      await runWrite(cookie, {
        intent: "update-fact",
        index: "0",
        label: "Founded",
        value: "2016",
      }),
    ).toEqual(ok);
    expect((await profile())?.facts).toEqual([{ label: "Founded", value: "2016" }]);
  });
});

/**
 * Company rewrites require full staff, validate before any LLM call, and
 * persist nothing; suggested text only returns to the form.
 */
describe("_action=rewrite-field", () => {
  beforeEach(() => {
    rewriteTextMock.mockReset();
    rateLimitMock.mockReset();
    rateLimitMock.mockResolvedValue(true);
  });

  it("beautify success on company.intro: { ok, text } and no persistence", async () => {
    const { cookie } = await staffSession();
    rewriteTextMock.mockResolvedValue({ kind: "rewritten", text: "Polished company profile" });
    const result = await runAction(cookie, {
      _action: "rewrite-field",
      kind: "beautify",
      field: "company.intro",
      text: "Original company profile",
    });
    // The success shape includes intent to preserve the route's action convention.
    expect(result).toEqual({ ok: true, intent: "rewrite-field", text: "Polished company profile" });
    expect(rewriteTextMock.mock.calls[0]?.[0]).toMatchObject({
      kind: "beautify",
      field: "company.intro",
      text: "Original company profile",
    });
    // Nothing persists: no company profile row is created.
    expect(await profile()).toBeNull();
  });

  it("instructed success: the instruction reaches the seam", async () => {
    const { cookie } = await staffSession();
    rewriteTextMock.mockResolvedValue({ kind: "rewritten", text: "ok" });
    await runAction(cookie, {
      _action: "rewrite-field",
      kind: "instructed",
      field: "company.intro",
      text: "Original company profile",
      instruction: "Make it shorter",
    });
    expect(rewriteTextMock.mock.calls[0]?.[0]).toMatchObject({
      kind: "instructed",
      instruction: "Make it shorter",
    });
  });

  it("returns 400 without calling the LLM for four validation failures", async () => {
    const { cookie } = await staffSession();
    const cases: Array<Record<string, string>> = [
      // Unknown field (closed vocabulary).
      { _action: "rewrite-field", kind: "beautify", field: "company.facts", text: "t" },
      // Text over 4000 chars.
      {
        _action: "rewrite-field",
        kind: "beautify",
        field: "company.intro",
        text: "a".repeat(4001),
      },
      // Instructed without an instruction.
      { _action: "rewrite-field", kind: "instructed", field: "company.intro", text: "t" },
      // Instruction over 200 chars.
      {
        _action: "rewrite-field",
        kind: "instructed",
        field: "company.intro",
        text: "t",
        instruction: "x".repeat(201),
      },
    ];
    for (const fields of cases) {
      expect(statusOf(await runAction(cookie, fields))).toBe(400);
    }
    expect(rewriteTextMock).not.toHaveBeenCalled();
  });

  it("limiter refusal → 429, keyed organizationId:personId, LLM not called", async () => {
    const { cookie } = await staffSession();
    rateLimitMock.mockResolvedValue(false);
    const result = await runAction(cookie, {
      _action: "rewrite-field",
      kind: "beautify",
      field: "company.intro",
      text: "t",
    });
    expect(statusOf(result)).toBe(429);
    expect(String(rateLimitMock.mock.calls[0]?.[0])).toMatch(new RegExp(`^${organizationId}:`));
    expect(rewriteTextMock).not.toHaveBeenCalled();
  });

  it("LLM failure → 502, no crash", async () => {
    const { cookie } = await staffSession();
    rewriteTextMock.mockRejectedValue(new Error("no key"));
    const result = await runAction(cookie, {
      _action: "rewrite-field",
      kind: "beautify",
      field: "company.intro",
      text: "t",
    });
    expect(statusOf(result)).toBe(502);
  });

  it("applies route checks to rewrites, redirecting anonymous users and denying evaluators", async () => {
    const fields = {
      _action: "rewrite-field",
      kind: "beautify",
      field: "company.intro",
      text: "t",
    };
    const unauthenticated = await thrownBy(() => runAction("", fields));
    expect(unauthenticated).toBeInstanceOf(Response);
    expect((unauthenticated as Response).headers.get("location")).toBe("/org/signin");
    const { cookie } = await staffSession("evaluator");
    const evaluatorThrown = await thrownBy(() => runAction(cookie, fields));
    expect(statusOf(evaluatorThrown)).toBe(403);
    expect(rewriteTextMock).not.toHaveBeenCalled();
  });
});

describe("known names on /company", () => {
  it("add-known-name → loader lists the declaration; remove-known-name takes it back out (member-level, requireFullStaff)", async () => {
    const { cookie } = await staffSession(); // member — no admin re-gate.
    expect(
      await runAction(cookie, { intent: "add-known-name", name: "  Former Name Holdings " }),
    ).toEqual({
      ok: true,
      intent: "add-known-name",
      outcome: "added",
    });
    const loaded = await runLoader(cookie);
    expect(loaded.knownNames.map((row) => row.name)).toEqual(["Former Name Holdings"]);

    const id = loaded.knownNames[0]?.id ?? "";
    expect(await runAction(cookie, { intent: "remove-known-name", knownNameId: id })).toEqual({
      ok: true,
      intent: "remove-known-name",
    });
    expect((await runLoader(cookie)).knownNames).toEqual([]);
  });

  it("returns 200 with official or already for normalized duplicates without writing", async () => {
    const { cookie } = await staffSession();
    // The organization is "Hiring Company": full-width space and stray whitespace fold to the same key.
    expect(
      await runAction(cookie, { intent: "add-known-name", name: " Hiring\u3000Company " }),
    ).toEqual({
      ok: true,
      intent: "add-known-name",
      outcome: "official",
    });
    expect((await runLoader(cookie)).knownNames).toEqual([]);

    await t.db.insert(organizationKnownNames).values({ organizationId, name: "Aoba Instruments" });
    // Width and case fold too: the full-width lowercase spelling is the same key.
    expect(
      await runAction(cookie, {
        intent: "add-known-name",
        name: "\uff41\uff4f\uff42\uff41 INSTRUMENTS",
      }),
    ).toEqual({
      ok: true,
      intent: "add-known-name",
      outcome: "already",
    });
    expect((await runLoader(cookie)).knownNames.map((row) => row.name)).toEqual([
      "Aoba Instruments",
    ]);
  });

  it("rejects the eleventh entry with a limit message and retains ten", async () => {
    const { cookie } = await staffSession();
    for (let i = 0; i < 10; i += 1) {
      await t.db
        .insert(organizationKnownNames)
        .values({ organizationId, name: `Existing alias ${i}` });
    }
    const result = await runAction(cookie, { intent: "add-known-name", name: "Overflow alias" });
    expect(statusOf(result)).toBe(400);
    expect(errorOf(result)).toBe("You can register up to 10 names.");
    expect((await runLoader(cookie)).knownNames).toHaveLength(10);
  });

  it("rejects blank and over-SHORT entries with 400 and no writes", async () => {
    const { cookie } = await staffSession();
    const empty = await runAction(cookie, { intent: "add-known-name", name: "   " });
    expect(statusOf(empty)).toBe(400);
    expect(errorOf(empty)).toBe("Enter a name.");
    const long = await runAction(cookie, { intent: "add-known-name", name: "x".repeat(257) });
    expect(statusOf(long)).toBe(400);
    expect(errorOf(long)).toBe("That name is too long.");
    expect((await runLoader(cookie)).knownNames).toEqual([]);
  });

  it("returns the same success for removing another organization's alias", async () => {
    const { cookie } = await staffSession();
    const otherOrgId = first(
      await t.db.insert(organizations).values({ name: "Other Company" }).returning(),
    ).id;
    const foreign = first(
      await t.db
        .insert(organizationKnownNames)
        .values({ organizationId: otherOrgId, name: "Other company alias" })
        .returning(),
    );
    expect(
      await runAction(cookie, { intent: "remove-known-name", knownNameId: foreign.id }),
    ).toEqual({ ok: true, intent: "remove-known-name" });
  });
});
