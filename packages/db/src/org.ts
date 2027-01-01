import { accountAfterCommitSlot, hasExtension, runAfterCommitHooks } from "@matchwire/edition";
import {
  addOrgMemberInputSchema,
  CANDIDATE_PROFILE_VERSION,
  companyNameCoreForm,
  companyNameKey,
  type DisclosureContext,
  isCertainCompanyNameMatch,
  isNearCompanyNameMatch,
  NEAR_COMPANY_NAME_MIN_CORE_LENGTH,
  type OrgMemberRole,
  orgMemberRoleSchema,
  organizationNameSchema,
  type SetSharingRequestStagesInput,
  setSharingRequestStagesInputSchema,
  type SharingRequestStages,
} from "@matchwire/schema";
import { and, asc, eq, inArray, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { bindLateCertainMatches } from "./candidate-refusals";
import { sameUuid, UUID_PATTERN } from "./ids";
import { escapeLikePattern } from "./like-pattern";
import { findOrCreatePersonByEmail } from "./person-anchor";
import {
  organizationKnownNames,
  organizations,
  orgMemberships,
  persons,
  staffAuthAccounts,
  staffAuthUsers,
} from "./schema";
import { type AnyDb, type Transaction, withTransaction, writeTime } from "./transaction";

const ORG_MEMBERS_PAGE_MAX_LIMIT = 100;

/**
 * Org profile + membership choke points (ADR-0091): the one
 * read/write path for the organization's team model — nothing else touches
 * `org_memberships` or `organizations.name`. The org settings UI calls
 * these; callers role-gate any surface with one `getOrgMembership`
 * lookup.
 *
 * Conventions enforced here:
 * - Every role crosses `orgMemberRoleSchema.parse` BEFORE touching the DB
 *   (contract-at-boundary, ADR-0065; reject = no write).
 * - Every access runs inside one `withTransaction` transaction; a
 *   person or membership outside the context's organization is invisible, never
 *   an error shape that leaks existence.
 * - Last-admin protection is structural: demoting or removing the organization's
 *   sole admin refuses with {@link LastAdminError}, checked under
 *   `FOR UPDATE` on the organization's admin rows so concurrent demotes/removals
 *   serialize instead of racing past each other.
 * - Reindex pairing stays with the caller because `db` cannot depend on
 *   `jobs`: when {@link addOrgMember} creates a person, the
 *   transport-layer caller enqueues `rag:reindex_person` and surfaces
 *   enqueue failures — the person and membership stand (retryable).
 */

/** The person is already a member — re-adding writes nothing. */
export class AlreadyOrgMemberError extends Error {
  override name = "AlreadyOrgMemberError";
  constructor(readonly personId: string) {
    super("this person is already a member of the organization");
  }
}

/**
 * The target is the organization's LAST admin — demoting or removing them would
 * lock the organization out of org settings. Refused; nothing is written.
 */
export class LastAdminError extends Error {
  override name = "LastAdminError";
  constructor() {
    super("this person is the organization's last admin — promote another member to admin first");
  }
}

/**
 * No membership for that person in the caller's organization. Nonexistent and
 * cross-organization persons are indistinguishable (no existence oracle).
 */
export class OrgMemberNotFoundError extends Error {
  override name = "OrgMemberNotFoundError";
  constructor() {
    super("no such member in this organization");
  }
}

/**
 * The actor is not an administrator of the caller's organization. A person
 * outside the organization, a member and an evaluator get the same refusal.
 * Nothing is written.
 */
export class NotOrgAdminError extends Error {
  override name = "NotOrgAdminError";
  constructor() {
    super("only an administrator of this organization can change this setting");
  }
}

/**
 * The email already holds a staff account somewhere else in the service
 * (`staff_auth_users.email` is unique across organizations; one email = one
 * staff identity). {@link createOrganization} throws it
 * for a founder email that signs in anywhere; the invitation verbs that
 * issue a URL throw it for an invitee who signs in to ANOTHER organization.
 * Nothing is written. Transport callers map this to their own stable
 * refusal — it must never surface verbatim on an unauthenticated page.
 */
export class StaffEmailTakenError extends Error {
  override name = "StaffEmailTakenError";
  constructor() {
    super("this email already has a staff account");
  }
}

/** One row of {@link listOrgMembers}. */
export interface OrgMemberEntry {
  personId: string;
  name: string;
  email: string | null;
  role: OrgMemberRole;
  /** When the membership was created (member since). */
  createdAt: Date;
}

export interface AddOrgMemberResult {
  personId: string;
  role: OrgMemberRole;
  /**
   * True iff THIS call created the person (no service-global email match) —
   * the caller's signal to enqueue `rag:reindex_person`.
   */
  personCreated: boolean;
}

/**
 * Oldest organization id (deterministic under any org count), or undefined
 * when none is seeded. It serves a service-wide scan that only needs to know
 * that the deployment has an organization. Never put it on something that
 * belongs to one organization: a read scoped by it misses every other
 * organization's rows, and a notification's delivery row names its own.
 */
export async function oldestOrganizationId(tx: Transaction): Promise<string | undefined> {
  const [row] = await tx
    .select({ id: organizations.id })
    .from(organizations)
    .orderBy(organizations.createdAt, organizations.id)
    .limit(1);
  return row?.id;
}

/** What {@link mintStaffCredentialAccount} resolved to. */
export interface MintedStaffCredentialAccount {
  staffUserId: string;
  /** True iff THIS call created the staff user + credential account pair. */
  created: boolean;
}

/**
 * Lock the person's roster row against removal for the rest of the
 * transaction and say whether it stands. `FOR KEY SHARE` conflicts with the
 * row's DELETE, so a removal waits for this transaction; a change to admin, a
 * plain update of the role, does not. Any other role change, a removal or a
 * leave also locks the organization's admin rows for update
 * ({@link guardLastAdmin}), so while an admin's row is held here those queue
 * behind this transaction too. A removal that got to the row first makes this
 * read wait for its commit and then find nothing.
 *
 * The person's row is held first (`FOR KEY SHARE`). The person's erasure
 * takes that row before any roster row, and a login written under this lock
 * waits on it through its foreign key: with the roster row held first, the
 * two would each hold what the other waits for. Held in the erasure's order,
 * whichever takes the person's row first finishes first — an erasure that
 * was first leaves no roster row to find.
 */
async function lockRosterRow(
  tx: Transaction,
  organizationId: string,
  personId: string,
): Promise<boolean> {
  await tx
    .select({ id: persons.id })
    .from(persons)
    .where(eq(persons.id, personId))
    .for("key share");
  const [row] = await tx
    .select({ id: orgMemberships.id })
    .from(orgMemberships)
    .where(
      and(eq(orgMemberships.organizationId, organizationId), eq(orgMemberships.personId, personId)),
    )
    .for("key share")
    .limit(1);
  return row !== undefined;
}

/**
 * Mint a staff auth user + credential account for an EXISTING organization in
 * ONE transaction — the staff-realm counterpart of the occupations posture
 * (owner module composes, CLIs call the verb; ADR-0101/0186): invitation
 * acceptance, organization registration and the `bootstrap-admin` and seed
 * operator scripts write staff credentials only through here, never with
 * direct staff_auth_* inserts.
 *
 * A login is written only for a person on the organization's roster
 * (ADR-0185): the verb reads the person's `org_memberships` row under a lock
 * that a removal's DELETE waits on, and with no row it writes nothing and
 * throws {@link OrgMemberNotFoundError}. Because {@link removeOrgMember}
 * deletes the roster row BEFORE the login, a removal racing this verb either
 * waits for this commit and then deletes the login it wrote, or commits first
 * and leaves this verb nothing to write for.
 *
 * The existence check lives INSIDE the verb: an existing
 * `(organizationId, email)` staff user returns `{ created: false }` with
 * ZERO writes — the password is structurally never overwritten (re-running
 * bootstrap-admin must not reset credentials; refuse vs skip is the
 * caller's policy). The check is org-scoped, unlike
 * {@link createOrganization}'s service-global {@link StaffEmailTakenError}
 * founder check, which that caller runs first; the schema's service-global
 * UNIQUE on `staff_auth_users.email` (one email = one staff identity) backstops a
 * cross-organization duplicate as a constraint
 * violation — exactly the pre-compose bootstrap-admin behavior.
 *
 * `passwordHash` must be a better-auth scrypt hash (`better-auth/crypto` /
 * `ctx.password.hash`) so `/org/signin` verifies it — hashing stays with the
 * caller (this module never depends on better-auth). `emailVerified` is
 * always true (operator/bootstrap paths vouch for the mailbox);
 * `requirePasswordChange` omitted falls to the column default (false).
 */
export async function mintStaffCredentialAccount(
  db: AnyDb | Transaction,
  input: {
    organizationId: string;
    personId: string;
    name: string;
    email: string;
    passwordHash: string;
    requirePasswordChange?: boolean;
  },
): Promise<MintedStaffCredentialAccount> {
  return await withTransaction(db, async (tx) => {
    const [existing] = await tx
      .select({ id: staffAuthUsers.id })
      .from(staffAuthUsers)
      .where(
        and(
          eq(staffAuthUsers.organizationId, input.organizationId),
          eq(staffAuthUsers.email, input.email),
        ),
      )
      .limit(1);
    if (existing !== undefined) return { staffUserId: existing.id, created: false };
    if (!(await lockRosterRow(tx, input.organizationId, input.personId))) {
      throw new OrgMemberNotFoundError();
    }
    const [staffUser] = await tx
      .insert(staffAuthUsers)
      .values({
        organizationId: input.organizationId,
        personId: input.personId,
        name: input.name,
        email: input.email,
        emailVerified: true,
        ...(input.requirePasswordChange !== undefined
          ? { requirePasswordChange: input.requirePasswordChange }
          : {}),
      })
      .returning({ id: staffAuthUsers.id });
    if (staffUser === undefined) throw new Error("staff auth user insert returned no row");
    await tx.insert(staffAuthAccounts).values({
      userId: staffUser.id,
      accountId: staffUser.id,
      providerId: "credential",
      password: input.passwordHash,
    });
    return { staffUserId: staffUser.id, created: true };
  });
}

/**
 * The check behind every login the auth library writes itself (JIT
 * provisioning through an organization's IdP): the library commits each of
 * its writes on its own, so the roster row cannot be held across them and is
 * confirmed right after instead. Reads the login's roster row under the same
 * lock {@link mintStaffCredentialAccount} takes; with no row the login is
 * deleted (its accounts and sessions cascade) and `kept` is false. A login
 * that is already gone — a removal saw it and deleted it — is `kept: false`
 * with nothing to delete.
 *
 * What stays outside it: the process dying between the library's write and
 * this check while a removal lands in that same gap leaves a login with no
 * roster row, which the operator CLI repairs.
 */
export async function keepStaffLoginOnlyWithRosterRow(
  db: AnyDb | Transaction,
  input: { staffUserId: string },
): Promise<{ kept: boolean }> {
  return await withTransaction(db, async (tx) => {
    const [login] = await tx
      .select({
        organizationId: staffAuthUsers.organizationId,
        personId: staffAuthUsers.personId,
      })
      .from(staffAuthUsers)
      .where(eq(staffAuthUsers.id, input.staffUserId))
      .limit(1);
    if (login === undefined) return { kept: false };
    if (await lockRosterRow(tx, login.organizationId, login.personId)) return { kept: true };
    await tx.delete(staffAuthUsers).where(eq(staffAuthUsers.id, input.staffUserId));
    return { kept: false };
  });
}

/** What {@link createOrganization} issued. */
export interface CreatedOrganization {
  organizationId: string;
  personId: string;
  staffUserId: string;
  /** True iff THIS call created the person (no service-global email match). */
  personCreated: boolean;
}

/**
 * Issue a new organization with its founding admin in ONE transaction
 * (ADR-0120): `organizations` (organization policy defaults apply —
 * `require_staff_two_factor` stays default-true, founders get the same
 * forced TOTP onboarding as invited staff) + person find-or-create (the
 * exact sign-in path — an existing candidate person is the shared
 * ADR-0098 `persons` anchor, one row per human) + `org_memberships`
 * (role=admin) + the staff auth user (`email_verified: true` — the caller
 * verified the mailbox — with both anchors) + the credential account.
 *
 * The staff_auth_* writes bypass better-auth deliberately (it cannot span
 * several writes in one DB transaction; these are adapter-managed tables,
 * not domain choke tables) and go through
 * {@link mintStaffCredentialAccount} — the mint mapping lives in ONE place.
 * What the bypassed better-auth hooks would have enforced is compensated
 * structurally: the anchor hook's requirement (personId + organizationId) is
 * supplied by construction here, and the cross-realm password-reuse ban is
 * applied by the web completion action BEFORE hashing.
 * `passwordHash` must be a better-auth scrypt hash (`ctx.password.hash` /
 * `better-auth/crypto`) so `/org/signin` verifies it.
 *
 * Explicit-only creation (ADR-0120): callers are the self-serve signup
 * completion (`completeOrgSignup`, org-signup.ts) and operator CLIs —
 * organization creation is never a side effect of another flow.
 *
 * Registration is the second certain-match moment of the refusal seam: every person's
 * name-only refusal row certainly matching the
 * new official name binds in THIS transaction, so the block holds from the
 * same commit — and nothing is published (the person has nothing to act on).
 */
export async function createOrganization(
  db: AnyDb | Transaction,
  input: { name: string; founderName: string; email: string; passwordHash: string },
): Promise<CreatedOrganization> {
  const name = organizationNameSchema.parse(input.name);
  return await withTransaction(db, async (tx) => {
    const [existingStaff] = await tx
      .select({ id: staffAuthUsers.id })
      .from(staffAuthUsers)
      .where(eq(staffAuthUsers.email, input.email))
      .limit(1);
    if (existingStaff !== undefined) throw new StaffEmailTakenError();
    const [org] = await tx.insert(organizations).values({ name }).returning({
      id: organizations.id,
    });
    if (org === undefined) throw new Error("organization insert returned no row");
    await bindLateCertainMatches(tx, [name]);

    const person = await findOrCreatePersonByEmail(tx, input.email, {
      resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: input.founderName } },
    });
    const personId = person.personId;
    const personCreated = person.created;

    await tx.insert(orgMemberships).values({ organizationId: org.id, personId, role: "admin" });

    // The organization was just inserted in THIS transaction, so the mint's
    // org-scoped existence check cannot find a prior user — `created` is
    // true by construction. requirePasswordChange stays the column default
    // (false): the founder chose this password moments ago.
    const minted = await mintStaffCredentialAccount(tx, {
      organizationId: org.id,
      personId,
      name: input.founderName,
      email: input.email,
      passwordHash: input.passwordHash,
    });

    return { organizationId: org.id, personId, staffUserId: minted.staffUserId, personCreated };
  });
}

