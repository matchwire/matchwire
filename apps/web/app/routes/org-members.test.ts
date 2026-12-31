import {
  type EditionRegistry,
  editionMetadataSlot,
  type OrgMembersIntentArgs,
  type OrgMembersIntentResult,
  orgMembersIntentSlot,
  orgMembersRowMenuPoint,
  type RouteIntent,
} from "@matchwire/edition";
import { loadInlineEdition, oneRouteIntent, resetEditionState } from "@matchwire/edition/testing";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const org = vi.hoisted(() => ({
  changeMemberRole: vi.fn(async () => ({ error: "invalid_role" as const })),
  inviteStaffBulk: vi.fn(),
  replaceStaffInvitationMail: vi.fn(),
  resendStaffInvitationMail: vi.fn(),
  revokeInvitation: vi.fn(),
  loadOrgMembersPage: vi.fn(async () => ({
    rows: [],
    total: 0,
    memberCount: 0,
    adminCount: 0,
  })),
  loadStaffInvitationsPage: vi.fn(async () => ({
    rows: [],
    total: 0,
    pendingCount: 0,
  })),
  removeMember: vi.fn(),
  requireOrgAdmin: vi.fn(async () => ({
    ok: true as const,
    context: { organizationId: "00000000-0000-0000-0000-000000000001" },
    session: { personId: "00000000-0000-0000-0000-000000000002" },
  })),
}));

vi.mock("../org.server", () => org);

/**
 * The server-side `load` table of a build with a fragment at the member
 * row menu's point, swapped per test: empty, as a community build's, unless
 * a test fills it.
 */
const fragments = vi.hoisted(() => ({ loads: {} as Record<string, unknown> }));
vi.mock("../edition-web-fragment-functions.server", () => ({
  get editionWebFragmentLoads() {
    return fragments.loads;
  },
  editionWebFragmentTexts: {},
}));

// The action asks the edition's bundle on every post, so every test here
// runs on a decided edition: community, unless a test loads its own.
beforeAll(restoreCommunityEdition);
afterAll(resetEditionState);

import { i18nextMiddleware } from "../i18n/i18next.server";
import { ORG_MEMBERS_PAGE_SIZE } from "../org-members-params";
import { restoreCommunityEdition } from "../testing/paused-organizations";
import { action, loader } from "./org-members";

async function runAction(headers: HeadersInit) {
  const form = new FormData();
  form.set("intent", "changeRole");
  form.set("personId", "00000000-0000-0000-0000-000000000003");
  form.set("role", "owner");
  const request = new Request("https://example.test/org/members", {
    method: "POST",
    headers,
    body: form,
  });
  const context = new RouterContextProvider();
  let result: Awaited<ReturnType<typeof action>> | undefined;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await action({ request, context, params: {} } as never);
    return new Response(null);
  });
  if (result === undefined) throw new Error("action returned nothing");
  return result as unknown as { data: { error: string }; init: { status: number } };
}

async function runBulkInvite(fields: Record<string, string>) {
  const form = new FormData();
  form.set("intent", "bulkInvite");
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request("https://example.test/org/members", {
    method: "POST",
    headers: { "Accept-Language": "en" },
    body: form,
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await action({ request, context, params: {} } as never);
    return new Response(null);
  });
  return result as {
    error?: string;
    bulk?: {
      created: number;
      mailed: number;
      failures: { email: string; message: string }[];
    };
    data?: { error: string };
    init?: { status: number };
  };
}

async function runResend(invitationId: string, replaceRole?: string) {
  const form = new FormData();
  form.set("intent", replaceRole === undefined ? "resendInvite" : "replaceInvite");
  form.set("invitationId", invitationId);
  if (replaceRole !== undefined) form.set("role", replaceRole);
  const request = new Request("https://example.test/org/members", {
    method: "POST",
    headers: { "Accept-Language": "en" },
    body: form,
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await action({ request, context, params: {} } as never);
    return new Response(null);
  });
  return result as {
    ok?: true;
    intent?: string;
    error?: string;
    data?: { error: string };
    init?: { status: number };
  };
}

