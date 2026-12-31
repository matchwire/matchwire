import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import type { JobContinuation } from "../../auth/job-continuation.server";
import { STANDALONE_LINK_CLASSES } from "../ui/cn";

/**
 * The entrance's job context (D-082, the approved mock's `context()`): a
 * quiet lead, the job title in bold and the company name, behind a 2px
 * `wire` rule on the left — between the brand lockup and the card, on every
 * candidate entrance surface reached from a public job. Only the `public`
 * face draws it (the mock shows it while the job is open); the stopped
 * faces keep the back link below and nothing else. §10: the lead and the
 * company name on the `sub` step, the title on the body step — no new size.
 */
export function JobContinuationContext({ continuation }: { continuation: JobContinuation | null }) {
  const { t } = useTranslation("auth");
  if (continuation === null || continuation.face !== "public") return null;
  return (
    <div className="w-full border-wire border-l-2 pl-4" data-testid="job-continuation-context">
      <p className="m-0 text-fg-muted text-sub">{t("continuation.lead")}</p>
      <p className="m-0 mt-1 font-semibold text-body text-fg" data-testid="job-continuation-title">
        {continuation.title}
      </p>
      <p className="m-0 text-fg-muted text-sub" data-testid="job-continuation-organization">
        {continuation.organizationName}
      </p>
    </div>
  );
}

/**
 * The link below the card returns to the public job page. Only
 * `public`, `closed` and `paused` have an anonymous page (D-079 / D-084).
 */
export function JobContinuationBackLink({
  continuation,
}: {
  continuation: JobContinuation | null;
}) {
  const { t } = useTranslation("auth");
  if (continuation === null) return null;
  return (
    <p className="m-0 text-sub">
      <Link
        to={continuation.publicHref}
        reloadDocument
        rel="noreferrer"
        className={STANDALONE_LINK_CLASSES}
        data-testid="job-continuation-back"
      >
        {t("continuation.back")}
      </Link>
    </p>
  );
}