/** Project a login's current membership in the same statement as the token resolution. */
export const staffMembershipId = sql<
  string | null
>`(SELECT ${orgMemberships.id} FROM ${orgMemberships}
 WHERE ${orgMemberships.personId}=${staffAuthUsers.personId}
 AND ${orgMemberships.organizationId}=${staffAuthUsers.organizationId})`;

export async function getOrganization(
  db: AnyDb,
  context: DisclosureContext,
): Promise<{ id: string; name: string; requireStaffTwoFactor: boolean }> {
  return await withTransaction(db, async (tx) => {
    const [org] = await tx
      .select({
        id: organizations.id,
        name: organizations.name,
        requireStaffTwoFactor: organizations.requireStaffTwoFactor,
      })
      .from(organizations)
      .where(eq(organizations.id, context.organizationId))
      .limit(1);
    if (org === undefined) {
      throw new Error("the context's organization has no organizations row");
    }
    return org;
  });
}

/** One registered organization the name search surfaced. */
export interface OrganizationSearchHit {
  id: string;
  /** The official name — always the hit's primary display (ADR-0203 decision 4). */
  name: string;
  /**
   * The declared known name that surfaced this hit — present only
   * when the official name does NOT itself cover the query, so a consumer can
   * attribute the hit (showing which name matched) without ever demoting the official name.
   * Deterministic when several declared names match: the name-ascending first.
   */
  matchedName?: string;
}

