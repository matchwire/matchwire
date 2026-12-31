import type { RouteConfigEntry } from "@react-router/dev/routes";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { CANDIDATE_HOME_HREF } from "../../lib/candidate-home";
import { coreRoutes as routes } from "../../routes";
import { navigationLabels } from "../navigation-labels";
import {
  activeNavState,
  candidateNav,
  coversPath,
  isUserMenuPath,
  samplePathFor,
  staffNav,
  visibleNavItems,
} from "./navigation";

const NAVIGATION_LABELS = navigationLabels(jaTestInstance().t);
const STAFF_NAV = staffNav(NAVIGATION_LABELS);
const CANDIDATE_NAV = candidateNav(NAVIGATION_LABELS);

/**
 * The navigation tree must cover every realm-gated page in `routes.ts`.
 * Contextual pages attach by longest prefix. Tests walk the real route config
 * so adding an unregistered route fails without maintaining a duplicate table.
 */

const entries = routes as RouteConfigEntry[];

function layoutChildren(file: string): string[] {
  const layoutEntry = entries.find((entry) => entry.file === file);
  if (layoutEntry?.children === undefined) throw new Error(`layout not found: ${file}`);
  return layoutEntry.children.map((child) => {
    if (child.path === undefined) throw new Error(`layout child without path in ${file}`);
    return child.path;
  });
}

const staffPaths = layoutChildren("layouts/staff-shell.tsx");
const candidatePaths = layoutChildren("layouts/candidate-shell.tsx");

function nestedChildren(parentPath: string, layoutFile: string): string[] {
  const layoutEntry = entries.find((entry) => entry.file === layoutFile);
  const parent = layoutEntry?.children?.find((child) => child.path === parentPath);
  return (parent?.children ?? []).map((child) => {
    if (child.path === undefined) throw new Error(`nested child without path under ${parentPath}`);
    return `${parentPath}/${child.path}`;
  });
}

