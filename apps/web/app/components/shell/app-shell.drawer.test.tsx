import { Children, cloneElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { CANDIDATE_HOME_HREF } from "../../lib/candidate-home";
import { AppShell, type AppShellIdentity } from "./app-shell";

/**
 * Statically verifies mobile-drawer parent/child items, decision badges on
 * parent rows, and the invariant that exactly one row is active. An active
 * child must not also activate its parent. A child sharing its parent's href
 * feeds the desktop band only and collapses into the parent row here.
 * Candidate and evaluator trees are covered for regressions. Radix Sheet does
 * not render its portal while closed, so the test replaces it with a
 * transparent stub, like the dropdown stub in `context-menu.test.tsx`. E2E
 * tests cover opening, focus, and routing.
 */

vi.mock("../ui/sheet", () => {
  type MockProps = {
    asChild?: boolean;
    side?: unknown;
    children?: ReactNode;
  } & Record<string, unknown>;
  const Passthrough = ({ asChild, side: _side, children, ...rest }: MockProps) => {
    if (asChild === true) {
      return cloneElement(Children.only(children) as ReactElement<Record<string, unknown>>, rest);
    }
    return <div {...rest}>{children}</div>;
  };
  return {
    Sheet: ({ children }: MockProps) => <>{children}</>,
    SheetTrigger: Passthrough,
    SheetClose: Passthrough,
    SheetContent: Passthrough,
    SheetTitle: ({ children }: MockProps) => <h2>{children}</h2>,
  };
});

const staffIdentity: AppShellIdentity = {
  realm: "staff",
  name: "Hana Staff",
  email: "staff@example.com",
  orgName: "Example Corp",
  isAdmin: true,
  isEvaluator: false,
  decisionCount: 2,
  onboarded: true,
  avatarUrl: null,
  editionNavItems: [],
};

const evaluatorIdentity: AppShellIdentity = {
  ...staffIdentity,
  isAdmin: false,
  isEvaluator: true,
};

const candidateIdentity: AppShellIdentity = {
  realm: "candidate",
  name: "Minato Aizawa",
  email: "minato@example.com",
  onboarded: true,
  avatarUrl: null,
};

/**
 * Renders the full shell and extracts only the drawer `<nav>`, preventing its
 * `aria-current` assertions from mixing with primary or secondary navigation.
 */
function renderDrawer(identity: AppShellIdentity, path: string): string {
  const markup = renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <MemoryRouter initialEntries={[path]}>
        <AppShell identity={identity}>page-body</AppShell>
      </MemoryRouter>
    </I18nextProvider>,
  );
  const start = markup.indexOf('data-testid="shell-drawer"');
  expect(start, "The sheet stub should always render the drawer").toBeGreaterThanOrEqual(0);
  const end = markup.indexOf("</nav>", start);
  expect(end).toBeGreaterThan(start);
  return markup.slice(start, end);
}

/** Splits the drawer into each anchor's opening attributes and row content. */
function anchors(drawer: string): string[] {
  return drawer
    .split("<a ")
    .slice(1)
    .map((segment) => segment.slice(0, segment.indexOf("</a>")));
}

function row(drawer: string, href: string, label: string): string {
  const match = anchors(drawer).find(
    (anchor) => anchor.includes(`href="${href}"`) && anchor.includes(`<span>${label}</span>`),
  );
  expect(match, `drawer row ${label} → ${href}`).toBeDefined();
  return match as string;
}