describe("bulkInvite partial success, suppression and input normalization", () => {
  beforeEach(() => vi.clearAllMocks());

  it("applies the selected role to every textarea address and reports partial counts without URLs", async () => {
    org.inviteStaffBulk.mockResolvedValue({
      ok: true,
      created: [
        { email: "a@example.com", mailed: true, mailSuppressed: false },
        { email: "b@example.com", mailed: false, mailSuppressed: false },
      ],
      failures: [{ email: "taken@example.com", reason: "staff_account_exists" }],
    } as never);
    const result = await runBulkInvite({
      emails: " a@example.com \n\ntaken@example.com\n",
      role: "evaluator",
    });
    expect(org.inviteStaffBulk).toHaveBeenCalledWith(
      { organizationId: "00000000-0000-0000-0000-000000000001" },
      expect.objectContaining({
        entries: [
          { email: "a@example.com", role: "evaluator" },
          { email: "taken@example.com", role: "evaluator" },
        ],
      }),
    );
    // Counts only (ADR-0245): created vs mailed picks the completion
    // sentence client-side; no URL rides the response.
    expect(result.bulk?.created).toBe(2);
    expect(result.bulk?.mailed).toBe(1);
    expect(JSON.stringify(result)).not.toContain("inviteUrl");
    expect(JSON.stringify(result)).not.toContain("/org/invite");
    // The failure carries the address plus the request-bound label.
    expect(result.bulk?.failures).toEqual([
      {
        email: "taken@example.com",
        message: "A staff account already exists for this email address.",
      },
    ]);
    expect(result.error).toBeUndefined();
  });

  it("returns invitation_pending with the row ID and both roles but no URL for pending recipients", async () => {
    const pending = {
      invitationId: "44444444-4444-4444-8444-444444444444",
      role: "evaluator",
      requestedRole: "member",
    };
    org.inviteStaffBulk.mockResolvedValue({
      ok: true,
      created: [],
      failures: [{ email: "pending@example.com", reason: "invitation_pending", pending }],
    } as never);
    const result = await runBulkInvite({ emails: "pending@example.com", role: "member" });
    expect(result.bulk).toEqual({
      created: 0,
      mailed: 0,
      failures: [
        {
          email: "pending@example.com",
          message:
            "This email address already has a pending invitation. Re-send it from the row's menu on the Invited tab.",
          pending,
        },
      ],
    });
    expect(result.error).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain("inviteUrl");
    expect(JSON.stringify(result)).not.toContain("/org/invite");
  });

  it("forwards CSV entries JSON unchanged to the shared handler", async () => {
    org.inviteStaffBulk.mockResolvedValue({ ok: true, created: [], failures: [] } as never);
    await runBulkInvite({
      entries: JSON.stringify([
        { email: "x@example.com", role: "member" },
        { email: "y@example.com", role: "admin" },
      ]),
    });
    expect(org.inviteStaffBulk).toHaveBeenCalledWith(
      { organizationId: "00000000-0000-0000-0000-000000000001" },
      expect.objectContaining({
        entries: [
          { email: "x@example.com", role: "member" },
          { email: "y@example.com", role: "admin" },
        ],
      }),
    );
  });

  it("includes auth:errors.emailSuppressed with success counts on mailSuppressed", async () => {
    org.inviteStaffBulk.mockResolvedValue({
      ok: true,
      created: [{ email: "bounced@example.com", mailed: false, mailSuppressed: true }],
      failures: [],
    } as never);
    const result = await runBulkInvite({ emails: "bounced@example.com", role: "member" });
    // The invitation stands (the row's copy is the delivery); the banner
    // explains the missing mail with the SAME catalog key as the candidate
    // sign-in face, never the bounce/complaint detail.
    expect(result.bulk).toEqual({ created: 1, mailed: 0, failures: [] });
    expect(result.error).toBe(
      "We currently can't deliver email to this address, because a delivery failure or a spam report was recorded. Use another email address or a social log-in, or contact support.",
    );
  });

  it("returns only ok and intent for resendInvite, adding suppression errors and rejecting nonpending requests with 400", async () => {
    org.resendStaffInvitationMail.mockResolvedValueOnce({
      ok: true,
      delivery: { email: "pending@example.com", mailed: true, mailSuppressed: false },
    } as never);
    const ok = await runResend("33333333-3333-4333-8333-333333333333");
    expect(ok).toEqual({ ok: true, intent: "resendInvite" });
    org.resendStaffInvitationMail.mockResolvedValueOnce({
      ok: true,
      delivery: { email: "pending@example.com", mailed: false, mailSuppressed: true },
    } as never);
    const suppressed = await runResend("33333333-3333-4333-8333-333333333333");
    expect(suppressed.ok).toBe(true);
    expect(suppressed.intent).toBe("resendInvite");
    expect(suppressed.error).toContain("can't deliver email");
    org.resendStaffInvitationMail.mockResolvedValueOnce({
      error: "invitation_not_pending",
    } as never);
    const gone = await runResend("33333333-3333-4333-8333-333333333333");
    expect(gone.init?.status).toBe(400);
    expect(gone.data?.error).toBe("This invitation has already been accepted or no longer exists.");
  });

  it("omits URLs from replaceInvite, reports suppression and rejects nonpending requests or invalid roles with 400", async () => {
    const id = "44444444-4444-4444-8444-444444444444";
    org.replaceStaffInvitationMail.mockResolvedValueOnce({
      ok: true,
      delivery: { email: "pending@example.com", mailed: true, mailSuppressed: false },
    } as never);
    const ok = await runResend(id, "member");
    expect(ok).toEqual({ ok: true, intent: "replaceInvite" });
    expect(org.replaceStaffInvitationMail).toHaveBeenCalledWith(
      { organizationId: "00000000-0000-0000-0000-000000000001" },
      expect.objectContaining({
        invitationId: id,
        role: "member",
        invitedByPersonId: "00000000-0000-0000-0000-000000000002",
      }),
    );
    expect(JSON.stringify(ok)).not.toContain("/org/invite");
    org.replaceStaffInvitationMail.mockResolvedValueOnce({
      ok: true,
      delivery: { email: "pending@example.com", mailed: false, mailSuppressed: true },
    } as never);
    const suppressed = await runResend(id, "member");
    expect(suppressed.ok).toBe(true);
    expect(suppressed.intent).toBe("replaceInvite");
    expect(suppressed.error).toContain("can't deliver email");
    org.replaceStaffInvitationMail.mockResolvedValueOnce({
      error: "invitation_not_pending",
    } as never);
    const gone = await runResend(id, "member");
    expect(gone.init?.status).toBe(400);
    expect(gone.data?.error).toBe("This invitation has already been accepted or no longer exists.");
    org.replaceStaffInvitationMail.mockResolvedValueOnce({ error: "invalid_role" } as never);
    const badRole = await runResend(id, "owner");
    expect(badRole.init?.status).toBe(400);
    expect(badRole.data?.error).toBe("The role is invalid.");
  });

  it("rejects empty submissions and more than fifty entries with 400 before the shared handler", async () => {
    const empty = await runBulkInvite({ emails: "\n \n", role: "member" });
    expect(empty.init?.status).toBe(400);
    const tooMany = await runBulkInvite({
      emails: Array.from({ length: 51 }, (_, i) => `p-${i}@example.com`).join("\n"),
      role: "member",
    });
    expect(tooMany.init?.status).toBe(400);
    expect(org.inviteStaffBulk).not.toHaveBeenCalled();
  });
});

