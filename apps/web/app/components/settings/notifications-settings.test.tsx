import {
  CANDIDATE_NOTIFICATION_PREFERENCE_KINDS,
  type CandidateNotificationPreferenceKind,
  NOTIFICATION_PREFERENCE_DEFAULTS,
  type NotificationExternalChannel,
} from "@matchwire/schema";
import { type DefaultTreeAdapterTypes, parseFragment } from "parse5";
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
  notificationTableShape,
} from "./notification-push";
import { NotificationsSettings } from "./notifications-settings";

/**
 * The shared notifications body (the settings modal's notifications tab)
 * renders a row per candidate notification kind with digest guidance, an honest disabled
 * email column when SMTP is unavailable, and browser push controls with
 * registered-device state when VAPID is configured. An unconfigured push
 * channel renders no push column or cell, and a note says why. Integration tests
 * cover loader, action, and database behavior through the resource route.
 */

function clone(): Record<
  CandidateNotificationPreferenceKind,
  Record<NotificationExternalChannel, boolean>
> {
  return Object.fromEntries(
    CANDIDATE_NOTIFICATION_PREFERENCE_KINDS.map((kind) => [
      kind,
      { ...NOTIFICATION_PREFERENCE_DEFAULTS[kind] },
    ]),
  ) as Record<CandidateNotificationPreferenceKind, Record<NotificationExternalChannel, boolean>>;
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
  preferences?: ReturnType<typeof clone>;
  emailConfigured: boolean;
  pushConfigured?: boolean;
  smsConfigured?: boolean;
  smsPhone?: "contact" | "auth_only" | "none";
  vapidPublicKey?: string | null;
  subscriptions?: SubscriptionView[];
}): string {
  const data = {
    preferences: loaderData.preferences ?? clone(),
    emailConfigured: loaderData.emailConfigured,
    pushConfigured: loaderData.pushConfigured ?? false,
    smsConfigured: loaderData.smsConfigured ?? false,
    smsPhone: loaderData.smsPhone ?? "contact",
    vapidPublicKey: loaderData.vapidPublicKey ?? null,
    subscriptions: loaderData.subscriptions ?? [],
  };
  const Stub = createRoutesStub([
    {
      path: "/host",
      Component: () => <NotificationsSettings data={data} action="/api/settings-notifications" />,
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/host"]} />
    </I18nextProvider>,
  );
}

const PUSH_ON = { pushConfigured: true, vapidPublicKey: "test-public-key" };

function expectBothChannelsUnconfigured(markup: string) {
  expect(markup.match(/<th\b/g)).toHaveLength(2);
  expect(markup).toContain('data-testid="push-not-configured"');
  expect(markup).not.toContain('data-testid="push-disabled-');
}

function expectOutlineRemoveButton(markup: string) {
  const removeButton = markup.slice(
    markup.lastIndexOf("<button", markup.indexOf('data-testid="push-browser-remove-')),
    markup.indexOf('data-testid="push-browser-remove-') + 100,
  );
  expect(removeButton).toContain("border-border");
  expect(removeButton).not.toContain("border-transparent");
  expect(removeButton).not.toContain("bg-transparent");
}

describe("notification settings body", () => {
  it("renders a row with an email toggle for each candidate kind when SMTP is configured", () => {
    const markup = render({ emailConfigured: true });
    expect(markup).toContain('data-testid="notifications-heading"');
    expect(markup).toContain("通知設定");
    for (const kind of CANDIDATE_NOTIFICATION_PREFERENCE_KINDS) {
      expect(markup).toContain(`data-testid="notification-row-${kind}"`);
      expect(markup).toContain(`data-testid="notification-toggle-${kind}-email"`);
    }
    expect(markup).not.toContain('data-testid="email-not-configured"');
  });

  it("renders candidate notification rows in schema order", () => {
    const root = parseFragment(render({ emailConfigured: true }));
    const rows = childElements(tagged(root, "tbody")[0]);
    expect(rows.map((row) => attr(row, "data-testid"))).toEqual(
      CANDIDATE_NOTIFICATION_PREFERENCE_KINDS.map((kind) => `notification-row-${kind}`),
    );
  });

  it("shows the digest note on the message_received row only", () => {
    const markup = render({ emailConfigured: true });
    const notes = markup.match(/data-testid="digest-note"/g) ?? [];
    expect(notes).toHaveLength(1);
    expect(markup).toContain("まとめて届きます");
  });

  it("reflects an override: a disabled cell renders the off state with aria-checked=false", () => {
    const preferences = clone();
    preferences.mutual_interest.email = false;
    const markup = render({ preferences, emailConfigured: true });
    const mutualInterest = markup.slice(
      markup.indexOf('data-testid="notification-row-mutual_interest"'),
      markup.indexOf('data-testid="notification-row-interview_schedule_updated"'),
    );
    expect(mutualInterest).toContain('aria-checked="false"');
  });

  it("disables the email column honestly when SMTP is not configured", () => {
    const markup = render({ emailConfigured: false });
    expect(markup).toContain('data-testid="email-not-configured"');
    expect(markup).toContain("SMTP");
    expect(markup).not.toContain('data-testid="notification-toggle-mutual_interest-email"');
    expect(markup).toContain('data-testid="email-disabled-mutual_interest"');
    // Both channels unconfigured: the table stays two columns and each
    // unavailable channel has an honest nearby reason.
    expectBothChannelsUnconfigured(markup);
  });

  it("keeps kind and email columns with an adjacent explanation when VAPID is missing", () => {
    const markup = render({ emailConfigured: true, pushConfigured: false });
    expect(markup).toContain('data-testid="push-not-configured"');
    expect(markup).toContain("この環境ではプッシュ通知を利用できません");
    expect(markup).not.toContain('data-testid="push-disabled-');
    expect(markup).not.toContain('data-testid="push-section"');
    // The header is kind + email only — no dead push controls.
    expect(markup.match(/<th\b/g)).toHaveLength(2);
    expect(markup).toContain("プッシュ通知");
    // Every candidate kind keeps its row and none grows a push toggle.
    for (const kind of CANDIDATE_NOTIFICATION_PREFERENCE_KINDS) {
      expect(markup).toContain(`data-testid="notification-row-${kind}"`);
      expect(markup).toContain(`data-testid="notification-toggle-${kind}-email"`);
      expect(markup).not.toContain(`data-testid="notification-toggle-${kind}-push"`);
    }
  });

  it("omits inactive and employer-only kinds unavailable to candidates", () => {
    const markup = render({ emailConfigured: true, pushConfigured: true });
    expect(markup).not.toContain('data-testid="notification-row-new_candidate"');
    expect(markup).not.toContain(
      'data-testid="notification-row-interview_slot_confirmation_nudge"',
    );
  });

  it("renders stored aria-checked values with disabled switches during SSR checks without a gate message", () => {
    const preferences = clone();
    preferences.mutual_interest.push = false;
    const markup = render({ preferences, emailConfigured: true, ...PUSH_ON });
    // Static markup = the SSR output = the hydration initial state: the
    // machine starts at checking, so every push cell keeps its saved face,
    // inert until detection resolves.
    const button = (kind: string): string => {
      const at = markup.indexOf(`data-testid="notification-toggle-${kind}-push"`);
      return markup.slice(markup.lastIndexOf("<button", at), markup.indexOf(">", at) + 1);
    };
    expect(button("mutual_interest")).toContain('aria-checked="false"');
    expect(button("mutual_interest")).toContain("disabled");
    expect(button("interview_schedule_updated")).toContain('aria-checked="true"');
    expect(button("interview_schedule_updated")).toContain("disabled");
    expect(markup).not.toContain('data-testid="push-gate-note"');
  });

  it("renders push toggles for every kind and the push section when VAPID is set", () => {
    const markup = render({ emailConfigured: true, ...PUSH_ON });
    for (const kind of CANDIDATE_NOTIFICATION_PREFERENCE_KINDS) {
      expect(markup).toContain(`data-testid="notification-toggle-${kind}-push"`);
    }
    expect(markup).toContain('data-testid="push-section"');
    expect(markup).toContain('data-testid="browser-push-control"');
    // The VAPID PRIVATE key never exists in the loader data; the public key
    // is client-input material, not rendered text — no key text in the DOM.
    expect(markup).not.toContain("MW_VAPID_PRIVATE_KEY");
  });

  it("uses the channel name as the heading without repeating the subscription action", () => {
    const markup = render({ emailConfigured: true, ...PUSH_ON });
    // The section heading names the channel…
    const section = markup.slice(
      markup.indexOf('data-testid="push-section"'),
      markup.indexOf('data-testid="browser-push-control"'),
    );
    expect(section).toContain("プッシュ通知");
    // …and never repeats the subscribe verb copy as a heading.
    expect(section).not.toContain("このブラウザで受け取る");
    // The status line renders separately from any verb.
    expect(markup).toContain('data-testid="browser-push-state"');
  });

  it("places the user agent and trailing removal above the registration date in two rows matching staff (v7-2)", () => {
    const markup = render({
      emailConfigured: true,
      ...PUSH_ON,
      subscriptions: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          endpoint: "https://push.example.com/sub-1",
          userAgent: "Mozilla/5.0 Chrome",
          createdAt: "2026-07-01T00:00:00.000Z",
          lastUsedAt: null,
          disabledAt: null,
        },
      ],
    });
    // The list gets its own quiet heading.
    expect(markup).toContain("受け取っているブラウザ");
    // What the browser called itself breaks inside its own box.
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
    const uaAt = markup.indexOf("Mozilla/5.0 Chrome");
    expect(uaAt).toBeLessThan(dateAt);
    // Row-item grammar: remove pushed to the right end.
    const row = markup.slice(
      markup.indexOf('data-testid="push-browser-11111111-1111-4111-8111-111111111111"') - 300,
      markup.indexOf('data-testid="push-browser-remove-11111111-1111-4111-8111-111111111111"') +
        200,
    );
    expect(row).toContain("ml-auto");
    // The one-line wrap grammar retired with v7-2: the row no longer wraps.
    expect(row).not.toContain("flex-wrap");
    // The remove control is a real outline button — never ghost.
    expectOutlineRemoveButton(markup);
  });

  it("lists registered browsers with the disabled mark and a remove control", () => {
    const markup = render({
      emailConfigured: true,
      ...PUSH_ON,
      subscriptions: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          endpoint: "https://push.example.com/sub-1",
          userAgent: "Mozilla/5.0 Chrome",
          createdAt: "2026-07-01T00:00:00.000Z",
          lastUsedAt: null,
          disabledAt: null,
        },
        {
          id: "22222222-2222-4222-8222-222222222222",
          endpoint: "https://push.example.com/sub-2",
          userAgent: null,
          createdAt: "2026-07-02T00:00:00.000Z",
          lastUsedAt: null,
          disabledAt: "2026-07-10T00:00:00.000Z",
        },
      ],
    });
    expect(markup).toContain('data-testid="push-browsers"');
    expect(markup).toContain("Mozilla/5.0 Chrome");
    expect(markup).toContain("不明なブラウザ");
    const disabledMarks = markup.match(/data-testid="push-browser-disabled"/g) ?? [];
    expect(disabledMarks).toHaveLength(1);
    expect(markup).toContain(
      'data-testid="push-browser-remove-11111111-1111-4111-8111-111111111111"',
    );
    // AC4: never-delivered rows carry no third line at all (D-054).
    expect(markup).not.toContain("push-browser-last-delivered-");
    expect(markup).not.toContain("最後に届いた");
  });

  it("shows the last delivery date below registration in the same small type (D-054)", () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const markup = render({
      emailConfigured: true,
      ...PUSH_ON,
      subscriptions: [
        {
          id,
          endpoint: "https://push.example.com/sub-1",
          userAgent: "Mozilla/5.0 Chrome",
          createdAt: "2026-07-01T00:00:00.000Z",
          lastUsedAt: "2026-09-01T09:30:00.000Z",
          disabledAt: null,
        },
      ],
    });
    const dateAt = markup.indexOf(`data-testid="push-browser-date-${id}"`);
    const deliveredAt = markup.indexOf(`data-testid="push-browser-last-delivered-${id}"`);
    expect(dateAt).toBeGreaterThan(-1);
    expect(deliveredAt).toBeGreaterThan(dateAt);
    const span = markup.slice(
      markup.lastIndexOf("<span", deliveredAt),
      markup.indexOf("</span>", deliveredAt),
    );
    expect(span).toContain("block");
    expect(span).toContain("text-sub");
    expect(span).toContain("text-fg-faint");
    expect(span).toMatch(/>最後に届いた: [^<]+$/);
    // Absolute date, the same face as the registration date — never relative.
    expect(span).toContain("2026");
    expect(span).not.toContain("前");
  });

  it("orders registration, last delivery and invalid status on previously delivered invalid rows", () => {
    const id = "22222222-2222-4222-8222-222222222222";
    const markup = render({
      emailConfigured: true,
      ...PUSH_ON,
      subscriptions: [
        {
          id,
          endpoint: "https://push.example.com/sub-2",
          userAgent: null,
          createdAt: "2026-07-02T00:00:00.000Z",
          lastUsedAt: "2026-07-08T00:00:00.000Z",
          disabledAt: "2026-07-10T00:00:00.000Z",
        },
      ],
    });
    const dateAt = markup.indexOf(`data-testid="push-browser-date-${id}"`);
    const deliveredAt = markup.indexOf(`data-testid="push-browser-last-delivered-${id}"`);
    const disabledAt = markup.indexOf('data-testid="push-browser-disabled"');
    expect(dateAt).toBeGreaterThan(-1);
    expect(deliveredAt).toBeGreaterThan(dateAt);
    expect(disabledAt).toBeGreaterThan(deliveredAt);
  });
});