describe("consistency between navigation and routes.ts", () => {
  it("wraps 35 direct routes in the staff shell", () => {
    // A redirect needs no shell. The editor belongs under Company.
    expect(staffPaths).toHaveLength(35);
    expect(staffPaths).toContain("org");
    expect(staffPaths).toContain("org/profile");
  });

  it("nests :threadId under /messages and includes deep links in the staff tree", () => {
    const threadPaths = nestedChildren("messages", "layouts/staff-shell.tsx");
    expect(threadPaths).toEqual(["messages/:threadId"]);
    for (const path of threadPaths) {
      expect(coversPath("staff", path, NAVIGATION_LABELS), `${path} → ${samplePathFor(path)}`).toBe(
        true,
      );
    }
  });

  it("wraps 26 direct candidate routes including flat redirects plus the profile/export resource", () => {
    expect(candidatePaths).toHaveLength(26);
    expect(candidatePaths).toContain("conditions");
    expect(candidatePaths).toContain("calendar");
    // The retired /availability URL stays as a flat 301 stub.
    expect(candidatePaths).toContain("availability");
    expect(candidatePaths).toContain("privacy");
    expect(candidatePaths).toContain("privacy/history");
    // The hub nests nothing anymore — its URLs are flat stubs, all present.
    expect(
      candidatePaths.filter((path) => path === "settings" || path.startsWith("settings/")).sort(),
    ).toEqual([
      "settings",
      "settings/availability",
      "settings/conditions",
      "settings/connections",
      "settings/notifications",
      "settings/privacy",
    ]);
    // The export resource is outside the shell but belongs to candidate IA.
    expect(coversPath("candidate", "profile/export", NAVIGATION_LABELS)).toBe(true);
  });

  for (const path of staffPaths) {
    it(`staff route ${path} belongs to the staff tree`, () => {
      expect(coversPath("staff", path, NAVIGATION_LABELS), `${path} → ${samplePathFor(path)}`).toBe(
        true,
      );
    });
  }

  for (const path of candidatePaths) {
    it(`candidate route ${path} belongs to the candidate tree`, () => {
      expect(
        coversPath("candidate", path, NAVIGATION_LABELS),
        `${path} → ${samplePathFor(path)}`,
      ).toBe(true);
    });
  }

  it("points every navigation href to a registered page route", () => {
    const registered = new Set([
      "/",
      ...staffPaths.map((path) => `/${path}`),
      ...candidatePaths.map((path) => `/${path}`),
    ]);
    // An href points at the route its PATH names.
    const pathOf = (href: string) => new URL(href, "https://matchwire.invalid").pathname;
    for (const item of [...STAFF_NAV, ...CANDIDATE_NAV]) {
      expect(registered.has(pathOf(item.href)), item.href).toBe(true);
      for (const child of item.children ?? []) {
        expect(registered.has(pathOf(child.href)), child.href).toBe(true);
      }
    }
    // No nav href carries a query: each realm's home is a bare path (ADR-0240).
    const withQuery = [...STAFF_NAV, ...CANDIDATE_NAV]
      .flatMap((item) => [item.href, ...(item.children ?? []).map((child) => child.href)])
      .filter((href) => href !== pathOf(href));
    expect(withQuery).toEqual([]);
  });

  it("limits top-level routes outside shells to known exceptions", () => {
    // Every legitimate top-level route is explicit; accidentally placing a
    // realm page outside its layout must fail this assertion.
    const SHELL_EXEMPT = new Set([
      "routes/home.tsx", // The only route that composes its own shell
      // Realm-branching routes compose both shells themselves.
      "routes/decisions.tsx",
      "routes/decision-detail.tsx",
      // Bare permanent redirect to `/report`; the destination owns the gate.
      "routes/analytics.tsx",
      "routes/api-locale.tsx", // Locale-switch resource
      "routes/api-i18n.tsx", // Catalog namespaces outside the entrance tier
      "routes/api-health.tsx", // Web-to-database health resource
      "routes/site-webmanifest.tsx", // PWA manifest resource
      "routes/robots.tsx", // Shell-free crawler discovery resource
      "routes/sitemap-jobs.tsx", // Jobs sitemap index resource
      "routes/sitemap-jobs-page.tsx", // Jobs sitemap page resource
      "routes/indexnow-key.tsx", // IndexNow key file resource
      "routes/api-tunnel.tsx", // Sentry tunnel resource
      "routes/api-occupations.tsx", // Occupation typeahead resource
      "routes/api-occupation-suggestions.tsx",
      "routes/api-skills.tsx", // Harvested skill-term typeahead resource
      "routes/api-job-skills.tsx", // Public-job skill vocabulary typeahead resource (ADR-0242)
      "routes/api-companies.tsx", // Harvested company-name typeahead resource
      "routes/api-certifications.tsx", // Harvested certificate-name typeahead resource
      "routes/api-organizations.tsx", // Registered-organization name search resource
      "routes/api-job-switcher.tsx", // Job-switcher rows resource
      "routes/api-favicon.tsx", // Favicon proxy resource
      "routes/api-job-frame-count.tsx", // Live in-frame count resource
      // The settings modal's tab wire; each loader/action owns its candidate gate.
      "routes/api-settings-account.tsx",
      "routes/api-settings-notifications.tsx",
      "routes/api-settings-connections.tsx",
      "routes/api-settings-ai.tsx",
      "routes/api-settings-drafting.tsx",
      "routes/api-availability-busy.tsx", // Calendar busy-window resource (ADR-0169)
      // The candidate calendar OAuth pair (ADR-0169); each owns its candidate gate.
      "routes/settings-connections-google-calendar-start.tsx",
      "routes/settings-connections-google-calendar-callback.tsx",
      "routes/api-settings-security.tsx",
      "routes/api-settings-data.tsx",
      "routes/api-org-settings-security.tsx",
      "routes/api-org-settings-account.tsx",
      "routes/api-org-settings-data.tsx",
      "routes/api-org-settings-notifications.tsx",
      "routes/api-org-settings-connections.tsx",
      "routes/org-settings-connector-start.tsx",
      "routes/org-settings-connections-google-calendar-start.tsx",
      "routes/org-settings-connections-google-calendar-callback.tsx",
      "routes/api-org-availability-busy.tsx",
      "routes/api-org-settings-ai.tsx",
      "routes/api-auth.tsx",
      "routes/api-org-auth.tsx",
      // MCP OAuth surfaces: entrance-family consent screen, its
      // login-resume trampoline, and the anonymous AS metadata document.
      "routes/oauth-consent.tsx",
      "routes/oauth-authorize.tsx",
      "routes/well-known-oauth-authorization-server.tsx",
      "routes/org-oauth-consent.tsx",
      "routes/org-oauth-authorize.tsx",
      "routes/well-known-oauth-authorization-server-org.tsx",
      "routes/signin.tsx",
      "routes/signout.tsx",
      "routes/reset-password.tsx",
      // Entrance-family new-account landing (ADR-0161): reached signed-in
      // but before the person has ever seen the shell.
      "routes/welcome.tsx",
      "routes/security-setup.tsx",
      "routes/org-signin.tsx",
      "routes/org-signout.tsx",
      "routes/org-invite.tsx",
      // The pending invitation row's "copy invitation URL" wire (ADR-0245):
      // renders nothing, and `requireOrgAdmin` in the action is its gate.
      "routes/org-invite-url.tsx",
      "routes/org-signup.tsx", // Anonymous self-serve signup (ADR-0120)
      "routes/org-signup-verify.tsx", // Its emailed completion step
      // Account-state onboarding: while its gates hold, every shell
      // surface bounces here — rendering the navigation would be dead links.
      "routes/org-onboarding.tsx",
      // Legal-revision interstitial: the same gated sign-in layout,
      // one face per realm — shell navigation would be dead links here too.
      "routes/legal-notice.tsx",
      "routes/org-legal-notice.tsx",
      "routes/profile-export.tsx", // Shell-free resource owned by `/profile`
      "routes/profile-export-archive.tsx", // Materials-inclusive self-export zip
      "routes/profile-material-file.tsx", // Shell-free materials open/download 302
      "routes/interview-slot-ics.tsx", // Shell-free ICS download resource
      "routes/candidates-count.tsx", // Live-count resource
      "routes/candidate-material-open.tsx", // Recorded material open/download 302
      "routes/evaluation-request-material-open.tsx", // The evaluation panel's recorded material open/download
      "routes/candidate-proposal-options.tsx", // The picker's material resource; staff gate
      "routes/job-jsonld.tsx", // resource route
      "routes/job-reference.tsx", // reference read resource
      "routes/styleguide.tsx",
      "routes/public-jobs.tsx", // Anonymous job index: shell-less, the same public chrome
      "routes/public-job.tsx", // Anonymous public job page: shell-less, its own public chrome
      "routes/not-found.tsx",
    ]);
    // The two decision routes share a module. Count that file only once.
    const topLevelFiles = new Set(
      entries.filter((entry) => entry.children === undefined).map((entry) => entry.file),
    );
    expect([...topLevelFiles].sort()).toEqual([...SHELL_EXEMPT].sort());
  });

  it("keeps routes within their own realms", () => {
    for (const path of candidatePaths) {
      expect(coversPath("staff", path, NAVIGATION_LABELS), `staff nav must not cover ${path}`).toBe(
        false,
      );
    }
    for (const path of staffPaths) {
      expect(
        coversPath("candidate", path, NAVIGATION_LABELS),
        `candidate nav must not cover ${path}`,
      ).toBe(false);
    }
  });
});

