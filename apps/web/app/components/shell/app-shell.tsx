import { OnboardingSteps } from "../onboarding-steps";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useLocation } from "react-router";
import { CANDIDATE_HOME_HREF } from "../../lib/candidate-home";
import { navigationLabels } from "../navigation-labels";
import { SettingsModal } from "../settings/settings-modal";
import { StaffSettingsModal } from "../settings/staff-settings-modal";
import { cn, FOCUS_RING } from "../ui/cn";
import { MenuIcon } from "../ui/icons";
import { LAYER } from "../ui/layers";
import { Sheet, SheetClose, SheetContent, SheetTitle, SheetTrigger } from "../ui/sheet";
import { BrandLockup, BrandSymbol } from "./brand-lockup";
import { ShellContextMenu } from "./context-menu";
import { JobSwitcher } from "./job-switcher";
import { NavBadge } from "./nav-badge";
import {
  activeNavState,
  type ShellBadgeKey,
  shellNav,
  visibleNavChildren,
  visibleNavItems,
} from "./navigation";
import { STAFF_HOME_HREF } from "../../lib/staff-home";
import { usePageBarHeight } from "../../lib/use-page-bar-height";

/**
 * App shell: skip link, sticky header, optional secondary-navigation band,
 * then content. The header contains the lockup, primary navigation, badges,
 * one user-menu pill, and mobile drawer trigger. Language and theme controls
 * live in the user menu. The shell deliberately does not render `<main>`;
 * every page owns that landmark, preventing duplicates. The header sits on
 * the shell row of the stacking table (docs/design/README.md §8 stacking order), under
 * every scrim. Below `lg`, primary navigation moves into a
 * Sheet drawer. The secondary band uses `surface-2` and appears only when the
 * current section has visible children. When the row is short of room,
 * wherever the pill shows the name, the name shortens first; the wide
 * navigation wraps last.
 *
 * Both bands are full-bleed grounds wrapping a page-container row
 * (`max-w-shell` + the same 24px padding `<main>` carries), so the lockup,
 * the navigation pills and every page heading share one left edge at every
 * viewport. Letting the chrome run edge-to-edge over a centred canvas is what
 * made wide screens read as unaligned (§2 layout).
 */

export type AppShellIdentity =
  | {
      realm: "staff";
      /** `persons.name` — the menu identity anchor. */
      name: string | null;
      email: string;
      /** `organizations.name` — the identity block's third line, under name and email (D-262). */
      orgName: string;
      /** Controls admin-child visibility; routes enforce access separately (ADR-0091). */
      isAdmin: boolean;
      /** Controls evaluator-specific links; `requireFullStaff` remains the gate. */
      isEvaluator: boolean;
      /** Open-decision count shown on the Home item. */
      decisionCount: number;
      /** When false, the staff onboarding steps replace global navigation. */
      onboarded: boolean;
      /** Presigned self-display avatar URL (ADR-0157, staff); null renders the initials chip. */
      avatarUrl: string | null;
      /**
       * The routes of the items an EE module added to the organization
       * settings' rail that this viewer is shown (the shell's loader's
       * answer): the organization-settings door opens for a non-admin only
       * when the rail has something to show them.
       */
      editionNavItems: readonly string[];
    }
  | {
      realm: "candidate";
      name: string | null;
      /**
       * Read-only menu-header email from the better-auth session. `null`
       * gracefully degrades the identity display to the name alone.
       */
      email: string | null;
      /** When false, three onboarding steps replace global navigation. */
      onboarded: boolean;
      /** Presigned avatar URL (ADR-0157); null renders the initials chip. */
      avatarUrl: string | null;
    };

/**
 * Derives the current onboarding step from the same pathname prefixes accepted
 * by `isOnboardingAllowedPath` in `shell.server.ts`. The gate redirects paths
 * outside that set to `/profile`, making step 1 a defensive fallback. Kept pure
 * so it can be tested without a browser.
 */
function onboardingStepForPath(pathname: string): 1 | 2 | 3 {
  if (pathname === "/conditions" || pathname.startsWith("/conditions/")) {
    return 2;
  }
  if (pathname === "/ready" || pathname.startsWith("/ready/")) return 3;
  return 1;
}

