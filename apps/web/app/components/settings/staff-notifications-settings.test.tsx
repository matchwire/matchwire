import {
  NOTIFICATION_PREFERENCE_DEFAULTS,
  type NotificationExternalChannel,
  STAFF_NOTIFICATION_PREFERENCE_KINDS,
  type StaffNotificationPreferenceKind,
  staffNotificationPreferenceRowsFor,
} from "@matchwire/schema";
import { parseFragment } from "parse5";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import {
  attr,
  byTestId,
  childElements,
  classes,
  elements,
  parentOfTestId,
} from "../../testing/markup-tree";
import {
  NOTIFICATION_SWITCH_CLASSES,
  NOTIFICATION_SWITCH_HEADING_CLASSES,
} from "./notification-push";
import { StaffNotificationsSettings } from "./staff-notifications-settings";

function rowsFor(role: "admin" | "member" | "evaluator") {
  return staffNotificationPreferenceRowsFor({ role });
}

function preferencesFor(rows: ReadonlyArray<StaffNotificationPreferenceKind>) {
  return Object.fromEntries(
    rows.map((kind) => [kind, { ...NOTIFICATION_PREFERENCE_DEFAULTS[kind] }]),
  ) as Record<StaffNotificationPreferenceKind, Record<NotificationExternalChannel, boolean>>;
}

interface SubscriptionView {
  id: string;
  endpoint: string;
  userAgent: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  disabledAt: string | null;
}

