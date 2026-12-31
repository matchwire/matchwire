import {
  AlreadyStaffAccountError,
  PendingStaffInvitationError,
  StaffEmailTakenError,
  StaffInvitationNotPendingError,
} from "@matchwire/db";
import { SUPPORTED_LOCALES } from "@matchwire/schema";
import { beforeEach, describe, expect, it, vi } from "vitest";

const dependencies = vi.hoisted(() => ({
  createStaffInvitationsBulk: vi.fn(async () => ({
    created: [
      {
        invitationId: "00000000-0000-0000-0000-00000000000a",
        email: "new-staff@example.test",
        token: "one-time-token",
        role: "member",
        expiresAt: new Date("2026-09-01T00:00:00Z"),
      },
    ],
    failures: [] as {
      email: string;
      reason: "staff_account_exists" | "staff_email_taken" | "invalid_entry";
    }[],
  })),
  resendStaffInvitation: vi.fn(async () => ({
    invitationId: "00000000-0000-0000-0000-00000000000a",
    email: "pending@example.test",
    token: "re-issued-token",
    role: "member",
    expiresAt: new Date("2026-09-01T00:00:00Z"),
  })),
  replaceStaffInvitation: vi.fn(async () => ({
    invitationId: "00000000-0000-0000-0000-00000000000b",
    email: "pending@example.test",
    token: "replaced-token",
    role: "member",
    expiresAt: new Date("2026-09-01T00:00:00Z"),
  })),
  isMailerConfigured: vi.fn(() => true),
  sendAuthMail: vi.fn(async () => undefined),
  getOrganization: vi.fn(async () => ({
    id: "00000000-0000-0000-0000-000000000001",
    name: "Aoba Precision",
    requireStaffTwoFactor: false,
  })),
}));

vi.mock("@matchwire/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/db")>()),
  createStaffInvitationsBulk: dependencies.createStaffInvitationsBulk,
  resendStaffInvitation: dependencies.resendStaffInvitation,
  replaceStaffInvitation: dependencies.replaceStaffInvitation,
  getOrganization: dependencies.getOrganization,
  getDb: vi.fn(() => ({})),
}));

vi.mock("./auth/mailer.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth/mailer.server")>()),
  isMailerConfigured: dependencies.isMailerConfigured,
  sendAuthMail: dependencies.sendAuthMail,
}));

import { renderAuthMail } from "./auth/auth-mail-renderer.server";
import {
  inviteStaffBulk,
  replaceStaffInvitationMail,
  resendStaffInvitationMail,
} from "./org.server";

const context = { organizationId: "00000000-0000-0000-0000-000000000001" };
const ORG_NAME = "Aoba Precision";
const baseInput = {
  entries: [{ email: "new-staff@example.test", role: "member" }],
  invitedByPersonId: "00000000-0000-0000-0000-000000000002",
  origin: "https://example.test",
} as const;