/** Bounds on {@link searchOrganizations}'s result cap — clamped HERE so no caller can widen the fetch. */
const ORGANIZATION_SEARCH_DEFAULT_LIMIT = 10;
/** The widest organization set the name search hands over; company-keyed reads bound their input to it. */
export const ORGANIZATION_SEARCH_MAX_LIMIT = 20;

export interface SearchOrganizationsInput {
  /** Free-text name query; whitespace-only short-circuits to `[]` without touching the database. */
  query: string;
  /** Result cap; default 10, clamped into 1..20 (SQL-side LIMIT). */
  limit?: number;
}

/**
 * Bounded registered-organization name search (ADR-0203 §5): the one
 * list-shaped read over `organizations` a picker may build on. The match is a flat substring ILIKE
 * against the official `organizations.name` AND the organization's declared
 * known names — a legal-form prefix glues onto the name as one
 * word, so a word-start lane would never let `Hoge` reach `株式会社Hoge` (Hoge Inc.)
 * (the `searchCompanyTerms` adjudication, inherited). No fold beyond
 * trimming: certain-match folding is the binding side's, and kana
 * reading stays out (ADR-0203 decision 3). Known-name hits FOLD into their
 * organization — one hit per org, official name primary, the matching
 * declared name carried as {@link OrganizationSearchHit.matchedName} only
 * when the official name does not cover the query itself. The LIMIT counts
 * organizations and lives in SQL with the total order (`name` asc, `id`
 * asc), accelerated by the two trgm indexes.
 */
export async function searchOrganizations(
  db: AnyDb,
  { query, limit = ORGANIZATION_SEARCH_DEFAULT_LIMIT }: SearchOrganizationsInput,
): Promise<OrganizationSearchHit[]> {
  const trimmed = query.trim();
  if (trimmed === "") return [];
  const bounded = Math.min(
    ORGANIZATION_SEARCH_MAX_LIMIT,
    Math.max(1, Math.trunc(Number.isFinite(limit) ? limit : ORGANIZATION_SEARCH_DEFAULT_LIMIT)),
  );
  const pattern = `%${escapeLikePattern(trimmed)}%`;
  const rows = await db
    .select({
      id: organizations.id,
      name: organizations.name,
      // The attribution arm: null when the official name covers the query
      // (a known name never explains a hit the official name explains);
      // else the name-ascending first matching declaration (deterministic —
      // the per-org key unique keeps declared spellings distinct).
      // Identifiers are spelled out: in a SELECT-list fragment drizzle
      // renders interpolated columns UNQUALIFIED, so an interpolated
      // correlation would rebind to the subquery's own columns.
      matchedName: sql<string | null>`case
        when "organizations"."name" ILIKE ${pattern} then null
        else (
          select known."name" from "organization_known_names" known
          where known."organization_id" = "organizations"."id"
            and known."name" ILIKE ${pattern}
          order by known."name" asc
          limit 1
        )
      end`,
    })
    .from(organizations)
    .where(
      sql`${organizations.name} ILIKE ${pattern} or exists (
        select 1 from ${organizationKnownNames}
        where ${organizationKnownNames.organizationId} = ${organizations.id}
          and ${organizationKnownNames.name} ILIKE ${pattern}
      )`,
    )
    .orderBy(asc(organizations.name), asc(organizations.id))
    .limit(bounded);
  return rows.map(({ id, name, matchedName }) =>
    matchedName === null ? { id, name } : { id, name, matchedName },
  );
}

