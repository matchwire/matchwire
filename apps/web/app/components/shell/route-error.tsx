import * as Sentry from "@sentry/react-router";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { isRouteErrorResponse, Link, useLocation } from "react-router";
import { ForgetLostFaceSend } from "../../lib/use-send-failed";
import { ButtonLink } from "../ui/button";
import { cn, FOCUS_RING } from "../ui/cn";

/**
 * Shared route-error content for both shell layouts and the root boundary.
 * Loaders and actions throw `data(t(...), { status })`; `error.data` is already
 * localized by the request-scoped i18next instance, so rendering does not
 * depend on a client catalog.
 *
 * - Expected route responses are not sent to Sentry. This single component
 *   captures only unexpected non-route errors, preventing duplicate reports.
 * - Root-loader failure initializes an empty catalog, so fallback copy uses
 *   `defaultValue` to prevent raw key exposure (ADR-0099).
 * - The face is `ErrorFace` below; a 404 is headed by its title, never the
 *   bare status number.
 * - `as` defaults to the page's `<main>`. Nested boundaries use `section` when
 *   a parent already owns `<main>`, preserving one main landmark per page.
 * - A 5xx route response and a non-route `Error` are failures to load the
 *   page, not the server's verdict: the copy says so and a second hand
 *   reloads the current URL as a document (the server renders it afresh;
 *   works as a plain `<a>` without JS). A 4xx is the server's settled
 *   answer — reloading would only return here — so it keeps the one hand.
 *   A 5xx's `data` is never read: the app returns 5xx data, never throws it,
 *   so a string there is a transport body (a proxy page), not localized copy.
 *   Writes that fail in transport never reach a boundary — the route's
 *   `clientAction` keeps them in the face (design README §8).
 * - The face this content replaced went with what was typed in it, so the
 *   page's cut-off send is forgotten while this is on screen
 *   (`ForgetLostFaceSend`, D-248).
 */
export function RouteErrorContent({
  error,
  as = "main",
  homeHref = "/",
}: {
  error: unknown;
  as?: "main" | "section";
  /** Where "Back to home" leads. Each shell passes its own realm's home constant (ADR-0240). */
  homeHref?: string;
}) {
  const { t } = useTranslation("common");
  const location = useLocation();
  let title = t("error.title", { defaultValue: "Error" });
  let message = t("error.message", { defaultValue: "An unexpected error occurred." });
  let stack: string | undefined;
  const loadFailed = t("error.loadFailed", {
    defaultValue: "The page could not be loaded. Check your connection and try again.",
  });
  let reloadable = false;
  let ask: string | undefined;

  if (isRouteErrorResponse(error)) {
    if (error.status >= 500) {
      reloadable = true;
      message = loadFailed;
    } else {
      if (error.status === 403) {
        // A refusal names itself and says who can open the page; the gate's
        // own sentence (below) says what the viewer's role cannot open.
        title = t("forbidden.title", { defaultValue: "No access" });
        ask = t("forbidden.askAdmin", {
          defaultValue: "If you need to open it, ask your organization's admin.",
        });
      }
      if (error.status === 404) {
        title = t("notFound.title", { defaultValue: "Page not found" });
        message = t("notFound.message", {
          defaultValue: "The requested page could not be found.",
        });
      }
      // Server-localized thrown copy has highest priority.
      if (typeof error.data === "string" && error.data !== "") {
        message = error.data;
      }
    }
  } else if (error instanceof Error) {
    // Report only unexpected non-HTTP errors; this is a no-op without a DSN.
    Sentry.captureException(error);
    reloadable = true;
    message = loadFailed;
    if (import.meta.env.DEV) {
      stack = error.stack;
    }
  }

  return (
    <>
      <ForgetLostFaceSend />
      <ErrorFace
        as={as}
        heading={title}
        message={message}
        {...(ask !== undefined && { ask })}
        // Avoid a dead end by returning home. The default `/` serves the
        // realm-less boundaries only; each shell passes its own home — the
        // candidate shell `CANDIDATE_HOME_HREF`, the staff shell
        // `STAFF_HOME_HREF` (ADR-0240).
        links={[{ to: homeHref, label: t("error.backHome", { defaultValue: "Back to home" }) }]}
        // path + search, never the hash: an anchor to the current URL WITH its
        // fragment is a same-document fragment navigation, which never reloads;
        // without one the browser fetches the document again.
        {...(reloadable && {
          reload: {
            to: `${location.pathname}${location.search}`,
            label: t("error.reload", { defaultValue: "Reload" }),
          },
        })}
      >
        {stack !== undefined ? (
          <pre className="m-0 overflow-x-auto text-left text-fg-muted text-sub">
            <code>{stack}</code>
          </pre>
        ) : null}
      </ErrorFace>
    </>
  );
}

