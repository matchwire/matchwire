import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { closeDb, organizations, orgStaffInvitations, persons } from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mailer = vi.hoisted(() => ({ sendAuthMail: vi.fn(async () => undefined) }));

// Spread the real module so EmailSuppressedError/isEmailSuppressedError stay
// the genuine implementations — only the send seam and the env gate are faked.
vi.mock("./auth/mailer.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth/mailer.server")>()),
  isMailerConfigured: () => true,
  sendAuthMail: mailer.sendAuthMail,
}));

import { renderAuthMail } from "./auth/auth-mail-renderer.server";
import { EmailSuppressedError } from "./auth/mailer.server";
import { inviteStaffBulk, readInvitationUrl } from "./org.server";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

let testDb: TestDb;
let previousUrl: string | undefined;
let organizationId: string;
let inviterId: string;

beforeAll(async () => {
  testDb = await createTestDb();
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = testDb.url;
  await closeDb();
});

const ORG_NAME = "Locale test org";

afterAll(async () => {
  await closeDb();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  await testDb.drop();
});

/** The one created row's copy URL (ADR-0245) — the same string the mail carried. */
async function copiedUrl(): Promise<string> {
  const [row] = await testDb.db
    .select({ id: orgStaffInvitations.id })
    .from(orgStaffInvitations)
    .where(eq(orgStaffInvitations.organizationId, organizationId));
  if (row === undefined) throw new Error("no invitation row");
  const result = await readInvitationUrl(
    { organizationId },
    { invitationId: row.id, origin: "https://example.test" },
  );
  if (!("ok" in result)) throw new Error(`copy refused: ${result.error}`);
  return result.inviteUrl;
}

beforeEach(async () => {
  vi.clearAllMocks();
  await truncateAll(testDb.db);
  organizationId = first(
    await testDb.db.insert(organizations).values({ name: ORG_NAME }).returning(),
  ).id;
  inviterId = first(
    await testDb.db
      .insert(persons)
      .values({
        name: "Japanese inviter",
        email: `inviter-${randomUUID()}@example.test`,
        locale: "ja",
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Japanese inviter" } },
      })
      .returning(),
  ).id;
});

describe("staff invitation locale source", () => {
  it("uses request composition locale when inviter persons.locale differs", async () => {
    const result = await inviteStaffBulk(
      { organizationId },
      {
        entries: [{ email: `invitee-${randomUUID()}@example.test`, role: "member" }],
        invitedByPersonId: inviterId,
        origin: "https://example.test",
        compositionLocale: "zh-Hant",
      },
    );
    const [delivery] = result.created;
    if (delivery === undefined) throw new Error("no invitation was created");

    expect(delivery.mailed).toBe(true);
    // The mailed URL and the copied URL (ADR-0245) are the SAME string: the
    // mail's render is reproduced from the copy wire's answer.
    const inviteUrl = await copiedUrl();
    // The token rides the query, never the path (D-232, ADR-0247).
    expect(inviteUrl).toContain("https://example.test/org/invite?token=");
    expect(inviteUrl).not.toContain("/org/invite/");
    expect(mailer.sendAuthMail).toHaveBeenCalledWith({
      to: delivery.email,
      ...renderAuthMail("staff_invitation", {
        locale: "zh-Hant",
        url: inviteUrl,
        orgName: ORG_NAME,
      }),
    });
    expect(mailer.sendAuthMail).not.toHaveBeenCalledWith({
      to: delivery.email,
      ...renderAuthMail("staff_invitation", {
        locale: "ja",
        url: inviteUrl,
        orgName: ORG_NAME,
      }),
    });
  });
});

describe("staff invitations and email suppression (ADR-0124)", () => {
  it("preserves invitations with mailed=false and mailSuppressed=true on EmailSuppressedError", async () => {
    const email = `bounced-${randomUUID()}@example.test`;
    mailer.sendAuthMail.mockRejectedValueOnce(new EmailSuppressedError(email));
    const result = await inviteStaffBulk(
      { organizationId },
      {
        entries: [{ email, role: "member" }],
        invitedByPersonId: inviterId,
        origin: "https://example.test",
        compositionLocale: "ja",
      },
    );
    const [delivery] = result.created;
    if (delivery === undefined) throw new Error("no invitation was created");
    expect(delivery.mailed).toBe(false);
    expect(delivery.mailSuppressed).toBe(true);
    // The invitation stands and its URL is still copyable from the row.
    expect(await copiedUrl()).toContain("/org/invite?token=");
  });

  it("treats other mail failures as best effort with mailSuppressed=false", async () => {
    mailer.sendAuthMail.mockRejectedValueOnce(new Error("smtp timeout"));
    const result = await inviteStaffBulk(
      { organizationId },
      {
        entries: [{ email: `plain-${randomUUID()}@example.test`, role: "member" }],
        invitedByPersonId: inviterId,
        origin: "https://example.test",
        compositionLocale: "ja",
      },
    );
    const [delivery] = result.created;
    if (delivery === undefined) throw new Error("no invitation was created");
    expect(delivery.mailed).toBe(false);
    expect(delivery.mailSuppressed).toBe(false);
  });
});
