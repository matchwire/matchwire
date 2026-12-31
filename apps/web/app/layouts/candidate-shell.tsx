import { Outlet, redirect, type ShouldRevalidateFunction } from "react-router";
import { candidateOnboardingLocation, candidateOnboardingReturnTo } from "../auth/return-to.server";
import { AppShell } from "../components/shell/app-shell";
import { RouteErrorContent, shellErrorTitle } from "../components/shell/route-error";
import { getFixedTForRequest } from "../i18n/i18next.server";
import { CANDIDATE_HOME_HREF } from "../lib/candidate-home";
import { outerRedirectWins } from "../lib/outer-redirect";
import { shouldRevalidateIgnoringSettings } from "../lib/settings-revalidate";
import { isTimedRereadMarked } from "../lib/timed-reread";
import { requireCandidateSession, signOutCandidateHeaders } from "../session.server";
import { isOnboardingAllowedPath, loadCandidateShellData } from "../shell.server";
import type { Route } from "./+types/candidate-shell";

/**
 * Root layout for candidate-gated pages. An unauthenticated request redirects to `/signin` through
 * `requireCandidateSession`; existing child-loader gates remain as defense in depth.
 *
 * First-run gate: an incomplete candidate requesting a path outside the onboarding allowlist
 * `{/profile, /conditions, /ready}` redirects to `/profile`, restoring the linear flow and blocking
 * server-side skips; the refused page rides along as `returnTo`, which the three steps hand on and
 * the completion lands on. Completed candidates are never redirected.
 */
export async function loader({ request }: Route.LoaderArgs) {
  const session = await requireCandidateSession(request);
  const shell = await loadCandidateShellData(session);
  if (shell === null) {
    // Person erased mid-session (`profile.tsx` precedent): restore consistency by signing out.
    throw redirect("/signin", { headers: await signOutCandidateHeaders(request) });
  }
  if (!shell.onboarded && !isOnboardingAllowedPath(new URL(request.url).pathname)) {
    throw redirect(candidateOnboardingLocation(request));
  }
  // Request-bound: the layout loader is also called bare (no middleware context).
  const t = getFixedTForRequest(request);
  return {
    shell,
    // The destination this step's URL carries, validated once here for the step
    // footers. It changes only with the query, which re-runs this loader.
    onboardingReturnTo: shell.onboarded ? null : candidateOnboardingReturnTo(request),
    errorTitles: {
      notFound: t("common:notFound.metaTitle"),
      forbidden: t("common:forbidden.metaTitle"),
      failed: t("common:error.metaTitle"),
    },
  };
}

/**
 * The tab title of the faces this layout's boundary draws — the staff shell's
 * mirror. A child's thrown 404 binds to this boundary, and `<Meta>` then reads
 * the matches only up to it — the child's own `meta` never runs — so the title
 * of every candidate error face comes from here: the face's name, in the
 * catalog's "X — matchwire" form. Without an error the child's `meta` wins and
 * this one never shows; this layout's own failure (no catalog in hand) keeps
 * the bare product name.
 */
export function meta({ loaderData, error }: Route.MetaArgs) {
  // `<Meta>` hands `null` when nothing was thrown.
  if (error === null || error === undefined || loaderData === undefined) {
    return [{ title: "matchwire" }];
  }
  return [{ title: shellErrorTitle(error, loaderData.errorTitles) }];
}

/**
 * A page below with its own `clientLoader` reads apart from this shell. When
 * both redirect, the move follows this shell's, as it does when one request
 * reads them both.
 */
export const clientMiddleware: Route.ClientMiddlewareFunction[] = [
  outerRedirectWins("layouts/candidate-shell"),
];

export default function CandidateShellLayout({ loaderData }: Route.ComponentProps) {
  return (
    <AppShell
      identity={{
        realm: "candidate",
        name: loaderData.shell.name,
        email: loaderData.shell.email,
        // Before onboarding completes, AppShell shows the three steps instead of normal navigation.
        onboarded: loaderData.shell.onboarded,
        avatarUrl: loaderData.shell.avatarUrl,
      }}
    >
      <Outlet />
    </AppShell>
  );
}

/**
 * The shell boundary renders child `throw data(t(...), { status })` errors inside shell chrome (navigation,
 * locale, and theme controls). Child errors arrive after this loader succeeds, so `loaderData` exists. If this
 * loader itself fails, render a degraded single column without AppShell instead of crashing.
 */
export function ErrorBoundary({ error, loaderData }: Route.ErrorBoundaryProps) {
  if (loaderData === undefined) {
    return <RouteErrorContent error={error} homeHref={CANDIDATE_HOME_HREF} />;
  }
  return (
    <AppShell
      identity={{
        realm: "candidate",
        name: loaderData.shell.name,
        email: loaderData.shell.email,
        onboarded: loaderData.shell.onboarded,
        // Fixed null on the error face: the initials chip needs no URL and a
        // presign is exactly the kind of read that may have just failed.
        avatarUrl: null,
      }}
    >
      <RouteErrorContent error={error} homeHref={CANDIDATE_HOME_HREF} />
    </AppShell>
  );
}

/**
 * The settings modal opens over this route: a `?settings=`-only URL move
 * (open/close/tab switch) re-runs no loader here. Neither does a page's own
 * re-read on a clock (the profile's, while a material is processing): the
 * name, the address, the onboarding step and the avatar this shell reads do
 * not move with a material's progress, and a shell read cut off there would
 * take the navigation down with it (D-295). A move, a reload and the re-read
 * behind a send read the shell as before.
 */
export const shouldRevalidate: ShouldRevalidateFunction = (args) => {
  const isOwnPassOfThePage =
    args.formMethod === undefined && args.currentUrl.href === args.nextUrl.href;
  if (isOwnPassOfThePage && isTimedRereadMarked()) return false;
  return shouldRevalidateIgnoringSettings(args);
};