export interface ResolveOrganizationsByNameInput {
  /**
   * The whole typed name; one that folds to an empty core (a bare legal
   * form, whitespace only) short-circuits to `[]` without touching the database.
   */
  name: string;
  /** Result cap; default 20, clamped into 1..20 (SQL-side LIMIT over the certain candidate set). */
  limit?: number;
}

/**
 * Certain-match name resolution (ADR-0203 decision 3): the registered
 * organizations whose official name or declared known name IS `name` up to
 * spelling variance — legal form, width, whitespace — and nothing looser
 * (no substring, no kana reading). The one house of the certain match's
 * SQL: the refusal add's `resolveCertainOrg` keeps only its "exactly one"
 * verdict on top, and the job search's company-name lane reads it whole
 * (over the substring search, `株式会社` (stock company) or `東京` (Tokyo) filled the
 * lane with every company carrying the word). The division of labour is the
 * binding side's: SQL narrows to the certain candidates — core equality
 * (`organizations_name_core_idx`, `organization_known_names_core_idx`) and
 * legal forms not disagreeing (`mw_company_name_form`, used here as a
 * narrowing predicate only) — and TypeScript finishes the verdict with
 * `isCertainCompanyNameMatch`, so a fold disagreement between the two
 * engines drops a hit rather than inventing one. Hit shape and order are
 * {@link searchOrganizations}'s: one hit per organization, official name
 * primary, `matchedName` the name-ascending first certainly-matching
 * declaration only when the official name is not itself certain; `name`
 * asc, `id` asc. The LIMIT (clamped to {@link ORGANIZATION_SEARCH_MAX_LIMIT})
 * cuts the certain candidates in SQL: a unique certain match sits inside any
 * cap, and more than twenty same-name companies is the suggestion lane's
 * territory, outside the certain match's "surely found".
 */
export async function resolveOrganizationsByName(
  db: AnyDb,
  { name, limit = ORGANIZATION_SEARCH_MAX_LIMIT }: ResolveOrganizationsByNameInput,
): Promise<OrganizationSearchHit[]> {
  const { core, form } = companyNameCoreForm(companyNameKey(name));
  if (core === "") return [];
  const bounded = Math.min(
    ORGANIZATION_SEARCH_MAX_LIMIT,
    Math.max(1, Math.trunc(Number.isFinite(limit) ? limit : ORGANIZATION_SEARCH_MAX_LIMIT)),
  );
  // The certain-candidate predicate over one name column: core equal, and —
  // when the typed name carries a legal form — the column's form absent or
  // the same. A form-less typed name matches every form (decision 3).
  const certainCandidate = (column: SQLWrapper): SQL =>
    form === null
      ? sql`mw_company_name_core(${column}) = ${core}`
      : sql`mw_company_name_core(${column}) = ${core} and (
          mw_company_name_form(${column}) is null or mw_company_name_form(${column}) = ${form}
        )`;
  const rows = await db
    .select({
      id: organizations.id,
      name: organizations.name,
      // Every certain-candidate declaration, name ascending, so TypeScript
      // can take the first CERTAIN one. Identifiers spelled out for the same
      // reason as in searchOrganizations (an interpolated correlation would
      // rebind); the raw column reference is what the predicate receives.
      certainKnownNames: sql<string[]>`coalesce((
        select array_agg(known."name" order by known."name" asc)
        from "organization_known_names" known
        where known."organization_id" = "organizations"."id"
          and ${certainCandidate(sql.raw('known."name"'))}
      ), '{}')`,
    })
    .from(organizations)
    // A UNION of the two index-backed probes, joined on the primary key:
    // `certain(official) OR EXISTS(known …)` would turn the EXISTS into a
    // subplan the planner cannot BitmapOr with the index arm, and the
    // organizations table would be sequentially scanned on every search.
    .where(
      sql`${organizations.id} in (
        select ${organizations.id} from ${organizations}
        where ${certainCandidate(organizations.name)}
        union
        select ${organizationKnownNames.organizationId} from ${organizationKnownNames}
        where ${certainCandidate(organizationKnownNames.name)}
      )`,
    )
    .orderBy(asc(organizations.name), asc(organizations.id))
    .limit(bounded);
  const hits: OrganizationSearchHit[] = [];
  for (const row of rows) {
    if (isCertainCompanyNameMatch(name, row.name)) {
      hits.push({ id: row.id, name: row.name });
      continue;
    }
    const matchedName = row.certainKnownNames.find((known) =>
      isCertainCompanyNameMatch(name, known),
    );
    if (matchedName !== undefined) hits.push({ id: row.id, name: row.name, matchedName });
  }
  return hits;
}

export interface ListNearOrganizationsByNameInput {
  /** The person's words; one folding to an empty core short-circuits to `[]` without touching the database. */
  name: string;
  /** Result cap; default 20, clamped into 1..20 (SQL-side LIMIT over the near candidate set). */
  limit?: number;
}

/**
 * Near-match name resolution (the suggestion lane's read, beside
 * the certain match and never a substitute for it): the registered
 * organizations whose official name or declared known name is NEAR `name`
 * — same spelling core with the legal form free to differ (株式会社X and
 * 有限会社X, both X but a stock company and a limited company respectively), or a lexical containment in either direction whose shorter
 * core is at least {@link NEAR_COMPANY_NAME_MIN_CORE_LENGTH} characters —
 * and nothing looser (no kana reading, no fuzzy distance). The certain
 * match is a subset, so a hit here is exactly what {@link
 * resolveOrganizationsByName} left unbound plus the containments; the
 * caller (the refusal suggestion derivation) subtracts what the person
 * already answered. Division of labour as on the certain side: SQL narrows
 * (core equality rides the two core indexes; the containment arms are
 * `position` over the fold and scan — one bounded read per name-only row
 * at pre-launch sizes), TypeScript finishes the verdict with
 * `isNearCompanyNameMatch`, so a fold disagreement drops a hit rather than
 * inventing one. Hit shape, order and cap are {@link
 * resolveOrganizationsByName}'s: one hit per organization, official name
 * primary, `matchedName` the name-ascending first near declaration only
 * when the official name is not itself near; `name` asc, `id` asc; LIMIT
 * clamped to {@link ORGANIZATION_SEARCH_MAX_LIMIT}.
 */
