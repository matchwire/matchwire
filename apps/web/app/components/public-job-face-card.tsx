import { type ReactNode, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Card } from "./ui/card";

/**
 * The stated face of a job whose recruitment is not taking anyone
 * (docs/design/decisions.md, D-084): one heading (the focus target,
 * `tabindex=-1`), one sentence, and the meta line `{title} · {company}`,
 * inside the same Card the 404 face uses. Two homes draw it, each passing its one hand in as `action`: the
 * anonymous page (410 closed / 200 noindex paused, Browse jobs → the
 * anonymous index, D-083) and the candidate's own job page (Browse other
 * jobs → the candidate's search). Nothing of the posting beyond the two
 * names reaches this component's props.
 */
export function PublicJobFaceCard({
  kind,
  title,
  organizationName,
  action,
  "data-testid": testId,
}: {
  kind: "closed" | "paused";
  title: string;
  organizationName: string;
  action?: ReactNode;
  "data-testid"?: string;
}) {
  const { t } = useTranslation("jobs");
  const heading = useRef<HTMLHeadingElement>(null);
  // The heading is where the person lands — after registration's returnTo,
  // or a fresh load — so the state is announced before anything else.
  useEffect(() => heading.current?.focus(), []);
  const stateAnnouncement =
    kind === "closed" ? t("public.face.closed.title") : t("public.face.paused.title");
  return (
    <Card padding="lg" data-testid={testId} data-face={kind}>
      <h1
        ref={heading}
        tabIndex={-1}
        className="m-0 font-bold text-fg text-page outline-none"
        data-testid="public-job-face-title"
      >
        {stateAnnouncement}
      </h1>
      <p className="m-0 mt-3 text-body text-fg-muted">{t("public.face.body")}</p>
      <p className="m-0 mt-3 text-fg-faint text-meta" data-testid="public-job-face-meta">
        {t("public.face.meta", { title, organizationName })}
      </p>
      {action !== undefined ? <div className="mt-5">{action}</div> : null}
    </Card>
  );
}
