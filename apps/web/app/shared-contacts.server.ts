import { getDb, getSharedContactsForOrganization } from "@matchwire/db";
import type { DisclosureContext, JobContact } from "@matchwire/schema";
import { displayPhone } from "./lib/display-phone";
import { allowedPhoneCountries } from "./phone.server";

/**
 * The contact values the candidate shared with the viewer's organization,
 * in the rooms' display form — the phone split for reading (`+81 9012345678`,
 * the decision card's form) while `tel:` drops the space again. `null` when
 * neither channel is open, so a room draws nothing rather than an empty
 * line. Typed as the posting contact's shape because the one contact line
 * (`JobContactLine`) renders both.
 */
export type SharedContactsView = Pick<JobContact, "email" | "phone">;

/**
 * Read the shared contacts for ONE person through the viewer's organization
 * (the ledger's axis is the organization, so the same values read on every
 * job's room). The read composes the ledger row with the current value and
 * writes nothing (ADR-0214).
 */
export async function loadSharedContactsView(
  context: DisclosureContext,
  personId: string,
): Promise<SharedContactsView | null> {
  const contacts = await getSharedContactsForOrganization(getDb(), {
    organizationId: context.organizationId,
    personId,
  });
  if (contacts.email === null && contacts.phone === null) return null;
  return {
    ...(contacts.email === null ? {} : { email: contacts.email }),
    ...(contacts.phone === null
      ? {}
      : { phone: displayPhone(contacts.phone, allowedPhoneCountries()) }),
  };
}