describe("longest prefix matching for active state", () => {
  it("highlights the same Jobs child for /pools and /pools/:poolId", () => {
    for (const path of ["/pools", "/pools/00000000-0000-0000-0000-000000000000"]) {
      const active = activeNavState(STAFF_NAV, path);
      expect(active.item?.label, path).toBe(NAVIGATION_LABELS.staff.jobs);
      expect(active.childHref, path).toBe("/pools");
    }
  });

  it("leaves navigation inactive for retired search URLs returning 404 (ADR-0134)", () => {
    for (const path of ["/searches", "/recommendations"]) {
      expect(activeNavState(STAFF_NAV, path).item, path).toBeNull();
    }
  });

  it("highlights the owning section on contextual pages", () => {
    const pipeline = activeNavState(STAFF_NAV, "/jobs/j-1/pipeline/c-1");
    expect(pipeline.item?.label).toBe(NAVIGATION_LABELS.staff.jobs);
    // Candidate rooms are contextual continuations covered as a Jobs side
    // route (ADR-0134): the section lights without a secondary child.
    const room = activeNavState(STAFF_NAV, "/candidates/p-1");
    expect(room.item?.label).toBe(NAVIGATION_LABELS.staff.jobs);
    expect(room.childHref).toBeNull();
  });

  it("prefers children on equal-length matches such as /jobs", () => {
    const active = activeNavState(STAFF_NAV, "/jobs");
    expect(active.item?.label).toBe(NAVIGATION_LABELS.staff.jobs);
    expect(active.childHref).toBe("/jobs");
  });

  it("highlights the root only for Home without matching unrelated pages", () => {
    expect(activeNavState(CANDIDATE_NAV, "/").item?.label).toBe(NAVIGATION_LABELS.candidate.home);
    const profile = activeNavState(CANDIDATE_NAV, "/profile");
    expect(profile.item?.label).toBe(NAVIGATION_LABELS.candidate.profile);
    // Profile now has section children; its own pill is current on /profile.
    expect(profile.childHref).toBe("/profile");
    expect(activeNavState(CANDIDATE_NAV, "/profile/export").item?.label).toBe(
      NAVIGATION_LABELS.candidate.profile,
    );
  });

  it("prefers deeper children such as /jobs/new over /jobs", () => {
    expect(activeNavState(STAFF_NAV, "/jobs/new").childHref).toBe("/jobs/new");
  });

  it("returns null for unregistered paths outside the shell", () => {
    expect(activeNavState(STAFF_NAV, "/styleguide").item).toBeNull();
  });
});