async function runLoader(url: string) {
  const request = new Request(url, { headers: { "Accept-Language": "en" } });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await loader({ request, context, params: {} } as never);
    return new Response(null);
  });
  return result as {
    tab: string;
    q: string;
    role?: string;
    page: number;
  };
}

describe("loader URL parameters (AC-web2/3)", () => {
  beforeEach(() => vi.clearAllMocks());

  const ORG = { organizationId: "00000000-0000-0000-0000-000000000001" };
  const FIRST_UNNARROWED = { offset: 0, limit: ORG_MEMBERS_PAGE_SIZE };
  const memberReadOffsets = () =>
    (org.loadOrgMembersPage.mock.calls as unknown as Array<[unknown, { offset: number }]>).map(
      ([, input]) => input.offset,
    );
  const membersTotal = (total: number) =>
    org.loadOrgMembersPage.mockImplementation(async () => ({
      rows: [],
      total,
      memberCount: total,
      adminCount: 0,
    }));

  it("passes q, role and page only to the selected tab and loads the other unfiltered at page one (AC4)", async () => {
    membersTotal(45);
    const result = await runLoader(
      "https://example.test/org/members?q=%20hanako%20&role=member&page=2",
    );
    expect(org.loadOrgMembersPage.mock.calls).toEqual([
      [ORG, { q: "hanako", role: "member", offset: 20, limit: ORG_MEMBERS_PAGE_SIZE }],
    ]);
    expect(result.page).toBe(2);
    expect(result.tab).toBe("members");
    expect(org.loadStaffInvitationsPage.mock.calls).toEqual([[ORG, FIRST_UNNARROWED]]);
  });

  it("filters invitations by q, role and page while reading all members on page one (AC4)", async () => {
    org.loadStaffInvitationsPage.mockImplementation(async () => ({
      rows: [],
      total: 21,
      pendingCount: 30,
    }));
    const result = await runLoader(
      "https://example.test/org/members?tab=invites&q=%20abc%20&role=evaluator&page=2",
    );
    expect(org.loadStaffInvitationsPage.mock.calls).toEqual([
      [ORG, { q: "abc", role: "evaluator", offset: 20, limit: ORG_MEMBERS_PAGE_SIZE }],
    ]);
    expect(result.tab).toBe("invites");
    expect(result.page).toBe(2);
    expect(org.loadOrgMembersPage.mock.calls).toEqual([[ORG, FIRST_UNNARROWED]]);
  });

  it.each(["abc", "0", "-3", ""])("defaults invalid page=%s to page one (AC4)", async (raw) => {
    membersTotal(45);
    const result = await runLoader(`https://example.test/org/members?page=${raw}`);
    expect(org.loadOrgMembersPage.mock.calls).toEqual([
      [ORG, { q: undefined, role: undefined, offset: 0, limit: ORG_MEMBERS_PAGE_SIZE }],
    ]);
    expect(result.page).toBe(1);
  });

  it("rereads out-of-range pages at the last page offset (AC4)", async () => {
    membersTotal(45);
    const result = await runLoader("https://example.test/org/members?page=99");
    expect(memberReadOffsets()).toEqual([1960, 40]);
    expect(result.page).toBe(3);
  });

  it("rereads page one for an empty list with an out-of-range page", async () => {
    membersTotal(0);
    const result = await runLoader("https://example.test/org/members?page=2");
    expect(memberReadOffsets()).toEqual([20, 0]);
    expect(result.page).toBe(1);
  });

  it("accepts legacy cursor bookmarks at page one without 400 (AC4)", async () => {
    membersTotal(45);
    const result = await runLoader("https://example.test/org/members?cursor=bogus");
    expect(org.loadOrgMembersPage.mock.calls).toEqual([
      [ORG, { q: undefined, role: undefined, offset: 0, limit: ORG_MEMBERS_PAGE_SIZE }],
    ]);
    expect(result.page).toBe(1);
  });

  it("returns 400 for invalid role parameters", async () => {
    const thrown = await runLoader("https://example.test/org/members?role=owner").then(
      () => undefined,
      (e: unknown) => e,
    );
    expect((thrown as { init?: { status?: number } }).init?.status).toBe(400);
    expect(org.loadOrgMembersPage).not.toHaveBeenCalled();
  });
});