describe("staff invitation composition locale (bulk)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dependencies.isMailerConfigured.mockReturnValue(true);
    dependencies.sendAuthMail.mockResolvedValue(undefined);
  });

  it.each(SUPPORTED_LOCALES)(
    "renders %s immediately without a recipient person",
    async (locale) => {
      const result = await inviteStaffBulk(context, { ...baseInput, compositionLocale: locale });
      const inviteUrl = "https://example.test/org/invite?token=one-time-token";

      // The URL is the mail's alone (ADR-0245): the result carries the
      // outcome, and the row's copy hands the same URL out later.
      expect(result.created).toEqual([
        { email: "new-staff@example.test", mailed: true, mailSuppressed: false },
      ]);
      expect(result.failures).toEqual([]);
      expect(dependencies.sendAuthMail).toHaveBeenCalledWith({
        to: "new-staff@example.test",
        ...renderAuthMail("staff_invitation", { locale, url: inviteUrl, orgName: ORG_NAME }),
      });
    },
  );

  it("uses the request composition locale instead of an inviter's different stored locale", async () => {
    const inviterStoredLocale = "ja" as const;
    const compositionLocale = "zh-Hant" as const;
    await inviteStaffBulk(context, { ...baseInput, compositionLocale });
    const inviteUrl = "https://example.test/org/invite?token=one-time-token";

    // The choke receives the sealer (the token is stored copyable, ADR-0245).
    expect(dependencies.createStaffInvitationsBulk).toHaveBeenCalledWith(
      expect.anything(),
      context,
      {
        entries: baseInput.entries,
        invitedByPersonId: baseInput.invitedByPersonId,
        sealer: expect.objectContaining({ seal: expect.any(Function), open: expect.any(Function) }),
      },
    );
    expect(dependencies.sendAuthMail).toHaveBeenCalledWith({
      to: "new-staff@example.test",
      ...renderAuthMail("staff_invitation", {
        locale: compositionLocale,
        url: inviteUrl,
        orgName: ORG_NAME,
      }),
    });
    expect(
      renderAuthMail("staff_invitation", {
        locale: compositionLocale,
        url: inviteUrl,
        orgName: ORG_NAME,
      }),
    ).not.toEqual(
      renderAuthMail("staff_invitation", {
        locale: inviterStoredLocale,
        url: inviteUrl,
        orgName: ORG_NAME,
      }),
    );
  });

  it("maps the choke's failure reasons to closed machine reasons, echoing the address", async () => {
    dependencies.createStaffInvitationsBulk.mockResolvedValueOnce({
      created: [],
      failures: [
        { email: "taken@example.test", reason: "staff_account_exists" },
        { email: "elsewhere@example.test", reason: "staff_email_taken" },
        { email: "not-an-email", reason: "invalid_entry" },
      ],
    });
    const result = await inviteStaffBulk(context, { ...baseInput, compositionLocale: "en" });
    expect(result.failures).toEqual([
      { email: "taken@example.test", reason: "staff_account_exists" },
      { email: "elsewhere@example.test", reason: "staff_email_taken" },
      { email: "not-an-email", reason: "invalid_invitation" },
    ]);
    // Nothing created ⇒ no org lookup and no mail.
    expect(dependencies.getOrganization).not.toHaveBeenCalled();
    expect(dependencies.sendAuthMail).not.toHaveBeenCalled();
  });

  it("a pending refusal carries the standing row plus the role the refused line asked for, read back by its raw address", async () => {
    dependencies.createStaffInvitationsBulk.mockResolvedValueOnce({
      created: [],
      failures: [
        {
          email: " Pending@Example.test ",
          reason: "invitation_pending",
          pending: { invitationId: "00000000-0000-0000-0000-00000000000c", role: "evaluator" },
        },
      ],
    } as never);
    const result = await inviteStaffBulk(context, {
      ...baseInput,
      entries: [
        { email: "other@example.test", role: "admin" },
        { email: " Pending@Example.test ", role: "member" },
        // The folded second line never ran: the first match is the one that did.
        { email: " Pending@Example.test ", role: "admin" },
      ],
      compositionLocale: "ja",
    });
    expect(result.failures).toEqual([
      {
        email: " Pending@Example.test ",
        reason: "invitation_pending",
        pending: {
          invitationId: "00000000-0000-0000-0000-00000000000c",
          role: "evaluator",
          requestedRole: "member",
        },
      },
    ]);
    expect(JSON.stringify(result)).not.toContain("/org/invite");
    expect(dependencies.sendAuthMail).not.toHaveBeenCalled();
  });

  it("creates the invitations unmailed when SMTP is unavailable (the row's copy is the delivery)", async () => {
    dependencies.isMailerConfigured.mockReturnValue(false);
    const result = await inviteStaffBulk(context, { ...baseInput, compositionLocale: "zh-Hant" });
    expect(result.created).toEqual([
      { email: "new-staff@example.test", mailed: false, mailSuppressed: false },
    ]);
    expect(dependencies.sendAuthMail).not.toHaveBeenCalled();
  });

  it("keeps the invitation and reports mailed=false when SMTP fails (the URL is the mail's alone — the row's copy hands it out later)", async () => {
    dependencies.sendAuthMail.mockRejectedValueOnce(new Error("SMTP unavailable"));
    const result = await inviteStaffBulk(context, { ...baseInput, compositionLocale: "zh-Hans" });
    expect(result.created).toEqual([
      { email: "new-staff@example.test", mailed: false, mailSuppressed: false },
    ]);
    expect(JSON.stringify(result)).not.toContain("one-time-token");
  });
});

