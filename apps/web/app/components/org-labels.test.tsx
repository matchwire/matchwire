import type { i18n } from "i18next";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { OrgForbidden, OrgNav, type OrgNavViewer } from "./org-labels";

/**
 * The left rail is the org settings' one navigation: it lists exactly the
 * tabs the viewer can open (admins every core tab, other full staff none of
 * them) and carries no exit link — hiding a link is not
 * authorization, each route keeps its server gate (ADR-0091). After the core
 * tabs come the items an EE module added at this seat, read from the build's
 * table, which stands in here for the two builds: empty, as the file itself
 * is, and holding an item.
 */

const table = vi.hoisted(() => ({
  items: [] as readonly {
    seat: string;
    route: string;
    to: string;
    label: string;
    testId: string;
  }[],
}));
vi.mock("../edition-web-nav-table", () => ({
  get editionWebNavItems() {
    return table.items;
  },
}));

/** The one item the fake module adds: at the org settings' seat, labelled from its own namespace. */
const FAKE_ITEM = {
  seat: "org-settings.nav",
  route: "test-ee-nav",
  to: "/org/test-ee-nav",
  label: "testEeCatalog:word",
  testId: "org-nav-test-ee",
};

/** A viewer of the rail; the module's items default to none shown. */
function viewerOf(flags: { isAdmin: boolean }): OrgNavViewer {
  return { ...flags, editionNavItems: [] };
}

/** The two viewers the core rail distinguishes. */
const CORE_VIEWERS: readonly OrgNavViewer[] = [
  viewerOf({ isAdmin: true }),
  viewerOf({ isAdmin: false }),
];

beforeEach(() => {
  table.items = [];
});

function renderNav(
  viewer: OrgNavViewer,
  path = "/org/profile",
  instance: i18n = jaTestInstance(),
): string {
  return renderToStaticMarkup(
    <I18nextProvider i18n={instance}>
      <MemoryRouter initialEntries={[path]}>
        <OrgNav viewer={viewer} />
      </MemoryRouter>
    </I18nextProvider>,
  );
}

function hrefsOf(markup: string): string[] {
  return Array.from(markup.matchAll(/href="([^"]+)"/g), (match) => match[1] ?? "");
}

describe("OrgNav", () => {
  it("orders admin rail items as organization, members and authentication (AC10)", () => {
    const markup = renderNav(viewerOf({ isAdmin: true }));
    expect(hrefsOf(markup)).toEqual(["/org/profile", "/org/members", "/org/auth"]);
    for (const label of ["組織", "メンバー", "認証"]) {
      expect(markup).toContain(`>${label}<`);
    }
  });

  it("shows no core items for non-admin full staff (AC10)", () => {
    expect(hrefsOf(renderNav(viewerOf({ isAdmin: false })))).toEqual([]);
  });

  it("marks the current location with aria-current", () => {
    const markup = renderNav(viewerOf({ isAdmin: true }), "/org/auth");
    const anchorOf = (testId: string): string =>
      markup.match(new RegExp(`<a [^>]*data-testid="${testId}"[^>]*>`))?.[0] ?? "";
    expect(anchorOf("org-nav-auth")).toContain('aria-current="page"');
    // The profile pill must not light on a sibling tab.
    expect(anchorOf("org-nav-profile")).not.toContain('aria-current="page"');
    expect(anchorOf("org-nav-profile")).not.toBe("");
  });

  it("marks organization as current on /org/profile", () => {
    const markup = renderNav(viewerOf({ isAdmin: true }), "/org/profile");
    const anchorOf = (testId: string): string =>
      markup.match(new RegExp(`<a [^>]*data-testid="${testId}"[^>]*>`))?.[0] ?? "";
    expect(anchorOf("org-nav-profile")).toContain('href="/org/profile"');
    expect(anchorOf("org-nav-profile")).toContain('aria-current="page"');
    expect(anchorOf("org-nav-auth")).not.toContain('aria-current="page"');
  });

  it("preserves markup for four viewer types with the actual empty extension registry", async () => {
    const actual = await vi.importActual<typeof import("../edition-web-nav-table")>(
      "../edition-web-nav-table",
    );
    // Not vacuous: the file's own table is the one in use, and it is empty.
    expect(actual.editionWebNavItems).toStrictEqual([]);
    for (const viewer of CORE_VIEWERS) {
      table.items = [];
      const before = renderNav(viewer);
      table.items = actual.editionWebNavItems;
      expect(renderNav(viewer)).toBe(before);
      expect(before).not.toContain("test-ee");
    }
  });

  it("appends an extension item after core items only for viewers allowed by the shell loader", () => {
    table.items = [FAKE_ITEM];
    const instance = jaTestInstance();
    instance.addResourceBundle("ja", "testEeCatalog", { word: "Test item" });
    const shown = renderNav(
      { ...viewerOf({ isAdmin: true }), editionNavItems: ["test-ee-nav"] },
      "/org/profile",
      instance,
    );
    expect(hrefsOf(shown)).toEqual([
      "/org/profile",
      "/org/members",
      "/org/auth",
      "/org/test-ee-nav",
    ]);
    const anchor = shown.match(/<a [^>]*data-testid="org-nav-test-ee"[^>]*>[^<]*<\/a>/)?.[0] ?? "";
    expect(anchor).toContain('href="/org/test-ee-nav"');
    expect(anchor).toContain(">Test item<");
    // The same classes as a core tab, and not the current page.
    const core = shown.match(/<a [^>]*data-testid="org-nav-auth"[^>]*>/)?.[0] ?? "";
    const classOf = (tag: string) => tag.match(/class="([^"]*)"/)?.[1];
    expect(classOf(anchor)).toBe(classOf(core));
    expect(anchor).not.toContain("aria-current");
  });

  it("applies coarse-hit-target directly to every rail link", () => {
    const markup = renderNav(viewerOf({ isAdmin: true }));
    const anchors = (markup.match(/<a [^>]*>/g) ?? []).filter((a) =>
      a.includes('data-testid="org-nav-'),
    );
    expect(anchors).toHaveLength(3);
    for (const anchor of anchors) expect(anchor).toMatch(/class="[^"]*\bcoarse-hit-target\b/);
  });

  it("omits registered extensions absent from the loader result for the viewer", () => {
    table.items = [FAKE_ITEM];
    const instance = jaTestInstance();
    instance.addResourceBundle("ja", "testEeCatalog", { word: "Test item" });
    for (const viewer of CORE_VIEWERS) {
      const markup = renderNav(viewer, "/org/profile", instance);
      expect(markup).not.toContain("org-nav-test-ee");
      expect(markup).not.toContain("/org/test-ee-nav");
    }
    // Nor an item at another seat, whatever the loader answered.
    table.items = [{ ...FAKE_ITEM, seat: "test-ee.nav" }];
    const other = renderNav(
      { ...viewerOf({ isAdmin: true }), editionNavItems: ["test-ee-nav"] },
      "/org/profile",
      instance,
    );
    expect(other).not.toContain("org-nav-test-ee");
  });
});

