import { randomUUID } from "node:crypto";
import { hashOAuthToken } from "../oauth-tokens";
import { bearerKeyExtensionSlot, editionMetadataSlot } from "@matchwire/edition";
import {
  loadInlineEdition,
  type OneBearerKeyExtension,
  oneBearerKeyExtension,
} from "@matchwire/edition/testing";
import type { GrantJobExternalPublicationInput } from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { expect } from "vitest";
import type { JobExternalPublicationReference } from "../job-external-publication-authority";
import { first, type TestDb } from "./harness";

/**
 * The shared world of the external-publication writer suites: one
 * organization with a member, an admin and a confidential job's owner; a UI
 * user, an OAuth client/token and the id of an API key for the member — the
 * key store is the edition's, so the key is a row nowhere here and
 * the fake extension `publicationKeyExtension` answers for it; four jobs
 * (published, draft, confidential, and another organization's). Every instant
 * is derived from the DB clock — no fixed date that expires.
 */
export interface ExternalPublicationFixture {
  org: string;
  other: string;
  staff: { id: string; subjectToken: string };
  admin: { id: string; subjectToken: string };
  owner: string;
  seat: string;
  user: string;
  client: string;
  token: string;
  key: string;
  published: string;
  draft: string;
  confidential: string;
  foreign: string;
  validThrough: string;
}

export const ORIGINAL_PUBLISHED_AT = "2026-09-01T00:00:00Z";
export const ORIGINAL_PUBLISHED_AT_MICRO = "2026-09-01T00:00:00.000000Z";
export const REFERENCE_KINDS = ["ui", "api", "oauth"] as const;

/** A DB-clock-relative UTC instant with microseconds and `Z`, the reader's own spelling. */
export async function dbInstant(t: TestDb, offset: string): Promise<string> {
  return first(
    (
      await t.db.execute<{ at: string }>(
        sql`SELECT to_char((clock_timestamp() + ${offset}::interval) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`,
      )
    ).rows,
  ).at;
}

export async function seedExternalPublication(t: TestDb): Promise<ExternalPublicationFixture> {
  const org = randomUUID(),
    other = randomUUID();
  const staff = { id: randomUUID(), subjectToken: randomUUID() },
    admin = { id: randomUUID(), subjectToken: randomUUID() },
    owner = randomUUID();
  const seat = randomUUID(),
    user = randomUUID(),
    client = randomUUID(),
    token = randomUUID(),
    key = randomUUID();
  const published = randomUUID(),
    draft = randomUUID(),
    confidential = randomUUID(),
    foreign = randomUUID();
  await t.db.execute(
    sql`INSERT INTO organizations (id, name) VALUES (${org}, 'owner'), (${other}, 'other')`,
  );
  await t.db.execute(sql`INSERT INTO persons (id, subject_token, name, resume) VALUES
    (${staff.id}, ${staff.subjectToken}, 'staff', '{"schemaVersion":"3.0.0","basics":{"name":"staff"}}'),
    (${admin.id}, ${admin.subjectToken}, 'admin', '{"schemaVersion":"3.0.0","basics":{"name":"admin"}}'),
    (${owner}, ${randomUUID()}, 'owner', '{"schemaVersion":"3.0.0","basics":{"name":"owner"}}')`);
  await t.db.execute(sql`INSERT INTO org_memberships (id, organization_id, person_id, role) VALUES
    (${seat}, ${org}, ${staff.id}, 'member'), (${randomUUID()}, ${org}, ${admin.id}, 'admin'),
    (${randomUUID()}, ${org}, ${owner}, 'member')`);
  await t.db.execute(sql`INSERT INTO staff_auth_users (id, organization_id, person_id, name, email)
    VALUES (${user}, ${org}, ${staff.id}, 'staff', 'staff@example.com')`);
  await t.db.execute(sql`INSERT INTO staff_auth_oauth_clients (client_id, client_secret, redirect_uris)
    VALUES (${client}, 'fixture-secret', ARRAY['https://example.com/cb'])`);
  await t.db.execute(sql`INSERT INTO staff_auth_oauth_access_tokens
    (id, user_id, client_id, token, expires_at, scopes)
    VALUES (${token}, ${user}, ${client}, ${hashOAuthToken("fixture-access")},
      clock_timestamp() + interval '1 hour', ARRAY['openid', 'posting:write'])`);
  await t.db.execute(sql`INSERT INTO jobs (id, organization_id, title, posting, assignee_only, published_at) VALUES
    (${published}, ${org}, 'published', '{}', false, statement_timestamp()),
    (${draft}, ${org}, 'draft', '{}', false, NULL),
    (${confidential}, ${org}, 'confidential', '{}', true, statement_timestamp()),
    (${foreign}, ${other}, 'foreign', '{}', false, statement_timestamp())`);
  await t.db.execute(sql`INSERT INTO job_versions (organization_id, job_id, version, posting) VALUES
    (${org}, ${published}, 1, '{}'), (${org}, ${draft}, 1, '{}'),
    (${org}, ${confidential}, 1, '{}'), (${other}, ${foreign}, 1, '{}')`);
  await t.db.execute(sql`INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role)
    VALUES (${org}, ${confidential}, ${owner}, 'owner')`);
  const validThrough = await dbInstant(t, "1 year");
  return {
    org,
    other,
    staff,
    admin,
    owner,
    seat,
    user,
    client,
    token,
    key,
    published,
    draft,
    confidential,
    foreign,
    validThrough,
  };
}

