import { type ReactNode, useEffect, useState } from "react";
import { Link } from "react-router";
import { PolicyLinks } from "../policy-links";
import { BrandLockup } from "../shell/brand-lockup";
import { LocaleSwitcher } from "../shell/locale-switcher";
import { ThemePill } from "../shell/theme-pill";
import { cn, FOCUS_RING } from "../ui/cn";

/**
 * The id of the frame's end marker — the empty, hidden last child of `<main>`
 * that the render-blocking `<link rel="expect">` below points at, and that the
 * `app.css` fallback rule looks for after the card.
 */
export const ENTRANCE_END_ID = "entrance-end";

/**
 * Shared frame for the entrance surfaces (landing, both sign-in realms, and
 * their satellite pages). One anatomy everywhere: the utility pair (locale,
 * theme) pinned top-right, the brand lockup above the content, a centered
 * single column. Entrance pages carry no amber tokens.
 *
 * The frame is drawn whole or not at all. The card is centered
 * vertically, so a first paint that falls inside it — the parser paints what
 * has arrived when the connection or its time budget runs out, which under a
 * mobile network is almost every load — draws the card short and moves it up
 * when the rest arrives. `<link rel="expect" href="#<end marker>"
 * blocking="render">` (hoisted into `<head>` by React) holds the document's
 * first paint until the marker's end tag has been parsed; the marker is the
 * frame's last child, before the hydration data scripts, so nothing waits for
 * those. Browsers that do not honour `rel="expect"` fall back to the `app.css`
 * rule that keeps the card invisible — still taking its space — until the
 * marker follows it.
 */
export function EntranceFrame({
  children,
  wide = false,
  policyLinks = true,
}: {
  children: ReactNode;
  /**
   * Opt-in wide vessel: the consent screen's two-pane layout gets
   * `max-w-4xl` from `lg` up while every other entrance surface keeps the
   * canonical centered `max-w-md` column. Below `lg` the wide variant renders
   * identically to the default.
   */
  wide?: boolean;
  /**
   * The operator's policies below the content. A page that needs a session
   * passes `false`: beside the consent page's own document rows, or on a page
   * that names a connecting app, a second pair of links would mislead.
   */
  policyLinks?: boolean;
}) {
  // The app-shell `data-hydrated` posture: shots and tests on
  // shell-less entrance surfaces need the same settle beacon the shell
  // header provides everywhere else.
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);
  return (
    <main
      data-testid="entrance-frame"
      data-hydrated={hydrated ? "true" : undefined}
      className="flex min-h-screen flex-col px-4 pt-5 pb-12"
    >
      <link rel="expect" href={`#${ENTRANCE_END_ID}`} blocking="render" />
      <div className="flex justify-end gap-2">
        <LocaleSwitcher />
        <ThemePill />
      </div>
      <div
        data-entrance-card=""
        className={cn(
          "mx-auto my-auto flex w-full max-w-md flex-col items-center gap-5 py-8",
          wide && "lg:max-w-4xl",
        )}
      >
        <span className="text-fg">
          <BrandLockup className="h-6" />
        </span>
        {children}
        {policyLinks ? <PolicyLinks className="justify-center" /> : null}
      </div>
      <div id={ENTRANCE_END_ID} hidden />
    </main>
  );
}

/**
 * Entrance-link plumbing for the deep-link restoration (returnTo): append the
 * current raw returnTo to an entrance-internal link so mode switches and the
 * cross-realm line never drop it. Carriage only — the server-side sanitizer
 * decides validity at consumption, each realm for itself.
 */
export function withReturnTo(path: string, returnTo: string | null): string {
  if (returnTo === null || returnTo === "") return path;
  const separator = path.includes("?") ? "&" : "?";
  return `${path}${separator}returnTo=${encodeURIComponent(returnTo)}`;
}

/** The hidden carrier for entrance form posts; renders nothing without one. */
export function ReturnToInput({ returnTo }: { returnTo: string | null }) {
  if (returnTo === null || returnTo === "") return null;
  return <input type="hidden" name="returnTo" value={returnTo} />;
}

/**
 * The quiet recovery line at the bottom of each sign-in card: candidates who
 * opened the hiring-team door (or the reverse) step across in one tap.
 */
export function EntranceCrossLink({
  lead,
  to,
  label,
  testId,
}: {
  lead: string;
  to: string;
  label: string;
  testId: string;
}) {
  return (
    <p className="mt-5 border-border-soft border-t pt-3.5 text-center text-fg-faint text-sub">
      {lead}{" "}
      <Link
        to={to}
        data-testid={testId}
        className={cn("text-fg-muted underline underline-offset-2", FOCUS_RING)}
      >
        {label}
      </Link>
    </p>
  );
}