describe("OrgForbidden — the tabs' 403 as the one error face", () => {
  function renderForbidden(props: Parameters<typeof OrgForbidden>[0]): string {
    return renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <MemoryRouter initialEntries={["/org/members"]}>
          <OrgForbidden {...props} />
        </MemoryRouter>
      </I18nextProvider>,
    );
  }
  const SURFACES = [
    ["profile", "組織名と共有リクエストの段階の変更は組織の管理者のみ行えます。"],
    ["members", "メンバーの招待と役割の変更は組織の管理者のみ行えます。"],
    ["auth", "認証の設定は組織の管理者のみ行えます。"],
  ] as const;

  it("not_admin: the heading names the refusal, the sentence is the tab's own, then who to ask and the way home", () => {
    for (const [surface, sentence] of SURFACES) {
      const markup = renderForbidden({ reason: "not_admin", surface, organizationId: "org-1" });
      expect(markup, surface).toMatch(/<h1[^>]*>権限がありません<\/h1>/);
      expect(markup, surface).toContain('data-testid="org-forbidden"');
      expect(markup, surface).toContain(sentence);
      for (const [other, otherSentence] of SURFACES) {
        if (other !== surface) expect(markup, surface).not.toContain(otherSentence);
      }
      expect(markup).toMatch(
        /data-testid="org-forbidden-ask-admin">開く必要がある場合は、組織の管理者に依頼してください。</,
      );
      expect(hrefsOf(markup)).toEqual(["/org"]);
      expect(markup).toContain("ホームへ戻る");
      expect(markup).not.toContain("求人へ戻る");
      expect(markup).not.toContain('data-testid="org-forbidden-bootstrap"');
    }
  });

  it("no_admin: nobody to ask — the bootstrap command with the real organization id instead", () => {
    const markup = renderForbidden({
      reason: "no_admin",
      surface: "members",
      organizationId: "org-1",
    });
    expect(markup).toMatch(/<h1[^>]*>権限がありません<\/h1>/);
    expect(markup).toContain('data-testid="org-forbidden-bootstrap"');
    expect(markup).toContain("--organization org-1");
    expect(markup).not.toContain('data-testid="org-forbidden-ask-admin"');
    expect(hrefsOf(markup)).toEqual(["/org"]);
  });
});