describe("AppShell mobile drawer", () => {
  it("links the full staff home row and includes its decision badge", () => {
    const drawer = renderDrawer(staffIdentity, "/jobs");
    const home = row(drawer, "/org", "ホーム");
    // The row's link name is the label then the badge's sr-only sentence (D-250).
    expect(home).toContain('<span class="sr-only">未処理2件</span>');
    expect(home).not.toContain("ホーム 未処理");
    expect(home).not.toContain('role="status"');
    // A parent row is one heading-and-link row, not a separate non-link heading.
    expect(drawer).not.toContain("<p");
  });

  it("marks only the home parent current on /org and merges the duplicate child", () => {
    const drawer = renderDrawer(staffIdentity, "/org");
    expect(drawer.match(/aria-current="page"/g)).toHaveLength(1);
    expect(row(drawer, "/org", "ホーム")).toContain('aria-current="page"');
  });

  it("shows calendar and evaluation links under staff home and marks only calendar on /org/calendar", () => {
    const drawer = renderDrawer(staffIdentity, "/org/calendar");
    row(drawer, "/org/calendar", "カレンダー");
    row(drawer, "/evaluation-requests", "評価依頼");
    expect(drawer.match(/aria-current="page"/g)).toHaveLength(1);
    expect(row(drawer, "/org/calendar", "カレンダー")).toContain('aria-current="page"');
    expect(row(drawer, "/org", "ホーム")).not.toContain("aria-current");
  });

  it("marks only the evaluation requests child on /evaluation-requests", () => {
    const drawer = renderDrawer(staffIdentity, "/evaluation-requests");
    expect(drawer.match(/aria-current="page"/g)).toHaveLength(1);
    expect(row(drawer, "/evaluation-requests", "評価依頼")).toContain('aria-current="page"');
    expect(row(drawer, "/org", "ホーム")).not.toContain("aria-current");
  });

  it.each(["/org/decisions", "/org/decisions/advance/x"])(
    "marks the home parent on secondary route %s",
    (path) => {
      const drawer = renderDrawer(staffIdentity, path);
      expect(drawer.match(/aria-current="page"/g)).toHaveLength(1);
      expect(row(drawer, "/org", "ホーム")).toContain('aria-current="page"');
    },
  );

  it("marks no recruiter rows on candidate /decisions", () => {
    expect(renderDrawer(staffIdentity, "/decisions")).not.toContain('aria-current="page"');
  });

  it("merges duplicate staff job links into the parent and leaves organization settings to the user menu", () => {
    const drawer = renderDrawer(staffIdentity, "/jobs");
    row(drawer, "/jobs/new", "新規求人");
    // The same-href first children feed the desktop band only; the drawer
    // keeps one row per destination and the parent row takes the absorbed
    // child's active state.
    expect(drawer).not.toContain("<span>求人一覧</span>");
    expect(anchors(drawer).filter((anchor) => anchor.includes('href="/org"'))).toHaveLength(1);
    expect(drawer).not.toContain('href="/org/profile"');
    expect(drawer.match(/aria-current="page"/g)).toHaveLength(1);
    expect(row(drawer, "/jobs", "求人")).toContain('aria-current="page"');
  });

  it("shows candidate preferences, calendar and privacy without a settings row", () => {
    const drawer = renderDrawer(candidateIdentity, "/profile");
    // Home and Profile are parent rows with indented children. The candidate
    // Home row is the bare `/` (ADR-0240) and its same-href child still
    // collapses into it — exactly one Home row.
    row(drawer, CANDIDATE_HOME_HREF, "ホーム");
    expect(anchors(drawer).filter((anchor) => anchor.includes("<span>ホーム</span>"))).toHaveLength(
      1,
    );
    expect(drawer).not.toContain("realm=candidate");
    row(drawer, "/calendar", "カレンダー");
    row(drawer, "/search", "探す");
    row(drawer, "/reports", "レポート");
    row(drawer, "/profile", "プロフィール");
    row(drawer, "/conditions", "希望条件");
    row(drawer, "/privacy", "プライバシー");
    // 2 flat rows + 2 parents + 3 children — the same-href children collapse
    // into their parents, so no destination renders twice.
    expect(anchors(drawer)).toHaveLength(7);
    // Settings left the navigation: the avatar menu owns the modal door.
    expect(drawer).not.toContain('href="/settings"');
    expect(drawer).not.toContain("<span>設定</span>");
    expect(drawer).not.toContain("<span>基本情報</span>");
    // Child rows indent under their parents.
    expect(drawer).toContain("pl-6");
    // Candidate navigation has no badges.
    expect(drawer).not.toContain("未処理");
    // At `/profile`, the parent row absorbs its same-href child's win.
    expect(drawer.match(/aria-current="page"/g)).toHaveLength(1);
    expect(row(drawer, "/profile", "プロフィール")).toContain('aria-current="page"');
  });

  it("marks only the calendar child on /calendar under Home", () => {
    const drawer = renderDrawer(candidateIdentity, "/calendar");
    expect(drawer.match(/aria-current="page"/g)).toHaveLength(1);
    expect(row(drawer, "/calendar", "カレンダー")).toContain('aria-current="page"');
    expect(row(drawer, CANDIDATE_HOME_HREF, "ホーム")).not.toContain("aria-current");
    // The modal-bound settings stub is a Home side route, never a drawer row.
    const stub = renderDrawer(candidateIdentity, "/settings/notifications");
    expect(stub.match(/aria-current="page"/g)).toHaveLength(1);
    expect(row(stub, CANDIDATE_HOME_HREF, "ホーム")).toContain('aria-current="page"');
    // On the candidate home itself the absorbed same-href child lights the parent row.
    const home = renderDrawer(candidateIdentity, "/");
    expect(home.match(/aria-current="page"/g)).toHaveLength(1);
    expect(row(home, CANDIDATE_HOME_HREF, "ホーム")).toContain('aria-current="page"');
  });

  it("shows reviewer home as a single badged row without children", () => {
    const drawer = renderDrawer(evaluatorIdentity, "/evaluation-requests");
    const home = row(drawer, "/org", "ホーム");
    expect(home).toContain('<span class="sr-only">未処理2件</span>');
    expect(home).not.toContain("ホーム 未処理");
    row(drawer, "/evaluation-requests", "評価");
    // Evaluation-request children are filtered out of the evaluator's
    // tree, leaving no child section or indentation.
    expect(drawer).not.toContain("<span>評価依頼</span>");
    expect(drawer).not.toContain("pl-6");
  });
});