describe("/org/members request-bound error labels", () => {
  beforeEach(() => vi.clearAllMocks());

  it("prefers mw_locale cookie and preserves the status/result shape", async () => {
    const jaFromCookie = await runAction({ cookie: "mw_locale=ja", "Accept-Language": "en" });
    const jaFromHeader = await runAction({ "Accept-Language": "ja" });
    const en = await runAction({ "Accept-Language": "en" });

    expect(jaFromCookie.data).toEqual({ error: "ロールが不正です。" });
    expect(jaFromHeader.data).toEqual({ error: "ロールが不正です。" });
    expect(en.data).toEqual({ error: "The role is invalid." });
    expect(jaFromCookie.init.status).toBe(400);
    expect(jaFromHeader.init.status).toBe(400);
    expect(en.init.status).toBe(400);
    expect(Object.keys(jaFromCookie.data)).toEqual(Object.keys(en.data));
    expect(Object.keys(jaFromHeader.data)).toEqual(Object.keys(en.data));
  });
});

describe("client-safe bulk bound", () => {
  it("matches ORG_INVITE_BULK_MAX to STAFF_INVITATION_BULK_MAX without client database access", async () => {
    const { STAFF_INVITATION_BULK_MAX } = await import("@matchwire/db");
    const { ORG_INVITE_BULK_MAX } = await import("../org-members-params");
    expect(ORG_INVITE_BULK_MAX).toBe(STAFF_INVITATION_BULK_MAX);
  });
});

