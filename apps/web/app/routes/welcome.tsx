import { useTranslation } from "react-i18next";
import { data, Form, Link, redirect } from "react-router";
import { jobContinuationFor } from "../auth/job-continuation.server";
import { sanitizeRealmReturnTo } from "../auth/return-to.server";
import {
  consumeWelcomeClaim,
  verifyWelcomeClaim,
  welcomeClaimCookie,
} from "../auth/welcome-claim.server";
import { EntranceFrame, withReturnTo } from "../components/auth/entrance";
import {
  JobContinuationBackLink,
  JobContinuationContext,
} from "../components/auth/job-continuation-context";
import { candidateSettingsHref } from "../components/settings-params";
import { Banner } from "../components/ui/banner";
import { buttonVariants } from "../components/ui/button";
import { Card } from "../components/ui/card";
import { cn, FOCUS_RING } from "../components/ui/cn";
import { getInstance } from "../i18n/i18next.server";
import { CANDIDATE_HOME_HREF } from "../lib/candidate-home";
import { getCandidateSession } from "../session.server";
import type { Route } from "./+types/welcome";

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.metaTitle ?? "matchwire" }];
}

/**
 * The explicit new-account landing (ADR-0161): a sign-in-shaped method that
 * creates an account on first use (magic link today; the name stays
 * method-neutral so a future OAuth first registration can converge here)
 * 302s its new users onto this page, already signed in. The surface states
 * that an account was created for the SESSION's address — never a URL
 * parameter — and offers the "this wasn't me" exits (sign out / delete)
 * before the one solid continue button restores the deep link. Entrance
 * family (`EntranceFrame`, no shell, no amber tokens); the quiet signout
 * form is design rule 8's allowlisted exception — the shell menu is not a
 * surface this person has ever seen yet.
 */
export async function loader({ request, context }: Route.LoaderArgs) {
  const url = new URL(request.url);
  // The carried deep link, validated ONCE and honoured by every exit: the
  // first render's continue button, and each redirect that leaves without
  // rendering — a reload, a back-navigation, a second tab, a consumed or
  // tampered claim, an existing account holding a fresh claim. The verify
  // redirect brought the person here FROM somewhere worth restoring; the
  // second visit used to drop it onto /profile.
  const continueTo = sanitizeRealmReturnTo("candidate", url.searchParams.get("returnTo"));
  const session = await getCandidateSession(request);
  // The only doorway here is the verify redirect with its session already
  // set. A session-less deep link has nothing to explain — back to the
  // entrance, which carries the deep link (this page itself is never a
  // destination: the realm fence refuses it, so no returnTo can nest here).
  if (session === null) throw redirect(withReturnTo("/signin", continueTo));
  const { t } = getInstance(context);
  const claimed = url.searchParams.get("claim");
  const consumedClaim = await welcomeClaimCookie.parse(request.headers.get("cookie"));
  const verified = typeof claimed === "string" ? verifyWelcomeClaim(claimed) : null;
  if (
    typeof claimed !== "string" ||
    verified === null ||
    consumedClaim === claimed ||
    session.createdAt === undefined ||
    session.createdAt.getTime() < verified.issuedAt.getTime()
  ) {
    throw redirect(continueTo ?? CANDIDATE_HOME_HREF);
  }
  if (!(await consumeWelcomeClaim(claimed))) throw redirect(continueTo ?? CANDIDATE_HOME_HREF);
  return data(
    {
      email: session.email,
      continueTo: continueTo ?? CANDIDATE_HOME_HREF,
      // The job the person came from (D-082): the validated deep link names
      // it, the anonymous face judgement decides whether it may be shown.
      jobContinuation: await jobContinuationFor(continueTo),
      metaTitle: t("auth:welcome.metaTitle"),
    },
    { headers: { "Set-Cookie": await welcomeClaimCookie.serialize(claimed) } },
  );
}

export default function Welcome({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation("auth");
  const continuation = loaderData.jobContinuation ?? null;
  return (
    <EntranceFrame policyLinks={false}>
      <JobContinuationContext continuation={continuation} />
      <Card padding="lg" className="w-full">
        <Banner variant="success" data-testid="welcome-created">
          {t("welcome.created", { email: loaderData.email })}
        </Banner>
        {/* The mock's welcome lead while the job is open (D-082); the
            method-neutral explanation otherwise. */}
        <p className="mt-3 text-fg-muted text-sub" data-testid="welcome-lead">
          {continuation?.face === "public" ? t("welcome.jobLead") : t("welcome.lead")}
        </p>
        <Link
          to={loaderData.continueTo}
          className={cn(buttonVariants({ variant: "solid" }), "mt-4 w-full no-underline")}
          data-testid="welcome-continue"
        >
          {t("welcome.continue")}
        </Link>
        <Form
          method="post"
          action="/signout"
          className="mt-5 border-border-soft border-t pt-3.5 text-center"
        >
          <p className="m-0 text-fg-faint text-sub">{t("welcome.noticeLead")}</p>
          <p className="m-0 mt-1 flex items-center justify-center gap-4 text-sub">
            <button
              type="submit"
              className={cn(
                "coarse-hit-target inline-flex items-center text-fg-muted underline underline-offset-2",
                FOCUS_RING,
              )}
              data-testid="welcome-signout"
            >
              {t("welcome.signOut")}
            </button>
            <Link
              to={candidateSettingsHref("data")}
              className={cn(
                "coarse-hit-target inline-flex items-center text-fg-muted underline underline-offset-2",
                FOCUS_RING,
              )}
              data-testid="welcome-delete"
            >
              {t("welcome.delete")}
            </Link>
          </p>
        </Form>
      </Card>
      <JobContinuationBackLink continuation={continuation} />
    </EntranceFrame>
  );
}
