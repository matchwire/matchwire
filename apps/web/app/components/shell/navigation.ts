import { CANDIDATE_HOME_HREF, SCRATCH_ORIGIN } from "../../lib/candidate-home";
import type { NavigationLabels } from "../navigation-labels";
import { STAFF_DECISIONS_HREF, STAFF_HOME_HREF } from "../../lib/staff-home";

/**
 * Canonical navigation information architecture. Every realm-gated page in
 * `routes.ts` belongs to an item in this tree or to one of its contextual
 * descendants; `navigation.test.ts` enforces coverage. This file owns only the
 * typed structure. `app-shell.tsx` renders it and `navigation-labels.ts` owns
 * its copy.
 */

export type ShellRealm = "staff" | "candidate";

/**
 * Navigation badge slots. Candidate decision counts are shown by the Home
 * surface itself, not in navigation.
 */
export type ShellBadgeKey = "decisions" | "messages";

export interface ShellNavChild {
  label: string;
  href: string;
  /**
   * Visibility derived from the `getOrgMembership` role. Hiding a link is not
   * authorization; each route still owns its server-side gate (ADR-0091).
   */
  adminOnly?: boolean;
  /** Hidden from evaluators; link visibility is not access control. */
  fullStaffOnly?: boolean;
}

export interface ShellNavItem {
  label: string;
  href: string;
  badge?: ShellBadgeKey;
  /** Hidden from evaluators; `requireFullStaff` is the server-side gate. */
  fullStaffOnly?: boolean;
  /**
   * Evaluator-only counterpart to `fullStaffOnly`. This affects link
   * visibility, not authorization.
   */
  evaluatorOnly?: boolean;
  /** Section child rendered in the `surface-2` secondary-navigation band. */
  children?: readonly ShellNavChild[];
  /**
   * Hidden contextual or side-route prefixes used only for coverage and active
   * state. They never render in primary navigation, the secondary band, or the
   * drawer; users reach them through in-page paths or direct URLs.
   */
  sideRoutes?: readonly string[];
}

/** Viewer attributes supplied by the renderer to control link visibility. */
export interface ShellNavViewer {
  isAdmin: boolean;
  isEvaluator: boolean;
}

/**
 * Filters primary items and their children for the viewer. Evaluators receive
 * only Home and Evaluation. Because `activeNavState` always receives this
 * filtered tree, the hidden Home child for evaluation requests cannot win the
 * same-href child-precedence tie over the evaluator's primary Evaluation item.
 */
export function visibleNavItems(
  items: readonly ShellNavItem[],
  viewer: ShellNavViewer,
): readonly ShellNavItem[] {
  return items
    .filter(
      (item) =>
        (item.fullStaffOnly !== true || !viewer.isEvaluator) &&
        (item.evaluatorOnly !== true || viewer.isEvaluator),
    )
    .map((item) =>
      item.children === undefined ? item : { ...item, children: visibleNavChildren(item, viewer) },
    );
}

export function visibleNavChildren(
  item: ShellNavItem,
  viewer: ShellNavViewer,
): readonly ShellNavChild[] {
  return (item.children ?? []).filter(
    (child) =>
      (child.adminOnly !== true || viewer.isAdmin) &&
      (child.fullStaffOnly !== true || !viewer.isEvaluator),
  );
}

/**
 * Staff navigation has five primary items — business surfaces only. Company
 * follows Jobs and `/report` is the canonical Reports destination.
 * Evaluators reduce to Home and Evaluation. Organization settings left
 * primary navigation for the user menu (the vessel ruling: the place of
 * work and the place of settings do not mix); its routes are covered as
 * user-menu prefixes below. Child and side routes cover pages outside those
 * primary paths.
 */