describe("a module's place on the members tab (org-members.row-menu, orgMembersIntentSlot)", () => {
  const ORGANIZATION_ID = "00000000-0000-0000-0000-000000000001";
  const ROW_IDS = ["00000000-0000-0000-0000-00000000000a", "00000000-0000-0000-0000-00000000000b"];
  type MembersIntent = RouteIntent<OrgMembersIntentArgs, OrgMembersIntentResult>;

  beforeEach(async () => {
    vi.clearAllMocks();
    fragments.loads = {};
    await restoreCommunityEdition();
    org.loadOrgMembersPage.mockImplementation(async () => ({
      rows: ROW_IDS.map((personId) => ({ personId })) as never,
      total: 2,
      memberCount: 2,
      adminCount: 1,
    }));
  });

  async function loadIntents(intents: readonly MembersIntent[]): Promise<void> {
    await loadInlineEdition((registry: EditionRegistry) => {
      registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
      registry.register(orgMembersIntentSlot, intents);
    });
  }

  async function post(fields: Record<string, string>) {
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) form.set(key, value);
    const request = new Request("https://example.test/org/members", {
      method: "POST",
      headers: { "Accept-Language": "en" },
      body: form,
    });
    const context = new RouterContextProvider();
    let result: unknown;
    await i18nextMiddleware({ request, context, params: {} } as never, async () => {
      result = await action({ request, context, params: {} } as never);
      return new Response(null);
    });
    return result as { data?: unknown; init?: { status: number } } & Record<string, unknown>;
  }

  it("the loader hands the fragment's load the organization and the people on the members page shown, and carries its answer under the point's id", async () => {
    const asked: unknown[] = [];
    fragments.loads = {
      [orgMembersRowMenuPoint.id]: (args: unknown) => {
        asked.push(args);
        return { marker: "x" };
      },
    };
    const shown = (await runLoader("https://example.test/org/members")) as unknown as Record<
      string,
      unknown
    >;
    expect(asked).toEqual([{ organizationId: ORGANIZATION_ID, personIds: ROW_IDS }]);
    expect(shown[orgMembersRowMenuPoint.id]).toEqual({ marker: "x" });
  });

  it("the load is not asked while the invites table is the one shown, nor of a reader the tab refuses, and a load with nothing to draw leaves no key", async () => {
    const load = vi.fn((): unknown => ({ marker: "x" }));
    fragments.loads = { [orgMembersRowMenuPoint.id]: load };
    const invites = await runLoader("https://example.test/org/members?tab=invites");
    expect(load).not.toHaveBeenCalled();
    expect(orgMembersRowMenuPoint.id in invites).toBe(false);

    org.requireOrgAdmin.mockImplementationOnce(
      async () => ({ ok: false, reason: "not_admin", organizationId: ORGANIZATION_ID }) as never,
    );
    await runLoader("https://example.test/org/members");
    expect(load).not.toHaveBeenCalled();

    load.mockImplementation(() => null);
    const empty = await runLoader("https://example.test/org/members");
    expect(load).toHaveBeenCalledTimes(1);
    expect(orgMembersRowMenuPoint.id in empty).toBe(false);
  });

  it("a registered intent is handed the request, the form, the organization and the translator, and its completion is answered as its intent and its sentence alone", async () => {
    const entry = oneRouteIntent<OrgMembersIntentArgs, OrgMembersIntentResult>({
      ok: true,
      intent: "test-ee-intent",
      note: "test ee done",
      // A further field is not the page's to pass on: nothing reads it.
      ...({ extra: "x" } as object),
    });
    await loadIntents([entry]);
    const completed = await post({ intent: "test-ee-intent", personId: ROW_IDS[0] ?? "" });
    expect(completed).toEqual({ ok: true, intent: "test-ee-intent", note: "test ee done" });
    expect(entry.calls).toHaveLength(1);
    const [args] = entry.calls;
    expect(Object.keys(args ?? {}).sort()).toEqual(["formData", "organizationId", "request", "t"]);
    expect(args?.organizationId).toBe(ORGANIZATION_ID);
    expect(args?.request).toBeInstanceOf(Request);
    expect(args?.formData.get("personId")).toBe(ROW_IDS[0]);
    expect(args?.t("org:errors.unknownAction")).toBe("Unknown action.");

    // The tab's own intents are still its own.
    org.removeMember.mockImplementationOnce(async () => ({ ok: true }));
    expect(await post({ intent: "remove", personId: ROW_IDS[0] ?? "" })).toEqual({
      ok: true,
      intent: "remove",
    });
    expect(entry.calls).toHaveLength(1);
  });

  it("a registered intent's refusal is the tab's 400 with the entry's sentence, and community answers the same name as an unknown intent", async () => {
    await loadIntents([
      oneRouteIntent<OrgMembersIntentArgs, OrgMembersIntentResult>({ error: "test ee refused" }),
    ]);
    const refused = await post({ intent: "test-ee-intent" });
    expect(refused.init?.status).toBe(400);
    expect(refused.data).toEqual({ error: "test ee refused" });

    await restoreCommunityEdition();
    const unknown = await post({ intent: "test-ee-intent" });
    expect(unknown.init?.status).toBe(400);
    expect(unknown.data).toEqual({ error: "Unknown action." });
  });

  it("a reader who is not an administrator is refused before the entry is asked", async () => {
    const entry = oneRouteIntent<OrgMembersIntentArgs, OrgMembersIntentResult>({
      ok: true,
      intent: "test-ee-intent",
      note: "test ee done",
    });
    await loadIntents([entry]);
    org.requireOrgAdmin.mockImplementationOnce(
      async () => ({ ok: false, reason: "not_admin", organizationId: ORGANIZATION_ID }) as never,
    );
    const refused = await post({ intent: "test-ee-intent" });
    expect(refused.init?.status).toBe(403);
    expect(entry.calls).toHaveLength(0);
  });

  it.each(["bulkInvite", "resendInvite", "replaceInvite", "revokeInvite", "changeRole", "remove"])(
    "a bundle that takes the tab's own name %s rejects every post, the tab's own included",
    async (taken) => {
      await loadIntents([
        { intent: taken, handle: async () => ({ ok: true, intent: taken, note: "x" }) },
      ]);
      const thrown = await post({
        intent: "changeRole",
        personId: ROW_IDS[0] ?? "",
        role: "member",
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toContain(
        `registers "${taken}", which the route already handles`,
      );
      expect(org.changeMemberRole).not.toHaveBeenCalled();
    },
  );
});