export async function listNearOrganizationsByName(
  db: AnyDb,
  { name, limit = ORGANIZATION_SEARCH_MAX_LIMIT }: ListNearOrganizationsByNameInput,
): Promise<OrganizationSearchHit[]> {
  const { core } = companyNameCoreForm(companyNameKey(name));
  if (core === "") return [];
  const bounded = Math.min(
    ORGANIZATION_SEARCH_MAX_LIMIT,
    Math.max(1, Math.trunc(Number.isFinite(limit) ? limit : ORGANIZATION_SEARCH_MAX_LIMIT)),
  );
  // The near-candidate predicate over one name column: core equal, the
  // typed core inside the column's (only when the typed core is long
  // enough to mean anything), or the column's core inside the typed one
  // (only when the column's is). `position` over an empty needle is 1, so
  // the length floors also keep a bare-legal-form registration out.
  const typedCoreLong = [...core].length >= NEAR_COMPANY_NAME_MIN_CORE_LENGTH;
  const nearCandidate = (column: SQLWrapper): SQL => sql`(
    mw_company_name_core(${column}) = ${core}
    or (${typedCoreLong} and position(${core} in mw_company_name_core(${column})) > 0)
    or (
      char_length(mw_company_name_core(${column})) >= ${NEAR_COMPANY_NAME_MIN_CORE_LENGTH}
      and position(mw_company_name_core(${column}) in ${core}) > 0
    )
  )`;
  const rows = await db
    .select({
      id: organizations.id,
      name: organizations.name,
      // Every near-candidate declaration, name ascending, so TypeScript can
      // take the first NEAR one. Identifiers spelled out for the same reason
      // as in searchOrganizations (an interpolated correlation would rebind).
      nearKnownNames: sql<string[]>`coalesce((
        select array_agg(known."name" order by known."name" asc)
        from "organization_known_names" known
        where known."organization_id" = "organizations"."id"
          and ${nearCandidate(sql.raw('known."name"'))}
      ), '{}')`,
    })
    .from(organizations)
    .where(
      sql`${organizations.id} in (
        select ${organizations.id} from ${organizations}
        where ${nearCandidate(organizations.name)}
        union
        select ${organizationKnownNames.organizationId} from ${organizationKnownNames}
        where ${nearCandidate(organizationKnownNames.name)}
      )`,
    )
    .orderBy(asc(organizations.name), asc(organizations.id))
    .limit(bounded);
  const hits: OrganizationSearchHit[] = [];
  for (const row of rows) {
    if (isNearCompanyNameMatch(name, row.name)) {
      hits.push({ id: row.id, name: row.name });
      continue;
    }
    const matchedName = row.nearKnownNames.find((known) => isNearCompanyNameMatch(name, known));
    if (matchedName !== undefined) hits.push({ id: row.id, name: row.name, matchedName });
  }
  return hits;
}

/**
 * Organization 2FA policy toggle: when true, the staff session gate
 * refuses company surfaces until the staff member registers TOTP. Admin gate
 * is the caller's job (same posture as renameOrganization).
 */
export async function setStaffTwoFactorRequirement(
  db: AnyDb,
  context: DisclosureContext,
  input: { required: boolean },
): Promise<void> {
  await withTransaction(db, async (tx) => {
    await tx
      .update(organizations)
      .set({ requireStaffTwoFactor: input.required, updatedAt: sql`now()` })
      .where(eq(organizations.id, context.organizationId));
  });
}

/**
 * The organization's stages for its sharing requests (ADR-0163): the stage at
 * which matchwire asks a candidate for the name, and the stage at which it
 * asks for contact details. Both are null until an administrator sets them.
 * Reads the context's own organization only.
 */
export async function getSharingRequestStages(
  db: AnyDb,
  context: DisclosureContext,
): Promise<SharingRequestStages> {
  return await withTransaction(db, async (tx) => readSharingRequestStages(tx, context));
}

/** {@link getSharingRequestStages} inside a caller's transaction. */
export async function readSharingRequestStages(
  tx: Transaction,
  context: DisclosureContext,
): Promise<SharingRequestStages> {
  const [org] = await tx
    .select({
      nameStage: organizations.nameRequestStage,
      contactStage: organizations.contactRequestStage,
    })
    .from(organizations)
    .where(eq(organizations.id, context.organizationId))
    .limit(1);
  return org ?? { nameStage: null, contactStage: null };
}

/**
 * Change the organization's stages for its sharing requests: the one writer
 * of `organizations.name_request_stage` and `contact_request_stage`. The input
 * crosses its schema first, so a stage outside an item's list writes nothing.
 * The actor must be an administrator of the context's organization
 * ({@link NotOrgAdminError}); the check and the write share one transaction.
 * A key left out keeps its stored stage, and null clears it.
 *
 * The write changes the two columns and nothing else. It files no request
 * (a change of a setting is not retroactive): the next reach of a milestone
 * reads the new value, also for a candidate who is already past the stage.
 */
export async function setSharingRequestStages(
  db: AnyDb,
  context: DisclosureContext,
  input: SetSharingRequestStagesInput,
  actorPersonId: string,
): Promise<SharingRequestStages> {
  const parsed = setSharingRequestStagesInputSchema.parse(input);
  // A malformed id is the same refusal as a person outside the organization.
  if (!UUID_PATTERN.test(actorPersonId)) throw new NotOrgAdminError();
  return await withTransaction(db, async (tx) => {
    const [actor] = await tx
      .select({ role: orgMemberships.role })
      .from(orgMemberships)
      .where(
        and(
          eq(orgMemberships.organizationId, context.organizationId),
          eq(orgMemberships.personId, actorPersonId),
        ),
      )
      .limit(1);
    if (actor?.role !== "admin") throw new NotOrgAdminError();
    if (parsed.nameStage !== undefined || parsed.contactStage !== undefined) {
      await tx
        .update(organizations)
        .set({
          ...(parsed.nameStage !== undefined && { nameRequestStage: parsed.nameStage }),
          ...(parsed.contactStage !== undefined && { contactRequestStage: parsed.contactStage }),
          updatedAt: sql`now()`,
        })
        .where(eq(organizations.id, context.organizationId));
    }
    return await readSharingRequestStages(tx, context);
  });
}

