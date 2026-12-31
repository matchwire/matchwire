import { Outlet, redirect, type ShouldRevalidateFunction } from "react-router";
import { staffFirstRunLocation, staffFirstRunReturnTo } from "../auth/return-to.server";
import { AppShell } from "../components/shell/app-shell";
import { RouteErrorContent, shellErrorTitle } from "../components/shell/route-error";
import { getFixedTForRequest } from "../i18n/i18next.server";
import { isArmedAckRefreshPass, isSelectionOnlyChange } from "../lib/selection-revalidate";
import { isOverlayOnlyMove } from "../lib/overlay-revalidate";
import {
  isStaffOnboardingAllowedPath,
  loadStaffShellData,
  staffOnboardingStartPath,
} from "../shell.server";
import { requireStaffSession } from "../staff-session.server";
import { keepThroughTimedReread } from "../lib/timed-reread";
import { outerRedirectWins } from "../lib/outer-redirect";
import type { Route } from "./+types/staff-shell";
import { STAFF_HOME_HREF } from "../lib/staff-home";
import { isTransportFailed } from "../lib/transport-failure";

/**
 * Revalidate the latest count whenever navigation occurs with open decisions pending. React Router does not
 * revalidate a pathless layout during SPA transitions when params and search are unchanged, so without this
 * explicit opt-in the badge would freeze until a document load. Two exceptions: a move that changes only the
 * selection layer (`?panel=`/`?selected=`) — nothing happened, so the badge has nothing new to say,
 * and the panel walk must fuel no loader run; and a move that changes only what is laid over the page
 * (`isOverlayOnlyMove`: the staff settings modal's open/close/tab switch, `?settings=`; the evaluation
 * page's details panel opened, closed or handed another person, `?open=`) — overlay state, never page state, so it
 * fuels no loader either, and with the line down the overlay still opens and closes over the page (D-295).
 * Submissions keep the opt-in (a decision changes the count) — and so does the panel kernel's armed post-ack
 * refresh (identical URLs), which replaces the action revalidation an ack navigation aborted: an in-panel
 * decision on a hosted list must move this badge too. An identical-URL consult is never an overlay move — it is
 * a `useRevalidator` pass owned by the armed-ack judgment below.
 */
export const shouldRevalidate: ShouldRevalidateFunction = (args) => {
  // A submission whose transport failed reached no verdict: the server's
  // state is what it was, and in an outage the re-read would fail too and
  // replace this whole shell — the face below keeps the failure instead.
  if (args.formMethod !== undefined) return !isTransportFailed(args.actionResult);
  if (isOverlayOnlyMove(args.currentUrl, args.nextUrl)) return false;
  if (isSelectionOnlyChange(args.currentUrl, args.nextUrl)) {
    return isArmedAckRefreshPass(args.currentUrl, args.nextUrl);
  }
  return true;
};

/**
 * Root layout for staff-gated pages. Do not enforce 2FA or first-password-change here: the account-state gates
 * live in each child loader and redirect to the shell-less `/org/onboarding`, so enforcing at the layout too
 * would only double-gate every child. The layout asserts the session exists; child loaders own the gates.
 *
 * First-run gate (the candidate-shell mirror): a not-yet-onboarded member requesting a path
 * outside their onboarding allowlist (admin: `/company`, `/company/tell`, `/org/ready`; others:
 * `/org/ready`) redirects to their first step, restoring the linear flow and blocking server-side
 * skips; the refused page rides along as `returnTo`, which the admin's company step hands on
 * and the `/org/ready` completion lands on. Onboarded members are never redirected.
 */
export async function loader({ request }: Route.LoaderArgs) {
  const session = await requireStaffSession(request, {
    skipTwoFactorGate: true,
    skipPasswordChangeGate: true,
  });
  const shell = await loadStaffShellData(session);
  if (
    !shell.onboarded &&
    !isStaffOnboardingAllowedPath(new URL(request.url).pathname, shell.isAdmin)
  ) {
    throw redirect(staffFirstRunLocation(staffOnboardingStartPath(shell.isAdmin), request));
  }
  // Request-bound: the layout loader is also called bare (no middleware context).
  const t = getFixedTForRequest(request);
  return {
    shell,
    // The destination this step's URL carries, validated once here for the
    // company step's links. It changes only with the query, which re-runs
    // this loader.
    onboardingReturnTo: shell.onboarded ? null : staffFirstRunReturnTo(request),
    errorTitles: {
      notFound: t("common:notFound.metaTitle"),
      forbidden: t("common:forbidden.metaTitle"),
      failed: t("common:error.metaTitle"),
    },
  };
}

/**
 * The tab title of the faces this layout's boundary draws. A child's thrown
 * 403/404 binds to this boundary, and `<Meta>` then reads the matches only up
 * to it — the child's own `meta` never runs — so the title of every staff
 * error face comes from here: the face's name, in the catalog's
 * "X — matchwire" form. Without an error the child's `meta` wins and this
 * one never shows; a child without `meta` (and this layout's own failure,
 * which has no catalog in hand) keeps the bare product name.
 */
export function meta({ loaderData, error }: Route.MetaArgs) {
  // `<Meta>` hands `null` when nothing was thrown.
  if (error === null || error === undefined || loaderData === undefined) {
    return [{ title: "matchwire" }];
  }
  return [{ title: shellErrorTitle(error, loaderData.errorTitles) }];
}

/**
 * The clock's re-read of a page inside this shell reads the shell too (the
 * badge moves with the cards). Cut off before the server's answer, it leaves
 * the shell as it is (D-295); every other failed read is thrown on as it came.
 */
export async function clientLoader({ request, serverLoader }: Route.ClientLoaderArgs) {
  return keepThroughTimedReread(["layouts/staff-shell"], request, serverLoader);
}

/**
 * This shell's own read travels apart from its page's (the `clientLoader`
 * above). When both redirect, the move follows this shell's, as it does when
 * one request reads them both.
 */
export const clientMiddleware: Route.ClientMiddlewareFunction[] = [
  outerRedirectWins("layouts/staff-shell"),
];

export default function StaffShellLayout({ loaderData }: Route.ComponentProps) {
  return (
    <AppShell identity={{ realm: "staff", ...loaderData.shell }}>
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
    return <RouteErrorContent error={error} homeHref={STAFF_HOME_HREF} />;
  }
  return (
    <AppShell identity={{ realm: "staff", ...loaderData.shell }}>
      <RouteErrorContent error={error} homeHref={STAFF_HOME_HREF} />
    </AppShell>
  );
}
