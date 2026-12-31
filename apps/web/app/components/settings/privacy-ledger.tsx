import type { IdentityGrantTrigger } from "@matchwire/schema";
import { useTranslation } from "react-i18next";
import { useDeviceTimeZone } from "../../lib/use-device-time-zone";
import { formatZonedDateTime } from "../../lib/zoned-time";
import type {
  ConsentHistoryView,
  ContactHistoryView,
  MaterialHistoryView,
  PrivacyLedgerEntry,
  RefusalHistoryView,
  RequestHistoryView,
} from "../../privacy-ledger.server";
import { consentVerbLabels, visibilityLevelLabels } from "../consent-labels";
import { materialKindRoomLabel } from "../material-room-section";

/**
 * The one privacy ledger, rendered compactly (one sentence per event) — the same list
 * serves the /privacy rail's latest-three slice and the /privacy/history
 * page. The rows arrive already merged and paged from the server read model
 * (`privacy-ledger.server`); this component only puts words to them, in the
 * mock's one vocabulary (D-046): a company name always in Japanese quotation marks, a material
 * name bare, and every sentence a share that actually happened. Dates
 * render in the person's effective zone (saved ?? device) with the current
 * locale; never a server zone or a fixed locale.
 */

/** Why a share opened — the four fire points plus the person's explicit answer to a share request. */
type SharedVia = IdentityGrantTrigger | "request";

const ROW_TEST_IDS: Record<PrivacyLedgerEntry["type"], string> = {
  consent: "consent-history-item",
  material: "material-history-item",
  request: "request-history-item",
  contact: "contact-history-item",
  refusal: "refusal-history-item",
};

