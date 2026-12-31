import {
  AlreadyOrgMemberError,
  DuplicatePersonEmailError,
  LastAdminError,
  OrgMemberNotFoundError,
} from "@matchwire/db";
import { describe, expect, it, vi } from "vitest";

const dependencies = vi.hoisted(() => ({
  listStaffInvitationsPage: vi.fn(),
}));

vi.mock("@matchwire/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/db")>()),
  listStaffInvitationsPage: dependencies.listStaffInvitationsPage,
  getDb: vi.fn(() => ({})),
}));

import {
  changeMemberRole,
  inviteUrlOrigin,
  loadStaffInvitationsPage,
  orgActionErrorFrom,
  orgActionErrorOrThrow,
  renameOrg,
} from "./org.server";

const context = { organizationId: "00000000-0000-0000-0000-000000000001" };

describe("org action machine reasons", () => {
  it.each([
    [new AlreadyOrgMemberError("00000000-0000-0000-0000-000000000002"), "already_member"],
    [new LastAdminError(), "last_admin"],
    [new OrgMemberNotFoundError(), "member_not_found"],
    [new DuplicatePersonEmailError(), "duplicate_person_email"],
  ] as const)("maps typed DB error without exposing its message", (error, reason) => {
    expect(orgActionErrorFrom(error)).toEqual({ error: reason });
  });

  it("rethrows unknown non-domain errors unchanged", () => {
    const error = new Error("database unavailable");
    expect(() => orgActionErrorOrThrow(error)).toThrow(error);
  });

  it("returns closed reasons for pre-validation without touching a write", async () => {
    await expect(renameOrg(context, { name: "" })).resolves.toEqual({
      error: "organization_name_required",
    });
    // Whitespace-only trims to empty at the same write boundary — the
    // typeahead in front of the field never relaxes this.
    await expect(renameOrg(context, { name: "  　" })).resolves.toEqual({
      error: "organization_name_required",
    });
    await expect(
      changeMemberRole(context, { personId: "not-a-uuid", role: "admin" }),
    ).resolves.toEqual({ error: "member_not_found" });
    await expect(
      changeMemberRole(context, {
        personId: "00000000-0000-0000-0000-000000000002",
        role: "owner",
      }),
    ).resolves.toEqual({ error: "invalid_role" });
    // An invalid role in a bulk invitation entry is the choke's per-entry
    // refusal (invalid_invitation) — covered by org-invite.server.test.ts
    // and the db integration lane, not a pre-validation here.
  });
});

describe("inviteUrlOrigin (ADR-0245: the mailed URL and the copied URL share one origin rule)", () => {
  it("prefers the BETTER_AUTH_URL origin and falls back to the request origin", () => {
    expect(
      inviteUrlOrigin("http://internal:5173", { BETTER_AUTH_URL: "https://app.example.com/x" }),
    ).toBe("https://app.example.com");
    expect(inviteUrlOrigin("http://internal:5173", {})).toBe("http://internal:5173");
    expect(inviteUrlOrigin("http://internal:5173", { BETTER_AUTH_URL: "" })).toBe(
      "http://internal:5173",
    );
  });
});

describe("loadStaffInvitationsPage (the invites tab's loader rows)", () => {
  it("includes ISO expiry and server-computed expired status without URL or token", async () => {
    dependencies.listStaffInvitationsPage.mockResolvedValue({
      rows: [
        {
          invitationId: "00000000-0000-0000-0000-0000000000a1",
          email: "live@example.com",
          role: "member",
          createdAt: new Date("2026-08-01T00:00:00.000Z"),
          expiresAt: new Date("2026-08-08T00:00:00.000Z"),
          copyable: true,
          expired: false,
        },
        {
          invitationId: "00000000-0000-0000-0000-0000000000a2",
          email: "stale@example.com",
          role: "evaluator",
          createdAt: new Date("2026-07-01T00:00:00.000Z"),
          // The verdict is the database's, whatever this instant says
          // against the test's own clock.
          expiresAt: new Date("2999-01-01T00:00:00.000Z"),
          copyable: false,
          expired: true,
        },
      ],
      total: 2,
      pendingCount: 2,
    });
    const page = await loadStaffInvitationsPage(context, { limit: 20, offset: 0 });
    expect(page.rows).toEqual([
      {
        invitationId: "00000000-0000-0000-0000-0000000000a1",
        email: "live@example.com",
        role: "member",
        invitedAt: "2026-08-01T00:00:00.000Z",
        copyable: true,
        expiresAt: "2026-08-08T00:00:00.000Z",
        expired: false,
      },
      {
        invitationId: "00000000-0000-0000-0000-0000000000a2",
        email: "stale@example.com",
        role: "evaluator",
        invitedAt: "2026-07-01T00:00:00.000Z",
        copyable: false,
        expiresAt: "2999-01-01T00:00:00.000Z",
        expired: true,
      },
    ]);
    // The key set by identity: a URL or token field cannot ride along.
    for (const row of page.rows) {
      expect(Object.keys(row).sort()).toEqual([
        "copyable",
        "email",
        "expired",
        "expiresAt",
        "invitationId",
        "invitedAt",
        "role",
      ]);
    }
    expect(JSON.stringify(page)).not.toMatch(/token|\/org\/invite/i);
  });
});
