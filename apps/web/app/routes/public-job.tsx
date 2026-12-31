import { getDb, getPublicJobFace } from "@matchwire/db";
import { PUBLIC_JOB_PATH_PREFIX } from "@matchwire/schema";
import { type CSSProperties, useRef } from "react";
import { useTranslation } from "react-i18next";
import { data, isRouteErrorResponse, Link } from "react-router";
import { PolicyLinks } from "../components/policy-links";
import { PublicChrome } from "../components/public-chrome";
import { usePublicEntry } from "../components/public-entry";
import { PublicJobFaceCard } from "../components/public-job-face-card";
import { PublicJobPostingView } from "../components/public-job-posting-view";
import { RouteErrorContent } from "../components/shell/route-error";
import { ButtonLink } from "../components/ui/button";
import { Card } from "../components/ui/card";
import { cn, FOCUS_RING } from "../components/ui/cn";
import { PAIR_COLUMNS_CLASSES } from "../components/ui/pair-list";
import { getInstance } from "../i18n/i18next.server";
import { publicWebOrigin } from "../job-external-publication.server";
import { formatDate } from "../lib/intl-format";
import { pageRailHeight } from "../lib/page-rail-height";
import { usePageBarHeight } from "../lib/use-page-bar-height";
import { ForgetLostFaceSend } from "../lib/use-send-failed";
import { publicJobPage } from "../public-job.server";
import type { Route } from "./+types/public-job";

/**
 * The anonymous public page of ONE job — `/public/jobs/:jobId` (ADR-0082).
 * Detail page with one action, drawn from the single public model
 * (`getPublicJobPublication`, shaped by `public-job.server.ts`): the body is the same `PublicJobPostingView`
 * over the same allowlisted view the employer's public preview
 * renders, and the `<head>`'s Google JobPosting JSON-LD, self canonical and
 * OG card are projected from that same model in the same response — so the
 * wage, the locations and the deadline a crawler reads cannot differ from
 * what a person reads.
 *
 * No session is read or written, no exposure is logged, nothing is cached
 * (`no-store` until the delivery ledger arrives): a signed-in
 * candidate and a crawler receive byte-identical HTML for one locale. The
 * action invites registration to consider the job → `/signin` with a
 * returnTo built from the VERIFIED job id, landing on the candidate's own
 * `/search/:jobId` where interest is a deliberate, separate act (canon §3).
 *
 * The ONE judgement `getPublicJobFace` (ADR-0234) answers four ways, and
 * the route answers each in HTTP: `absent` (a missing or malformed id, a
 * draft, no or withdrawn permission, content short of the seven items) is
 * one 404 face with no title, name, contact or reason; `closed` (the seat
 * filled or closed, or the deadline reached) is a 410 whose body is the
 * mock's two-line face with the title and the company name and nothing
 * else — no canonical, no OG, no JSON-LD; `paused` (taken off the
 * market after permission, or the seat on hold) is the same face at 200 with
 * `noindex` in the response header and the head; `public` is the model.
 * The three faces that are not the model carry the mock's one hand,
 * Find jobs links to the anonymous index `/public/jobs` (D-083) — the way to
 * the jobs that ARE listed, with no returnTo, since no job was verified.
 */

/** Cookie-free identity: the route declares it owns the social card so the root omits its static one. */
export const handle = { ownsSocialMeta: true };

/**
 * The calendar zone of the three stated dates. Policy version 1 is the
 * Japan cohort (every work location in Japan, `japan_work_location`), and
 * the employer entered the listing date and the deadline as calendar days
 * — so the public page states them as Japanese calendar days, the same on
 * the server, after hydration and without JavaScript. The device zone hook
 * would render UTC on the server (a day early for a JST midnight) and flip
 * after hydration; a stated date must not flicker.
 */
export const PUBLIC_JOB_DATE_TIME_ZONE = "Asia/Tokyo";

/** The two stated arms' body: the face, the two names, and the document title the loader localized. */
export interface PublicJobStatedBody {
  face: "closed" | "paused";
  title: string;
  organizationName: string;
  /** `{heading} | matchwire` — computed in the loader because `meta` has no translator. */
  documentTitle: string;
}

export async function loader({ request, params, context }: Route.LoaderArgs) {
  const face = await getPublicJobFace(getDb(), params.jobId);
  // One 404 for every absent switch: the boundary below draws the same face.
  if (face.kind === "absent") throw data(null, { status: 404 });
  if (face.kind === "public") {
    return publicJobPage(face.publication, { origin: publicWebOrigin(request) });
  }
  const { t } = getInstance(context);
  const heading =
    face.kind === "closed"
      ? t("jobs:public.face.closed.title")
      : t("jobs:public.face.paused.title");
  const stated: PublicJobStatedBody = {
    face: face.kind,
    title: face.title,
    organizationName: face.organizationName,
    documentTitle: `${heading} | matchwire`,
  };
  // 410: the recruitment ended — the boundary draws the face, no markup at all.
  if (face.kind === "closed") throw data(stated, { status: 410 });
  // 200 noindex: the recruitment stands but takes nobody now.
  return data(stated, { headers: { "X-Robots-Tag": "noindex" } });
}

