import {
  type ContactGrantTrigger,
  type ContactSubject,
  contactSubjectSchema,
  disclosurePolicyFor,
  type IdentityGrantTrigger,
  type MaterialMilestone,
  milestoneReachAtLeast,
  policyMilestone,
} from "@matchwire/schema";
import { and, desc, eq } from "drizzle-orm";
import { foldDisclosurePolicies } from "./disclosure-policy";
import { UUID_PATTERN } from "./ids";
import { contactShareRecords, organizations, persons } from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * The contact-share seam — the ONLY application writer
 * of `contact_share_records`, with two arms. The seam arm
 * (`recordContactAutoOpens`) is one arm of the ONE milestone auto-open seam
 * (`recordMaterialAutoOpens`), beside the identity arm
 * (`recordIdentityAutoOpen` in `consent.ts`): at every pair-milestone
 * transaction point it evaluates the person's folded `email` and `phone`
 * policies INDEPENDENTLY (D-006 — separate shareables, separate lines) and
 * appends one grant row per satisfied subject, stamped with the reach that
 * fired it. The answer arm (`recordContactGrantByAnswer`) is the person's
 * explicit answer to a per-item share request (`grant_trigger='request'`)
 * — the only door for a pair the fire points already passed.
 *
 * - Eligibility gates the world of shareables, not the policy: `email` is
 *   eligible whenever the person has one (sign-in-verified, D-005 — no
 *   confirmation flow exists); `phone` only when the stored number is
 *   contact-use (`phone_contact_use = true`, D-008/D-014 — an unconsented
 *   number does not exist in the sharing world; a stored number is always a
 *   verified one, because `verifyPhoneCode` stores it only after the right
 *   code). Both arms read the same gate.
 * - Idempotence is structural: the `(person_token, grantee, subject)` UNIQUE
 *   takes `ON CONFLICT DO NOTHING`, so a re-fired milestone writes nothing.
 * - Non-retroactivity is structural: the seam arm writes at the reach's own
 *   instant and the answer arm at the person's own act — loosening a policy,
 *   registering a number later, or promoting an auth-only number to contact
 *   use writes nothing toward pairs that already passed the stage.
 * - Grant-only: there is no withdrawal verb (D-010 — a delivered contact
 *   does not come back; /privacy ②'s withdrawal verb stays on the name row).
 * - The employer-facing reader (`getSharedContactsForOrganization`) composes
 *   the row with the person's CURRENT value through the same eligibility
 *   gate: the ledger names the channel, `persons` holds the value. Reads write
 *   nothing, and the ledger sits outside the sharing-end clock.
 */

/** One contact-share ledger row, name-resolved for the /privacy reads. */
export interface ContactShareEntry {
  id: string;
  organizationId: string;
  organizationName: string;
  subject: ContactSubject;
  grantTrigger: ContactGrantTrigger;
  occurredAt: Date;
}

/**
 * The eligibility gate both arms and the reader read: which contact subjects
 * the person can share at all — `email` whenever one exists, `phone` only
 * when the stored number is contact-use (D-008/D-014) — and, per eligible
 * subject, the current value itself (`null` where the subject is not
 * eligible: an auth-only number has no value in the sharing world). `null`
 * for a missing person.
 */
async function eligibleContactSubjects(
  tx: Transaction,
  personId: string,
): Promise<{
  subjectToken: string;
  eligible: ContactSubject[];
  values: Record<ContactSubject, string | null>;
} | null> {
  if (!UUID_PATTERN.test(personId)) return null;
  const [person] = await tx
    .select({
      subjectToken: persons.subjectToken,
      email: persons.email,
      phone: persons.phone,
      phoneContactUse: persons.phoneContactUse,
    })
    .from(persons)
    .where(eq(persons.id, personId))
    .limit(1);
  if (person === undefined) return null;
  const values: Record<ContactSubject, string | null> = {
    email: person.email,
    phone: person.phoneContactUse ? person.phone : null,
  };
  const eligible = contactSubjectSchema.options.filter((subject) => values[subject] !== null);
  return { subjectToken: person.subjectToken, eligible, values };
}

/** The one insert both arms share — `ON CONFLICT DO NOTHING` on the (pair, subject) UNIQUE; true ⇔ a row was appended. */
async function appendContactGrant(
  tx: Transaction,
  input: {
    personToken: string;
    granteeOrganizationId: string;
    subject: ContactSubject;
    trigger: ContactGrantTrigger;
  },
): Promise<boolean> {
  const rows = await tx
    .insert(contactShareRecords)
    .values({
      provenance: "provided",
      occurredAt: new Date(),
      personToken: input.personToken,
      granteeOrganizationId: input.granteeOrganizationId,
      subject: input.subject,
      grantTrigger: input.trigger,
    })
    .onConflictDoNothing({
      target: [
        contactShareRecords.personToken,
        contactShareRecords.granteeOrganizationId,
        contactShareRecords.subject,
      ],
    })
    .returning({ id: contactShareRecords.id });
  return rows.length > 0;
}

/**
 * The contact subject's RECORD read (the share-request choke's windless
 * door): does the ledger already hold this (pair, subject) row.
 * Reads the ledger only — never the policy, the reach, or the person's
 * eligibility (WHY a record is closed is not the ask's business, ADR-0163
 * principle 2). `false` for a missing person.
 */
export async function contactRecordOpen(
  tx: Transaction,
  input: { granteeOrganizationId: string; personId: string; subject: ContactSubject },
): Promise<boolean> {
  if (!UUID_PATTERN.test(input.personId)) return false;
  const [row] = await tx
    .select({ id: contactShareRecords.id })
    .from(contactShareRecords)
    .innerJoin(persons, eq(persons.subjectToken, contactShareRecords.personToken))
    .where(
      and(
        eq(persons.id, input.personId),
        eq(contactShareRecords.granteeOrganizationId, input.granteeOrganizationId),
        eq(contactShareRecords.subject, input.subject),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * The answer arm: the person's explicit consent on a per-item share
 * request appends ONE `grant_trigger='request'` row for the (pair, subject)
 * — `granted` when appended, `already_open` when the UNIQUE absorbed it
 * (the record already answered), and `not_registered` with ZERO writes
 * when the person cannot share that channel yet (no email; no number, or
 * an auth-only one — the request's row stays the person's open decision
 * until they register in the account settings). Reads no policy: an
 * explicit act passes even under `private` and changes no setting. Runs
 * inside the request choke's own transaction.
 */
export async function recordContactGrantByAnswer(
  tx: Transaction,
  input: { personId: string; granteeOrganizationId: string; subject: ContactSubject },
): Promise<"granted" | "already_open" | "not_registered"> {
  const person = await eligibleContactSubjects(tx, input.personId);
  if (person === null || !person.eligible.includes(input.subject)) return "not_registered";
  const appended = await appendContactGrant(tx, {
    personToken: person.subjectToken,
    granteeOrganizationId: input.granteeOrganizationId,
    subject: input.subject,
    trigger: "request",
  });
  return appended ? "granted" : "already_open";
}

/**
 * The contact arm of the milestone auto-open seam. Evaluates each contact
 * subject the person is eligible to share against their folded policy and
 * appends the `(pair, subject)` grant rows the reach satisfies. Oracle-free:
 * a missing person writes nothing. Runs inside the milestone writer's own
 * transaction; a refused transition never reaches it.
 */
export async function recordContactAutoOpens(
  tx: Transaction,
  input: {
    personId: string;
    granteeOrganizationId: string;
    reachedMilestone: MaterialMilestone;
    trigger: IdentityGrantTrigger;
  },
): Promise<{ granted: ContactSubject[] }> {
  const person = await eligibleContactSubjects(tx, input.personId);
  if (person === null || person.eligible.length === 0) return { granted: [] };

  const policies = await foldDisclosurePolicies(tx, person.subjectToken);
  const granted: ContactSubject[] = [];
  for (const subject of person.eligible) {
    const required = policyMilestone(disclosurePolicyFor(policies, subject));
    if (required === null || !milestoneReachAtLeast(input.reachedMilestone, required)) continue;
    const appended = await appendContactGrant(tx, {
      personToken: person.subjectToken,
      granteeOrganizationId: input.granteeOrganizationId,
      subject,
      trigger: input.trigger,
    });
    if (appended) granted.push(subject);
  }
  return { granted };
}

/**
 * The candidate-facing contact-share read: every grant row, name-resolved
 * and newest-first (occurred_at, created_at, id — the consent read's order).
 * /privacy derives ②'s per-company subject chips and the record rail's
 * reason lines from this one list. Oracle-free: nonexistent / garbage
 * `personId` → `null`. Reading one's own settings is a same-side read — no
 * `disclosure_events` row.
 */
export async function getContactSharesForPerson(
  db: AnyDb,
  personId: string,
): Promise<ContactShareEntry[] | null> {
  return await withTransaction(db, async (tx) => {
    if (!UUID_PATTERN.test(personId)) return null;
    const [person] = await tx
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, personId))
      .limit(1);
    if (person === undefined) return null;
    const rows = await tx
      .select({ record: contactShareRecords, organizationName: organizations.name })
      .from(contactShareRecords)
      .innerJoin(organizations, eq(organizations.id, contactShareRecords.granteeOrganizationId))
      .where(eq(contactShareRecords.personToken, person.subjectToken))
      .orderBy(
        desc(contactShareRecords.occurredAt),
        desc(contactShareRecords.createdAt),
        desc(contactShareRecords.id),
      );
    return rows.map(
      ({ record, organizationName }): ContactShareEntry => ({
        id: record.id,
        organizationId: record.granteeOrganizationId,
        organizationName,
        subject: record.subject,
        grantTrigger: record.grantTrigger,
        occurredAt: record.occurredAt,
      }),
    );
  });
}

/** The person's own contact channels as the sharing world holds them — `null` per channel that does not exist there. */
export interface OwnContactChannels {
  email: string | null;
  /** E.164 as stored — the display form is the surface's job. */
  phone: string | null;
}

/**
 * The person-facing contact read: the CURRENT values through the
 * writers' eligibility gate and nothing else — the sign-in email whenever one
 * exists, the number only while it is contact-use (an auth-only number is
 * `null`, D-014). What /profile shows is by definition what any grantee
 * could read, because this and `getSharedContactsForOrganization` share the
 * one gate. Reads no ledger row (the person's own values need no grant) and
 * writes nothing; a nonexistent / garbage `personId` reads both `null`.
 */
export async function getOwnContactChannels(
  db: AnyDb,
  personId: string,
): Promise<OwnContactChannels> {
  return await withTransaction(db, async (tx) => {
    const person = await eligibleContactSubjects(tx, personId);
    if (person === null) return { email: null, phone: null };
    return { email: person.values.email, phone: person.values.phone };
  });
}

/** The shared contact values one organization reads for one person — `null` per channel the ledger has not opened or the person no longer holds. */
export interface SharedContacts {
  email: string | null;
  /** E.164 as stored — the display form is the surface's job. */
  phone: string | null;
}

/**
 * The employer-facing contact read: the `(person, organization, subject)`
 * row × the person's CURRENT value through the writers' eligibility gate, so
 * a number deleted or demoted to auth-only after the grant reads `null` and a
 * rotated value reads its current form (ADR-0214). Oracle-free: a
 * nonexistent / garbage `personId` reads both `null`. Writes nothing — the
 * grant row is the record.
 */
export async function getSharedContactsForOrganization(
  db: AnyDb,
  input: { organizationId: string; personId: string },
): Promise<SharedContacts> {
  return await withTransaction(db, async (tx) => {
    const person = await eligibleContactSubjects(tx, input.personId);
    if (person === null) return { email: null, phone: null };
    const rows = await tx
      .select({ subject: contactShareRecords.subject })
      .from(contactShareRecords)
      .where(
        and(
          eq(contactShareRecords.personToken, person.subjectToken),
          eq(contactShareRecords.granteeOrganizationId, input.organizationId),
        ),
      );
    const granted = new Set(rows.map((row) => row.subject));
    return {
      email: granted.has("email") ? person.values.email : null,
      phone: granted.has("phone") ? person.values.phone : null,
    };
  });
}