function render(loaderData: {
  rows?: ReadonlyArray<StaffNotificationPreferenceKind>;
  preferences?: Record<
    StaffNotificationPreferenceKind,
    Record<NotificationExternalChannel, boolean>
  >;
  emailConfigured: boolean;
  pushConfigured?: boolean;
  vapidPublicKey?: string | null;
  subscriptions?: SubscriptionView[];
}): string {
  const rows = loaderData.rows ?? rowsFor("member");
  const data = {
    rows,
    preferences: loaderData.preferences ?? preferencesFor(rows),
    addedRows: [],
    emailConfigured: loaderData.emailConfigured,
    pushConfigured: loaderData.pushConfigured ?? false,
    vapidPublicKey: loaderData.vapidPublicKey ?? null,
    subscriptions: loaderData.subscriptions ?? [],
  };
  const Stub = createRoutesStub([
    {
      path: "/host",
      Component: () => (
        <StaffNotificationsSettings data={data} action="/api/org-settings-notifications" />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/host"]} />
    </I18nextProvider>,
  );
}

const PUSH_ON = { pushConfigured: true, vapidPublicKey: "test-public-key" };

function expectSavedValueDisabled(markup: string) {
  const at = markup.indexOf('data-testid="notification-toggle-mutual_interest-push"');
  const button = markup.slice(markup.lastIndexOf("<button", at), markup.indexOf(">", at) + 1);
  expect(button).toContain('aria-checked="true"');
  expect(button).toContain("disabled");
}

describe("staff notification settings", () => {
  it("shows only evaluation notifications for reviewers (P14)", () => {
    const markup = render({ rows: rowsFor("evaluator"), emailConfigured: true });
    expect(markup).toContain('data-testid="notification-row-evaluation_requested"');
    const rowMarks = markup.match(/data-testid="notification-row-/g) ?? [];
    expect(rowMarks).toHaveLength(1);
    expect(markup).not.toMatch(/data-testid="[^"]+-note"/);
  });

  it("shows nine member rows including agreement_answered and proposal_requested without retired counter-request rows", () => {
    const markup = render({ rows: rowsFor("member"), emailConfigured: true });
    const rowMarks = markup.match(/data-testid="notification-row-/g) ?? [];
    expect(rowMarks).toHaveLength(9);
    expect(markup).toContain('data-testid="notification-row-proposal_requested"');
    expect(markup).not.toContain('data-testid="notification-row-counter_request_received"');
    expect(markup).not.toContain("条件の相談");
    expect(markup.match(/data-testid="[^"]+-note"/g)).toEqual(['data-testid="digest-note"']);
  });

  it("orders nine admin rows as designed", () => {
    const markup = render({ rows: rowsFor("admin"), emailConfigured: true });
    const rowMarks = markup.match(/data-testid="notification-row-/g) ?? [];
    expect(rowMarks).toHaveLength(9);
    const positions = STAFF_NOTIFICATION_PREFERENCE_KINDS.map((kind) =>
      markup.indexOf(`data-testid="notification-row-${kind}"`),
    );
    expect(positions.every((at) => at >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((left, right) => left - right));
    expect(markup).not.toContain("承認");
  });

  it("matches candidate headings and status text and uses approved labels for new rows", () => {
    const markup = render({ rows: rowsFor("admin"), emailConfigured: true });
    expect(markup).toContain('data-testid="notifications-heading"');
    expect(markup).toContain("通知設定");
    expect(markup).not.toContain("選考やメッセージの動きを、アプリの外でも受け取れます。");
    expect(markup).toContain("通知の種類");
    expect(markup).toContain("メール");
    expect(markup).toContain("オン");
    for (const label of [
      "両想いが成立したとき",
      "面接日程が動いたとき",
      "確定した面接が近づいたとき",
      "面接が行われたとき",
      "選考の判断が要るとき",
      "評価を頼まれたとき",
      "新しいメッセージ",
    ]) {
      expect(markup).toContain(label);
    }
  });

  it("shows digestNote only for message_received", () => {
    const markup = render({ emailConfigured: true });
    const notes = markup.match(/data-testid="digest-note"/g) ?? [];
    expect(notes).toHaveLength(1);
    expect(markup).toContain("まとめて届きます");
  });

  it("omits push-gate-note above the table even while checking (v7-1)", () => {
    const markup = render({ emailConfigured: true, ...PUSH_ON });
    expect(markup).not.toContain('data-testid="push-gate-note"');
    expect(markup).not.toContain("このブラウザで通知を受け取ると設定できます。");
    // The checking face still keeps the saved value, disabled (shared gate).
    expectSavedValueDisabled(markup);
  });

  it("disables email without SMTP and removes push entirely without VAPID", () => {
    const markup = render({ emailConfigured: false });
    expect(markup).toContain('data-testid="email-not-configured"');
    expect(markup).toContain("SMTP");
    expect(markup).toContain('data-testid="email-disabled-mutual_interest"');
    expect(markup).not.toContain('data-testid="notification-row-new_candidate"');
    expect(markup.match(/<th\b/g)).toHaveLength(2);
    expect(markup).not.toContain('data-testid="push-section"');
    expect(markup).not.toContain("プッシュ");
  });

  it("adds push toggles to every visible row and a channel heading distinct from the action with VAPID configured", () => {
    const markup = render({ rows: rowsFor("member"), emailConfigured: true, ...PUSH_ON });
    for (const kind of rowsFor("member")) {
      expect(markup).toContain(`data-testid="notification-toggle-${kind}-push"`);
    }
    expect(markup).toContain('data-testid="push-section"');
    expect(markup).toContain('data-testid="browser-push-control"');
    const section = markup.slice(
      markup.indexOf('data-testid="push-section"'),
      markup.indexOf('data-testid="browser-push-control"'),
    );
    expect(section).toContain("プッシュ通知");
    expect(section).not.toContain("このブラウザで受け取る");
  });

  it("places the user agent and trailing unsubscribe above the subscription date (v7-2)", () => {
    const markup = render({
      emailConfigured: true,
      ...PUSH_ON,
      subscriptions: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          endpoint: "https://push.example.com/sub-1",
          userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/126",
          createdAt: "2026-07-13T00:00:00.000Z",
          lastUsedAt: null,
          disabledAt: null,
        },
      ],
    });
    expect(markup).toContain("受け取っているブラウザ");
    expect(markup).toContain("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/126");
    // What the browser called itself breaks inside its own box (D-307).
    const agent = markup
      .match(
        /<span class="([^"]*)" data-testid="push-browser-agent-11111111-1111-4111-8111-111111111111">/,
      )?.[1]
      ?.split(/\s+/);
    expect(agent).toContain("wrap-anywhere");
    expect(agent).toContain("block");
    // Line 2: the registration date sits in its own block, sub scale, faint.
    const dateAt = markup.indexOf(
      'data-testid="push-browser-date-11111111-1111-4111-8111-111111111111"',
    );
    expect(dateAt).toBeGreaterThan(-1);
    const dateSpan = markup.slice(
      markup.lastIndexOf("<span", dateAt),
      markup.indexOf(">", dateAt) + 1,
    );
    expect(dateSpan).toContain("block");
    expect(dateSpan).toContain("text-sub");
    expect(dateSpan).toContain("text-fg-faint");
    // The UA line comes first; the date sits beneath it in source order.
    const uaAt = markup.indexOf("Mozilla/5.0 (Macintosh");
    expect(uaAt).toBeLessThan(dateAt);
    // The remove verb rides the row's right end.
    const row = markup.slice(
      markup.indexOf('data-testid="push-browser-11111111-1111-4111-8111-111111111111"') - 300,
      markup.indexOf('data-testid="push-browser-remove-11111111-1111-4111-8111-111111111111"') +
        200,
    );
    expect(row).toContain("ml-auto");
    expect(markup).toContain("解除");
  });

  it("shows only the raw user agent and date without OS, browser or registration labels", () => {
    const markup = render({
      emailConfigured: true,
      ...PUSH_ON,
      subscriptions: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          endpoint: "https://push.example.com/sub-1",
          userAgent: null,
          createdAt: "2026-07-13T00:00:00.000Z",
          lastUsedAt: null,
          disabledAt: "2026-07-20T00:00:00.000Z",
        },
      ],
    });
    expect(markup).toContain("不明なブラウザ");
    expect(markup).not.toContain("登録:");
    expect(markup).toContain('data-testid="push-browser-disabled"');
    expect(markup).not.toContain("push-browser-last-delivered-");
    expect(markup).not.toContain("最後に届いた");
  });

  it("shows last delivery below registration in matching small type before invalid status", () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const markup = render({
      emailConfigured: true,
      ...PUSH_ON,
      subscriptions: [
        {
          id,
          endpoint: "https://push.example.com/sub-1",
          userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/126",
          createdAt: "2026-07-13T00:00:00.000Z",
          lastUsedAt: "2026-09-01T09:30:00.000Z",
          disabledAt: "2026-09-03T00:00:00.000Z",
        },
      ],
    });
    const dateAt = markup.indexOf(`data-testid="push-browser-date-${id}"`);
    const deliveredAt = markup.indexOf(`data-testid="push-browser-last-delivered-${id}"`);
    const disabledAt = markup.indexOf('data-testid="push-browser-disabled"');
    expect(dateAt).toBeGreaterThan(-1);
    expect(deliveredAt).toBeGreaterThan(dateAt);
    expect(disabledAt).toBeGreaterThan(deliveredAt);
    const span = markup.slice(
      markup.lastIndexOf("<span", deliveredAt),
      markup.indexOf("</span>", deliveredAt),
    );
    expect(span).toContain("block");
    expect(span).toContain("text-sub");
    expect(span).toContain("text-fg-faint");
    expect(span).toMatch(/>最後に届いた: [^<]+$/);
    expect(span).not.toContain("前");
  });
});

describe("single-line switches and stacked rows in narrow containers (D-314)", () => {
  it("keeps switches and headings on one line and stacks email and push below 320px", () => {
    const markup = render({
      emailConfigured: true,
      pushConfigured: true,
      vapidPublicKey: "test-public-key",
    });
    const root = parseFragment(markup);
    const all = elements(root);
    const switches = all.filter(
      (element) => element.tagName === "button" && attr(element, "role") === "switch",
    );
    const rows = all.filter((element) =>
      attr(element, "data-testid")?.startsWith("notification-row-"),
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(switches).toHaveLength(2 * rows.length);
    for (const button of switches) expect(classes(button)).toContain(NOTIFICATION_SWITCH_CLASSES);
    expect(
      all
        .filter((element) => element.tagName === "th")
        .map((heading) => classes(heading).includes(NOTIFICATION_SWITCH_HEADING_CLASSES)),
    ).toEqual([false, true, true]);
    expect(classes(byTestId(root, "notifications-table"))).toContain("@max-xs:block");
    const scrollBox = parentOfTestId(root, "notifications-table");
    const box = all.find(
      (element) => scrollBox !== undefined && childElements(element).includes(scrollBox),
    );
    expect(classes(box)).toEqual(["@container"]);
    expect(markup).not.toContain("@max-sm:");
    // One channel word in front of every switch, out of the accessibility tree.
    const words = all.filter((element) => classes(element).includes("@max-xs:inline"));
    expect(words).toHaveLength(switches.length);
    for (const word of words) expect(attr(word, "aria-hidden")).toBe("true");
  });

  it("avoids stacking an email-only table", () => {
    const markup = render({ emailConfigured: true });
    expect(markup).not.toContain("@max-");
    expect(markup).not.toContain("@container");
  });
});