/**
 * No cache anywhere — a close, a withdrawal or a reached deadline is the new
 * answer on the next GET (the outbox tells the search engines, the page
 * never waits for it). The paused arm adds the `X-Robots-Tag` its loader set.
 */
export function headers({ loaderHeaders }: Route.HeadersArgs) {
  const robots = loaderHeaders.get("X-Robots-Tag");
  return {
    "Cache-Control": "no-store",
    ...(robots === null ? {} : { "X-Robots-Tag": robots }),
  };
}

export function meta({ loaderData, error }: Route.MetaArgs) {
  // The 410 face: the localized heading alone — no canonical, OG or JSON-LD.
  if (isRouteErrorResponse(error) && error.status === 410) {
    return [{ title: (error.data as PublicJobStatedBody).documentTitle }];
  }
  if (loaderData === undefined) return [{ title: "404 | matchwire" }];
  if ("face" in loaderData) {
    return [{ title: loaderData.documentTitle }, { name: "robots", content: "noindex" }];
  }
  const { head, canonicalUrl } = loaderData;
  return [
    { title: head.title },
    { tagName: "link", rel: "canonical", href: canonicalUrl },
    { name: "description", content: head.description },
    { property: "og:title", content: loaderData.model.view.title },
    { property: "og:description", content: head.description },
    { property: "og:url", content: canonicalUrl },
    ...(head.jsonLd === null ? [] : [{ "script:ld+json": head.jsonLd }]),
  ];
}

/** The stated face inside the public chrome: the same vessel as the 404, the one hand to the index. */
function StatedFace({ body }: { body: PublicJobStatedBody }) {
  const { t } = useTranslation("jobs");
  const entry = usePublicEntry(body.face);
  return (
    <PublicChrome entry={entry} signInHref="/signin">
      <main className="mx-auto w-full max-w-shell p-6">
        <div className="mx-auto w-full max-w-shell">
          <PublicJobFaceCard
            kind={body.face}
            title={body.title}
            organizationName={body.organizationName}
            data-testid={`public-job-${body.face}`}
            action={
              <ButtonLink
                to={PUBLIC_JOB_PATH_PREFIX}
                variant="solid"
                {...entry.link("browse")}
                data-testid="public-job-face-browse"
              >
                {t("public.face.find")}
              </ButtonLink>
            }
          />
        </div>
      </main>
    </PublicChrome>
  );
}

export default function PublicJobPage({ loaderData }: Route.ComponentProps) {
  return "face" in loaderData ? (
    <StatedFace body={loaderData} />
  ) : (
    <PublicJobPosting loaderData={loaderData} />
  );
}

