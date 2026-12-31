import { RouterContextProvider } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

const org = vi.hoisted(() => ({
  readInvitationUrl: vi.fn(),
  requireOrgAdmin: vi.fn(async () => ({
    ok: true as const,
    context: { organizationId: "00000000-0000-0000-0000-000000000001" },
    session: { personId: "00000000-0000-0000-0000-000000000002" },
  })),
}));

vi.mock("../org.server", () => org);

import { i18nextMiddleware } from "../i18n/i18next.server";
import { action } from "./org-invite-url";

const INVITATION_ID = "33333333-3333-4333-8333-333333333333";

async function runAction(headers: HeadersInit = { "Accept-Language": "en" }) {
  const request = new Request(`https://example.test/org/members/invitations/${INVITATION_ID}/url`, {
    method: "POST",
    headers,
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await action({
      request,
      context,
      params: { invitationId: INVITATION_ID },
    } as never);
    return new Response(null);
  });
  return result as {
    inviteUrl?: string;
    data?: { error: string };
    init?: { status: number };
  };
}

describe("POST /org/members/invitations/:invitationId/url", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns 403 adminOnly for non-admins", async () => {
    org.requireOrgAdmin.mockResolvedValueOnce({
      ok: false,
      reason: "not_admin",
      organizationId: "00000000-0000-0000-0000-000000000001",
    } as never);
    const result = await runAction();
    expect(result.init?.status).toBe(403);
    expect(result.data?.error).toBe("Only organization admins can change organization settings.");
    expect(org.readInvitationUrl).not.toHaveBeenCalled();
  });

  it("returns only inviteUrl using the request origin for active pending invitations", async () => {
    org.readInvitationUrl.mockResolvedValueOnce({
      ok: true,
      inviteUrl: "https://example.test/org/invite?token=tok",
    });
    const result = await runAction();
    expect(result).toEqual({ inviteUrl: "https://example.test/org/invite?token=tok" });
    expect(org.readInvitationUrl).toHaveBeenCalledWith(
      { organizationId: "00000000-0000-0000-0000-000000000001" },
      { invitationId: INVITATION_ID, origin: "https://example.test" },
    );
  });

  it("returns 400 invitationNotPending for nonpending invitations", async () => {
    org.readInvitationUrl.mockResolvedValueOnce({ error: "invitation_not_pending" });
    const result = await runAction();
    expect(result.init?.status).toBe(400);
    expect(result.data?.error).toBe(
      "This invitation has already been accepted or no longer exists.",
    );
  });

  it("returns 400 with invitationUrlUnavailable in the request locale for missing or unreadable seals", async () => {
    org.readInvitationUrl.mockResolvedValueOnce({ error: "invitation_url_unavailable" });
    const ja = await runAction({ "Accept-Language": "ja" });
    expect(ja.init?.status).toBe(400);
    expect(ja.data?.error).toBe("招待URLを取り出せません。招待を再送信してください。");
    org.readInvitationUrl.mockResolvedValueOnce({ error: "invitation_url_unavailable" });
    const en = await runAction({ "Accept-Language": "en" });
    expect(en.data?.error).toBe("The invitation URL cannot be retrieved. Re-send the invitation.");
  });
});
