import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { CANDIDATE_HOME_HREF } from "../../lib/candidate-home";
import { AppShell, type AppShellIdentity } from "./app-shell";

/**
 * Statically verifies `aria-current`, wire-tint pills, realm separation, skip
 * links, and landmark discipline. E2E tests cover opening and focus behavior.
 */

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

const candidateIdentity: AppShellIdentity = {
  realm: "candidate",
  name: "Minato Aizawa",
  email: "minato@example.com",
  onboarded: true,
  avatarUrl: null,
};

// Candidates still onboarding see three steps instead of global navigation.
const unonboardedIdentity: AppShellIdentity = {
  realm: "candidate",
  name: "Minato Aizawa",
  email: "minato@example.com",
  onboarded: false,
  avatarUrl: null,
};

function renderShell(identity: AppShellIdentity, path: string): string {
  // Render with the Japanese catalog used by these copy assertions.
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <MemoryRouter initialEntries={[path]}>
        <AppShell identity={identity}>page-body</AppShell>
      </MemoryRouter>
    </I18nextProvider>,
  );
}

describe("AppShell", () => {
  it("marks jobs and saved candidates current with wire-tint pills on /pools", () => {
    const markup = renderShell(staffIdentity, "/pools");
    expect(markup.match(/aria-current="page"/g)).toHaveLength(2);
    expect(markup).toContain("bg-wire-tint");
    expect(markup).toContain("text-wire-text");
    expect(markup).toContain("手元");
    // The secondary-navigation band reserves the `surface-2` treatment.
    expect(markup).toContain("bg-surface-2");
  });

  it("keeps staff and candidate shell items separate", () => {
    const staffMarkup = renderShell(staffIdentity, "/jobs");
    expect(staffMarkup).toContain(">メッセージ<");
    expect(staffMarkup).toContain("Hana Staff");
    expect(staffMarkup).not.toContain("Example Corp");
    expect(staffMarkup).not.toContain("プロフィール");
    const candidateMarkup = renderShell(candidateIdentity, "/profile");
    expect(candidateMarkup).toContain("レポート");
    expect(candidateMarkup).toContain("Minato Aizawa");
    expect(candidateMarkup).not.toContain("分析");
    expect(candidateMarkup).not.toContain("組織プロフィール");
  });

  it("links directly to #main-content without rendering main in the shell", () => {
    const markup = renderShell(candidateIdentity, "/profile");
    expect(markup).toContain('href="#main-content"');
    expect(markup).toContain("本文へスキップ");
    expect(markup).toContain('id="main-content"');
    expect(markup).not.toContain("<main");
  });

  it("uses the decision count for the pending badge on Home", () => {
    const markup = renderShell(staffIdentity, "/jobs");
    // The link reads “Home 2 pending items”, with the label followed by the sr-only
    // sentence once. The badge itself names nothing and is no live region (D-250).
    const home = markup.slice(markup.indexOf(">ホーム<"));
    expect(home.slice(0, home.indexOf("</a>"))).toContain('<span class="sr-only">未処理2件</span>');
    expect(markup.match(/未処理2件/g)).toHaveLength(1);
    expect(markup).not.toContain("ホーム 未処理");
    expect(markup).not.toContain('role="status"');
    // Messages has no count wiring.
    expect(markup).not.toContain("メッセージ 未処理");
  });

  it("omits the shell bar and active primary items under /org (AC1)", () => {
    for (const path of ["/org/profile", "/org/members", "/org/auth"]) {
      const markup = renderShell(staffIdentity, path);
      expect(markup, path).not.toContain('data-testid="shell-subnav"');
      expect(markup, path).not.toContain('aria-current="page"');
      expect(markup, path).not.toContain('href="/org/profile"');
      const orgHrefs = new Set(markup.match(/href="\/org[^"]*"/g) ?? []);
      expect([...orgHrefs], path).toEqual(['href="/org"']);
    }
  });

  it("limits reviewers to Home and evaluations", () => {
    const evaluator = renderShell(
      { ...staffIdentity, isAdmin: false, isEvaluator: true },
      "/evaluation-requests",
    );
    expect(evaluator).toContain(">評価<");
    // Restricted primary items are hidden, but hiding links is not access
    // control; the server-side `requireFullStaff` gate returns 403.
    for (const hidden of ["求人", "メッセージ", "レポート"]) {
      expect(evaluator).not.toContain(`>${hidden}<`);
    }
    // The evaluator-only item is absent for a full staff member.
    const member = renderShell({ ...staffIdentity, isAdmin: false }, "/evaluation-requests");
    expect(member).not.toContain(">評価<");
    expect(member).toContain(">求人<");
  });

  it("marks only evaluations on reviewer /evaluation-requests without subnavigation", () => {
    const markup = renderShell(
      { ...staffIdentity, isAdmin: false, isEvaluator: true },
      "/evaluation-requests",
    );
    // Only the evaluator item is current; Home must not also become current.
    expect(markup.match(/aria-current="page"/g)).toHaveLength(1);
    expect(markup).toMatch(/aria-current="page"[^>]*><span[^>]*>評価</);
    expect(markup).not.toContain('data-testid="shell-subnav"');
  });

  it("uses prefix matching to highlight evaluations on reviewer request details", () => {
    const markup = renderShell(
      { ...staffIdentity, isAdmin: false, isEvaluator: true },
      "/evaluation-requests/00000000-0000-0000-0000-000000000000",
    );
    expect(markup.match(/aria-current="page"/g)).toHaveLength(1);
    expect(markup).toMatch(/aria-current="page"[^>]*><span[^>]*>評価</);
  });

  it("highlights Home and evaluation requests for full staff", () => {
    const markup = renderShell({ ...staffIdentity, isAdmin: false }, "/evaluation-requests");
    // Full staff activates both the Home parent and evaluation-request child.
    expect(markup.match(/aria-current="page"/g)).toHaveLength(2);
    expect(markup).toMatch(/aria-current="page"[^>]*><span[^>]*>ホーム/);
    expect(markup).toContain('data-testid="shell-subnav"');
    expect(markup).toMatch(/aria-current="page"[^>]*><span[^>]*>評価依頼</);
  });

  it("shows the switcher and user pill for staff or just the user pill for candidates without permanent language or theme pills", () => {
    const staffMarkup = renderShell(staffIdentity, "/");
    expect(staffMarkup.match(/data-testid="job-switcher-trigger"/g)).toHaveLength(1);
    const candidateMarkup = renderShell(candidateIdentity, "/");
    expect(candidateMarkup).not.toContain('data-testid="job-switcher-trigger"');
    for (const markup of [staffMarkup, candidateMarkup]) {
      expect(markup.match(/data-testid="shell-context-trigger"/g)).toHaveLength(1);
      expect(markup).not.toContain('data-testid="locale-switcher"');
      expect(markup).not.toContain('data-testid="shell-theme-toggle"');
    }
  });

  it("applies coarse-hit-target to the lockup link and menu trigger while preserving size-9", () => {
    const markup = renderShell(staffIdentity, "/jobs");
    const lockup = (markup.match(/<a [^>]*>/g) ?? []).find((anchor) =>
      anchor.includes('aria-label="matchwireホーム"'),
    );
    expect(lockup).toMatch(/class="[^"]*\bcoarse-hit-target\b/);
    expect(lockup).not.toContain("justify-");
    const menu = markup.match(/<button[^>]*data-testid="shell-menu-open"[^>]*>/)?.[0];
    expect(menu).toMatch(/class="[^"]*\bcoarse-hit-target\b/);
    expect(menu).toMatch(/class="[^"]*\bsize-9\b/);
  });

  it("uses anchors as targets and single inner spans as pills across both wide navigation rows", () => {
    const markup = renderShell(staffIdentity, "/org");
    const section = (testId: string): string => {
      const at = markup.indexOf(`data-testid="${testId}"`);
      expect(at, testId).toBeGreaterThan(-1);
      return markup.slice(at, markup.indexOf("</nav>", at));
    };
    const linksOf = (html: string) => [...html.matchAll(/<a ([^>]*)>(.*?)<\/a>/g)];
    const pillPadding = { "shell-nav": ["px-3.5", "py-1.5"], "shell-subnav": ["px-3", "py-1"] };
    for (const [testId, padding] of Object.entries(pillPadding)) {
      const links = linksOf(section(testId));
      expect(links.length, testId).toBeGreaterThan(0);
      let active = 0;
      for (const [, attributes, body] of links) {
        const targetClasses = (/class="([^"]*)"/.exec(attributes ?? "")?.[1] ?? "").split(" ");
        expect(targetClasses).toEqual(expect.arrayContaining(["coarse-hit-target", "group"]));
        // The target is wordless: no padding, ground or border of its own.
        expect(targetClasses.filter((name) => /^(?:p[xytblr]?-|bg-|border)/.test(name))).toEqual(
          [],
        );
        // One child, the pill, holding the label and the badge.
        const pill = /^<span class="([^"]*)">(.*)<\/span>$/.exec(body ?? "");
        expect(pill, body).not.toBeNull();
        const badge = /<span [^>]*data-testid="shell-badge-\w+">.*<\/span>(?=<\/span>$)/;
        expect((body ?? "").replace(badge, "").match(/<span/g)).toHaveLength(1);
        const pillClasses = (pill?.[1] ?? "").split(" ");
        expect(pillClasses).toEqual(expect.arrayContaining(["rounded-full", ...padding]));
        if ((attributes ?? "").includes('aria-current="page"')) {
          active += 1;
          expect(pillClasses).toEqual(expect.arrayContaining(["bg-wire-tint", "text-wire-text"]));
        } else {
          expect(pillClasses).toContain("group-hover:bg-ink-tint");
        }
      }
      expect(active, `${testId}: one current link`).toBe(1);
    }
    // The count badge stays inside the pill.
    const home = linksOf(section("shell-nav")).find(([, , body]) =>
      body?.includes('data-testid="shell-badge-'),
    );
    expect(home?.[2]).toMatch(/^<span class="[^"]*">.*data-testid="shell-badge-.*<\/span>$/);
    // The lower band yields its padding to the 44 boxes under a coarse pointer only.
    const band = section("shell-subnav");
    expect(/<nav [^>]*class="([^"]*)"/.exec(band)?.[1]?.split(" ")).toEqual(
      expect.arrayContaining(["py-1.5", "pointer-coarse:py-0"]),
    );
    // Nothing else in the shell took the outer-target form.
    expect(markup.match(/class="group coarse-hit-target /g)).toHaveLength(
      linksOf(section("shell-nav")).length + linksOf(section("shell-subnav")).length,
    );
  });

  it("shrinks the right group before wrapping the top navigation", () => {
    const classesOf = (tag: string | undefined) =>
      (/class="([^"]*)"/.exec(tag ?? "")?.[1] ?? "").split(" ");
    const shells = [
      renderShell(staffIdentity, "/org"),
      renderShell(candidateIdentity, "/profile"),
      renderShell(unonboardedIdentity, "/profile"),
    ];
    for (const markup of shells) {
      // The right cluster is the one `ml-auto` element of the shell.
      const clusters = markup.match(/<div class="[^"]*\bml-auto\b[^"]*">/g) ?? [];
      expect(clusters).toHaveLength(1);
      const cluster = classesOf(clusters[0]);
      expect(cluster).toEqual(
        expect.arrayContaining(["ml-auto", "flex-1", "min-w-min", "max-w-max", "justify-end"]),
      );
      expect(cluster).not.toContain("shrink-0");
    }
    // The drawer trigger is in that cluster below `lg` and keeps its width.
    for (const markup of shells.slice(0, 2)) {
      expect(
        classesOf(/<button[^>]*data-testid="shell-menu-open"[^>]*>/.exec(markup)?.[0]),
      ).toEqual(expect.arrayContaining(["size-9", "shrink-0"]));
    }
    for (const markup of shells.slice(0, 2)) {
      const nav = classesOf(/<nav [^>]*data-testid="shell-nav"[^>]*>/.exec(markup)?.[0]);
      expect(nav).toEqual(expect.arrayContaining(["flex-initial", "min-w-0", "flex-wrap"]));
      expect(nav).not.toContain("flex-1");
    }
  });

  it("links the lockup and Home to / for candidates and /org for staff", () => {
    const lockupHref = (markup: string) => {
      const tag = (markup.match(/<a [^>]*>/g) ?? []).find((anchor) =>
        anchor.includes('aria-label="matchwireホーム"'),
      );
      return tag === undefined ? undefined : /href="([^"]*)"/.exec(tag)?.[1];
    };
    for (const path of ["/", "/profile"]) {
      expect(lockupHref(renderShell(candidateIdentity, path)), path).toBe(CANDIDATE_HOME_HREF);
    }
    for (const path of ["/org", "/jobs", "/"]) {
      expect(lockupHref(renderShell(staffIdentity, path)), path).toBe("/org");
    }
    // No bare `/` link survives in the staff shell chrome either.
    expect(renderShell(staffIdentity, "/jobs")).not.toContain('href="/"');
    expect(CANDIDATE_HOME_HREF).toBe("/");
    // Onboarding keeps the same lockup; `home.tsx` sends it back to `/profile`.
    expect(lockupHref(renderShell({ ...candidateIdentity, onboarded: false }, "/profile"))).toBe(
      CANDIDATE_HOME_HREF,
    );
    // The old realm spelling survives in neither chrome: the candidate ways
    // home are bare, and the staff switch door lives in the closed menu.
    expect(renderShell(candidateIdentity, "/profile")).not.toContain("realm=candidate");
    expect(renderShell(staffIdentity, "/jobs")).not.toContain("realm=candidate");
  });

  it("uses an 18px lockup below sm and only the symbol below 390px", () => {
    // Every header piece is fixed-width glyph content; at 22px the lockup
    // plus the staff right cluster overflows a 375px phone by 10px, and the
    // sub-`sm` h-4.5 (brand-minimum 18px) still needs 382 with the 24px
    // gutters. Below 390 the symbol alone (display-cut floor, 24px) shows and
    // the lockup is `display:none`; at 390 and up the reverse — both realms.
    for (const markup of [renderShell(staffIdentity, "/"), renderShell(candidateIdentity, "/")]) {
      expect(markup).toContain("size-6 min-[390px]:hidden");
      expect(markup).toContain("hidden min-[390px]:block h-4.5 sm:h-5.5");
    }
  });

  it("uses job visibility for the switcher trigger and hides it from reviewers", () => {
    const evaluator = renderShell(
      { ...staffIdentity, isAdmin: false, isEvaluator: true },
      "/evaluation-requests",
    );
    expect(evaluator).not.toContain('data-testid="job-switcher-trigger"');
    const member = renderShell({ ...staffIdentity, isAdmin: false }, "/jobs");
    expect(member).toContain('data-testid="job-switcher-trigger"');
  });

  it("shows subnavigation only for sections with children", () => {
    expect(renderShell(staffIdentity, "/report")).not.toContain("shell-subnav");
    expect(renderShell(staffIdentity, "/evaluation-requests")).toContain("shell-subnav");
  });

  it("shows calendar and evaluation links and highlights Home for full staff on /org", () => {
    const markup = renderShell(staffIdentity, "/org");
    expect(markup).toContain('data-testid="shell-subnav"');
    // The band carries the other Home children.
    for (const href of ["/org/calendar", "/evaluation-requests"]) {
      expect(markup).toContain(`href="${href}"`);
    }
    // Primary Home + the band's same-href Home pill are the two currents.
    expect(markup.match(/aria-current="page"/g)).toHaveLength(2);
    expect(markup).toMatch(/aria-current="page"[^>]*><span[^>]*>ホーム/);
  });

  it("highlights Home and calendar for full staff on /org/calendar", () => {
    const markup = renderShell(staffIdentity, "/org/calendar");
    expect(markup).toContain('data-testid="shell-subnav"');
    expect(markup.match(/aria-current="page"/g)).toHaveLength(2);
    expect(markup).toMatch(/aria-current="page"[^>]*><span[^>]*>ホーム/);
    expect(markup).toMatch(/aria-current="page"[^>]*><span[^>]*>カレンダー</);
  });

  it("omits calendar links and subnavigation for reviewers on /org/calendar", () => {
    // Link visibility is not access control — `requireFullStaff` on the
    // route is the gate; the shell merely follows it.
    const markup = renderShell(
      { ...staffIdentity, isAdmin: false, isEvaluator: true },
      "/org/calendar",
    );
    expect(markup).not.toContain('data-testid="shell-subnav"');
    expect(markup).not.toContain('href="/org/calendar"');
  });

  it("shows subnavigation on candidate home and profile as for staff", () => {
    // `/` renders the Home band with the home pill lit — primary Home plus
    // the band's same-href Home pill are the two currents (staff-symmetric).
    const home = renderShell(candidateIdentity, "/");
    expect(home).toContain('data-testid="shell-subnav"');
    expect(home).toContain('href="/calendar"');
    expect(home.match(/aria-current="page"/g)).toHaveLength(2);
    expect(home).toMatch(/aria-current="page"[^>]*><span[^>]*>ホーム</);
    // `/calendar` stays in the Home band with its calendar pill lit.
    const calendar = renderShell(candidateIdentity, "/calendar");
    expect(calendar).toMatch(/aria-current="page"[^>]*><span[^>]*>カレンダー</);
    // `/conditions` lives in the Profile band; the privacy pill rides along.
    const conditions = renderShell(candidateIdentity, "/conditions");
    expect(conditions).toContain('data-testid="shell-subnav"');
    expect(conditions).toMatch(/aria-current="page"[^>]*><span[^>]*>希望条件</);
    expect(conditions).toContain('href="/privacy"');
    const privacy = renderShell(candidateIdentity, "/privacy");
    expect(privacy).toContain('data-testid="shell-subnav"');
    expect(privacy).toMatch(/aria-current="page"[^>]*><span[^>]*>プライバシー</);
    // Flat items keep no band.
    const search = renderShell(candidateIdentity, "/search");
    expect(search).not.toContain('data-testid="shell-subnav"');
  });
});

