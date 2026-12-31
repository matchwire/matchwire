import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { AccountSettings, AvatarSettings } from "./avatar-settings";

/**
 * The account tab's static contract: the identity row anchors the tab in
 * every storage configuration, the time-zone setting has moved here from
 * availability, the name row mounts only with a staff prefill (ADR-0188:
 * one input prefilled with the display name, right under the identity row
 * inside the profile section), the avatar block joins it only with storage
 * configured (never a disabled face), the initials fallback mirrors the
 * header's three-source rule, the picker only accepts the closed format
 * vocabulary, removal is offered only while an avatar exists, and the
 * rendered image follows the shell-identity prop. The crop dialog's
 * behavior lives in `avatar-settings.interaction.test.tsx`.
 */

function render(element: React.ReactElement): string {
  const Stub = createRoutesStub([{ path: "/profile", Component: () => element }]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/profile"]} />
    </I18nextProvider>,
  );
}

const ACTION = "/api/settings-account";

describe("AvatarSettings", () => {
  it("without an avatar: initials preview, no image, no remove control", () => {
    const markup = render(
      <AvatarSettings url={null} name="Minato Aizawa" email="m@example.com" action={ACTION} />,
    );
    expect(markup).toContain('data-testid="avatar-settings"');
    expect(markup).toContain(">M</span>");
    expect(markup).not.toContain("avatar-settings-image");
    expect(markup).not.toContain("avatar-delete-open");
    // The picker's accept mirrors the server's closed format vocabulary.
    expect(markup).toContain('accept="image/jpeg,image/png,image/webp"');
  });

  it("with an avatar: decorative image plus the two-step remove trigger", () => {
    const markup = render(
      <AvatarSettings
        url="https://signed.example/avatars/p/avatar-1a2b3c4d.jpg"
        name="Minato Aizawa"
        email="m@example.com"
        action={ACTION}
      />,
    );
    expect(markup).toContain('data-testid="avatar-settings-image"');
    expect(markup).toContain('alt=""');
    expect(markup).toContain('data-testid="avatar-delete-open"');
    expect(markup).not.toContain(">M</span>");
  });

  it("a nameless candidate's initial derives from the email, like the header", () => {
    const markup = render(
      <AvatarSettings url={null} name={null} email="minato@example.com" action={ACTION} />,
    );
    expect(markup).toContain(">m</span>");
  });
});

describe("AccountSettings", () => {
  it("storage configured: identity row plus the avatar block", () => {
    const markup = render(
      <AccountSettings
        data={{ email: "minato@example.com", avatarStorageConfigured: true }}
        avatarUrl={null}
        name="Minato Aizawa"
        action={ACTION}
      />,
    );
    expect(markup).toContain('data-testid="account-email"');
    expect(markup).toContain(">minato@example.com</span>");
    expect(markup).toContain('data-testid="account-profile-heading"');
    expect(markup).toContain("プロフィール");
    expect(markup).toMatch(/class="[^"]*mt-4[^"]*" data-testid="account-identity"/);
    expect(markup).toContain('data-testid="avatar-settings"');
    expect(markup).toContain('data-testid="account-time-zone"');
    expect(markup).toMatch(
      /class="[^"]*mt-4[^"]*space-y-3[^"]*" data-testid="account-time-zone-content"/,
    );
    expect(markup).toContain('data-testid="account-time-zone-select"');
  });

  it("no nameEditor (the candidate mount): no name row at all", () => {
    const markup = render(
      <AccountSettings
        data={{ email: "minato@example.com", avatarStorageConfigured: false }}
        avatarUrl={null}
        name="Minato Aizawa"
        action={ACTION}
      />,
    );
    expect(markup).not.toContain("account-name");
    expect(markup).not.toContain('name="name"');
  });

  it("nameEditor: ONE name row prefilled with the display name, between the identity row and the avatar block", () => {
    const markup = render(
      <AccountSettings
        data={{ email: "minato@example.com", avatarStorageConfigured: true }}
        avatarUrl={null}
        name="Minato Aizawa"
        action="/api/org-settings-account"
        nameEditor={{ name: "Minato Aizawa" }}
      />,
    );
    const order = [
      "account-profile-heading",
      "account-identity",
      "account-name",
      "avatar-settings",
    ].map((id) => markup.indexOf(`data-testid="${id}"`));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((x, y) => x - y)).toEqual(order);
    expect(markup).toMatch(
      /data-testid="account-name-input"[^>]*value="Minato Aizawa"|value="Minato Aizawa"[^>]*data-testid="account-name-input"/,
    );
    expect(markup).toContain('name="name"');
    expect(markup).toMatch(/autocomplete="name"/i);
    expect(markup).toContain('value="save-name"');
    expect(markup).toContain('data-testid="account-name-save"');
    expect(markup).toContain("氏名");
  });

  it("storage unconfigured: identity and time zone remain — zero avatar trace, no disabled face", () => {
    const markup = render(
      <AccountSettings
        data={{ email: "minato@example.com", avatarStorageConfigured: false }}
        avatarUrl={null}
        name="Minato Aizawa"
        action={ACTION}
      />,
    );
    expect(markup).toContain('data-testid="account-email"');
    expect(markup).toContain('data-testid="account-time-zone"');
    expect(markup).toContain('data-testid="account-time-zone-save"');
    expect(markup).not.toContain("avatar-settings");
    expect(markup).not.toContain("avatar-change");
  });
});