/**
 * The module's answer for the fixture's key: the key publishes in
 * the fixture's organization, bound to `boundTo` — the member by default, so
 * only a reference naming that person passes — or
 * unbound with `boundTo: null`, publishing for any person with nobody in
 * view. Any other key or organization is refused.
 */
export function publicationKeyExtension(
  publicationFixture: ExternalPublicationFixture,
  options: { readonly boundTo?: string | null } = {},
): OneBearerKeyExtension {
  const boundTo = options.boundTo === undefined ? publicationFixture.staff.id : options.boundTo;
  return oneBearerKeyExtension(
    () => null,
    ({ credentialId, organizationId, personId }) =>
      credentialId !== publicationFixture.key || organizationId !== publicationFixture.org
        ? null
        : boundTo === null
          ? { viewerPersonId: null }
          : personId === boundTo
            ? { viewerPersonId: boundTo }
            : null,
  );
}

/** Boot a fake EE whose one registration is `publicationKeyExtension`; answers the fake. */
export async function bootPublicationEdition(
  publicationFixture: ExternalPublicationFixture,
  options: { readonly boundTo?: string | null } = {},
): Promise<OneBearerKeyExtension> {
  const extension = publicationKeyExtension(publicationFixture, options);
  await loadInlineEdition((registry) => {
    registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
    registry.register(bearerKeyExtensionSlot, extension);
  });
  return extension;
}

/** The member's trusted reference of one kind; `patch` forges a field on purpose. */
export function publicationReference(
  publicationFixture: ExternalPublicationFixture,
  kind: JobExternalPublicationReference["kind"],
  patch: Partial<JobExternalPublicationReference> = {},
): JobExternalPublicationReference {
  const common = { organizationId: publicationFixture.org, personId: publicationFixture.staff.id };
  const base: JobExternalPublicationReference =
    kind === "ui"
      ? { ...common, kind, userId: publicationFixture.user }
      : kind === "api"
        ? { ...common, kind, credentialId: publicationFixture.key }
        : {
            ...common,
            kind,
            userId: publicationFixture.user,
            credentialId: publicationFixture.token,
            clientId: publicationFixture.client,
          };
  return { ...base, ...patch } as JobExternalPublicationReference;
}

/** A first grant of the published job at posting version 1. */
export function grantInput(
  publicationFixture: ExternalPublicationFixture,
  patch: Partial<GrantJobExternalPublicationInput> = {},
): GrantJobExternalPublicationInput {
  return {
    jobId: publicationFixture.published,
    expectedPermissionVersion: 0,
    expectedPostingVersion: 1,
    policyVersion: 1,
    originalPublishedAt: ORIGINAL_PUBLISHED_AT,
    validThrough: publicationFixture.validThrough,
    ...patch,
  };
}

/** Both permission tables as ordered JSON rows — the zero-write oracle. */
export async function publicationTables(t: TestDb) {
  const rows = async (table: string) =>
    (
      await t.db.execute(
        sql.raw(`SELECT row_to_json(r)::text AS row FROM ${table} r ORDER BY row_to_json(r)::text`),
      )
    ).rows;
  return {
    permissions: await rows("job_external_publications"),
    changes: await rows("job_external_publication_changes"),
  };
}

export async function publicationHistory(t: TestDb) {
  return (
    await t.db.execute<Record<string, unknown>>(
      sql`SELECT version, posting_version AS "postingVersion", policy_version AS "policyVersion", operation,
        subject_token AS "subjectToken", actor_kind AS "actorKind", credential_id AS "credentialId", client_id AS "clientId"
        FROM job_external_publication_changes ORDER BY version`,
    )
  ).rows;
}

/** Every refusal is zero-write on BOTH tables; `work` runs after the snapshot. */
export async function refuseWithoutWrite(
  t: TestDb,
  work: () => Promise<unknown>,
  expected: Record<string, unknown> | RegExp,
): Promise<void> {
  const before = await publicationTables(t);
  const attempt = work();
  const refusalExpectation =
    expected instanceof RegExp
      ? expect(attempt).rejects.toThrow(expected)
      : expect(attempt).rejects.toMatchObject(expected);
  await refusalExpectation;
  expect(await publicationTables(t)).toEqual(before);
}

export const authorityRefused = { name: "JobExternalPublicationAuthorityError" };
export const refusedWith = (reason: string) => ({
  name: "JobExternalPublicationRefusedError",
  reason,
});
export const conflictOn = (axis: string, expectedVersion: number, latestVersion: number) => ({
  name: "JobExternalPublicationConflictError",
  axis,
  expectedVersion,
  latestVersion,
});
