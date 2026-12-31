import { Children, cloneElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import type { AppShellIdentity } from "./app-shell";
import { ShellContextMenu } from "./context-menu";
import { InitialThemeContext } from "./theme-toggle";

// One item an EE module adds at the organization settings' rail (the
// bundle's usage tab has this shape); the community table is empty.
vi.mock("../../edition-web-nav-table", () => ({
  editionWebNavItems: [
    {
      seat: "org-settings.nav",
      route: "test-ee-nav",
      to: "/org/test-ee-nav",
      label: "testEeCatalog:word",
      testId: "org-nav-test-ee",
    },
  ],
}));

vi.mock("../ui/dropdown-menu", () => {
  type MockProps = {
    asChild?: boolean;
    onSelect?: unknown;
    children?: ReactNode;
  } & Record<string, unknown>;
  const Passthrough = ({ asChild, onSelect: _onSelect, children, ...rest }: MockProps) => {
    if (asChild === true) {
      return cloneElement(Children.only(children) as ReactElement<Record<string, unknown>>, rest);
    }
    return <div {...rest}>{children}</div>;
  };
  return {
    DropdownMenu: ({ children }: MockProps) => <>{children}</>,
    DropdownMenuTrigger: Passthrough,
    DropdownMenuContent: Passthrough,
    DropdownMenuItem: Passthrough,
    DropdownMenuLabel: Passthrough,
    DropdownMenuSeparator: () => <hr />,
  };
});

const staffIdentity: AppShellIdentity = {
  realm: "staff",
  name: "Hana Staff",
  email: "staff@example.com",
  orgName: "Example Corp",
  isAdmin: true,
  isEvaluator: false,
  decisionCount: 0,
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

function renderMenu(identity: AppShellIdentity): string {
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <MemoryRouter initialEntries={["/profile"]}>
        <ShellContextMenu identity={identity} />
      </MemoryRouter>
    </I18nextProvider>,
  );
}

function expectInOrder(markup: string, needles: string[]): void {
  let previous = -1;
  for (const needle of needles) {
    const index = markup.indexOf(needle);
    expect(index, `missing: ${needle}`).toBeGreaterThanOrEqual(0);
    expect(index, `out of order: ${needle}`).toBeGreaterThan(previous);
    previous = index;
  }
}

function expectCurrentLocaleMarked(options: string) {
  const jaOption = options.slice(
    options.indexOf('data-testid="shell-locale-option-ja"'),
    options.indexOf('data-testid="shell-locale-option-zh-Hans"'),
  );
  expect(jaOption).not.toContain("invisible");
}

function expectSignoutFormWithDangerTreatment(markup: string) {
  expect(markup).toContain('action="/signout"');
  const signout = markup.slice(markup.indexOf('data-testid="shell-signout"'));
  expect(signout.slice(0, signout.indexOf(">"))).toContain("text-error-text");
  expect(signout).toContain("サインアウト");
}

function expectThemeSectionWithoutNote(markup: string) {
  const groupAt = markup.indexOf('role="radiogroup"');
  const section = markup.slice(groupAt, markup.indexOf("<hr", groupAt));
  expect(section.length).toBeGreaterThan(0);
  expect(section).not.toMatch(/<p[\s>]/);
}

describe("ShellContextMenu", () => {
  it("combines avatar, display name and caret in one trigger pill", () => {
    const markup = renderMenu(candidateIdentity);
    expect(markup.match(/data-testid="shell-context-trigger"/g)).toHaveLength(1);
    expect(markup).toContain(">M</span>");
    expect(markup).toContain('aria-label="Minato Aizawa"');
    // Below `sm`, hide the display name but keep the avatar and chevron. From
    // `sm` the name sits in a one-column grid, so the pill's narrowest width
    // counts it as zero and a short header row cuts the name first.
    expect(markup).toContain(
      '<span class="hidden grid-cols-1 sm:grid"><span class="truncate">Minato Aizawa</span></span>',
    );
    const pill = /<button[^>]*data-testid="shell-context-trigger"[^>]*>/.exec(markup)?.[0] ?? "";
    expect((/class="([^"]*)"/.exec(pill)?.[1] ?? "").split(" ")).toEqual(
      expect.arrayContaining(["min-w-0", "max-w-56", "coarse-hit-target"]),
    );
    const staff = renderMenu(staffIdentity);
    expect(staff).toContain(">H</span>");
    expect(staff).toContain('aria-label="Hana Staff"');
    const triggerAt = staff.indexOf('data-testid="shell-context-trigger"');
    const trigger = staff.slice(
      staff.lastIndexOf("<button", triggerAt),
      staff.indexOf("</button>", triggerAt),
    );
    expect(trigger).not.toContain("Example Corp");
    expect(staff.match(/Example Corp/g)).toHaveLength(1);
    expect(staff).toContain(
      '<span class="block wrap-anywhere" data-testid="shell-identity-org">Example Corp</span>',
    );
  });

  it("wraps name, email and organization with wrap-anywhere without truncation (D-312)", () => {
    const staff = renderMenu(staffIdentity);
    expect(staff).toContain(
      '<span class="block wrap-anywhere font-semibold text-fg text-meta" data-testid="shell-identity-name">Hana Staff</span>',
    );
    expect(staff).toContain(
      '<span class="block wrap-anywhere" data-testid="shell-identity-email">staff@example.com</span>',
    );
    const candidate = renderMenu(candidateIdentity);
    expect(candidate).toContain('data-testid="shell-identity-name"');
    expect(candidate).toContain('data-testid="shell-identity-email"');
    for (const markup of [staff, candidate]) {
      const lines = ["name", "email", "org"].flatMap((line) => {
        const at = markup.indexOf(`data-testid="shell-identity-${line}"`);
        return at === -1 ? [] : [markup.slice(markup.lastIndexOf("<span", at), at)];
      });
      expect(lines).toHaveLength(markup === staff ? 3 : 2);
      for (const line of lines) {
        const classes = (/class="([^"]*)"/.exec(line)?.[1] ?? "").split(" ");
        expect(classes).toContain("wrap-anywhere");
        expect(classes).not.toContain("truncate");
      }
    }
  });

  it("shows email then organization for unnamed staff and omits organization for candidates (D-262)", () => {
    const nameless = renderMenu({ ...staffIdentity, name: null });
    // The email becomes the anchor line and the email line is folded away.
    expect(nameless).not.toContain('data-testid="shell-identity-email"');
    expect(nameless).toContain(
      '<span class="block wrap-anywhere font-semibold text-fg text-meta" data-testid="shell-identity-name">staff@example.com</span>',
    );
    expectInOrder(nameless, [
      "staff@example.com",
      'data-testid="shell-identity-org"',
      'role="radiogroup"',
    ]);
    expect(renderMenu(candidateIdentity)).not.toContain("shell-identity-org");
  });

  it("adds coarse-hit-target while retaining fine pointer py-1 pr-3 pl-1.5", () => {
    for (const identity of [candidateIdentity, staffIdentity]) {
      const tag = renderMenu(identity).match(
        /<button[^>]*data-testid="shell-context-trigger"[^>]*>/,
      )?.[0];
      expect(tag).toMatch(/class="[^"]*\bcoarse-hit-target\b/);
      for (const token of ["py-1", "pr-3", "pl-1.5"]) expect(tag, token).toContain(` ${token} `);
    }
  });

  it("uses an aria-hidden image with empty alt for avatarUrl in both realms without changing accessibility (ADR-0157)", () => {
    const markup = renderMenu({
      ...candidateIdentity,
      avatarUrl: "https://signed.example/avatars/p/avatar-1a2b3c4d.jpg",
    });
    expect(markup).toContain('data-testid="shell-avatar-image"');
    expect(markup).toContain('alt=""');
    // The image replaces the initial; the trigger's aria-label still names the person.
    expect(markup).not.toContain(">M</span>");
    expect(markup).toContain('aria-label="Minato Aizawa"');
    const staffWithAvatar = renderMenu({
      ...staffIdentity,
      avatarUrl: "https://signed.example/avatars/p/avatar-1a2b3c4d.jpg",
    });
    expect(staffWithAvatar).toContain('data-testid="shell-avatar-image"');
    expect(staffWithAvatar).not.toContain(">H</span>");
    expect(renderMenu(staffIdentity)).not.toContain("shell-avatar-image");
  });

  it("orders identity, theme, language, settings, staff organization settings, switch and sign-out", () => {
    expectInOrder(renderMenu(candidateIdentity), [
      "minato@example.com",
      'role="radiogroup"',
      'data-testid="shell-language-toggle"',
      'data-testid="shell-settings"',
      'data-testid="shell-switch-realm"',
      'data-testid="shell-signout"',
    ]);
    expectInOrder(renderMenu(staffIdentity), [
      "Hana Staff",
      "staff@example.com",
      "Example Corp",
      'role="radiogroup"',
      'data-testid="shell-language-toggle"',
      'data-testid="shell-settings"',
      'data-testid="shell-org-settings"',
      'data-testid="shell-switch-realm"',
      'data-testid="shell-signout"',
    ]);
  });

  it("shares inline theme and language controls with staff and posts realm=candidate to /api/locale", () => {
    const markup = renderMenu(candidateIdentity);
    // The lifted theme radiogroup: three radios, SSR default Auto.
    expect(markup).toContain('aria-label="テーマ"');
    for (const mode of ["auto", "light", "dark"]) {
      const testidAt = markup.indexOf(`data-testid="shell-theme-option-${mode}"`);
      expect(testidAt, mode).toBeGreaterThanOrEqual(0);
      const tag = markup.slice(markup.lastIndexOf("<", testidAt), markup.indexOf(">", testidAt));
      expect(tag).toContain('role="radio"');
      expect(tag).toContain(`aria-checked="${mode === "auto" ? "true" : "false"}"`);
    }
    // The lifted language disclosure: four locales, current value marked.
    const options = markup.slice(markup.indexOf('data-testid="shell-language-options"'));
    for (const locale of SUPPORTED_LOCALES) {
      expect(options).toContain(`data-testid="shell-locale-option-${locale}"`);
    }
    expectCurrentLocaleMarked(options);
    // The hidden native form rides both realms, carrying the `realm` of the face it sits on.
    const formAt = markup.indexOf('action="/api/locale"');
    expect(formAt).toBeGreaterThanOrEqual(0);
    const localeForm = markup.slice(formAt, markup.indexOf("</form>", formAt));
    expect(localeForm).toContain('name="locale"');
    expect(localeForm).toContain('name="returnTo"');
    expect(localeForm).toContain('name="realm" value="candidate"');
    const settings = markup.slice(markup.indexOf('data-testid="shell-settings"'));
    expect(settings).toContain("設定");
  });

  it("keeps export and deletion accessible only through settings without direct menu rows", () => {
    const markup = renderMenu(candidateIdentity);
    // The comprehensive settings stay behind the modal door only.
    expect(markup).not.toContain("shell-export-data");
    expect(markup).not.toContain('href="/profile/export"');
    expect(markup).not.toContain("shell-delete-account");
    expect(markup).not.toContain('href="/settings/privacy"');
    expect(markup).toContain('data-testid="shell-switch-realm"');
    expect(markup).toContain('href="/org/signin"');
    // Sign-out uses a hidden native form and the danger treatment (ADR-0097 §4).
    expectSignoutFormWithDangerTreatment(markup);
  });

  it("offers settings to every staff role while hiding organization settings from reviewers (ADR-0091)", () => {
    const markup = renderMenu(staffIdentity);
    expect(markup).toContain('data-testid="shell-settings"');
    const orgSettings = markup.slice(markup.indexOf('data-testid="shell-org-settings"'));
    expect(orgSettings.slice(0, orgSettings.indexOf("</a>"))).toContain('href="/org/profile"');
    expect(orgSettings).toContain("組織設定");
    expect(markup).toContain('href="/?realm=candidate"');
    expect(markup).toContain('action="/org/signout"');
    // Evaluators keep the settings door (it inherits the retired security
    // row's every-role reach) but have no organization-settings page.
    const evaluator = renderMenu({ ...staffIdentity, isEvaluator: true });
    expect(evaluator).toContain('data-testid="shell-settings"');
    expect(evaluator).not.toContain("shell-org-settings");
    expect(evaluator).toContain('data-testid="shell-switch-realm"');
  });

  it("shows organization settings for non-admin staff only with extension items", () => {
    // The core's tabs are the admin's: a member's rail opens nothing in a
    // build without a module, so no door leads to the 403 behind it.
    const member = renderMenu({ ...staffIdentity, isAdmin: false });
    expect(member).toContain('data-testid="shell-settings"');
    expect(member).not.toContain("shell-org-settings");
    expect(member).not.toContain('href="/org/profile"');
    // With an item the shell's loader shows them, the door opens.
    const withItem = renderMenu({
      ...staffIdentity,
      isAdmin: false,
      editionNavItems: ["test-ee-nav"],
    });
    const door = withItem.slice(withItem.indexOf('data-testid="shell-org-settings"'));
    expect(door.slice(0, door.indexOf("</a>"))).toContain('href="/org/test-ee-nav"');
    expect(withItem).not.toContain('href="/org/profile"');
    // An evaluator stays without the door, items or not.
    expect(
      renderMenu({
        ...staffIdentity,
        isAdmin: false,
        isEvaluator: true,
        editionNavItems: ["test-ee-nav"],
      }),
    ).not.toContain("shell-org-settings");
  });

  it("omits standalone scheduling and security settings rows after consolidation", () => {
    for (const identity of [staffIdentity, { ...staffIdentity, isEvaluator: true }]) {
      const markup = renderMenu(identity);
      expect(markup).not.toContain("shell-staff-availability");
      expect(markup).not.toContain("shell-security-settings");
      expect(markup).not.toContain('href="/org/availability"');
      expect(markup).not.toContain('href="/org/security"');
    }
  });

  it("derives staff trigger text and aria-label from email when name is empty", () => {
    const markup = renderMenu({ ...staffIdentity, name: null });
    expect(markup).toContain('aria-label="staff@example.com"');
    expect(markup).toContain(">s</span>");
    expect(markup).not.toContain("Hana Staff");
  });

  it("omits security settings from the candidate menu", () => {
    const markup = renderMenu(candidateIdentity);
    expect(markup).not.toContain("shell-security-settings");
    expect(markup).not.toContain('href="/org/security"');
    // The organization-settings door is a staff row; candidates never see it.
    expect(markup).not.toContain("shell-org-settings");
  });

  // "Default" = a render without root loader data (ErrorBoundary); a pinned
  // cookie seeds the first render through `InitialThemeContext` (see below).
  it("offers three staff theme choices and defaults to auto without loader data", () => {
    const markup = renderMenu(staffIdentity);
    expect(markup).toContain('aria-label="テーマ"');
    for (const mode of ["auto", "light", "dark"]) {
      const testidAt = markup.indexOf(`data-testid="shell-theme-option-${mode}"`);
      expect(testidAt, mode).toBeGreaterThanOrEqual(0);
      // Inspect the whole start tag without depending on attribute order.
      const tag = markup.slice(markup.lastIndexOf("<", testidAt), markup.indexOf(">", testidAt));
      expect(tag).toContain('role="radio"');
      expect(tag).toContain(`aria-checked="${mode === "auto" ? "true" : "false"}"`);
    }
    // No note restates the pick below the three choices (D-147). Structural
    // pin: the theme section is the radiogroup and no <p> up to the next
    // separator, so a paragraph note under any testid or copy cannot return.
    expectThemeSectionWithoutNote(markup);
    // The old cycling-theme control must not return.
    expect(markup).not.toContain("shell-menu-theme");
    expect(markup).not.toContain("テーマ切替");
  });

  it("checks light during SSR when the root loader supplies light", () => {
    const markup = renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <MemoryRouter initialEntries={["/profile"]}>
          <InitialThemeContext.Provider value="light">
            <ShellContextMenu identity={staffIdentity} />
          </InitialThemeContext.Provider>
        </MemoryRouter>
      </I18nextProvider>,
    );
    for (const mode of ["auto", "light", "dark"]) {
      const testidAt = markup.indexOf(`data-testid="shell-theme-option-${mode}"`);
      expect(testidAt, mode).toBeGreaterThanOrEqual(0);
      const tag = markup.slice(markup.lastIndexOf("<", testidAt), markup.indexOf(">", testidAt));
      expect(tag).toContain(`aria-checked="${mode === "light" ? "true" : "false"}"`);
    }
  });

  it("shows four staff locales with the current selection and posts to /api/locale", () => {
    const markup = renderMenu(staffIdentity);
    const toggle = markup.slice(markup.indexOf('data-testid="shell-language-toggle"'));
    expect(toggle.slice(0, toggle.indexOf(">"))).toContain('aria-expanded="false"');
    // The current value rides a menu item that tints when highlighted: muted, never faint (§4, D-206).
    const toggleButton = toggle.slice(0, toggle.indexOf("</button>"));
    expect(toggleButton).not.toContain("text-fg-faint");
    expect(toggleButton).toContain('class="ml-auto flex items-center gap-1 text-fg-muted">日本語');
    // `hidden` keeps options in SSR markup while removing closed content from
    // focus and accessibility trees. E2E tests cover toggling.
    const options = markup.slice(markup.indexOf('data-testid="shell-language-options"'));
    for (const locale of SUPPORTED_LOCALES) {
      expect(options).toContain(`data-testid="shell-locale-option-${locale}"`);
    }
    for (const name of ["English", "日本語", "简体中文", "繁體中文"]) {
      expect(options).toContain(name);
    }
    // Only the harness's current locale, Japanese, exposes the checkmark.
    expectCurrentLocaleMarked(options);
    const enOption = options.slice(
      options.indexOf('data-testid="shell-locale-option-en"'),
      options.indexOf('data-testid="shell-locale-option-ja"'),
    );
    expect(enOption).toContain("invisible");
    expect(options).not.toContain("shell-locale-option-fr");
    expect(options).not.toContain("shell-locale-option-es");
    // Match LocaleSwitcher: native `/api/locale` form with locale and returnTo.
    expect(markup).toContain('action="/api/locale"');
    expect(markup).toContain('name="locale"');
    expect(markup).toContain('name="returnTo"');
  });

  it("falls back to candidate name alone without email", () => {
    const markup = renderMenu({ ...candidateIdentity, email: null });
    expect(markup).not.toContain("minato@example.com");
    expect(markup).toContain("Minato Aizawa");
  });

  it("uses email for candidate trigger, aria-label and initials without a name", () => {
    const markup = renderMenu({ ...candidateIdentity, name: null });
    expect(markup).toContain('aria-label="minato@example.com"');
    // The avatar initial derives from the same display source.
    expect(markup).toContain(">m</span>");
    // One line is enough when the email IS the display name — the menu
    // header's separate email row is suppressed (aria-label + trigger span +
    // menu-label span = exactly 3 occurrences, not 4).
    expect(markup.match(/minato@example\.com/g)).toHaveLength(3);
    // The generic fallback is NOT reached while an email exists (asserted on
    // the trigger's own label — the realm-switch row's copy also contains
    // “Account” and would mask a whole-markup check).
    expect(markup).not.toContain('aria-label="アカウント"');
  });

  it("uses the account fallback without candidate name or email", () => {
    const markup = renderMenu({ ...candidateIdentity, name: null, email: null });
    expect(markup).toContain('aria-label="アカウント"');
  });
});
import { SUPPORTED_LOCALES } from "@matchwire/schema";