/**
 * The staff mirror: derives the current step from the prefixes
 * `isStaffOnboardingAllowedPath` accepts. `/org/ready` is the connect step;
 * everything else (the gate redirects it to `/company`) is step 1.
 */
function staffOnboardingStepForPath(pathname: string): 1 | 2 {
  return pathname === "/org/ready" || pathname.startsWith("/org/ready/") ? 2 : 1;
}

/**
 * A link of the wide navigation, either row, is two boxes (D-207): the `<a>`
 * is the finger's target and the pill is one span inside it. Under a coarse
 * pointer `.coarse-hit-target` grows the `<a>` to 44×44 CSS px while the pill
 * keeps its density centred inside; under a fine pointer the `<a>` has no
 * padding, border or minimum, so its box IS the pill's box. Hover reaches the
 * pill through the `group`, and the focus ring rounds the `<a>`.
 */
const NAV_TARGET_CLASSES = cn(
  "group coarse-hit-target inline-flex items-center justify-center rounded-full no-underline",
  FOCUS_RING,
);
const NAV_PILL_BASE = "inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-meta";
const SUBNAV_PILL_BASE = "inline-flex items-center rounded-full px-3 py-1 text-sub";
const NAV_PILL_ACTIVE = "bg-wire-tint font-semibold text-wire-text";
const NAV_PILL_IDLE = "text-fg-muted group-hover:bg-ink-tint";