/**
 * Rename the organization's organization. The name crosses a non-empty trimmed
 * parse first (reject = no write, the ZodError propagates).
 *
 * A rename is the third certain-match moment of the refusal seam:
 * in the same transaction, name-only refusal rows certainly matching the NEW
 * name bind to this organization, and rows spelling the OLD name are
 * re-resolved too — this organization leaving that name can make another
 * one the unique certain match. Rows already bound here stay bound (the
 * block follows the id; only the live annotation changes), and nothing is
 * published.
 */
export async function renameOrganization(
  db: AnyDb,
  context: DisclosureContext,
  input: { name: string },
): Promise<{ id: string; name: string }> {
  const name = organizationNameSchema.parse(input.name);
  return await withTransaction(db, async (tx) => {
    const [previous] = await tx
      .select({ name: organizations.name })
      .from(organizations)
      .where(eq(organizations.id, context.organizationId))
      .limit(1)
      .for("update");
    if (previous === undefined) {
      throw new Error("the context's organization has no organizations row");
    }
    const [org] = await tx
      .update(organizations)
      .set({ name, updatedAt: sql`now()` })
      .where(eq(organizations.id, context.organizationId))
      .returning({ id: organizations.id, name: organizations.name });
    if (org === undefined) {
      throw new Error("the context's organization has no organizations row");
    }
    await bindLateCertainMatches(tx, [previous.name, org.name]);
    return org;
  });
}

/** The organization's members joined to their persons, in `(created_at, id)` total order. */
export async function listOrgMembers(
  db: AnyDb,
  context: DisclosureContext,
): Promise<OrgMemberEntry[]> {
  return await withTransaction(db, async (tx) =>
    tx
      .select({
        personId: orgMemberships.personId,
        name: persons.name,
        email: persons.email,
        role: orgMemberships.role,
        createdAt: orgMemberships.createdAt,
      })
      .from(orgMemberships)
      .innerJoin(persons, eq(persons.id, orgMemberships.personId))
      .where(eq(orgMemberships.organizationId, context.organizationId))
      .orderBy(asc(orgMemberships.createdAt), asc(orgMemberships.id)),
  );
}

export interface OrgMembersPageInput {
  /** Case-insensitive substring over name/email; empty/absent = no filter. */
  q?: string;
  /** Exact role filter; absent = every role. */
  role?: OrgMemberRole;
  /** Rows to skip — the numbered pager's `(page - 1) × limit`; absent = 0. */
  offset?: number;
  limit: number;
}

export interface OrgMembersPage {
  rows: OrgMemberEntry[];
  /** Filter-applied total, counted in the same transaction as the page. */
  total: number;
  /** Filter-INDEPENDENT member total (the members tab count). */
  memberCount: number;
  /** Filter-independent admin count — the UI's last-admin derivation input. */
  adminCount: number;
}

function isOutOfRangeLimit(input: OrgMembersPageInput) {
  return (
    !Number.isInteger(input.limit) || input.limit < 1 || input.limit > ORG_MEMBERS_PAGE_MAX_LIMIT
  );
}

/**
 * The members-tab page: {@link listOrgMembers}'s `(created_at, id)` ascending
 * total order as an offset page — staff are its only readers and they turn
 * pages by number — with the case-insensitive name/email search and the
 * role filter applied in SQL. An `offset` past the end answers no rows and
 * the true `total`. `total` counts the same predicates in the
 * same transaction; `memberCount`/`adminCount` are filter-independent
 * aggregates for the tab label and the last-admin UI derivation
 * (the {@link guardLastAdmin} server guard stays the final authority).
 */
export async function listOrgMembersPage(
  db: AnyDb,
  context: DisclosureContext,
  input: OrgMembersPageInput,
): Promise<OrgMembersPage> {
  if (isOutOfRangeLimit(input)) {
    throw new RangeError(`page limit must be an integer in 1..100 (got ${input.limit})`);
  }
  const offset = input.offset ?? 0;
  if (!Number.isInteger(offset) || offset < 0) {
    throw new RangeError(`page offset must be a non-negative integer (got ${offset})`);
  }
  const role = input.role === undefined ? undefined : orgMemberRoleSchema.parse(input.role);
  const q = (input.q ?? "").trim();
  const predicates: SQL[] = [eq(orgMemberships.organizationId, context.organizationId)];
  if (role !== undefined) predicates.push(eq(orgMemberships.role, role));
  if (q !== "") {
    const pattern = `%${escapeLikePattern(q.toLowerCase())}%`;
    predicates.push(
      sql`(lower(${persons.name}) LIKE ${pattern} OR lower(coalesce(${persons.email}, '')) LIKE ${pattern})`,
    );
  }
  return await withTransaction(db, async (tx) => {
    const [countRow] = await tx
      .select({ total: sql<number>`count(*)::int` })
      .from(orgMemberships)
      .innerJoin(persons, eq(persons.id, orgMemberships.personId))
      .where(and(...predicates));
    const [tabRow] = await tx
      .select({
        memberCount: sql<number>`count(*)::int`,
        adminCount: sql<number>`(count(*) filter (where ${orgMemberships.role} = 'admin'))::int`,
      })
      .from(orgMemberships)
      .where(eq(orgMemberships.organizationId, context.organizationId));
    const rows = await tx
      .select({
        personId: orgMemberships.personId,
        name: persons.name,
        email: persons.email,
        role: orgMemberships.role,
        createdAt: orgMemberships.createdAt,
      })
      .from(orgMemberships)
      .innerJoin(persons, eq(persons.id, orgMemberships.personId))
      .where(and(...predicates))
      .orderBy(asc(orgMemberships.createdAt), asc(orgMemberships.id))
      .limit(input.limit)
      .offset(offset);
    return {
      rows,
      total: countRow?.total ?? 0,
      memberCount: tabRow?.memberCount ?? 0,
      adminCount: tabRow?.adminCount ?? 0,
    };
  });
}

/**
 * THE role-gate lookup: `{ role, onboardedAt }` for a member, `null`
 * otherwise — with non-member, nonexistent, and cross-organization persons all
 * indistinguishable (no existence oracle). Downstream units gate any
 * surface with this one call. `onboardedAt` is an additive field:
 * existing callers keep reading `role` only; the staff onboarding gate keys off `onboardedAt === null`.
 *
 * Also accepts a {@link Transaction}: a composite choke
 * point (e.g. `recordVerification`) can run this lookup inside ITS
 * transaction — the `listCandidateProfiles` posture.
 */