export function staffNav(labels: NavigationLabels): readonly ShellNavItem[] {
  const staff = labels.staff;
  return [
    {
      label: staff.home,
      href: STAFF_HOME_HREF,
      badge: "decisions",
      children: [
        // Every Home child is full-staff: evaluators keep Home flat (no
        // band), and keeping the same-href Home child out of their tree
        // stops it winning the child-precedence tie over their primary
        // Evaluation item.
        { label: staff.home, href: STAFF_HOME_HREF, fullStaffOnly: true },
        // The interviewer calendar lives under the `/org` URL prefix but
        // belongs to the Home section; the tree is asked before the
        // user-menu prefix below.
        { label: staff.calendar, href: "/org/calendar", fullStaffOnly: true },
        { label: staff.evaluationRequests, href: "/evaluation-requests", fullStaffOnly: true },
      ],
      // Decision pages are contextual continuations outside navigation, so
      // Home remains active. `/org/ready` is also a Home side route; the home
      // itself matches `/org` exactly, so the side route is what lights it.
      // Staff decisions live at `/org/decisions`; `/decisions` is the candidate's and lights nothing here.
      sideRoutes: [STAFF_DECISIONS_HREF, "/org/ready"],
    },
    {
      label: staff.jobs,
      href: "/jobs",
      fullStaffOnly: true,
      children: [
        { label: staff.jobList, href: "/jobs" },
        { label: staff.jobNew, href: "/jobs/new" },
        { label: staff.pools, href: "/pools" },
      ],
      // Candidate rooms and their child pages are contextual continuations
      // reached from match rows, pools, and the decision queue — never a
      // navigation destination (ADR-0134 retired the search surface that
      // owned this prefix).
      sideRoutes: ["/candidates"],
    },
    { label: staff.company, href: "/company", fullStaffOnly: true },
    { label: staff.messages, href: "/messages", badge: "messages", fullStaffOnly: true },
    { label: staff.reports, href: "/report", fullStaffOnly: true },
    // Evaluator-only navigation entry; evaluation requests are the work surface.
    { label: staff.evaluations, href: "/evaluation-requests", evaluatorOnly: true },
  ];
}

/**
 * Staff pages whose home is the user menu, not the navigation tree — the
 * organization settings full page (its own left rail is the one navigation
 * there) with every `/org/*` tab and 301 stub. Coverage only: these paths
 * light no primary item and render no secondary band. `/org` ITSELF is the
 * staff home, so only paths strictly below it count. Two `/org/*` pages belong
 * to the navigation tree instead: `/org/calendar` is a Home section child and
 * `/org/ready` a Home side route (onboarding, not settings); the tree is
 * asked first, so they light Home.
 */
const STAFF_USER_MENU_PREFIXES = ["/org/"] as const;

