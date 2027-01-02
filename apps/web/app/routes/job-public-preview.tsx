import {
  type JobExternalPublicationReadiness,
  type JobPosting,
  jobExternalPublicationReadiness,
  type PublicJobPostingView as PublicJobPostingViewDocument,
  publicJobPostingView,
} from "@matchwire/schema";
import { useTranslation } from "react-i18next";
import { externalPublishItemLabels } from "../components/job-labels";
import { PublicJobPostingView } from "../components/public-job-posting-view";
import { ButtonLink } from "../components/ui/button";
import { getInstance } from "../i18n/i18next.server";
import { loadJobPosting, viewerOrganizationName } from "../jobs.server";
import { requireFullStaff } from "../org.server";
import type { Route } from "./+types/job-public-preview";
import { missingJobRedirect } from "../jobs-notice.server";

/**
 * Staff preview of what the public job listing
 * discloses (ADR-0082). This detail page has one action
 * (return to the job brief). The body is `PublicJobPostingView` over
 * `publicJobPostingView(posting)`, the SAME component and the SAME
 * projection the anonymous public page renders, so the preview cannot show a
 * key the public page would not, nor hide one it would. Staff-only: the
 * gated posting read decides visibility, and an invisible job lands on the
 * list like every job-scoped page.
 */

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

/** Only the preview uses the current name. Publication still depends on the saved posting. */
export function publicPreviewOf(
  posting: JobPosting,
  organizationName: string,
): {
  view: PublicJobPostingViewDocument;
  readiness: JobExternalPublicationReadiness;
} {
  const view = publicJobPostingView(posting);
  view.hiringOrganization.name = organizationName;
  return {
    view,
    readiness: jobExternalPublicationReadiness(posting),
  };
}

export async function loader({ request, params, context }: Route.LoaderArgs) {
  const session = await requireFullStaff(request, context);
  const { t } = getInstance(context);
  const record = await loadJobPosting(
    { organizationId: session.organizationId },
    session.personId,
    params.jobId,
  );
  if (record === null) {
    // Missing and cross-organization are indistinguishable: back to the list,
    // which says once that the job was not found.
    throw missingJobRedirect();
  }
  const name = await viewerOrganizationName({ organizationId: record.organizationId });
  if (!name) throw missingJobRedirect();
  return { metaTitle: t("jobs:publicPreview.metaTitle"), ...publicPreviewOf(record.posting, name) };
}

export default function JobPublicPreviewPage({ loaderData, params }: Route.ComponentProps) {
  const { t } = useTranslation("jobs");
  const labels = externalPublishItemLabels(t);
  const missing = loaderData.readiness.items.filter((item) => !item.met).map((item) => item.id);
  return (
    <main className="mx-auto w-full max-w-shell p-6">
      <div className="mx-auto flex w-full max-w-shell flex-col gap-5">
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-card bg-ink-tint px-6 py-4"
          data-testid="public-preview-band"
        >
          <p className="m-0 font-semibold text-fg text-title">{t("publicPreview.heading")}</p>
          <ButtonLink
            to={`/jobs/${params.jobId}/brief`}
            variant="outline"
            data-testid="public-preview-back"
          >
            {t("publicPreview.back")}
          </ButtonLink>
        </div>
        {missing.length > 0 ? (
          <p className="m-0 text-fg-muted text-sub" data-testid="public-preview-missing">
            {t("publicPreview.missing", {
              items: missing.map((id) => labels[id]).join(t("brief.listSeparator")),
            })}
          </p>
        ) : null}
        <PublicJobPostingView view={loaderData.view} />
        <footer className="text-fg-muted text-sub" data-testid="public-preview-footer">
          {t("publicPreview.footer")}
        </footer>
      </div>
    </main>
  );
}