export function AppShell({
  identity,
  children,
}: {
  identity: AppShellIdentity;
  children: ReactNode;
}) {
  const { pathname } = useLocation();
  const { t } = useTranslation("shell");
  const labels = navigationLabels(t);
  // Evaluators see only evaluation-request and security links. Visibility is
  // not authorization; server routes still enforce `requireFullStaff`.
  const viewer = {
    isAdmin: identity.realm === "staff" && identity.isAdmin,
    isEvaluator: identity.realm === "staff" && identity.isEvaluator,
  };
  const items = visibleNavItems(shellNav(identity.realm, labels), viewer);
  const active = activeNavState(items, pathname);
  const badges: Partial<Record<ShellBadgeKey, number>> =
    identity.realm === "staff" ? { decisions: identity.decisionCount } : {};
  const [drawerOpen, setDrawerOpen] = useState(false);
  // The settings modal returns focus here (the user-menu pill) on close.
  const settingsTriggerRef = useRef<HTMLButtonElement>(null);
  const header = useRef<HTMLElement>(null);
  usePageBarHeight(header, "top");
  // Hydration beacon for E2E tests, following the `/styleguide` precedent.
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);
  // Close the drawer on navigation even if SheetClose did not fire.
  // biome-ignore lint/correctness/useExhaustiveDependencies: pathname is the intentional close signal
  useEffect(() => setDrawerOpen(false), [pathname]);

  // During onboarding, the realm's steps replace global navigation. Secondary
  // navigation and the drawer trigger would leak the global tree, so omit them.
  // Staff: admins walk company → connect; other roles walk connect only.
  const onboarding = !identity.onboarded;
  const currentStep =
    identity.realm === "candidate"
      ? onboardingStepForPath(pathname)
      : identity.isAdmin
        ? staffOnboardingStepForPath(pathname)
        : 1;
  const onboardingSteps =
    identity.realm === "candidate"
      ? [
          { id: "profile", name: labels.onboardingSteps.profile },
          { id: "conditions", name: labels.onboardingSteps.conditions },
          { id: "ready", name: labels.onboardingSteps.ready },
        ]
      : [
          ...(identity.isAdmin
            ? [{ id: "company", name: labels.staffOnboardingSteps.company }]
            : []),
          { id: "connect", name: labels.staffOnboardingSteps.connect },
        ];
  const onboardingStepsLabel =
    identity.realm === "candidate"
      ? labels.onboardingSteps.label
      : labels.staffOnboardingSteps.label;

  const subnav = onboarding || active.item === null ? [] : visibleNavChildren(active.item, viewer);

  return (
    <div
      className={cn(
        // What a rail beside the page counts as the bar's height until the
        // bar has measured itself (the rail's utility in `app.css`, named in
        // markup only with its width prefix: a bare name here makes Tailwind
        // emit an unused copy of it into every page's styles).
        subnav.length > 0 ? "page-shell-two-rows" : "page-shell",
        "flex min-h-dvh flex-col",
      )}
    >
      <a
        href="#main-content"
        data-testid="shell-skip-link"
        className={cn(
          "sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-input focus:border focus:border-border focus:bg-surface focus:px-3 focus:py-1.5 focus:text-fg focus:text-meta",
          FOCUS_RING,
        )}
      >
        {labels.skipToContent}
      </a>
      <header
        ref={header}
        data-testid="shell-header"
        data-hydrated={hydrated ? "true" : undefined}
        // The bar that draws the steps is the head of a page walked top to
        // bottom: on a low viewport it scrolls with the page (`page-top-bar`
        // in `app.css`, D-367). The ordinary bar gives up its pin only on a
        // very low one (`page-shell-bar`, D-384).
        className={cn(
          onboarding ? "page-top-bar" : "page-shell-bar",
          "border-border-soft border-b bg-surface",
          LAYER.shell,
        )}
      >
        {/*
         * The band keeps its ground and rule full-bleed; this row takes the
         * same container `<main>` uses, so the lockup, the navigation and
         * every heading below share one left edge (§2 layout).
         */}
        <div
          className={cn(
            "mx-auto flex w-full max-w-shell items-center gap-4 px-6 py-3 lg:gap-6",
            // Below `lg`, wrap the steps onto a full-width second row to
            // avoid colliding with the right-side controls.
            onboarding ? "flex-wrap lg:flex-nowrap" : null,
          )}
        >
          <Link
            // Each realm's lockup reads its own home constant, like the nav's
            // Home: `/` for a candidate, `/org` for staff (ADR-0240).
            to={identity.realm === "candidate" ? CANDIDATE_HOME_HREF : STAFF_HOME_HREF}
            aria-label={labels.brandHome}
            className={cn(
              "coarse-hit-target flex shrink-0 items-center rounded-input text-fg",
              FOCUS_RING,
            )}
          >
            {/*
             * Every header piece is fixed-width glyph content, so the row's
             * sum must fit the phone. Below `sm`, the lockup drops to the
             * brand-minimum 18px (docs/brand/README.md usage rules): at 22px it
             * plus the staff right cluster (search trigger, user pill, drawer
             * trigger) overflows a 375px phone by 10px. Below 390 the
             * 18px lockup still needs 382 with the §2 gutters, so the brand
             * becomes the symbol alone at the display-cut floor (24px) and the
             * right cluster stays inside the 24px gutter down to 320
             * (D-189). Two SVGs in the DOM, exactly one displayed at any
             * width; the hidden one is `display:none`, out of the a11y tree.
             */}
            <BrandSymbol className="size-6 min-[390px]:hidden" />
            <BrandLockup className="hidden min-[390px]:block h-4.5 sm:h-5.5" />
          </Link>
          {onboarding ? (
            /*
             * The steps are non-links; each page footer owns forward
             * movement. They remain visible at every breakpoint because no
             * other navigation is present. An ordered list exposes their
             * sequence and accepts the aria label. `aria-current="step"` and
             * text communicate location without relying on color alone.
             */
            <ol
              aria-label={onboardingStepsLabel}
              data-testid="shell-steps"
              className="order-last m-0 flex w-full min-w-0 list-none flex-wrap items-center gap-1.5 p-0 text-fg-faint text-meta lg:order-none lg:w-auto lg:flex-1"
            >
              {onboardingSteps.map(({ id, name }, i) => (
                <li key={id} className="flex items-center gap-1.5">
                  {i > 0 ? <span aria-hidden="true">→</span> : null}
                  <span
                    aria-current={i + 1 === currentStep ? "step" : undefined}
                    className={cn(
                      "whitespace-nowrap rounded-full border px-3 py-0.5",
                      i + 1 === currentStep
                        ? "border-transparent bg-wire-tint font-semibold text-wire-text"
                        : "border-border-soft",
                    )}
                  >
                    {name}
                  </span>
                </li>
              ))}
            </ol>
          ) : (
            <nav
              aria-label={labels.primaryNav}
              data-testid="shell-nav"
              // The navigation is as wide as its links on one row and no
              // wider; what the row has left goes to the right cluster.
              className="hidden min-w-0 flex-initial flex-wrap items-center gap-1 lg:flex"
            >
              {items.map((item) => {
                const isActive = active.item === item;
                return (
                  <Link
                    key={item.href}
                    to={item.href}
                    aria-current={isActive ? "page" : undefined}
                    className={NAV_TARGET_CLASSES}
                  >
                    <span className={cn(NAV_PILL_BASE, isActive ? NAV_PILL_ACTIVE : NAV_PILL_IDLE)}>
                      {item.label}
                      {item.badge !== undefined ? (
                        <NavBadge
                          count={badges[item.badge]}
                          data-testid={`shell-badge-${item.badge}`}
                        />
                      ) : null}
                    </span>
                  </Link>
                );
              })}
            </nav>
          )}
          {/*
           * The right cluster takes what the lockup and the navigation leave,
           * never more than its own content, and sits at the right edge. When
           * that is less than its content, the only thing in it that yields
           * is the person's name in the user-menu pill, down to the avatar
           * and the chevron — the job switcher and the drawer trigger keep
           * their width; the navigation wraps only once the name is gone
           * (D-303).
           */}
          <div className="ml-auto flex min-w-min max-w-max flex-1 items-center justify-end gap-2">
            {/*
             * The job switcher's trigger shares the jobs nav item's visibility
             * (full staff only) and stays outside the nav tree — it opens an
             * overlay and has no route href. Hiding it is not authorization;
             * the resource route owns its own gate.
             */}
            {identity.realm === "staff" && !identity.isEvaluator && !onboarding ? (
              <JobSwitcher />
            ) : null}
            {/* The user menu is the settings door and stays accessible on mobile. */}
            <ShellContextMenu identity={identity} triggerRef={settingsTriggerRef} />
            {/*
             * Omit the drawer trigger during onboarding. The full-width step
             * list is always visible, so the drawer needs no substitute.
             */}
            {onboarding ? null : (
              <Sheet open={drawerOpen} onOpenChange={setDrawerOpen}>
                <SheetTrigger asChild>
                  <button
                    type="button"
                    data-testid="shell-menu-open"
                    aria-label={labels.openMenu}
                    className={cn(
                      "coarse-hit-target inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent p-0 text-fg-muted hover:bg-ink-tint lg:hidden",
                      FOCUS_RING,
                    )}
                  >
                    <MenuIcon />
                  </button>
                </SheetTrigger>
                {/* This drawer has no description; opt out explicitly to silence Radix's development warning. */}
                <SheetContent side="right" data-testid="shell-drawer" aria-describedby={undefined}>
                  <SheetTitle>{labels.drawerTitle}</SheetTitle>
                  {/* Display the entire tree with section headings. */}
                  <nav aria-label={labels.primaryNav} className="mt-4 flex flex-col gap-0.5">
                    {items.map((item) => {
                      // A child repeating the parent's href exists for the
                      // desktop band; the parent row below already links
                      // there, so rendering it would duplicate the row.
                      const drawerChildren = visibleNavChildren(item, viewer).filter(
                        (child) => child.href !== item.href,
                      );
                      if (drawerChildren.length === 0) {
                        return (
                          <DrawerLink
                            key={item.href}
                            href={item.href}
                            isActive={active.item === item}
                            badge={
                              item.badge !== undefined ? (
                                <NavBadge count={badges[item.badge]} />
                              ) : null
                            }
                          >
                            {item.label}
                          </DrawerLink>
                        );
                      }
                      return (
                        <div key={item.href} className="mt-3 first:mt-0">
                          {/*
                           * A parent row is both heading and link. A separate
                           * non-link heading would make the parent destination,
                           * such as staff Home, unreachable from the drawer.
                           * An active child suppresses its parent so at most one
                           * drawer row is current; the absorbed same-href child
                           * lights the parent row instead.
                           */}
                          <DrawerLink
                            href={item.href}
                            isActive={
                              active.item === item &&
                              (active.childHref === null || active.childHref === item.href)
                            }
                            badge={
                              item.badge !== undefined ? (
                                <NavBadge count={badges[item.badge]} />
                              ) : null
                            }
                          >
                            {item.label}
                          </DrawerLink>
                          {drawerChildren.map((child) => (
                            <DrawerLink
                              key={child.href}
                              href={child.href}
                              isActive={active.childHref === child.href}
                              // Indent children so the section hierarchy remains
                              // legible even though the parent is also a link.
                              className="pl-6"
                            >
                              {child.label}
                            </DrawerLink>
                          ))}
                        </div>
                      );
                    })}
                  </nav>
                </SheetContent>
              </Sheet>
            )}
          </div>
        </div>
        {subnav.length > 0 ? (
          <div
            data-testid="shell-subnav"
            className="hidden border-border-soft border-t bg-surface-2 lg:block"
          >
            <nav
              aria-label={labels.sectionNav}
              className="mx-auto flex w-full max-w-shell flex-wrap items-center gap-1 px-6 py-1.5 pointer-coarse:py-0"
            >
              {subnav.map((child) => {
                const isActive = active.childHref === child.href;
                return (
                  <Link
                    key={child.href}
                    to={child.href}
                    aria-current={isActive ? "page" : undefined}
                    className={NAV_TARGET_CLASSES}
                  >
                    <span
                      className={cn(SUBNAV_PILL_BASE, isActive ? NAV_PILL_ACTIVE : NAV_PILL_IDLE)}
                    >
                      {child.label}
                    </span>
                  </Link>
                );
              })}
            </nav>
          </div>
        ) : null}
      </header>
      {/* The skip target is not a landmark; each page owns its `<main>`. */}
      <div id="main-content" tabIndex={-1} className="flex min-h-0 flex-1 flex-col outline-none">
        <OnboardingSteps
          flow={
            !onboarding
              ? null
              : identity.realm === "candidate"
                ? "candidate"
                : identity.isAdmin
                  ? "admin"
                  : "member"
          }
        >
          {children}
        </OnboardingSteps>
      </div>
      {/*
       * The settings modal listens for `?settings=` on EVERY URL of its
       * realm — home composes this shell outside both layouts, so a layout
       * cannot own it. Onboarding keeps it too: the modal breaks no linear
       * flow, and erasure stays reachable mid-onboarding. Only one realm's
       * modal ever mounts, so the shared testids never collide.
       */}
      {identity.realm === "candidate" ? (
        <SettingsModal
          returnFocusRef={settingsTriggerRef}
          // The account tab renders the chip's own presigned URL.
          identity={{ name: identity.name, avatarUrl: identity.avatarUrl }}
        />
      ) : (
        <StaffSettingsModal
          returnFocusRef={settingsTriggerRef}
          // The staff account tab shares the pill's presign the same way.
          identity={{ name: identity.name, avatarUrl: identity.avatarUrl }}
        />
      )}
    </div>
  );
}

function DrawerLink({
  href,
  isActive,
  badge,
  className,
  children,
}: {
  href: string;
  isActive: boolean;
  badge?: ReactNode;
  /** Optional child-row indentation used to preserve visual hierarchy. */
  className?: string;
  children: ReactNode;
}) {
  return (
    <SheetClose asChild>
      <Link
        to={href}
        aria-current={isActive ? "page" : undefined}
        className={cn(
          "flex items-center justify-between gap-2 rounded-input px-2.5 py-2 text-meta no-underline",
          isActive ? NAV_PILL_ACTIVE : "text-fg hover:bg-ink-tint",
          FOCUS_RING,
          className,
        )}
      >
        <span>{children}</span>
        {badge}
      </Link>
    </SheetClose>
  );
}
