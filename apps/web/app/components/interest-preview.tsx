import { useTranslation } from "react-i18next";
import type { InterestPreview as Preview } from "../interest-preview.server";
import { Disclosure, DisclosureContent, DisclosureTrigger } from "./ui/disclosure";

type PreviewProps = {
  company: string;
  proposal: boolean;
  /** The person withdrew from the job's selection and can show interest again. */
  renewal?: boolean;
  preview: Preview | undefined;
};

export function InterestPreview(props: PreviewProps) {
  return (
    <div className="mt-3 space-y-1">
      <InterestSummary {...props} />
      <InterestDetails renewal={props.renewal} preview={props.preview} />
    </div>
  );
}

export function InterestSummary({
  company,
  proposal,
  renewal = false,
  preview,
  id,
}: PreviewProps & { id?: string }) {
  const { t } = useTranslation("decisions");
  const email = preview?.email === "opens";
  const phone = preview?.phone === "opens";
  return (
    <div id={id} className="space-y-1 text-fg-muted text-meta">
      <p className="wrap-anywhere text-fg">
        {t(renewal ? "preview.renewal" : proposal ? "preview.proposal" : "preview.apply", {
          company,
        })}
      </p>
      <p>{t("preview.note")}</p>
      {email || phone ? (
        <p className="font-medium text-fg">
          {renewal
            ? t(
                email && phone
                  ? "preview.renewalShareBoth"
                  : email
                    ? "preview.renewalShareEmail"
                    : "preview.renewalSharePhone",
              )
            : t(
                email && phone
                  ? "preview.shareBoth"
                  : email
                    ? "preview.shareEmail"
                    : "preview.sharePhone",
              )}
        </p>
      ) : null}
    </div>
  );
}

export function InterestDetails({
  renewal = false,
  preview,
  summaryId,
}: {
  renewal?: boolean;
  preview: Preview | undefined;
  summaryId?: string;
}) {
  const { t } = useTranslation("decisions");
  const accessLabels = {
    deferred: t("preview.access.deferred"),
    grantedUnavailable: t("preview.access.grantedUnavailable"),
    open: t("preview.access.open"),
    opens: t(renewal ? "preview.access.opensOnRenewal" : "preview.access.opens"),
    private: t("preview.access.private"),
    stopped: t("preview.access.stopped"),
    unavailable: t("preview.access.unavailable"),
    unknown: t("preview.access.unknown"),
  };
  const documents = preview?.documents;
  return (
    <Disclosure
      className="text-fg-muted text-meta"
      onOpenChange={(open) => {
        // An expanded rail can stop sticking. Keep the summary and the start
        // of the details in view without moving focus away from the trigger.
        if (open && summaryId) {
          document.getElementById(summaryId)?.scrollIntoView({ block: "nearest" });
        }
      }}
    >
      <DisclosureTrigger className="text-left [@media(scripting:none)]:hidden">
        {t("preview.details")}
      </DisclosureTrigger>
      <DisclosureContent
        forceMount
        className="mt-2 space-y-2 [@media(scripting:enabled)]:data-[state=closed]:hidden"
      >
        <p>{t(renewal ? "preview.renewalConditions" : "preview.conditions")}</p>
        <dl className="space-y-1">
          {(["name", "email", "phone"] as const).map((subject) => (
            <div key={subject} className="flex flex-wrap justify-between gap-x-3">
              <dt className="text-fg">{t(`settings:privacy.${subject}Label`)}</dt>
              <dd>{accessLabels[preview?.[subject] ?? "unknown"]}</dd>
            </div>
          ))}
          {documents?.map(({ materialId, label, access }) => (
            <div key={materialId} className="flex flex-wrap justify-between gap-x-3">
              <dt className="wrap-anywhere text-fg">{label}</dt>
              <dd>{accessLabels[access]}</dd>
            </div>
          ))}
        </dl>
        <p>
          {t(
            !documents
              ? "preview.unknownDocuments"
              : documents.length
                ? "preview.documents"
                : "preview.empty",
          )}
        </p>
        <p>{t("preview.contacts")}</p>
        <p>{t(renewal ? "preview.renewalChat" : "preview.chat")}</p>
        <p>{t("preview.save")}</p>
      </DisclosureContent>
    </Disclosure>
  );
}