export async function getOrgMembership(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  input: { personId: string },
): Promise<{ role: OrgMemberRole; onboardedAt: Date | null } | null> {
  return await withTransaction(db, async (tx) => {
    const [membership] = await tx
      .select({ role: orgMemberships.role, onboardedAt: orgMemberships.onboardedAt })
      .from(orgMemberships)
      .where(
        and(
          eq(orgMemberships.organizationId, context.organizationId),
          eq(orgMemberships.personId, input.personId),
        ),
      )
      .limit(1);
    return membership ?? null;
  });
}

/**
 * Mark the staff member's onboarding complete. This is the one writer of
 * `org_memberships.onboarded_at` (the invitation-acceptance writer inserts
 * NULL and never touches it). Idempotent — the timestamp is set ONLY while
 * `onboarded_at IS NULL`, so a second completion POST keeps the first-pass
 * time (the `markPersonOnboarded` posture); `updated_at` is deliberately
 * untouched (a first-run flag, not a membership edit). A missing membership
 * (cross-organization, nonexistent, or the pre-membership bootstrap
 * session) is a silent no-op — there is no row to write and no existence
 * oracle is created.
 */
export async function markStaffOnboarded(
  db: AnyDb,
  context: DisclosureContext,
  input: { personId: string; operation?: object },
): Promise<void> {
  const [changed] = await withTransaction(db, async (tx) => {
    return tx
      .update(orgMemberships)
      .set({ onboardedAt: sql`now()` })
      .where(
        and(
          eq(orgMemberships.organizationId, context.organizationId),
          eq(orgMemberships.personId, input.personId),
          sql`${orgMemberships.onboardedAt} IS NULL`,
        ),
      )
      .returning({
        membershipId: orgMemberships.id,
        personId: orgMemberships.personId,
        organizationId: orgMemberships.organizationId,
        writtenAt: writeTime,
      });
  });
  if (changed && !("rollback" in db) && hasExtension(accountAfterCommitSlot)) {
    void runAfterCommitHooks(
      accountAfterCommitSlot,
      Object.freeze({
        ...changed,
        event: "staff_onboarded" as const,
        realm: "staff" as const,
        operation: input.operation ?? null,
      }),
      () => console.error("Account after-commit hook failed"),
    );
  }
}

/** {@link listOrgMemberPersonIds} refuses more ids than this — a keyed lookup is for bounded shown sets. */
export const ORG_MEMBER_KEYED_LOOKUP_MAX_IDS = 500;

/**
 * The bounded "which of these persons are members" lookup uses exactly `WHERE person_id IN (…) AND organization_id =
 * ?` over the `UNIQUE(organization_id, person_id)` index. Discovery surfaces resolve the staff badge for one
 * shown page (≤50 ids) and the rag search seam its exclusion set with ONE call each — never per-row {@link
 * getOrgMembership} loops. Unknown and cross-organization ids are silently omitted (indistinguishable — the {@link
 * getOrgMembership} no-oracle posture). `[]` → `[]` without touching the DB; more than {@link
 * ORG_MEMBER_KEYED_LOOKUP_MAX_IDS} ids → `RangeError` (the ADR-0100 keyed-fetch bound — a caller wanting the
 * whole corpus must not arrive here).
 *
 * Also accepts a {@link Transaction} for composite choke points.
 */
export async function listOrgMemberPersonIds(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  personIds: readonly string[],
): Promise<string[]> {
  if (personIds.length > ORG_MEMBER_KEYED_LOOKUP_MAX_IDS) {
    throw new RangeError(
      `keyed membership lookup is bounded to ${ORG_MEMBER_KEYED_LOOKUP_MAX_IDS} ids (got ${personIds.length})`,
    );
  }
  if (personIds.length === 0) return [];
  return await withTransaction(db, async (tx) => {
    const rows = await tx
      .select({ personId: orgMemberships.personId })
      .from(orgMemberships)
      .where(
        and(
          eq(orgMemberships.organizationId, context.organizationId),
          inArray(orgMemberships.personId, [...personIds]),
        ),
      );
    return rows.map((row) => row.personId);
  });
}

/**
 * Add a member by email for the development-grade invite flow:
 * an existing person (same find as sign-in) gets the membership attached;
 * an absent one is created through `createCandidateProfile` (version-1
 * profile with minimal basics — the exact path sign-in uses), so their
 * later sign-in with that email lands on this identity. One transaction:
 * person creation and membership insert commit or roll back together. An
 * existing member refuses with {@link AlreadyOrgMemberError} — nothing is
 * written.
 */
export async function addOrgMember(
  db: AnyDb,
  context: DisclosureContext,
  input: { email: string; name: string; role: string },
): Promise<AddOrgMemberResult> {
  const { email, name, role } = addOrgMemberInputSchema.parse(input);
  return await withTransaction(db, async (tx) => {
    const person = await findOrCreatePersonByEmail(tx, email, {
      resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } },
    });
    const personId = person.personId;
    const personCreated = person.created;
    const [inserted] = await tx
      .insert(orgMemberships)
      .values({ organizationId: context.organizationId, personId, role })
      .onConflictDoNothing()
      .returning({ id: orgMemberships.id });
    if (inserted === undefined) {
      // UNIQUE(organization_id, person_id): already a member. The throw rolls the
      // transaction back, so nothing was written either way.
      throw new AlreadyOrgMemberError(personId);
    }
    return { personId, role, personCreated };
  });
}

/**
 * Lock the organization's admin memberships (`FOR UPDATE`, id order so concurrent
 * guards acquire identically and serialize deadlock-free) and refuse when
 * demoting/removing `targetPersonId` would leave zero admins. Call BEFORE
 * the mutating statement, in the same transaction.
 *
 * The target person's row is held first (`FOR KEY SHARE`), ahead of the
 * admin rows. Every writer that ends a seat calls this guard before it
 * deletes anything, so a seat's end takes the person's row before the seat
 * and the login — the order the person's erasure takes them in. An
 * erasure that holds the row makes the seat's end wait here, holding
 * nothing; a seat's end that holds it makes the erasure wait for its commit.
 * Two ends of one person's seats do not wait on each other at the row, and
 * the erasure, which holds the row `FOR UPDATE` already, does not wait on
 * its own.
 *
 * A writer that guards
 * several organizations in one transaction calls this in organization id
 * order, so two such writers reach the organizations they share in the same
 * order. Exported for
 * `erasePerson`: erasure must not cascade past the invariant this
 * guard protects — one implementation, two callers. Also the ONE internal
 * window the barrel opens for the EE side's deprovisioning writer (an edition
 * module): it must refuse the last admin BEFORE it runs the
 * non-transactional Redis session revocation, and `removeOrgMember`'s own
 * guard sits after that revocation would already have fired.
 */