describe("SMS column", () => {
  it("places SMS last for contact numbers with reminder switches and silent dashes elsewhere", () => {
    const markup = render({ emailConfigured: true, smsConfigured: true, smsPhone: "contact" });
    // Keep the mock column order of kind, email, optional push and SMS. SMS always comes last.
    const headers = markup.match(/<th\b[^>]*>([^<]*)</g) ?? [];
    expect(headers.at(-1)).toContain("SMS");
    // Only interview_reminder has a live SMS switch, enabled by default.
    const at = markup.indexOf('data-testid="notification-toggle-interview_reminder-sms"');
    expect(at).toBeGreaterThanOrEqual(0);
    const button = markup.slice(markup.lastIndexOf("<button", at), markup.indexOf(">", at) + 1);
    expect(button).toContain('aria-checked="true"');
    expect(button).toContain("「確定した面接が近づいたとき」のSMS通知を切り替える");
    const smsToggles = markup.match(/data-testid="notification-toggle-\w+-sms"/g) ?? [];
    expect(smsToggles).toHaveLength(1);
    // The other rows show aria-hidden dashes.
    const dashes = markup.match(/aria-hidden="true"[^>]*>—</g) ?? [];
    expect(dashes).toHaveLength(CANDIDATE_NOTIFICATION_PREFERENCE_KINDS.length - 1);
  });

  it("omits the entire SMS column when unconfigured", () => {
    const markup = render({ emailConfigured: true, smsConfigured: false });
    expect(markup).not.toContain("-sms");
    expect(markup).not.toContain(">SMS<");
  });

  it("shows a static verification note without a button for missing numbers", () => {
    const markup = render({ emailConfigured: true, smsConfigured: true, smsPhone: "none" });
    const at = markup.indexOf('data-testid="sms-note-interview_reminder"');
    expect(at).toBeGreaterThanOrEqual(0);
    expect(markup).toContain("番号の確認後");
    const cell = markup.slice(at, markup.indexOf("</td>", at));
    expect(cell).not.toContain("<button");
  });

  it("explains contact registration for authentication-only numbers (ruling A, D-033)", () => {
    const markup = render({ emailConfigured: true, smsConfigured: true, smsPhone: "auth_only" });
    expect(markup).toContain('data-testid="sms-note-interview_reminder"');
    expect(markup).toContain("連絡先として登録後");
    expect(markup).not.toContain('data-testid="notification-toggle-interview_reminder-sms"');
  });
});

