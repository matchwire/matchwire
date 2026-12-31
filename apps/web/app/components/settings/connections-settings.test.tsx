import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { ConnectionsSettings } from "./connections-settings";

type CalendarSlice = {
  configured: boolean;
  connections: { id: string; email: string; invalid: boolean }[];
};

function render(calendar: CalendarSlice, initialEntry = "/host"): string {
  const Stub = createRoutesStub([
    {
      path: "/host",
      Component: () => (
        <ConnectionsSettings data={{ calendar }} action="/api/settings-connections" />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={[initialEntry]} />
    </I18nextProvider>,
  );
}

describe("calendar-only connections tab", () => {
  it("explains configuration problems the candidate cannot resolve instead of leaving a blank view", () => {
    const markup = render({ configured: false, connections: [] });
    expect(markup).not.toContain('data-testid="connections-calendar-group"');
    expect(markup).toContain('data-testid="connections-calendar-unavailable"');
    expect(markup).toContain("カレンダー連携は利用できません");
    expect(markup).toContain("この環境ではカレンダー連携が設定されていません");
    // The AI guide lives on the AI tab, never on this one.
    expect(markup).not.toContain("いつものAIから使う");
  });

  it("shows only Connect Google Calendar when disconnected", () => {
    const markup = render({ configured: true, connections: [] });
    expect(markup).toContain('data-testid="connections-calendar-group"');
    expect(markup).toContain("カレンダー");
    expect(markup).not.toContain("カレンダーにGoogleカレンダーの予定を重ねて表示します。");
    expect(markup).toContain('data-testid="calendar-connect"');
    expect(markup).toContain("Googleカレンダーをつなぐ");
    expect(markup).not.toContain('data-testid="calendar-connect-another"');
    // The kick-off is a DOCUMENT navigation to the start route.
    expect(markup).toContain('action="/settings/connections/google-calendar/start"');
  });

  it("shows connected email, one explanation, one-click disconnect and an additional Google account action", () => {
    const markup = render({
      configured: true,
      connections: [
        { id: "22222222-2222-4222-8222-222222222222", email: "hanako@gmail.com", invalid: false },
      ],
    });
    expect(markup).toContain("Googleカレンダー — hanako@gmail.com");
    expect(markup).toContain("予定の空き状況だけを読み込みます。");
    // One-press disconnect: the button submits directly — no arming step.
    expect(markup).toContain(
      'data-testid="calendar-disconnect-22222222-2222-4222-8222-222222222222"',
    );
    expect(markup).not.toContain('data-testid="revoke-start-calendar');
    expect(markup).toContain('data-testid="calendar-connect-another"');
    expect(markup).toContain("＋ 別のGoogleアカウントをつなぐ");
    expect(markup).not.toContain('data-testid="calendar-connect"');
    // No reconnect lane on a healthy row.
    expect(markup).not.toContain('data-testid="calendar-reconnect-');
  });

  it("offers reconnection with an explanation while keeping disconnect for invalid accounts", () => {
    const markup = render({
      configured: true,
      connections: [
        { id: "33333333-3333-4333-8333-333333333333", email: "old@gmail.com", invalid: true },
      ],
    });
    expect(markup).toContain('data-testid="calendar-invalid-33333333-3333-4333-8333-333333333333"');
    expect(markup).toContain("接続が切れています。");
    expect(markup).toContain(
      'data-testid="calendar-reconnect-33333333-3333-4333-8333-333333333333"',
    );
    expect(markup).toContain("接続し直す");
    expect(markup).toContain(
      'data-testid="calendar-disconnect-33333333-3333-4333-8333-333333333333"',
    );
  });

  it("wraps the action group below long names and breaks oversized words without collapsing the name column", () => {
    const live = "22222222-2222-4222-8222-222222222222";
    const dead = "33333333-3333-4333-8333-333333333333";
    const markup = render({
      configured: true,
      connections: [
        { id: live, email: "hanako@gmail.com", invalid: false },
        { id: dead, email: "old@gmail.com", invalid: true },
      ],
    });
    for (const id of [live, dead]) {
      const row = markup.match(
        new RegExp(`<li class="([^"]*)" data-testid="calendar-connection-${id}">`),
      )?.[1];
      expect(row?.split(/\s+/)).toContain("flex-wrap");
      const name = markup
        .match(new RegExp(`<div class="([^"]*)" data-testid="calendar-name-${id}">`))?.[1]
        ?.split(/\s+/);
      expect(name).toBeDefined();
      // `min-w-0` lets a flex column shrink under its longest word: the word
      // then leaves the column and the row never wraps.
      expect(name).toContain("flex-1");
      expect(name?.filter((entry) => entry.includes("min-w-"))).toEqual([]);
      expect(name).not.toContain("overflow-hidden");
      // The row's own width caps the column, and a word wider than that breaks.
      expect(name).toContain("max-w-full");
      expect(name).toContain("wrap-break-word");
      // `wrap-anywhere` would make the longest word one character wide: the row would never wrap.
      expect(name).not.toContain("wrap-anywhere");
    }
    // One button or two, the set moves as one flex child of the row.
    const actions = (id: string) => {
      const from = markup.indexOf(`data-testid="calendar-actions-${id}"`);
      return markup.slice(from, markup.indexOf("</li>", from));
    };
    expect(actions(live)).not.toContain("calendar-reconnect-");
    expect(actions(live)).toContain(`calendar-disconnect-${live}`);
    expect(actions(dead)).toContain(`calendar-reconnect-${dead}`);
    expect(actions(dead)).toContain(`calendar-disconnect-${dead}`);
    for (const id of [live, dead]) {
      const set = markup
        .match(new RegExp(`<div class="([^"]*)" data-testid="calendar-actions-${id}">`))?.[1]
        ?.split(/\s+/);
      expect(set).toContain("flex-wrap");
      // Two buttons wider than the row fold inside the set instead of leaving it.
      expect(set).not.toContain("shrink-0");
    }
  });

  it("shows callback success or one of three calendar errors within the group", () => {
    const base: CalendarSlice = { configured: true, connections: [] };
    const connected = render(base, "/host?settings=connections&calendar=connected");
    expect(connected).toContain('data-testid="calendar-connected-banner"');
    expect(connected).toContain("Googleカレンダーをつなぎました。");

    const policy = render(base, "/host?settings=connections&calendar_error=policy");
    expect(policy).toContain('data-testid="calendar-error-banner"');
    expect(policy).toContain("会社の管理者の許可が必要です。");

    const denied = render(base, "/host?settings=connections&calendar_error=denied");
    expect(denied).toContain("接続はキャンセルされました。");

    const garbage = render(base, "/host?settings=connections&calendar_error=whatever");
    expect(garbage).not.toContain('data-testid="calendar-error-banner"');
  });
});
