import {
  type ContactShareEntry,
  getContactSharesForPerson,
  getDb,
  getDisclosurePoliciesForPerson,
  getMaterialPrivacySummaryForPerson,
  getOwnContactChannels,
  listMaterialConsentHistoryForPerson,
  type MaterialConsentHistoryEntry,
  type MaterialPrivacySummaryEntry,
  type OwnContactChannels,
  readIdentityRecordsForPairs,
} from "@matchwire/db";
import {
  type ContactSubject,
  type DisclosurePolicy,
  type DisclosureSubject,
  type IdentityRecordForPair,
  mutualOpensName,
} from "@matchwire/schema";

type Access = "open" | "opens" | "private" | "stopped" | "unknown";
type Channel = Access | "unavailable" | "grantedUnavailable";

export interface InterestPreview {
  name: Access;
  email: Channel;
  phone: Channel;
  documents: { materialId: string; label: string; access: Access | "deferred" }[] | null;
}

type Policies = Record<DisclosureSubject, DisclosurePolicy> | null;
type Facts = {
  channels: OwnContactChannels;
  shares: Pick<ContactShareEntry, "organizationId" | "subject">[] | null;
  materials: Pick<MaterialPrivacySummaryEntry, "materialId" | "label" | "policy">[] | null;
  history:
    | Pick<
        MaterialConsentHistoryEntry,
        "materialId" | "granteeOrganizationId" | "kind" | "endTrigger"
      >[]
    | null;
};

function nameAccess(policies: Policies, record: IdentityRecordForPair | undefined): Access {
  if (record === "full") return "open";
  if (record === "withdrawn") return "stopped";
  if (policies === null || record === undefined) return "unknown";
  return mutualOpensName(policies.identity, record) ? "opens" : "private";
}

export function previewForCompany(
  organizationId: string,
  policies: Policies,
  record: IdentityRecordForPair | undefined,
  { channels, shares, materials, history }: Facts,
): InterestPreview {
  const name = nameAccess(policies, record);
  function contact(subject: ContactSubject): Channel {
    if (shares === null) return "unknown";
    const granted = shares.some(
      (row) => row.organizationId === organizationId && row.subject === subject,
    );
    if (channels[subject] === null) return granted ? "grantedUnavailable" : "unavailable";
    if (granted) return "open";
    if (policies === null) return "unknown";
    return policies[subject] === "on_match" ? "opens" : "private";
  }

  // The history is newest first. A timed closure re-arms automatic sharing.
  const latest = new Map<string, NonNullable<Facts["history"]>[number]>();
  for (const event of history ?? []) {
    if (event.granteeOrganizationId === organizationId && !latest.has(event.materialId)) {
      latest.set(event.materialId, event);
    }
  }
  function documentAccess(id: string, policy: DisclosurePolicy) {
    if (history === null) return "unknown";
    const event = latest.get(id);
    if (event?.kind === "company_withdrawn" && event.endTrigger === null) return "stopped";
    const granted = event?.kind === "company_granted";
    if (name === "unknown") return "unknown";
    if (name !== "open" && name !== "opens") return granted ? "deferred" : "private";
    if (granted && name === "open") return "open";
    return granted || policy === "on_match" ? "opens" : "private";
  }
  return {
    name,
    email: contact("email"),
    phone: contact("phone"),
    documents:
      materials?.map(({ materialId, label, policy }) => ({
        materialId,
        label,
        access: documentAccess(materialId, policy),
      })) ?? null,
  };
}

/** Terms need only the name line. Only jobs get a preview, once per company. */
export async function loadInterestPreviews(
  personId: string,
  jobs: readonly string[],
  terms: readonly string[] = [],
) {
  const organizationIds = [...new Set([...jobs, ...terms])];
  if (!organizationIds.length) return { mutualOpensByOrganization: null, interestPreviews: null };
  return getDb().transaction(
    async (tx) => {
      const policies = await getDisclosurePoliciesForPerson(tx, personId);
      const records = await readIdentityRecordsForPairs(tx, { personId, organizationIds });
      const mutualOpensByOrganization = Object.fromEntries(
        organizationIds.map((id) => [id, nameAccess(policies, records.get(id)) === "opens"]),
      );
      if (!jobs.length) return { mutualOpensByOrganization, interestPreviews: null };
      const facts = {
        channels: await getOwnContactChannels(tx, personId),
        shares: await getContactSharesForPerson(tx, personId),
        materials: await getMaterialPrivacySummaryForPerson(tx, personId),
        history: await listMaterialConsentHistoryForPerson(tx, personId),
      };
      const interestPreviews = Object.fromEntries(
        [...new Set(jobs)].map((id) => [
          id,
          previewForCompany(id, policies, records.get(id), facts),
        ]),
      );
      return { mutualOpensByOrganization, interestPreviews };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
