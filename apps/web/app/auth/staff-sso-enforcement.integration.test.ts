import { randomUUID } from "node:crypto";
import {
  organizations,
  orgMemberships,
  persons,
  staffAuthSessions,
  staffAuthSsoProviders,
  staffAuthUsers,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  type EditionRegistry,
  editionMetadataSlot,
  loadEdition,
  type StaffNonSsoSessionAnswer,
  type StaffNonSsoSessionGate,
  staffNonSsoSessionGateSlot,
} from "@matchwire/edition";
import {
  loadInlineEdition,
  type OneStaffSessionGate,
  oneStaffSessionGate,
  resetEditionState,
} from "@matchwire/edition/testing";
import { APIError } from "better-auth/api";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { googleOidcConfig, runInSsoCallbackScope } from "./staff-sso.server";
import { makeStaffAuth, type StaffAuth, staffAuthOptions } from "./staff.server";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

/**
 * The staff session-issuance choke at its convergence point: EVERY non-SSO
 * staff session — password, passkey verify-authentication, TOTP/backup-code
 * continuation, credential-management rotations — is issued through
 * `internalAdapter.createSession`, so driving it directly exercises the
 * exact call the passkey endpoint makes (there is no WebAuthn-free way to
 * run the ceremony itself). What is pinned here is the core's CALL ORDER
 * against the fake gate of `@matchwire/edition/testing`: who is asked, who
 * is never asked, and that a "no" is carried through verbatim. What the real
 * module answers, and from which table, is pinned on its own side. The
 * /org/signin action-level arms live in org-signin.integration.test.ts.
 */

let t: TestDb;
let auth: StaffAuth;
let organizationId: string;

/** The fake module's own word — a neutral spelling: the core never knows the real one. */
const REFUSED_CODE = "test_ee_gate_refused";
const REFUSED: StaffNonSsoSessionAnswer = { allowed: false, refusal: { code: REFUSED_CODE } };

beforeAll(async () => {
  t = await createTestDb();
  // The instance and the choke share this explicit db — the production
  // shape, where the hook closes over the instance's own db.
  auth = makeStaffAuth(t.db);
});
afterAll(async () => {
  await t.drop();
  resetEditionState();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db
      .insert(organizations)
      .values({ name: "Hiring Company", requireStaffTwoFactor: false })
      .returning(),
  ).id;
  await loadCommunity();
});

async function loadCommunity(): Promise<void> {
  resetEditionState();
  await loadEdition({ env: {} });
}

async function loadEeWith(gate: StaffNonSsoSessionGate): Promise<void> {
  await loadInlineEdition((registry: EditionRegistry) => {
    registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
    registry.register(staffNonSsoSessionGateSlot, gate);
  });
}

/** A gate that refuses the organizations in `refusing` and allows every other. */
function gateRefusing(...refusing: string[]): OneStaffSessionGate {
  return oneStaffSessionGate(({ organizationId: asked }) =>
    refusing.includes(asked) ? REFUSED : { allowed: true },
  );
}

/** A staff auth user anchored to a person; `role: null` = a login whose
 * person has no roster row in the organization. */
async function seedStaffUser(
  role: "admin" | "member" | "evaluator" | null,
  organization = organizationId,
): Promise<{ userId: string }> {
  const email = `staff-${randomUUID()}@example.com`;
  const personId = first(
    await t.db
      .insert(persons)
      .values({
        name: "Staff",
        email,
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Staff" } },
      })
      .returning(),
  ).id;
  if (role !== null) {
    await t.db.insert(orgMemberships).values({ organizationId: organization, personId, role });
  }
  const userId = first(
    await t.db
      .insert(staffAuthUsers)
      .values({
        organizationId: organization,
        personId,
        name: "Staff",
        email,
        emailVerified: true,
      })
      .returning(),
  ).id;
  return { userId };
}

async function createSession(userId: string): Promise<unknown> {
  const ctx = await auth.$context;
  return await ctx.internalAdapter.createSession(userId);
}

async function sessionRows(userId: string) {
  return await t.db
    .select({ id: staffAuthSessions.id, ssoProviderId: staffAuthSessions.ssoProviderId })
    .from(staffAuthSessions)
    .where(eq(staffAuthSessions.userId, userId));
}

/** The typed FORBIDDEN: the module's code verbatim, marked relayed, no session row. */
async function expectRelayedRefusal(userId: string): Promise<void> {
  const error = await createSession(userId).then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(APIError);
  expect((error as APIError).statusCode).toBe(403);
  const body = (error as APIError).body as { code?: unknown; relayed?: unknown };
  expect(body.code).toBe(REFUSED_CODE);
  expect(body.relayed).toBe(true);
  expect(await sessionRows(userId)).toHaveLength(0);
}

describe("community: nothing is asked and nothing is read", () => {
  it("issues a member's non-SSO session", async () => {
    const { userId } = await seedStaffUser("member");
    await createSession(userId);
    expect(await sessionRows(userId)).toHaveLength(1);
  });
});