function expectCandidateChildrenWithoutRoleFlags() {
  for (const item of CANDIDATE_NAV) {
    for (const child of item.children ?? []) {
      expect(child.adminOnly, child.href).toBeUndefined();
      expect(child.fullStaffOnly, child.href).toBeUndefined();
    }
  }
}

function expectHomeSideRoute(path: string) {
  const side = activeNavState(CANDIDATE_NAV, path);
  expect(side.item?.label, path).toBe(NAVIGATION_LABELS.candidate.home);
  expect(side.childHref, path).toBeNull();
}

function expectActiveStateTable() {
  const table: [string, string, string | null][] = [
    ["/", NAVIGATION_LABELS.candidate.home, CANDIDATE_HOME_HREF],
    ["/calendar", NAVIGATION_LABELS.candidate.home, "/calendar"],
    ["/decisions", NAVIGATION_LABELS.candidate.home, null],
    ["/engagements/x", NAVIGATION_LABELS.candidate.home, null],
    ["/conversations/x", NAVIGATION_LABELS.candidate.home, null],
    ["/ready", NAVIGATION_LABELS.candidate.home, null],
    ["/profile", NAVIGATION_LABELS.candidate.profile, "/profile"],
    ["/search", NAVIGATION_LABELS.candidate.search, null],
  ];
  for (const [path, label, childHref] of table) {
    const active = activeNavState(CANDIDATE_NAV, path);
    expect(active.item?.label, path).toBe(label);
    expect(active.childHref, path).toBe(childHref);
  }
}