describe("three onboarding steps", () => {
  const stepNames = ["プロフィール", "希望条件", "準備"] as const;
  const cases = [
    ["/profile", 1],
    ["/conditions", 2],
    ["/ready", 3],
  ] as const;

  for (const [path, step] of cases) {
    it(`${path}: marks only step ${step} with aria-current=step and hides navigation`, () => {
      const markup = renderShell(unonboardedIdentity, path);
      expect(markup).toContain('data-testid="shell-steps"');
      expect(markup).toContain('aria-label="はじめの手順"');
      expect(markup.match(/aria-current="step"/g)).toHaveLength(1);
      // `aria-current` belongs to the corresponding step label.
      expect(markup).toMatch(new RegExp(`aria-current="step"[^>]*>${stepNames[step - 1]}<`));
      // All three steps are non-links; each page's footer owns forward movement.
      for (const name of stepNames) {
        expect(markup).toContain(name);
      }
      expect(markup).not.toContain('data-testid="shell-nav"');
      expect(markup).not.toContain('data-testid="shell-subnav"');
      expect(markup).not.toContain('data-testid="shell-menu-open"');
    });
  }

  it("hides separators from assistive technology and defaults invalid steps to one", () => {
    const markup = renderShell(unonboardedIdentity, "/profile");
    expect(markup).toContain('aria-hidden="true">→</span>');
    const fallback = renderShell(unonboardedIdentity, "/somewhere-else");
    expect(fallback).toMatch(/aria-current="step"[^>]*>プロフィール</);
  });

  it("keeps only the user menu pill during onboarding", () => {
    const markup = renderShell(unonboardedIdentity, "/profile");
    expect(markup).toContain('data-testid="shell-context-trigger"');
    expect(markup).not.toContain('data-testid="locale-switcher"');
    expect(markup).not.toContain('data-testid="shell-theme-toggle"');
  });

  it("shows regular navigation without steps for onboarded candidates and staff", () => {
    const candidateMarkup = renderShell(candidateIdentity, "/profile");
    expect(candidateMarkup).toContain('data-testid="shell-nav"');
    expect(candidateMarkup).toContain('data-testid="shell-menu-open"');
    expect(candidateMarkup).not.toContain("shell-steps");
    const staffMarkup = renderShell(staffIdentity, "/jobs");
    expect(staffMarkup).toContain('data-testid="shell-nav"');
    expect(staffMarkup).not.toContain("shell-steps");
  });
});