describe("EE: the one question, asked with the organization alone", () => {
  it("a 'no' refuses a member with a typed FORBIDDEN carrying the module's code verbatim, and writes no session row (the passkey endpoint's exact issuance call)", async () => {
    const gate = gateRefusing(organizationId);
    await loadEeWith(gate);
    const { userId } = await seedStaffUser("member");
    await expectRelayedRefusal(userId);
    expect(gate.calls).toEqual([{ organizationId }]);
  });

  it("refuses an evaluator the same way", async () => {
    const gate = gateRefusing(organizationId);
    await loadEeWith(gate);
    const { userId } = await seedStaffUser("evaluator");
    await expectRelayedRefusal(userId);
    expect(gate.calls).toEqual([{ organizationId }]);
  });

  it("refuses a login whose person has no roster row the same way", async () => {
    const gate = gateRefusing(organizationId);
    await loadEeWith(gate);
    const { userId } = await seedStaffUser(null);
    await expectRelayedRefusal(userId);
    expect(gate.calls).toEqual([{ organizationId }]);
  });

  it("a 'yes' issues a member's session, the question asked once", async () => {
    const gate = gateRefusing();
    await loadEeWith(gate);
    const { userId } = await seedStaffUser("member");
    await createSession(userId);
    expect(await sessionRows(userId)).toHaveLength(1);
    expect(gate.calls).toEqual([{ organizationId }]);
  });

  it("asks about the member's OWN organization: another organization's member passes a gate that refuses this one", async () => {
    const gate = gateRefusing(organizationId);
    await loadEeWith(gate);
    const otherOrganizationId = first(
      await t.db
        .insert(organizations)
        .values({ name: "Another Company", requireStaffTwoFactor: false })
        .returning(),
    ).id;
    const { userId } = await seedStaffUser("member", otherOrganizationId);
    await createSession(userId);
    expect(await sessionRows(userId)).toHaveLength(1);
    expect(gate.calls).toEqual([{ organizationId: otherOrganizationId }]);
  });

  it("rejects with what the module threw, and writes no session row", async () => {
    const failure = new Error("test-ee gate failed");
    await loadEeWith({
      allowNonSsoIssuance: async () => {
        throw failure;
      },
    });
    const { userId } = await seedStaffUser("member");
    await expect(createSession(userId)).rejects.toBe(failure);
    expect(await sessionRows(userId)).toHaveLength(0);
  });
});

describe("EE: the escape hatch is core call order", () => {
  it("an always-refuse gate still cannot lock an admin out — it is never asked", async () => {
    const gate = oneStaffSessionGate(() => REFUSED);
    await loadEeWith(gate);
    const { userId } = await seedStaffUser("admin");
    await createSession(userId);
    expect(await sessionRows(userId)).toHaveLength(1);
    expect(gate.calls).toEqual([]);
  });
});

/** An identity provider of `organization`, as registration writes the row. */
async function seedProvider(organization = organizationId): Promise<string> {
  const providerId = `google-${randomUUID().slice(0, 8)}`;
  await t.db.insert(staffAuthSsoProviders).values({
    organizationId: organization,
    providerId,
    issuer: "https://accounts.google.com",
    domain: "example.com",
    oidcConfig: JSON.stringify(googleOidcConfig("client-id", "client-secret")),
  });
  return providerId;
}

async function expectNoSessionInScope(providerId: string, userId: string): Promise<void> {
  const error = await runInSsoCallbackScope(providerId, () => createSession(userId)).then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(APIError);
  expect((error as APIError).statusCode).toBe(403);
  expect(await sessionRows(userId)).toHaveLength(0);
}

describe("EE: the SSO callback scope is the sanctioned path", () => {
  it("issues a refused organization's member session inside the scope of the organization's own provider without a question, ssoProviderId stamped as before", async () => {
    const gate = oneStaffSessionGate(() => REFUSED);
    await loadEeWith(gate);
    const { userId } = await seedStaffUser("member");
    const providerId = await seedProvider();
    await runInSsoCallbackScope(providerId, () => createSession(userId));
    const rows = await sessionRows(userId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.ssoProviderId).toBe(providerId);
    expect(gate.calls).toEqual([]);
  });

  it("the session-create hook stamps the provider and gives the row its last-verified time inside the scope, and a replacement keeps the time it carries over", async () => {
    const before = staffAuthOptions(t.db, {}).databaseHooks?.session?.create?.before as unknown as (
      session: Record<string, unknown>,
    ) => Promise<{ data: Record<string, unknown> }>;
    const { userId } = await seedStaffUser("member");
    const providerId = await seedProvider();
    const session = { userId, token: "t" };
    const since = Date.now();

    const viaIdp = await runInSsoCallbackScope(providerId, () => before(session));
    expect((viaIdp.data.lastVerifiedAt as Date).getTime()).toBeGreaterThanOrEqual(since);
    expect(viaIdp.data).toMatchObject({ ...session, ssoProviderId: providerId });

    const carried = new Date(since - 3_600_000);
    const replaced = await runInSsoCallbackScope(providerId, () =>
      before({ ...session, lastVerifiedAt: carried }),
    );
    expect(replaced.data.lastVerifiedAt).toBe(carried);
  });

  it("issues no session inside the scope of another organization's provider, with the gate refusing and in community alike", async () => {
    const other = first(
      await t.db
        .insert(organizations)
        .values({ name: "Other Company", requireStaffTwoFactor: false })
        .returning(),
    ).id;
    const providerId = await seedProvider(other);
    const { userId } = await seedStaffUser("member");
    await expectNoSessionInScope(providerId, userId);
    const gate = oneStaffSessionGate(() => REFUSED);
    await loadEeWith(gate);
    await expectNoSessionInScope(providerId, userId);
    expect(gate.calls).toEqual([]);
  });

  it("issues no session inside the scope of a provider that is not registered", async () => {
    const { userId } = await seedStaffUser("member");
    await expectNoSessionInScope("google-unregistered", userId);
  });
});