export async function guardLastAdmin(
  tx: Transaction,
  organizationId: string,
  targetPersonId: string,
) {
  await tx
    .select({ id: persons.id })
    .from(persons)
    .where(eq(persons.id, targetPersonId))
    .for("key share");
  const admins = await tx
    .select({ personId: orgMemberships.personId })
    .from(orgMemberships)
    .where(and(eq(orgMemberships.organizationId, organizationId), eq(orgMemberships.role, "admin")))
    .orderBy(asc(orgMemberships.id))
    .for("update");
  if (admins.length === 1 && sameUuid(admins[0]?.personId ?? null, targetPersonId)) {
    throw new LastAdminError();
  }
}

/**
 * Change a member's role in place. Demoting the organization's sole admin
 * refuses with {@link LastAdminError}, checked `FOR UPDATE` inside this
 * transaction — two concurrent demotes of the last two admins serialize,
 * and the second refuses.
 */
export async function changeOrgMemberRole(
  db: AnyDb,
  context: DisclosureContext,
  input: { personId: string; role: string },
): Promise<{ personId: string; role: OrgMemberRole }> {
  const role = orgMemberRoleSchema.parse(input.role);
  return await withTransaction(db, async (tx) => {
    if (role !== "admin") {
      await guardLastAdmin(tx, context.organizationId, input.personId);
    }
    const [updated] = await tx
      .update(orgMemberships)
      .set({ role, updatedAt: sql`now()` })
      .where(
        and(
          eq(orgMemberships.organizationId, context.organizationId),
          eq(orgMemberships.personId, input.personId),
        ),
      )
      .returning({ personId: orgMemberships.personId, role: orgMemberships.role });
    if (updated === undefined) {
      throw new OrgMemberNotFoundError();
    }
    return updated;
  });
}

/**
 * Staff SELF-removal: the member gives up their own seat in ONE
 * organization. Removal is not erasure — the person, their `persons.*`
 * settings (time zone, avatar, notification preferences), the candidate
 * realm (auth user, sessions, profile), and every business record they
 * authored stay untouched; what dies is the seat: the membership, the
 * org-scoped staff auth user, and everything CASCADEd from it (sessions,
 * accounts, 2FA, passkeys). `job_staff_assignments` rows are deliberately
 * KEPT (ADR-0149): routing hints, never permissions — every reader gates
 * on membership, and erasure sweeps them via the person FK CASCADE.
 * One transaction, in the offboarding order every seat-removing writer shares:
 *
 * 1. Seat existence — a missing membership refuses with
 *    {@link OrgMemberNotFoundError}.
 * 2. {@link guardLastAdmin} — the sole admin's departure refuses with
 *    {@link LastAdminError}. It is the first lock taken, and it holds the
 *    person's row before any other: step 1 reads without a lock.
 * 3. The composed {@link removeOrgMember} write (membership + staff auth
 *    user — the one existing removal writer, reused, not duplicated). The
 *    seat's sessions end with it: they CASCADE from the staff auth user,
 *    and a session is read from nowhere else.
 *
 * Only the context's organization is touched: another organization's seat
 * for the same person (a distinct staff auth user) survives verbatim.
 */
export async function leaveOrganization(
  db: AnyDb,
  context: DisclosureContext,
  input: { personId: string },
): Promise<void> {
  await withTransaction(db, async (tx) => {
    const [membership] = await tx
      .select({ id: orgMemberships.id })
      .from(orgMemberships)
      .where(
        and(
          eq(orgMemberships.organizationId, context.organizationId),
          eq(orgMemberships.personId, input.personId),
        ),
      )
      .limit(1);
    if (membership === undefined) {
      throw new OrgMemberNotFoundError();
    }
    await guardLastAdmin(tx, context.organizationId, input.personId);
    await removeOrgMember(
      tx,
      { organizationId: context.organizationId },
      { personId: input.personId },
    );
  });
}

/**
 * Remove a member: DELETE the membership, keep the person (their profile,
 * threads, and candidacies are untouched — membership is a relation, not
 * identity). `job_staff_assignments` rows are deliberately KEPT too
 * (ADR-0149): they are routing hints whose readers gate on membership, so
 * they go dormant rather than being swept — and a re-granted seat (a
 * directory-driven deactivate→reactivate included) gets them back intact. Same
 * {@link LastAdminError} guard; removing a non-member is a typed
 * {@link OrgMemberNotFoundError}.
 *
 * The roster row is deleted BEFORE the login, in one transaction, and the
 * order carries the rule that no login outlives its roster row (ADR-0185): a
 * writer of a login holds the roster row under a lock this DELETE waits on,
 * so by the time the login DELETE below runs, that login is committed and
 * this statement finds it. Deleting the login first would let a writer slip
 * its login in behind this removal.
 *
 * The locks are taken in one order: the person's row
 * ({@link guardLastAdmin}), the admin rows, the roster row, and the login
 * last. The person's row comes first because the
 * person's erasure holds it before its CASCADE reaches any of the others.
 * The order does not lean on which table that CASCADE clears first: Postgres
 * runs a row's foreign-key triggers in the order of their names, the names
 * carry object ids, and that order differs between databases.
 */
export async function removeOrgMember(
  db: AnyDb,
  context: DisclosureContext,
  input: { personId: string },
): Promise<void> {
  await withTransaction(db, async (tx) => {
    await guardLastAdmin(tx, context.organizationId, input.personId);
    const deleted = await tx
      .delete(orgMemberships)
      .where(
        and(
          eq(orgMemberships.organizationId, context.organizationId),
          eq(orgMemberships.personId, input.personId),
        ),
      )
      .returning({ id: orgMemberships.id });
    if (deleted.length === 0) {
      throw new OrgMemberNotFoundError();
    }
    // Offboarding revokes the login too: the staff auth user dies
    // with the membership (sessions/accounts/2FA/passkeys CASCADE from it),
    // so a removed member cannot keep signing in at /org/signin and a
    // later re-invite of the same email works. The person (and any
    // candidate-realm account) is untouched: removal is not erasure.
    await tx
      .delete(staffAuthUsers)
      .where(
        and(
          eq(staffAuthUsers.organizationId, context.organizationId),
          eq(staffAuthUsers.personId, input.personId),
        ),
      );
  });
}