describe("four primary candidate items and secondary routes", () => {
  it("shows only Home, Search, Reports and Profile without badges or settings", () => {
    expect(CANDIDATE_NAV.map((item) => item.label)).toEqual([
      NAVIGATION_LABELS.candidate.home,
      NAVIGATION_LABELS.candidate.search,
      NAVIGATION_LABELS.candidate.reports,
      NAVIGATION_LABELS.candidate.profile,
    ]);
    expect(CANDIDATE_NAV.some((item) => item.href === "/settings")).toBe(false);
    expect(CANDIDATE_NAV.some((item) => item.href === "/conditions")).toBe(false);
    for (const item of CANDIDATE_NAV) {
      expect(item.badge, `${item.href} should have no badge slot`).toBeUndefined();
    }
  });

  it("groups Home and Calendar under Home and Profile, Preferences and Privacy under Profile", () => {
    const home = CANDIDATE_NAV.find((item) => item.href === CANDIDATE_HOME_HREF);
    expect((home?.children ?? []).map((child) => child.href)).toEqual([
      CANDIDATE_HOME_HREF,
      "/calendar",
    ]);
    const profile = CANDIDATE_NAV.find((item) => item.href === "/profile");
    expect((profile?.children ?? []).map((child) => child.href)).toEqual([
      "/profile",
      "/conditions",
      "/privacy",
    ]);
    // Search/Reports stay flat; candidate children carry no role flags —
    // the staff-side evaluator reduction has no candidate counterpart.
    for (const href of ["/search", "/reports"]) {
      const item = CANDIDATE_NAV.find((entry) => entry.href === href);
      expect(item?.children, href).toBeUndefined();
    }
    expectCandidateChildrenWithoutRoleFlags();
  });

  it("highlights Search for both /search and /search/:jobId", () => {
    expect(activeNavState(CANDIDATE_NAV, "/search").item?.label).toBe(
      NAVIGATION_LABELS.candidate.search,
    );
    expect(
      activeNavState(CANDIDATE_NAV, "/search/00000000-0000-0000-0000-000000000000").item?.label,
    ).toBe(NAVIGATION_LABELS.candidate.search);
  });

  it("highlights Home under /decisions without a subnavigation child", () => {
    const list = activeNavState(CANDIDATE_NAV, "/decisions");
    expect(list.item?.label).toBe(NAVIGATION_LABELS.candidate.home);
    expect(list.childHref).toBeNull();
    const detail = activeNavState(
      CANDIDATE_NAV,
      "/decisions/slot/00000000-0000-0000-0000-000000000000",
    );
    expect(detail.item?.label).toBe(NAVIGATION_LABELS.candidate.home);
  });

  it("treats /conversations, /applications and /engagements as secondary Home routes", () => {
    // Side routes activate Home without becoming secondary children.
    for (const path of ["/conversations/t-1", "/applications/c-1", "/engagements/j-1"]) {
      expectHomeSideRoute(path);
    }
  });

  it("links candidate Home to the bare root and matches by href pathname", () => {
    expect(CANDIDATE_HOME_HREF).toBe("/");
    const home = CANDIDATE_NAV[0];
    expect(home?.href).toBe(CANDIDATE_HOME_HREF);
    expect(home?.children?.[0]?.href).toBe(CANDIDATE_HOME_HREF);
    expectActiveStateTable();
    expect(STAFF_NAV[0]?.href).toBe("/org");
    expect(STAFF_NAV[0]?.children?.[0]?.href).toBe("/org");
  });

  it("highlights Profile and the corresponding child on /conditions and /privacy", () => {
    const conditions = activeNavState(CANDIDATE_NAV, "/conditions");
    expect(conditions.item?.label).toBe(NAVIGATION_LABELS.candidate.profile);
    expect(conditions.childHref).toBe("/conditions");
    const privacy = activeNavState(CANDIDATE_NAV, "/privacy");
    expect(privacy.item?.label).toBe(NAVIGATION_LABELS.candidate.profile);
    expect(privacy.childHref).toBe("/privacy");
  });

  it("highlights the destination owner for legacy redirects", () => {
    // Page-bound stubs light the destination's owner by longest match.
    for (const [path, label] of [
      ["/settings/conditions", NAVIGATION_LABELS.candidate.profile],
      ["/settings/availability", NAVIGATION_LABELS.candidate.home],
      ["/availability", NAVIGATION_LABELS.candidate.home],
      ["/intent", NAVIGATION_LABELS.candidate.profile],
      ["/settings/privacy", NAVIGATION_LABELS.candidate.profile],
      ["/consent", NAVIGATION_LABELS.candidate.profile],
    ] as const) {
      const side = activeNavState(CANDIDATE_NAV, path);
      expect(side.item?.label, path).toBe(label);
      expect(side.childHref, path).toBeNull();
    }
    // Modal-bound stubs (targets on `/?settings=<tab>`) are Home side routes.
    for (const path of [
      "/settings",
      "/settings/connections",
      "/settings/notifications",
      "/connections",
      "/profile/security",
      "/profile/delete",
    ]) {
      expectHomeSideRoute(path);
    }
  });
});

function expectFullStaffEvaluationRequestsUnderHome() {
  const fullStaff = visibleNavItems(STAFF_NAV, {
    isAdmin: false,
    isEvaluator: false,
  });
  const fullActive = activeNavState(fullStaff, "/evaluation-requests");
  expect(fullActive.item?.label).toBe(NAVIGATION_LABELS.staff.home);
  expect(fullActive.childHref).toBe("/evaluation-requests");
}

function expectOrgCalendarAsHomeChild() {
  const calendar = activeNavState(STAFF_NAV, "/org/calendar");
  expect(calendar.item?.label).toBe(NAVIGATION_LABELS.staff.home);
  expect(calendar.childHref).toBe("/org/calendar");
}

function expectOrgReadyAsHomeSideRoute() {
  const ready = activeNavState(STAFF_NAV, "/org/ready");
  expect(ready.item?.label).toBe(NAVIGATION_LABELS.staff.home);
  expect(ready.childHref).toBeNull();
}