function PublicJobPosting({
  loaderData,
}: {
  loaderData: Exclude<Route.ComponentProps["loaderData"], PublicJobStatedBody>;
}) {
  const { t, i18n } = useTranslation("jobs");
  const mobileAction = useRef<HTMLDivElement>(null);
  usePageBarHeight(mobileAction, "bottom");
  const { model, ctaHref } = loaderData;
  const entry = usePublicEntry("public", model.jobId);
  const date = (iso: string) =>
    formatDate(new Date(iso), PUBLIC_JOB_DATE_TIME_ZONE, i18n.language, { dateStyle: "long" });
  return (
    <PublicChrome entry={entry} signInHref={ctaHref} policyLinks={false}>
      <main className="mx-auto w-full max-w-shell p-6 pb-28 md:pb-6">
        <div className="mx-auto w-full max-w-shell">
          <div
            className="grid items-start gap-6 md:grid-cols-(--public-cols)"
            style={{ "--public-cols": "minmax(0,1fr) 360px" } as CSSProperties}
          >
            <PublicJobPostingView view={model.view} />
            <aside
              ref={pageRailHeight}
              className="flex flex-col gap-4 md:page-rail"
              data-testid="public-job-rail"
            >
              <Card padding="lg">
                <h2 className="m-0 font-semibold text-fg text-section">
                  {t("public.rail.heading")}
                </h2>
                <p className="m-0 mt-3 text-fg-muted text-meta">{t("public.rail.lead")}</p>
                {/* The rail's primary hides below md: the fixed band carries the same hand there. */}
                <ButtonLink
                  to={ctaHref}
                  reloadDocument
                  rel="noreferrer"
                  variant="solid"
                  className="mt-5 hidden w-full md:inline-flex"
                  {...entry.link("consider")}
                  data-testid="public-job-cta"
                >
                  {t("public.cta")}
                </ButtonLink>
                <p className="m-0 mt-2 text-fg-faint text-sub">{t("public.rail.free")}</p>
                <p className="m-0 mt-3 text-meta">
                  <Link
                    to={ctaHref}
                    reloadDocument
                    rel="noreferrer"
                    className={cn(
                      "coarse-hit-target inline-flex items-center text-wire-text underline underline-offset-4",
                      FOCUS_RING,
                    )}
                    {...entry.link("existing")}
                    data-testid="public-job-signin"
                  >
                    {t("public.rail.existing")}
                  </Link>
                </p>
                <dl
                  className={cn(
                    "m-0 mt-5 grid gap-x-4 gap-y-1.5 border-border-soft border-t pt-4 text-sub",
                    PAIR_COLUMNS_CLASSES,
                  )}
                  data-testid="public-job-validity"
                >
                  <dt className="col-span-1 text-fg-muted">
                    {t("public.validity.originalPublishedAt")}
                  </dt>
                  <dd
                    className="col-span-2 m-0 text-fg"
                    data-testid="public-job-original-published-at"
                  >
                    {date(model.originalPublishedAt)}
                  </dd>
                  <dt className="col-span-1 text-fg-muted">
                    {t("public.validity.postingUpdatedAt")}
                  </dt>
                  <dd
                    className="col-span-2 m-0 text-fg"
                    data-testid="public-job-posting-updated-at"
                  >
                    {date(model.postingUpdatedAt)}
                  </dd>
                  <dt className="col-span-1 text-fg-muted">{t("public.validity.validThrough")}</dt>
                  <dd className="col-span-2 m-0 text-fg" data-testid="public-job-valid-through">
                    {date(model.validThrough)}
                  </dd>
                </dl>
              </Card>
            </aside>
          </div>
          <footer className="mt-8 mb-2 text-fg-faint text-sub" data-testid="public-job-footer">
            {t("publicPreview.footer")}
            {/* Inside `<main>`: its bottom padding keeps them clear of the fixed band. */}
            <PolicyLinks className="mt-3" />
          </footer>
        </div>
      </main>
      {/* The mock's `mobile-action` band: below md the same hand stays within reach. */}
      <div
        ref={mobileAction}
        className="page-pinned-bar fixed inset-x-0 bottom-0 border-border-soft border-t bg-surface md:hidden"
        data-testid="public-job-mobile-action"
      >
        <div className="mx-auto w-full max-w-shell px-6 py-3">
          <ButtonLink
            to={ctaHref}
            reloadDocument
            rel="noreferrer"
            variant="solid"
            className="w-full"
            {...entry.link("considerMobile")}
            data-testid="public-job-cta-mobile"
          >
            {t("public.cta")}
          </ButtonLink>
        </div>
      </div>
    </PublicChrome>
  );
}

/**
 * The two thrown faces inside the public chrome: the 410 closed face (the
 * mock's closed listing, title and company name only) and the one 404 face (the
 * mock's missing URL: no title, no name, no contact, no reason) — each
 * with the mock's one hand to the anonymous index, and the chrome's door
 * without a returnTo, because no job was verified for the person to return
 * to. Anything else falls to the shared route-error content. Every face
 * here carries the boundary's resident, as that content does (D-248).
 */
export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  if (isRouteErrorResponse(error) && error.status === 410) {
    return (
      <>
        <ForgetLostFaceSend />
        <StatedFace body={error.data as PublicJobStatedBody} />
      </>
    );
  }
  if (!isRouteErrorResponse(error) || error.status !== 404) {
    return <RouteErrorContent error={error} />;
  }
  return <AbsentFace />;
}

function AbsentFace() {
  const { t } = useTranslation("jobs");
  const entry = usePublicEntry("absent");
  return (
    <PublicChrome entry={entry} signInHref="/signin">
      <ForgetLostFaceSend />
      <main className="mx-auto w-full max-w-shell p-6">
        <div className="mx-auto w-full max-w-shell">
          <Card padding="lg" data-testid="public-job-not-found">
            <h1 tabIndex={-1} className="m-0 font-bold text-fg text-page outline-none">
              {t("public.notFound.title")}
            </h1>
            <p className="m-0 mt-3 text-body text-fg-muted">{t("public.notFound.body")}</p>
            <div className="mt-5">
              <ButtonLink
                to={PUBLIC_JOB_PATH_PREFIX}
                variant="solid"
                {...entry.link("browse")}
                data-testid="public-job-not-found-browse"
              >
                {t("public.face.find")}
              </ButtonLink>
            </div>
          </Card>
        </div>
      </main>
    </PublicChrome>
  );
}