/** The parsed markup's elements of one tag name, in document order. */
function tagged(root: DefaultTreeAdapterTypes.DocumentFragment, tagName: string) {
  return elements(root).filter((element) => element.tagName === tagName);
}

/** The classes of the box the table reads its width from: the element around the table's scroll box. */
function tableBoxClasses(root: DefaultTreeAdapterTypes.DocumentFragment): string[] {
  const scrollBox = parentOfTestId(root, "notifications-table");
  const box = elements(root).find(
    (element) => scrollBox !== undefined && childElements(element).includes(scrollBox),
  );
  return classes(box);
}

describe("single-line switches and stacked rows in narrow containers (D-314)", () => {
  it("keeps saved and unsubscribed push switches on one line", () => {
    const root = parseFragment(render({ emailConfigured: true, smsConfigured: true, ...PUSH_ON }));
    const switches = tagged(root, "button").filter((button) => attr(button, "role") === "switch");
    // 9 email + 9 gated push + 1 sms.
    expect(switches).toHaveLength(2 * CANDIDATE_NOTIFICATION_PREFERENCE_KINDS.length + 1);
    for (const button of switches) expect(classes(button)).toContain(NOTIFICATION_SWITCH_CLASSES);
    expect(NOTIFICATION_SWITCH_CLASSES).toBe("whitespace-nowrap");
  });

  it("prevents wrapping only in switch column headings and allows name and note headings to wrap", () => {
    const headings = (markup: string) =>
      tagged(parseFragment(markup), "th").map((heading) =>
        classes(heading).includes(NOTIFICATION_SWITCH_HEADING_CLASSES),
      );
    // kind | email (switches) | push (switches) | sms (switches)
    expect(headings(render({ emailConfigured: true, smsConfigured: true, ...PUSH_ON }))).toEqual([
      false,
      true,
      true,
      true,
    ]);
    // Mail unconfigured and no contact number: both columns hold notes.
    expect(
      headings(render({ emailConfigured: false, smsConfigured: true, smsPhone: "none" })),
    ).toEqual([false, false, false]);
  });

  it("stacks three channels below 384px and two below 320px without stacking one", () => {
    const three = render({ emailConfigured: true, smsConfigured: true, ...PUSH_ON });
    const threeRoot = parseFragment(three);
    expect(classes(byTestId(threeRoot, "notifications-table"))).toContain("@max-sm:block");
    expect(tableBoxClasses(threeRoot)).toEqual(["@container"]);
    expect(three).not.toContain("@max-xs:");

    for (const two of [
      render({ emailConfigured: true, ...PUSH_ON }),
      render({ emailConfigured: false, smsConfigured: true, smsPhone: "none" }),
    ]) {
      const twoRoot = parseFragment(two);
      expect(classes(byTestId(twoRoot, "notifications-table"))).toContain("@max-xs:block");
      expect(tableBoxClasses(twoRoot)).toEqual(["@container"]);
      expect(two).not.toContain("@max-sm:");
    }

    const one = render({ emailConfigured: true });
    expect(one).not.toContain("@max-");
    expect(one).not.toContain("@container");
  });

  it("replaces stacked headings with channel names before switches and omits alignment-only dash cells", () => {
    const root = parseFragment(render({ emailConfigured: true, smsConfigured: true, ...PUSH_ON }));
    expect(classes(tagged(root, "thead")[0])).toContain("@max-sm:hidden");
    // One word per channel cell that is drawn stacked, first in its cell and
    // out of the accessibility tree: 9 email + 9 push + 1 sms.
    const cells = tagged(root, "td");
    const words = cells.flatMap((cell) => {
      const first = childElements(cell)[0];
      return classes(first).includes("@max-sm:inline") ? [first] : [];
    });
    expect(words).toHaveLength(2 * CANDIDATE_NOTIFICATION_PREFERENCE_KINDS.length + 1);
    for (const word of words) {
      expect(attr(word, "aria-hidden")).toBe("true");
      expect(classes(word)).toContain("hidden");
    }
    const said = words.map((word) =>
      word?.childNodes.map((node) => ("value" in node ? node.value : "")).join(""),
    );
    expect(said.filter((text) => text === "SMS")).toHaveLength(1);
    expect(new Set(said)).toEqual(new Set(["メール", "プッシュ", "SMS"]));
    // The eight rows SMS does not serve: the cell that only holds the dash.
    const blank = cells.filter((cell) => classes(cell).includes("@max-sm:hidden"));
    expect(blank).toHaveLength(CANDIDATE_NOTIFICATION_PREFERENCE_KINDS.length - 1);
    // No channel word in a cell that is not drawn stacked.
    for (const cell of blank)
      expect(childElements(cell).some((child) => classes(child).includes("@max-sm:inline"))).toBe(
        false,
      );
  });

  it("uses the column count alone to choose the same stacked layout at two breakpoints", () => {
    expect(notificationTableShape(1).box).toBeUndefined();
    expect(notificationTableShape(1).channelWord).toBe("hidden");
    const narrow = notificationTableShape(2);
    const wide = notificationTableShape(3);
    expect(JSON.stringify(wide).replaceAll("@max-sm:", "@max-xs:")).toBe(JSON.stringify(narrow));
    expect(wide.table).toBe("@max-sm:block");
  });
});