describe("five staff navigation items and reduced reviewer navigation", () => {
  it("shows Home, Jobs, Company, Messages and Reports without primary organization settings (AC1)", () => {
    const fullStaff = visibleNavItems(STAFF_NAV, {
      isAdmin: false,
      isEvaluator: false,
    });
    expect(fullStaff.map((item) => item.label)).toEqual([
      NAVIGATION_LABELS.staff.home,
      NAVIGATION_LABELS.staff.jobs,
      NAVIGATION_LABELS.staff.company,
      NAVIGATION_LABELS.staff.messages,
      NAVIGATION_LABELS.staff.reports,
    ]);
    expect(STAFF_NAV.map((item) => item.href).filter((href) => href.startsWith("/org"))).toEqual([
      "/org",
    ]);
    const orgChildHrefs = STAFF_NAV.flatMap((item) =>
      (item.children ?? []).map((child) => child.href),
    ).filter((href) => href.startsWith("/org/"));
    expect(orgChildHrefs).toEqual(["/org/calendar"]);
    // Company is a flat primary item rooted at `/company`.
    const company = fullStaff.find((item) => item.label === NAVIGATION_LABELS.staff.company);
    expect(company?.href).toBe("/company");
    expect(company?.children).toBeUndefined();
    expect(company?.sideRoutes).toBeUndefined();
    const reports = fullStaff.find((item) => item.label === NAVIGATION_LABELS.staff.reports);
    expect(reports?.href).toBe("/report");
    expect(reports?.sideRoutes).toBeUndefined();
  });

  it("limits reviewers to Home and evaluations", () => {
    const evaluator = visibleNavItems(STAFF_NAV, {
      isAdmin: false,
      isEvaluator: true,
    });
    expect(evaluator.map((item) => item.label)).toEqual([
      NAVIGATION_LABELS.staff.home,
      NAVIGATION_LABELS.staff.evaluations,
    ]);
    expect(evaluator[1]?.href).toBe("/evaluation-requests");
  });

  it("omits Home children for reviewers in visibleNavItems", () => {
    const evaluator = visibleNavItems(STAFF_NAV, {
      isAdmin: false,
      isEvaluator: true,
    });
    const home = evaluator.find((item) => item.href === "/org");
    expect(home).toBeDefined();
    expect((home?.children ?? []).map((child) => child.href)).toEqual([]);
    // The full-staff tree keeps its children in band order.
    const fullStaff = visibleNavItems(STAFF_NAV, {
      isAdmin: false,
      isEvaluator: false,
    });
    const fullHome = fullStaff.find((item) => item.href === "/org");
    expect((fullHome?.children ?? []).map((child) => child.href)).toEqual([
      "/org",
      "/org/calendar",
      "/evaluation-requests",
    ]);
  });

  it("matches recruiter Home exactly", () => {
    const table: [string, string | null, string | null][] = [
      ["/org", NAVIGATION_LABELS.staff.home, "/org"],
      ["/org/members", null, null],
      ["/org/profile", null, null],
      ["/org/calendar", NAVIGATION_LABELS.staff.home, "/org/calendar"],
      ["/org/ready", NAVIGATION_LABELS.staff.home, null],
      ["/", null, null],
    ];
    for (const [path, label, childHref] of table) {
      const active = activeNavState(STAFF_NAV, path);
      expect(active.item?.label ?? null, path).toBe(label);
      expect(active.childHref, path).toBe(childHref);
    }
    expect(isUserMenuPath("staff", "/org")).toBe(false);
    expect(isUserMenuPath("staff", "/org/members")).toBe(true);
    expect(isUserMenuPath("staff", "/org/profile")).toBe(true);
    expect(isUserMenuPath("staff", "/")).toBe(false);
  });

  it("highlights no reviewer primary item on /org/calendar without a calendar child", () => {
    // The evaluator tree filters the calendar child out entirely.
    const evaluator = visibleNavItems(STAFF_NAV, {
      isAdmin: false,
      isEvaluator: true,
    });
    expect(activeNavState(evaluator, "/org/calendar").item).toBeNull();
  });

  it("highlights reviewer evaluations on /evaluation-requests and its details", () => {
    const evaluator = visibleNavItems(STAFF_NAV, {
      isAdmin: false,
      isEvaluator: true,
    });
    const list = activeNavState(evaluator, "/evaluation-requests");
    expect(list.item?.label).toBe(NAVIGATION_LABELS.staff.evaluations);
    expect(list.childHref).toBeNull();
    const detail = activeNavState(
      evaluator,
      "/evaluation-requests/00000000-0000-0000-0000-000000000000",
    );
    expect(detail.item?.label).toBe(NAVIGATION_LABELS.staff.evaluations);
    expect(detail.childHref).toBeNull();
    expectFullStaffEvaluationRequestsUnderHome();
  });

  it("covers organization settings under the user menu without highlighting primary items (AC1)", () => {
    // Coverage without lighting: the org settings page's own rail is the
    // navigation there; the shell renders no active pill and no band.
    for (const path of [
      "org/members",
      "org/profile",
      "org/auth",
      // The EE web bundle's tabs: not in the core table, but under the prefix.
      "org/usage",
      "org/billing",
      // The 301 stub URL stays covered by the `/org/` prefix; its week-grid
      // destination is the Home section's calendar child, asserted below.
      "org/availability",
      "org/security",
      "org/sso",
      "org/connections",
      "org/connections/:provider/callback",
    ]) {
      expect(coversPath("staff", path, NAVIGATION_LABELS), path).toBe(true);
      expect(activeNavState(STAFF_NAV, samplePathFor(path)).item, path).toBeNull();
    }
    // `/org` itself is the staff home: covered by the tree, not the menu.
    expect(coversPath("staff", "org", NAVIGATION_LABELS)).toBe(true);
    expect(activeNavState(STAFF_NAV, "/org").item?.label).toBe(NAVIGATION_LABELS.staff.home);
    // Two /org pages live in the navigation tree as well:
    // /org/calendar as the Home section's calendar child …
    expectOrgCalendarAsHomeChild();
    // … and /org/ready as a Home side route (onboarding, not settings).
    expectOrgReadyAsHomeSideRoute();
    // The prefix respects segment boundaries — no accidental swallow.
    expect(isUserMenuPath("staff", "/organizations")).toBe(false);
    expect(isUserMenuPath("candidate", "/org")).toBe(false);
  });

  it("places the decisions badge on Home", () => {
    const home = STAFF_NAV.find((item) => item.href === "/org");
    expect(home?.badge).toBe("decisions");
  });

  it("leaves recruiter navigation inactive on candidate-only /decisions", () => {
    for (const path of ["/decisions", "/decisions/slot/00000000-0000-0000-0000-000000000000"]) {
      expect(activeNavState(STAFF_NAV, path).item).toBeNull();
    }
    expect(activeNavState(CANDIDATE_NAV, "/decisions").item?.label).toBe(
      NAVIGATION_LABELS.candidate.home,
    );
  });

  it("highlights Home on /org/decisions despite the organization prefix", () => {
    for (const path of [
      "/org/decisions",
      "/org/decisions/advance/00000000-0000-0000-0000-000000000000",
    ]) {
      const state = activeNavState(STAFF_NAV, path);
      expect(state.item?.label, path).toBe(NAVIGATION_LABELS.staff.home);
      expect(state.childHref, path).toBeNull();
    }
    // A prefix-only lookalike is not the decisions surface.
    expect(activeNavState(STAFF_NAV, "/org/decisionsx").item?.label).not.toBe(
      NAVIGATION_LABELS.staff.home,
    );
  });

  it("limits Jobs children to listings, creation and saved candidates after retiring search (ADR-0134)", () => {
    const jobsItem = STAFF_NAV.find((item) => item.href === "/jobs");
    expect(jobsItem?.children).toHaveLength(3);
    expect((jobsItem?.children ?? []).some((child) => child.href === "/searches")).toBe(false);
    expect((jobsItem?.children ?? []).some((child) => child.href === "/candidates")).toBe(false);
    expect((jobsItem?.children ?? []).some((child) => child.href === "/recommendations")).toBe(
      false,
    );
    // Candidate rooms stay covered as a Jobs side route (contextual
    // continuations from match rows, pools, and the decision queue).
    expect(jobsItem?.sideRoutes).toEqual(["/candidates"]);
    const pools = (jobsItem?.children ?? []).find((child) => child.href === "/pools");
    expect(pools?.label).toBe(NAVIGATION_LABELS.staff.pools);
  });
});