export function isUserMenuPath(realm: ShellRealm, pathname: string): boolean {
  if (realm !== "staff") return false;
  return STAFF_USER_MENU_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

/**
 * Candidate navigation has four primary items: Home (with the calendar as
 * its section child), Search, Reports, and Profile (with desired conditions
 * and the privacy controls as its section children) — mirroring the staff
 * shell's symmetry ruling: the calendar is the Home section's schedule
 * face, and the person's standing description lives together under Profile.
 * Device/account settings live in the avatar menu's `?settings=` modal.
 * Home represents agent-driven work, where boards, proposals, and progress
 * arrive. Search represents candidate-driven exploration, so it is a
 * primary item rather than a Home side route. Decisions, conversations,
 * applications, and engagements are contextual rooms opened from Home;
 * their routes remain available while Home stays active.
 */
export function candidateNav(labels: NavigationLabels): readonly ShellNavItem[] {
  const candidate = labels.candidate;
  return [
    {
      label: candidate.home,
      // `/` is the candidate home (ADR-0240); every candidate way home reads
      // this constant. Active matching reads the href's path part.
      href: CANDIDATE_HOME_HREF,
      // The calendar is the Home section's schedule material — the same
      // "calendar is Home's child" ruling the staff shell applies.
      children: [
        { label: candidate.home, href: CANDIDATE_HOME_HREF },
        { label: candidate.availability, href: "/calendar" },
      ],
      sideRoutes: [
        "/decisions",
        "/engagements",
        // The third onboarding step is a linear side route. Completion leaves
        // it through its one explicit action (home, or the carried destination).
        "/ready",
        "/conversations",
        "/applications",
        // Modal-bound permanent redirects land on `/?settings=<tab>` — home
        // owns them. Deeper page-bound stubs (`/settings/conditions`,
        // `/settings/privacy`, …) win by longest match on their owners.
        "/settings",
        "/connections",
        "/profile/security",
        "/profile/delete",
        // Redirect-only stubs whose destination (the calendar) this item owns.
        "/settings/availability",
        "/availability",
      ],
    },
    // Search is the candidate-driven lane; job details inherit its prefix.
    { label: candidate.search, href: "/search" },
    { label: candidate.reports, href: "/reports" },
    {
      label: candidate.profile,
      href: "/profile",
      // Desired conditions are the profile's standing instructions and the
      // privacy page its disclosure face — both section children.
      children: [
        { label: candidate.profile, href: "/profile" },
        { label: candidate.conditions, href: "/conditions" },
        { label: candidate.privacy, href: "/privacy" },
      ],
      // Redirect-only stubs whose destination this item owns.
      sideRoutes: ["/settings/privacy", "/consent", "/settings/conditions", "/intent"],
    },
  ];
}

export function shellNav(realm: ShellRealm, labels: NavigationLabels): readonly ShellNavItem[] {
  return realm === "staff" ? staffNav(labels) : candidateNav(labels);
}

function pathOf(href: string): string {
  return new URL(href, SCRATCH_ORIGIN).pathname;
}

/**
 * Either realm's home path. A home matches EXACTLY: the staff home
 * is `/org`, and a prefix match would light Home on every `/org/*` settings
 * page. Derived from the two constants, so moving a home moves the rule.
 */
const HOME_PATHS: ReadonlySet<string> = new Set([
  pathOf(CANDIDATE_HOME_HREF),
  pathOf(STAFF_HOME_HREF),
]);

/**
 * A home path matches exactly; other paths match prefixes only at segment
 * boundaries. Matching reads the href's PATH part, so an href carrying a query
 * still owns its path.
 */
function matchLength(href: string, pathname: string): number {
  const path = pathOf(href);
  if (HOME_PATHS.has(path)) return pathname === path ? path.length : -1;
  if (pathname === path || pathname.startsWith(`${path}/`)) return path.length;
  return -1;
}

export interface ActiveNavState {
  /** Primary item with the longest prefix match, or `null`. */
  item: ShellNavItem | null;
  /** Child href receiving `aria-current="page"` in secondary navigation. */
  childHref: string | null;
}

/**
 * The longest prefix across primary items and children wins. Equal lengths
 * prefer children so a section whose parent and first child share an href can
 * still activate the child pill.
 */
export function activeNavState(items: readonly ShellNavItem[], pathname: string): ActiveNavState {
  let bestItem: ShellNavItem | null = null;
  let bestChild: ShellNavChild | null = null;
  let bestLength = -1;
  for (const item of items) {
    const itemLength = matchLength(item.href, pathname);
    if (itemLength > bestLength) {
      bestItem = item;
      bestChild = null;
      bestLength = itemLength;
    }
    // A side route activates its primary item but never a secondary child.
    for (const sideRoute of item.sideRoutes ?? []) {
      const sideLength = matchLength(sideRoute, pathname);
      if (sideLength > bestLength) {
        bestItem = item;
        bestChild = null;
        bestLength = sideLength;
      }
    }
    for (const child of item.children ?? []) {
      const childLength = matchLength(child.href, pathname);
      if (childLength >= 0 && childLength >= bestLength) {
        bestItem = item;
        bestChild = child;
        bestLength = childLength;
      }
    }
  }
  return { item: bestItem, childHref: bestChild?.href ?? null };
}

/** Replaces route parameters with sample values for coverage tests. */
export function samplePathFor(routePattern: string): string {
  const filled = routePattern
    .split("/")
    .map((segment) => (segment.startsWith(":") ? "00000000-0000-0000-0000-000000000000" : segment))
    .join("/");
  return `/${filled}`;
}

/**
 * Returns whether a route pattern belongs to the realm's IA — an item in
 * the navigation tree, or a user-menu surface outside it.
 */
export function coversPath(
  realm: ShellRealm,
  routePattern: string,
  labels: NavigationLabels,
): boolean {
  const samplePath = samplePathFor(routePattern);
  return (
    activeNavState(shellNav(realm, labels), samplePath).item !== null ||
    isUserMenuPath(realm, samplePath)
  );
}