export function PrivacyLedgerList({
  entries,
  timeZone,
  "data-testid": testId,
}: {
  /** One page of the merged newest-first ledger, as the loader served it. */
  entries: PrivacyLedgerEntry[];
  /** The person's saved IANA zone (loader-supplied) — null = device. */
  timeZone: string | null;
  "data-testid"?: string;
}) {
  const { t, i18n } = useTranslation("consent");
  const { t: ts } = useTranslation("settings");
  const levelLabels = visibilityLevelLabels(t);
  const verbLabels = consentVerbLabels(t);
  const deviceTimeZone = useDeviceTimeZone();
  const effectiveTimeZone = timeZone ?? deviceTimeZone;
  const formatDateTime = (value: string) =>
    formatZonedDateTime(new Date(value), effectiveTimeZone, i18n.language);
  // One sentence family for every shared thing — the name, a contact
  // channel, a material — differing only in its subject (D-046): the reach
  // that fired names itself, the person's own answer to a share request says
  // so, and a grant with no recorded reason simply states what was shared.
  const sharedSentence = (
    via: SharedVia | null,
    params: { date: string; organizationName: string; subject: string },
  ) => {
    switch (via) {
      case "application":
        return t("history.sharedVia.application", params);
      case "mutual_interest":
        return t("history.sharedVia.mutual_interest", params);
      case "scheduling":
        return t("history.sharedVia.scheduling", params);
      case "interview_passed":
        return t("history.sharedVia.interview_passed", params);
      case "request":
        return t("history.sharedVia.request", params);
      case null:
        return t("history.shared", params);
    }
  };
  const consentSentence = (entry: ConsentHistoryView) => {
    const date = formatDateTime(entry.occurredAt);
    const { organizationName } = entry;
    // A clock-written withdrawal tells the WHOLE closure story
    // in one sentence — a different wording from the person's own withdraw.
    if (entry.endTrigger !== null) {
      return t("history.sharingEnded", { date, organizationName });
    }
    // The name opening is a share like any other: the mock's sentence, with
    // the reach when a seam wrote it.
    if (entry.kind === "granted" && entry.level === "full") {
      return sharedSentence(entry.grantTrigger, {
        date,
        organizationName,
        subject: ts("privacy.nameLabel"),
      });
    }
    // An anonymous grant and the person's own withdrawal keep the bare-verb
    // shape (retired from the UI, still in seeded and tested history).
    const head = `${t("history.item", { date, organizationName })} ${verbLabels[entry.kind]}`;
    return entry.level !== null
      ? `${head}${t("history.levelSuffix", { level: levelLabels[entry.level] })}`
      : head;
  };
  const materialSentence = (entry: MaterialHistoryView) => {
    const label = entry.materialLabel ?? t("history.materialDeleted");
    const date = formatDateTime(entry.occurredAt);
    const organizationName = entry.organizationName ?? "";
    switch (entry.verb) {
      case "company_granted":
        return sharedSentence(entry.grantTrigger, { date, organizationName, subject: label });
      case "company_withdrawn":
        return t("history.materialCompanyWithdrawn", { date, label, organizationName });
      case "opened":
        return t("history.materialOpened", { date, label, organizationName });
      case "viewed":
        return t("history.materialViewed", { date, label, organizationName });
      case "downloaded":
        return t("history.materialDownloaded", { date, label, organizationName });
    }
  };
  // The sentence carries the ITEM, never the value (D-028).
  const contactSentence = (entry: ContactHistoryView) =>
    sharedSentence(entry.grantTrigger, {
      date: formatDateTime(entry.occurredAt),
      organizationName: entry.organizationName,
      subject:
        entry.subject === "email" ? ts("privacy.emailPermission") : ts("privacy.phonePermission"),
    });
  const requestSentence = (entry: RequestHistoryView) => {
    const kindLabel = materialKindRoomLabel(t, entry.kind);
    const kind = entry.detail === null ? kindLabel : `${kindLabel} — ${entry.detail}`;
    const date = formatDateTime(entry.occurredAt);
    const { organizationName } = entry;
    // An ask on the agreed terms has no job to name: the topic word stands
    // where the job title stands (D-061's reuse, never a literal).
    const jobTitle = entry.jobTitle ?? t("messages:thread.topicAgreedTerms");
    switch (entry.verb) {
      case "requested_adhoc":
        return t("history.materialRequestedAdhoc", { date, organizationName, jobTitle, kind });
      case "requested_declared":
        return t("history.materialRequestedDeclared", { date, organizationName, kind, jobTitle });
      case "requested_offer":
        return t("history.materialRequestedOffer", { date, organizationName, kind, jobTitle });
      case "requested_interview":
        return t("history.materialRequestedInterview", { date, organizationName, kind, jobTitle });
      case "requested_company_stage":
        return t("history.materialRequestedCompanyStage", {
          date,
          organizationName,
          kind,
          jobTitle,
        });
      case "declined":
        return t("history.materialRequestDeclined", { date, organizationName, kind });
      case "auto_answered":
        return t("history.materialRequestAutoAnswered", { date, organizationName, kind });
    }
  };
  // The designation in the person's own words at that instant;
  // a revocation is no row — the ③ list tells the present (D-046).
  const refusalSentence = (entry: RefusalHistoryView) =>
    t("history.refusalDesignated", {
      date: formatDateTime(entry.occurredAt),
      companyName: entry.companyName,
    });
  const sentence = (item: PrivacyLedgerEntry): string => {
    switch (item.type) {
      case "consent":
        return consentSentence(item.entry);
      case "material":
        return materialSentence(item.entry);
      case "request":
        return requestSentence(item.entry);
      case "contact":
        return contactSentence(item.entry);
      case "refusal":
        return refusalSentence(item.entry);
    }
  };
  return (
    <ul className="m-0 flex list-none flex-col p-0" data-testid={testId}>
      {entries.map((item) => (
        <li
          key={`${item.type}:${item.entry.id}`}
          className="wrap-anywhere border-border-soft border-t py-2 text-fg text-meta leading-relaxed first:border-t-0"
          data-testid={ROW_TEST_IDS[item.type]}
        >
          {sentence(item)}
        </li>
      ))}
    </ul>
  );
}