/**
 * The tab titles of the faces a shell boundary draws, read from the catalog
 * by the shell's loader (`meta` holds no request, so the loader carries them).
 */
export type ShellErrorTitles = { notFound: string; forbidden: string; failed: string };

/**
 * The tab title of the face `RouteErrorContent` draws for `error` — the same
 * status arms as its heading, kept in this one file so the title and the
 * heading are read off one status: a 404 and a 403 name themselves, and
 * everything else (another 4xx, a 5xx, a non-route error) is a failure to
 * load the page.
 */
export function shellErrorTitle(error: unknown, titles: ShellErrorTitles): string {
  if (isRouteErrorResponse(error)) {
    if (error.status === 404) return titles.notFound;
    if (error.status === 403) return titles.forbidden;
  }
  return titles.failed;
}

/** One way back from an error face: a plain link, never a button (§8). */
export type ErrorFaceLink = { to: string; label: string; testId?: string };

/**
 * The one face every "this page cannot be shown" state draws — the route
 * boundaries' 4xx/5xx and the in-page not-found and forbidden faces alike:
 * a heading that names what happened (a title, never a sentence), the
 * sentence that explains it, who to ask when asking can help, and at least
 * one way back the viewer's role can open. The reload, where offered, is the face's one button; the ways
 * back stay visually neutral links, each on a box a coarse pointer grows to
 * 44×44 without changing the face.
 */
export function ErrorFace({
  heading,
  message,
  messageTestId,
  ask,
  askTestId,
  links,
  reload,
  children,
  as: Container = "main",
  testId,
}: {
  heading: string;
  message: string;
  messageTestId?: string;
  /** Who to ask, when asking someone can open the page. */
  ask?: string;
  askTestId?: string;
  links: readonly ErrorFaceLink[];
  /** A document reload of the current URL (failures to load only). */
  reload?: { to: string; label: string };
  /** Face-specific furniture between the copy and the ways back. */
  children?: ReactNode;
  as?: "main" | "section";
  testId?: string;
}) {
  return (
    <Container
      className="mx-auto flex max-w-md flex-col gap-2 px-4 py-16 text-center"
      data-testid={testId}
    >
      <h1 tabIndex={-1} className="m-0 font-bold text-fg text-page outline-none">
        {heading}
      </h1>
      <p className="m-0 text-body text-fg-muted" data-testid={messageTestId}>
        {message}
      </p>
      {ask !== undefined ? (
        <p className="m-0 text-body text-fg-muted" data-testid={askTestId}>
          {ask}
        </p>
      ) : null}
      {children}
      <p className="m-0 flex flex-wrap items-center justify-center gap-4">
        {reload !== undefined ? (
          <ButtonLink to={reload.to} reloadDocument>
            {reload.label}
          </ButtonLink>
        ) : null}
        {links.map((link) => (
          <Link
            key={`${link.to} ${link.label}`}
            to={link.to}
            data-testid={link.testId}
            className={cn(
              "coarse-hit-target inline-flex items-center rounded-input text-fg-muted text-meta underline underline-offset-2 hover:text-fg",
              FOCUS_RING,
            )}
          >
            {link.label}
          </Link>
        ))}
      </p>
    </Container>
  );
}
