import { useTranslation } from "react-i18next";
import { useFetcher } from "react-router";
import { isTransportFailed } from "../../lib/transport-failure";
import { buttonVariants } from "../ui/button";
import { cn } from "../ui/cn";
import { SendFailedBanner } from "../ui/send-failed-banner";
import { OperationRow } from "./operation-row";
import { PrivacyDeleteSection } from "./privacy-delete";

/**
 * The settings modal's data tab: three operation rows — the
 * JSON Resume export, the materials-inclusive zip, and the two-step account
 * deletion. Every operation reads as label + one-line description + a verb
 * at the right end; the export verbs are document-navigation `<a>`s wearing
 * the button face (resource-route downloads, never a client <Link>). The
 * erase submit goes through a fetcher to the data resource route; success
 * redirects the whole app to `/signin` (fetcher submissions follow action
 * redirects), and the `last_admin` refusal renders in the modal with the
 * session intact.
 */
export function DataSettings({
  name,
  keepsOrganizationSeat,
  action,
}: {
  name: string;
  /** The person also holds an organization seat: the verb closes the candidate account and the enumeration says what stays. */
  keepsOrganizationSeat: boolean;
  action: string;
}) {
  const { t } = useTranslation("settings");
  const fetcher = useFetcher<{ refused?: string }>();
  const lastAdminRefused =
    fetcher.data !== undefined &&
    "refused" in fetcher.data &&
    fetcher.data.refused === "last_admin";

  return (
    <div className="space-y-8">
      <section data-testid="data-section-export">
        <h2 className="m-0 font-semibold text-fg text-section" data-testid="data-export-heading">
          {t("privacy.exportHeading")}
        </h2>
        <div className="mt-4" data-testid="data-export-content">
          <OperationRow
            label={t("privacy.exportRow.label")}
            description={t("privacy.exportRow.description")}
          >
            <a
              href="/profile/export"
              data-testid="privacy-export-link"
              className={cn(buttonVariants({ variant: "solid" }), "no-underline")}
            >
              {t("privacy.exportRow.action")}
            </a>
          </OperationRow>
          <div className="border-border-soft border-t">
            <OperationRow
              label={t("privacy.exportArchiveRow.label")}
              description={t("privacy.exportArchiveRow.description")}
            >
              <a
                href="/profile/export/archive"
                data-testid="privacy-export-archive-link"
                className={cn(buttonVariants({ variant: "solid" }), "no-underline")}
              >
                {t("privacy.exportArchiveRow.action")}
              </a>
            </OperationRow>
          </div>
        </div>
      </section>
      <section data-testid="data-section-delete">
        <h2
          className="m-0 font-semibold text-fg text-section"
          data-testid="data-account-closure-heading"
        >
          {t("privacy.accountClosureHeading")}
        </h2>
        <div className="mt-4 space-y-5" data-testid="data-delete-content">
          {/* The erase confirm cut off before the verdict: the row and its arm
              stay and are the retry (D-248); the section's own `delete-error`
              speaks only for the last-admin refusal, never both at once. */}
          {isTransportFailed(fetcher.data) ? <SendFailedBanner failed={fetcher.data} /> : null}
          <PrivacyDeleteSection
            name={name}
            keepsOrganizationSeat={keepsOrganizationSeat}
            lastAdminRefused={lastAdminRefused}
            FormComponent={fetcher.Form}
            action={action}
          />
        </div>
      </section>
    </div>
  );
}