describe("resendStaffInvitationMail", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dependencies.isMailerConfigured.mockReturnValue(true);
    dependencies.sendAuthMail.mockResolvedValue(undefined);
  });

  it("re-issues (a NEW token, sealed) and mails the new URL — the response carries the outcome, never the URL", async () => {
    const result = await resendStaffInvitationMail(context, {
      invitationId: "00000000-0000-0000-0000-00000000000a",
      origin: "https://example.test",
      compositionLocale: "ja",
    });
    expect(result).toEqual({
      ok: true,
      delivery: { email: "pending@example.test", mailed: true, mailSuppressed: false },
    });
    // The re-issue hands the choke a sealer, so the new row is copyable.
    expect(dependencies.resendStaffInvitation).toHaveBeenCalledWith(
      expect.anything(),
      context,
      expect.objectContaining({
        invitationId: "00000000-0000-0000-0000-00000000000a",
        sealer: expect.objectContaining({ seal: expect.any(Function), open: expect.any(Function) }),
      }),
    );
    expect(dependencies.sendAuthMail).toHaveBeenCalledWith(
      expect.objectContaining({ to: "pending@example.test" }),
    );
  });

  it("maps the not-pending refusal to its closed machine reason", async () => {
    dependencies.resendStaffInvitation.mockRejectedValueOnce(new StaffInvitationNotPendingError());
    await expect(
      resendStaffInvitationMail(context, {
        invitationId: "00000000-0000-0000-0000-00000000000a",
        origin: "https://example.test",
        compositionLocale: "ja",
      }),
    ).resolves.toEqual({ error: "invitation_not_pending" });
    expect(dependencies.sendAuthMail).not.toHaveBeenCalled();
  });

  it("maps an address that has come to hold a login — here, or in another organization — to its own reason, and mails nothing", async () => {
    const input = {
      invitationId: "00000000-0000-0000-0000-00000000000a",
      origin: "https://example.test",
      compositionLocale: "ja" as const,
    };
    dependencies.resendStaffInvitation.mockRejectedValueOnce(new AlreadyStaffAccountError());
    expect(await resendStaffInvitationMail(context, input)).toEqual({
      error: "staff_account_exists",
    });
    dependencies.resendStaffInvitation.mockRejectedValueOnce(new StaffEmailTakenError());
    expect(await resendStaffInvitationMail(context, input)).toEqual({
      error: "staff_email_taken",
    });
    expect(dependencies.sendAuthMail).not.toHaveBeenCalled();
  });
});

describe("replaceStaffInvitationMail", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dependencies.isMailerConfigured.mockReturnValue(true);
  });
  const input = {
    invitationId: "00000000-0000-0000-0000-00000000000a",
    invitedByPersonId: "00000000-0000-0000-0000-000000000002",
    origin: "https://example.test",
    compositionLocale: "ja" as const,
  };

  it("refuses an unknown role before the choke, and maps the choke's refusals to closed reasons", async () => {
    expect(await replaceStaffInvitationMail(context, { ...input, role: "owner" })).toEqual({
      error: "invalid_role",
    });
    expect(dependencies.replaceStaffInvitation).not.toHaveBeenCalled();
    dependencies.replaceStaffInvitation.mockRejectedValueOnce(new StaffInvitationNotPendingError());
    expect(await replaceStaffInvitationMail(context, { ...input, role: "member" })).toEqual({
      error: "invitation_not_pending",
    });
    dependencies.replaceStaffInvitation.mockRejectedValueOnce(
      new PendingStaffInvitationError("00000000-0000-0000-0000-00000000000d", "admin"),
    );
    expect(await replaceStaffInvitationMail(context, { ...input, role: "member" })).toEqual({
      error: "invitation_pending",
    });
    dependencies.replaceStaffInvitation.mockRejectedValueOnce(new AlreadyStaffAccountError());
    expect(await replaceStaffInvitationMail(context, { ...input, role: "member" })).toEqual({
      error: "staff_account_exists",
    });
    dependencies.replaceStaffInvitation.mockRejectedValueOnce(new StaffEmailTakenError());
    expect(await replaceStaffInvitationMail(context, { ...input, role: "member" })).toEqual({
      error: "staff_email_taken",
    });
    expect(dependencies.sendAuthMail).not.toHaveBeenCalled();
  });

  it("hands the choke the id, role and operating admin, mails the NEW URL and returns the delivery without it", async () => {
    const result = await replaceStaffInvitationMail(context, { ...input, role: "member" });
    expect(dependencies.replaceStaffInvitation).toHaveBeenCalledWith(
      {},
      context,
      expect.objectContaining({
        invitationId: input.invitationId,
        role: "member",
        invitedByPersonId: input.invitedByPersonId,
      }),
    );
    expect(dependencies.sendAuthMail).toHaveBeenCalledWith({
      to: "pending@example.test",
      ...renderAuthMail("staff_invitation", {
        locale: "ja",
        url: "https://example.test/org/invite?token=replaced-token",
        orgName: ORG_NAME,
      }),
    });
    expect(result).toEqual({
      ok: true,
      delivery: { email: "pending@example.test", mailed: true, mailSuppressed: false },
    });
    expect(JSON.stringify(result)).not.toContain("/org/invite");
  });
});
