import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { thrownRouteError } from "../components/shell/route-error-test-fixture";
import { enTestInstance, jaTestInstance } from "../i18n/test-instance";
import { resolveInboxTab } from "../messages.server";
import type { Route } from "./+types/messages";
import type { Route as ThreadRoute } from "./+types/message-thread";
import MessageThreadPage, { ErrorBoundary as MessageThreadErrorBoundary } from "./message-thread";
import { UNDERLINE_TAB_LIST_CLASSES } from "../components/ui/tabs";
import MessagesPage from "./messages";

/**
 * The messages route uses database aggregate counts for five flat tabs and
 * preserves the active tab across the numbered pager. It owns a two-pane
 * layout from 981px; at 980px and below it shows one pane — the selected
 * thread with the way back to its list, or the list alone (D-224). The nested
 * URL identifies the selected thread. The loader's page clamping is covered by
 * the route's integration suite.
 */

const THREAD_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_THREAD_ID = "77777777-7777-4777-8777-777777777777";

const entry = {
  threadId: THREAD_ID,
  jobId: null,
  jobTitle: null,
  jobPublished: false,
  candidatePersonId: null,
  candidateName: "Hana Smith",
  employerParticipantPersonId: null,
  employerParticipantName: null,
  messageCount: 1,
  latestMessageAt: new Date("2026-07-10T00:00:00Z").toISOString(),
  snippet: "I saw your profile and wanted to get in touch.",
  receivedAt: new Date("2026-07-09T00:00:00Z").toISOString(),
  workstate: {
    status: "open",
    assigneePersonId: null,
    assigneeName: null,
    assigneeAvatarUrl: null,
  },
};

const baseData = {
  metaTitle: "Messages — matchwire",
  entries: [entry],
  page: 1,
  total: 2,
  pageSize: 50,
  counts: { total: 12, mine: 2, open: 5, in_progress: 4, closed: 3 },
  tab: "mine" as const,
};

/** The `<a>` of one inbox tab, whatever order its attributes come in. */
function tabTag(markup: string, tab: string): string {
  return (
    (markup.match(/<a [^>]*>/g) ?? []).find((a) => a.includes(`data-testid="tab-${tab}"`)) ?? ""
  );
}

function renderMessages(
  loaderData: Record<string, unknown>,
  options: { threadId?: string; search?: string; child?: ReactNode } = {},
): string {
  const params = options.threadId === undefined ? {} : { threadId: options.threadId };
  const Stub = createRoutesStub([
    {
      path: "/messages",
      Component: () => (
        <MessagesPage {...({ loaderData, params } as unknown as Route.ComponentProps)} />
      ),
      children: [
        {
          path: ":threadId",
          Component: () => <>{options.child ?? <div data-testid="stub-thread-pane" />}</>,
        },
      ],
    },
  ]);
  const search = options.search ?? "";
  const entryPath =
    options.threadId === undefined
      ? `/messages${search}`
      : `/messages/${options.threadId}${search}`;
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={[entryPath]} />
    </I18nextProvider>,
  );
}

describe("/messages tab pills", () => {
  it("renders five flat pills with the aggregate counts — not the visible page's length", () => {
    const markup = renderMessages(baseData);
    expect(markup).toContain("自分宛て（2）");
    expect(markup).toContain("すべて（12）");
    expect(markup).toContain("未対応（5）");
    expect(markup).toContain("対応中（4）");
    expect(markup).toContain("対応済み（3）");
  });

  it("uses the plain URL for the personal tab and marks the current tab with other tabs carrying query parameters", () => {
    const markup = renderMessages(baseData);
    expect(markup).toContain('href="/messages"');
    expect(markup).toContain('href="/messages?tab=all"');
    expect(markup).toContain('href="/messages?tab=open"');
    // aria-current rides the active (default mine) pill.
    expect(tabTag(markup, "mine")).toContain('aria-current="page"');
    expect(tabTag(markup, "all")).not.toContain("aria-current");
  });

  it("renders five coarse-target LinkTabs in named navigation with only the current state active", () => {
    const markup = renderMessages(baseData);
    const rail = markup.match(/<nav [^>]*data-testid="message-tabs"[^>]*>/)?.[0] ?? "";
    expect(rail).toContain('aria-label="メッセージのタブ"');
    // The shared list constant: one row of equal-height tabs, as before.
    expect(rail).toContain(`class="${UNDERLINE_TAB_LIST_CLASSES}"`);
    for (const tab of ["mine", "all", "open", "in_progress", "closed"] as const) {
      const tag = tabTag(markup, tab);
      expect(tag, tab).toMatch(/class="[^"]*\bcoarse-hit-target\b/);
      expect(tag, tab).toContain(tab === "mine" ? 'data-state="active"' : 'data-state="inactive"');
    }
    // The count stays inside the label's own sentence (inbox.tabWithCount).
    expect(markup).toContain("自分宛て（2）");
    expect(markup).toContain("（12）");
  });

  it("explains ongoing work and unanswered turns in the personal empty state", () => {
    const markup = renderMessages({ ...baseData, entries: [] });
    expect(markup).toContain(
      "自分宛てのチャットはありません。ここには、自分が対応中のチャットと、自分が返信する番のチャットが表示されます。",
    );
    const allMarkup = renderMessages({ ...baseData, entries: [], tab: "all" });
    expect(allMarkup).toContain("チャットはまだありません");
  });

  it("links empty personal and status tabs to all conversations unless all are empty", () => {
    const mine = renderMessages({ ...baseData, entries: [] });
    expect(mine).toContain('data-testid="messages-empty-show-all"');
    expect(mine).toContain("すべてのチャットを表示");
    expect(mine).toContain('href="/messages?tab=all"');
    const open = renderMessages({ ...baseData, entries: [], tab: "open" });
    expect(open).toContain('data-testid="messages-empty-show-all"');
    // The all tab has nothing to widen into — no fabricated door.
    const all = renderMessages({ ...baseData, entries: [], tab: "all" });
    expect(all).not.toContain('data-testid="messages-empty-show-all"');
  });

  it("gives the standalone all conversations link a coarse target (D-212)", () => {
    const markup = renderMessages({ ...baseData, entries: [] });
    const tag = /<a[^>]*data-testid="messages-empty-show-all"[^>]*>/.exec(markup)?.[0] ?? "";
    expect(tag).toContain('href="/messages?tab=all"');
    expect(tag).toMatch(/class="[^"]*\binline-link\b/);
    expect(tag).toMatch(/class="[^"]*\bcoarse-hit-target\b/);
    expect(tag).toMatch(/class="[^"]*\binline-flex\b/);
  });
});

describe("latest message timestamp in the effective zone and current locale", () => {
  // The instant is 19:00 JST; SSR uses UTC as the device fallback.
  const pinned = {
    ...baseData,
    entries: [{ ...entry, latestMessageAt: new Date("2026-08-01T10:00:00.000Z").toISOString() }],
  };

  it("shows 19:00 in Asia/Tokyo instead of 10:00 UTC", () => {
    const markup = renderMessages({ ...pinned, timeZone: "Asia/Tokyo" });
    expect(markup).toContain("2026/08/01 19:00");
    expect(markup).not.toContain("2026/08/01 10:00");
  });

  it("falls back to 10:00 UTC on SSR without a saved zone", () => {
    const markup = renderMessages({ ...pinned, timeZone: null });
    expect(markup).toContain("2026/08/01 10:00");
    expect(markup).not.toContain("19:00");
  });

  it("changes only timestamp formatting on a Japanese to English switch without hardcoded ja-JP", () => {
    const loaderData = { ...pinned, timeZone: "Asia/Tokyo" };
    const Stub = createRoutesStub([
      {
        path: "/messages",
        Component: () => (
          <MessagesPage {...({ loaderData, params: {} } as unknown as Route.ComponentProps)} />
        ),
      },
    ]);
    const enMarkup = renderToStaticMarkup(
      <I18nextProvider i18n={enTestInstance()}>
        <Stub initialEntries={["/messages"]} />
      </I18nextProvider>,
    );
    // English Intl formatting replaces the Japanese numeric date form.
    expect(enMarkup).toContain("Aug 1, 2026");
    expect(enMarkup).not.toContain("2026/08/01");
    // Display locale comes from `i18n.language` while the saved zone remains fixed.
  });
});

describe("/messages vocabulary", () => {
  it("matches page and document titles to the messages navigation label without management wording", () => {
    const markup = renderMessages(baseData);
    expect(markup).not.toContain("メッセージ管理");
    const t = jaTestInstance().t;
    expect(t("messages:inbox.title")).toBe("メッセージ");
    expect(t("messages:inbox.metaTitle")).toBe("メッセージ — matchwire");
  });
});

describe("/messages numbered pager", () => {
  /** The pager's `<a>` for one page number, or undefined when that number is not a link. */
  const pageLink = (markup: string, label: string): string | undefined =>
    markup
      .slice(markup.indexOf('aria-label="ページ送り"'))
      .match(new RegExp(`<a[^>]*>${label}</a>`))?.[0];

  it("draws the range line before the list and the pager after it, inside one bundle", () => {
    const markup = renderMessages({ ...baseData, total: 120, page: 2 });
    expect(markup).toContain("120件中51〜51件");
    const range = markup.indexOf('data-testid="pagination-range"');
    const list = markup.indexOf('data-testid="messages-list"');
    const pager = markup.indexOf('aria-label="ページ送り"');
    expect(range).toBeGreaterThan(-1);
    expect(range).toBeLessThan(list);
    expect(list).toBeLessThan(pager);
    // The three share one parent, which is the pane's child — never the pane's own children.
    expect(markup).toMatch(
      /<div><p class="[^"]*\bmb-3\b[^"]*" data-testid="pagination-range">[^<]*<\/p><ul [^>]*data-testid="messages-list"/,
    );
    expect(markup).toMatch(/<\/ul><nav aria-label="ページ送り" class="[^"]*\bmt-4\b[^"]*">/);
  });

  it("marks the current page; page 1 is the URL without page, later pages carry it (default tab)", () => {
    const markup = renderMessages({ ...baseData, total: 120, page: 2 });
    expect(pageLink(markup, "2")).toContain('aria-current="page"');
    expect(pageLink(markup, "3")).toContain('href="/messages?page=3"');
    expect(pageLink(markup, "3")).not.toContain("aria-current");
    expect(pageLink(markup, "1")).toContain('href="/messages"');
    expect(pageLink(markup, "4")).toBeUndefined();
  });

  it("preserves the active tab in the pager; the tab pills themselves never carry a page", () => {
    const markup = renderMessages(
      { ...baseData, tab: "open", total: 120, page: 2 },
      { search: "?tab=open&page=2" },
    );
    expect(pageLink(markup, "3")).toContain('href="/messages?tab=open&amp;page=3"');
    expect(pageLink(markup, "1")).toContain('href="/messages?tab=open"');
    // Tab switch = back to the first page: pill hrefs are pageless.
    expect(markup).toContain('href="/messages?tab=in_progress"');
    expect(markup).toMatch(/data-testid="tab-open"/);
    const pills = markup.slice(
      markup.indexOf('data-testid="message-tabs"'),
      markup.indexOf("</nav>"),
    );
    expect(pills).not.toContain("page=");
    // Since mine is the default, pagination for all must carry ?tab=all.
    const allMarkup = renderMessages({ ...baseData, tab: "all", total: 120, page: 2 });
    expect(pageLink(allMarkup, "3")).toContain('href="/messages?tab=all&amp;page=3"');
  });

  it("keeps the selected thread pathname when turning the page", () => {
    const markup = renderMessages(
      { ...baseData, tab: "open", total: 120, page: 2 },
      { threadId: THREAD_ID, search: "?tab=open&page=2" },
    );
    expect(pageLink(markup, "3")).toContain(`href="/messages/${THREAD_ID}?tab=open&amp;page=3"`);
    expect(pageLink(markup, "1")).toContain(`href="/messages/${THREAD_ID}?tab=open"`);
  });

  it("beside a selected thread the pager names the default tab too — the loader would derive another", () => {
    const markup = renderMessages(
      { ...baseData, total: 120, page: 2 },
      { threadId: THREAD_ID, search: "?tab=mine&page=2" },
    );
    expect(pageLink(markup, "3")).toContain(`href="/messages/${THREAD_ID}?tab=mine&amp;page=3"`);
    expect(pageLink(markup, "1")).toContain(`href="/messages/${THREAD_ID}?tab=mine"`);
  });

  it("a list that fits one page draws the range line and no pager", () => {
    const markup = renderMessages({ ...baseData, total: 12 });
    expect(markup).toContain("12件中1〜1件");
    expect(markup).not.toContain('aria-label="ページ送り"');
  });

  it("an empty page draws the empty state alone — no range line, no pager", () => {
    // A page emptied between the count and the read still carries a total.
    for (const total of [0, 51]) {
      const markup = renderMessages({ ...baseData, entries: [], total, page: total === 0 ? 1 : 2 });
      expect(markup).toContain('data-testid="messages-empty"');
      expect(markup).not.toContain('data-testid="pagination-range"');
      expect(markup).not.toContain('aria-label="ページ送り"');
    }
  });
});

describe("/messages two-pane layout", () => {
  it("uses 400px and minmax columns above the mock's 980px breakpoint", () => {
    const markup = renderMessages(baseData);
    // The column template rides the -(--token) shorthand (design:check §10).
    expect(markup).toContain("min-[981px]:grid-cols-(--inbox-cols)");
    expect(markup).toContain("--inbox-cols:400px minmax(0,1fr)");
    expect(markup).toContain("min-[981px]:grid");
    expect(markup).toContain("items-start");
  });

  it("shows the empty pane only on wide screens while the unselected list stays visible", () => {
    const markup = renderMessages(baseData);
    expect(markup).toContain('data-testid="thread-pane-placeholder"');
    expect(markup).toContain("一覧から選んだチャットがここに開きます。");
    // The empty pane hides below the breakpoint; the LIST section never does.
    expect(markup).toMatch(/data-testid="thread-pane"[^>]*class="[^"]*hidden min-\[981px\]:block/);
    expect(markup).not.toMatch(/data-testid="messages-list-pane"[^>]*class="[^"]*hidden/);
  });

  it("folds the list away below the breakpoint when a thread is selected, and only then (D-224)", () => {
    const markup = renderMessages(baseData, { threadId: THREAD_ID });
    expect(markup).toMatch(
      /data-testid="messages-list-pane"[^>]*class="[^"]*hidden min-\[981px\]:block/,
    );
    expect(markup).not.toContain('data-testid="thread-pane-placeholder"');
    // The selected thread's pane never hides; the empty pane's rule is the twin.
    expect(markup).not.toMatch(/data-testid="thread-pane"[^>]*class="[^"]*hidden/);
  });

  it("renders parent list rows and the nested thread pane in one page", () => {
    const detail = {
      ...entry,
      jobTitle: "Founding Engineer",
      jobPublished: true,
      employerParticipantPersonId: "11111111-1111-4111-8111-111111111111",
      employerParticipantName: "Taro Recruiter",
      messages: [],
    };
    const childLoaderData = {
      metaTitle: "Message details — matchwire",
      detail,
      viewerPersonId: "11111111-1111-4111-8111-111111111111",
      sharedContacts: null,
    };
    const markup = renderMessages(baseData, {
      threadId: THREAD_ID,
      child: (
        <MessageThreadPage
          {...({ loaderData: childLoaderData } as unknown as ThreadRoute.ComponentProps)}
        />
      ),
    });
    expect(markup).toContain(`data-testid="thread-${THREAD_ID}"`);
    expect(markup).toContain('data-testid="message-thread-pane"');
    expect(markup).toContain('data-testid="thread-messages-empty"');
    // One <main> per page — the parent owns it; the child is a <section>.
    expect(markup.match(/<main/g)).toHaveLength(1);
  });
});

/** The `<a>` of the narrow way back, whatever order its attributes come in. */
function backLinkTag(markup: string): string | undefined {
  return (markup.match(/<a [^>]*>/g) ?? []).find((a) =>
    a.includes('data-testid="back-to-messages"'),
  );
}

describe("/messages skip to the selected thread (D-231)", () => {
  it("beside a selected thread the list pane's head carries the focus-only skip link, before the first tab (AC5)", () => {
    const markup = renderMessages(baseData, { threadId: THREAD_ID });
    const tag = /<a[^>]*data-testid="skip-to-thread"[^>]*>[^<]*<\/a>/.exec(markup)?.[0] ?? "";
    expect(tag).toContain('href="#thread-pane"');
    // The bare `sr-only` token, not the `focus:not-sr-only` one `\b` would also accept.
    expect(tag).toMatch(/class="(?:[^"]* )?sr-only(?: |")/);
    expect(tag).toMatch(/class="[^"]*\bfocus:not-sr-only\b/);
    expect(tag).toContain(">チャットへスキップ<");
    // The shell skip link's box, anchored at the pane's top-left rather than the screen's.
    expect(tag).toMatch(/class="[^"]*\bfocus:absolute\b/);
    expect(tag).not.toMatch(/class="[^"]*\bfocus:fixed\b/);
    expect(tag).not.toMatch(/class="[^"]*\bcoarse-hit-target\b/);
    const pane = markup.indexOf('data-testid="messages-list-pane"');
    const skip = markup.indexOf('data-testid="skip-to-thread"');
    const firstTab = markup.indexOf('data-testid="tab-mine"');
    expect(pane).toBeGreaterThan(-1);
    expect(skip).toBeGreaterThan(pane);
    expect(skip).toBeLessThan(firstTab);
    // The pane anchors the focused link.
    expect(markup).toMatch(/data-testid="messages-list-pane"[^>]*class="[^"]*\brelative\b/);
  });

  it("without a selected thread the skip link is not drawn (AC5)", () => {
    const markup = renderMessages(baseData);
    expect(markup).not.toContain('data-testid="skip-to-thread"');
    expect(markup).not.toContain("チャットへスキップ");
  });

  it("the thread pane is the fragment target with or without a selection: id, tabindex=-1, no outline (AC6)", () => {
    for (const markup of [
      renderMessages(baseData, { threadId: THREAD_ID }),
      renderMessages(baseData),
    ]) {
      const tag = /<section[^>]*data-testid="thread-pane"[^>]*>/.exec(markup)?.[0] ?? "";
      expect(tag).toContain('id="thread-pane"');
      expect(tag).toContain('tabindex="-1"');
      expect(tag).toMatch(/class="[^"]*\boutline-none\b/);
    }
  });
});

describe("/messages narrow way back (D-224)", () => {
  it("leads to the list the wide layout shows beside the thread: the loader's tab and page", () => {
    const defaultFirst = renderMessages(baseData, { threadId: THREAD_ID });
    expect(backLinkTag(defaultFirst)).toContain('href="/messages"');
    const allSecond = renderMessages(
      { ...baseData, tab: "all", page: 2, total: 120 },
      { threadId: THREAD_ID, search: "?tab=all&page=2" },
    );
    expect(backLinkTag(allSecond)).toContain('href="/messages?tab=all&amp;page=2"');
    // An explicit default tab is written nowhere, as on the pager.
    const mineFirst = renderMessages(baseData, { threadId: THREAD_ID, search: "?tab=mine" });
    expect(backLinkTag(mineFirst)).toContain('href="/messages"');
    // A deep link without a tab: the loader derived “All” from an
    // unassigned thread, so the way back keeps it.
    const derivedAll = renderMessages({ ...baseData, tab: "all" }, { threadId: THREAD_ID });
    expect(backLinkTag(derivedAll)).toContain('href="/messages?tab=all"');
  });

  it("is the parent's, hides at the grid's breakpoint, and keeps today's face", () => {
    const markup = renderMessages(baseData, { threadId: THREAD_ID });
    expect(markup).toMatch(
      /<p class="mb-3 min-\[981px\]:hidden">\s*<a[^>]*data-testid="back-to-messages"/,
    );
    expect(backLinkTag(markup)).toContain("text-meta");
    expect(backLinkTag(markup)).toContain("coarse-hit-target");
    expect(markup).toMatch(/data-testid="back-to-messages"[^>]*>メッセージ<\/a>/);
    // It precedes the child's pane inside the thread pane.
    const pane = markup.slice(markup.indexOf('data-testid="thread-pane"'));
    expect(pane.indexOf("back-to-messages")).toBeLessThan(pane.indexOf("stub-thread-pane"));
  });

  it("is not drawn while no thread is selected", () => {
    expect(backLinkTag(renderMessages(baseData))).toBeUndefined();
  });
});

describe("/messages card rows", () => {
  it("rows keep the table's testids and information: candidate, job, status, snippet, latest datetime, assignee", () => {
    const markup = renderMessages(baseData);
    expect(markup).toContain(`data-testid="candidate-${THREAD_ID}"`);
    expect(markup).toContain("Hana Smithさん");
    expect(markup).toContain(`data-testid="status-${THREAD_ID}"`);
    expect(markup).toContain(`data-testid="snippet-${THREAD_ID}"`);
    expect(markup).toContain("I saw your profile and wanted to get in touch.");
    expect(markup).toContain(`data-testid="assignee-${THREAD_ID}"`);
    expect(markup).toContain("未割当");
    // No job axis on this entry — no topic line at all (D-057: never a
    // “Topic: —”), and no gone-job placeholder either.
    expect(markup).not.toContain("求人情報なし");
    expect(markup).not.toContain("話題:");
  });

  it("shows assignee avatars or initials and plain text when unassigned", () => {
    const assigneeId = "55555555-5555-4555-8555-555555555555";
    const withImage = {
      ...entry,
      workstate: {
        status: "open" as const,
        assigneePersonId: assigneeId,
        assigneeName: "Ao Hoshino",
        assigneeAvatarUrl: "https://signed.example/avatars/hoshino/display.jpg",
      },
    };
    const initialsOnly = {
      ...entry,
      threadId: OTHER_THREAD_ID,
      workstate: {
        status: "open" as const,
        assigneePersonId: assigneeId,
        assigneeName: "Ao Hoshino",
        assigneeAvatarUrl: null,
      },
    };
    const unassignedId = "66666666-6666-4666-8666-666666666666";
    const unassigned = { ...entry, threadId: unassignedId };
    const markup = renderMessages({ ...baseData, entries: [withImage, initialsOnly, unassigned] });
    const cell = (threadId: string) => {
      const at = markup.indexOf(`data-testid="assignee-${threadId}"`);
      return markup.slice(at, markup.indexOf("</li>", at));
    };
    expect(cell(THREAD_ID)).toContain('data-testid="person-chip"');
    expect(cell(THREAD_ID)).toContain('src="https://signed.example/avatars/hoshino/display.jpg"');
    expect(cell(THREAD_ID)).toContain("Ao Hoshino");
    expect(cell(THREAD_ID)).not.toContain("さん");
    expect(cell(OTHER_THREAD_ID)).toContain('data-testid="person-chip-initial"');
    expect(cell(OTHER_THREAD_ID)).toContain(">A<");
    expect(cell(OTHER_THREAD_ID)).not.toContain('data-testid="person-chip-image"');
    expect(cell(unassignedId)).toContain("未割当");
    expect(cell(unassignedId)).not.toContain('data-testid="person-chip"');
  });

  it("selection links preserve the current tab and page", () => {
    const markup = renderMessages(
      { ...baseData, tab: "open", total: 120, page: 2 },
      { search: "?tab=open&page=2" },
    );
    expect(markup).toContain(`href="/messages/${THREAD_ID}?tab=open&amp;page=2"`);
  });

  it('marks exactly the selected row with aria-current="true"', () => {
    const second = { ...entry, threadId: OTHER_THREAD_ID, candidateName: "Jiro Sato" };
    const markup = renderMessages(
      { ...baseData, entries: [entry, second] },
      { threadId: THREAD_ID },
    );
    expect(markup).toMatch(
      new RegExp(`data-testid="thread-link-${THREAD_ID}"[^>]*aria-current="true"`),
    );
    expect(markup).not.toMatch(
      new RegExp(`data-testid="thread-link-${OTHER_THREAD_ID}"[^>]*aria-current`),
    );
  });

  it("a selected thread absent from the current page renders with no highlighted row (a page's honest consequence)", () => {
    const markup = renderMessages(baseData, { threadId: OTHER_THREAD_ID });
    expect(markup).not.toContain('aria-current="true"');
  });
  it("uses fg-muted instead of fg-faint for topics and metadata on tinted rows (D-200)", () => {
    const withTopic = {
      ...entry,
      jobId: "88888888-8888-4888-8888-888888888888",
      jobTitle: "SRE",
      jobPublished: true,
      workstate: {
        status: "open" as const,
        assigneePersonId: "55555555-5555-4555-8555-555555555555",
        assigneeName: "Ao Hoshino",
        assigneeAvatarUrl: null,
      },
    };
    const second = { ...withTopic, threadId: OTHER_THREAD_ID };
    const markup = renderMessages(
      { ...baseData, entries: [withTopic, second] },
      { threadId: THREAD_ID },
    );
    const rowOf = (threadId: string) => {
      const at = markup.indexOf(`data-testid="thread-link-${threadId}"`);
      return markup.slice(markup.lastIndexOf("<li", at), markup.indexOf("</li>", at));
    };
    // The selected row (wire-tint) and the unselected one (surface, ink-tint on hover).
    for (const threadId of [THREAD_ID, OTHER_THREAD_ID]) {
      const row = rowOf(threadId);
      expect(row).toMatch(
        /<span class="wrap-anywhere text-fg-muted text-meta" data-testid="inbox-topic-\S+?">話題: SRE<\/span>/,
      );
      expect(row).toMatch(
        new RegExp(
          `<span class="flex flex-wrap items-center gap-x-2 text-fg-muted text-meta">[^]*?data-testid="assignee-${threadId}"`,
        ),
      );
      expect(row).not.toContain("text-fg-faint");
    }
    expect(rowOf(THREAD_ID)).toContain("bg-wire-tint");
    expect(rowOf(OTHER_THREAD_ID)).toContain("hover:bg-ink-tint");
  });
});

describe("deep-link tab resolution", () => {
  it("an explicit valid ?tab ALWAYS wins — resolution only fills the default in", () => {
    for (const tab of ["mine", "all", "open", "in_progress", "closed"]) {
      expect(resolveInboxTab(tab, true)).toBe(tab);
      expect(resolveInboxTab(tab, false)).toBe(tab);
      expect(resolveInboxTab(tab, null)).toBe(tab);
    }
  });

  it("defaults to mine for participating threads and all otherwise without a tab query", () => {
    expect(resolveInboxTab(null, true)).toBe("mine");
    expect(resolveInboxTab(null, false)).toBe("all");
    expect(resolveInboxTab("bogus", true)).toBe("mine");
    expect(resolveInboxTab("bogus", false)).toBe("all");
  });

  it("defaults to mine when no thread is selected and tab is absent or invalid", () => {
    expect(resolveInboxTab(null, null)).toBe("mine");
    expect(resolveInboxTab("bogus", null)).toBe("mine");
  });

  it("the resolved tab marks its pill (the loader's tab drives aria-current, selection via URL path)", () => {
    const markup = renderMessages({ ...baseData, tab: "all" }, { threadId: THREAD_ID });
    expect(tabTag(markup, "all")).toContain('aria-current="page"');
    expect(tabTag(markup, "all")).toContain('data-state="active"');
    expect(tabTag(markup, "mine")).not.toContain("aria-current");
  });
});

describe("pane-scoped 404", () => {
  it("an invalid threadId's 404 renders INSIDE the pane; the parent list stays rendered", async () => {
    const error = await thrownRouteError("Chat not found.", { status: 404 });
    const Stub = createRoutesStub([
      {
        id: "inbox",
        path: "/messages",
        Component: () => (
          <MessagesPage
            {...({
              loaderData: baseData,
              params: { threadId: "not-a-thread" },
            } as unknown as Route.ComponentProps)}
          />
        ),
        children: [
          {
            id: "thread",
            path: ":threadId",
            Component: () => null,
            ErrorBoundary: MessageThreadErrorBoundary,
          },
        ],
      },
    ]);
    const markup = renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub
          initialEntries={["/messages/not-a-thread"]}
          hydrationData={{ loaderData: {}, errors: { thread: error } }}
        />
      </I18nextProvider>,
    );
    expect(markup).toContain("Chat not found.");
    // The narrow way back survives the child's 404: with the list folded away
    // it is the only way to the list below the breakpoint (D-224).
    expect(backLinkTag(markup)).toContain('href="/messages"');
    // The list pane survived the child's 404.
    expect(markup).toContain(`data-testid="thread-${THREAD_ID}"`);
    expect(markup).toContain('data-testid="message-tabs"');
    // One <main> per page: the boundary renders as a <section>, not a second <main>.
    expect(markup.match(/<main/g)).toHaveLength(1);
  });
});

describe("revalidation posture", () => {
  it("both routes export ONLY the settings veto — child actions still revalidate the parent list by default", async () => {
    const { shouldRevalidateIgnoringSettings } = await import("../lib/settings-revalidate");
    const parent = await import("./messages");
    const child = await import("./message-thread");
    expect(parent.shouldRevalidate).toBe(shouldRevalidateIgnoringSettings);
    expect(child.shouldRevalidate).toBe(shouldRevalidateIgnoringSettings);
  });
});

describe("proposal request text in conversation rows", () => {
  it("emphasizes text without a chip only when proposalRequestedAt exists", () => {
    const asked = {
      ...entry,
      threadId: OTHER_THREAD_ID,
      proposalRequestedAt: "2026-07-11T00:00:00Z",
    };
    const markup = renderMessages({ ...baseData, entries: [entry, asked] });
    expect(markup).not.toContain(`data-testid="thread-proposal-requested-${THREAD_ID}"`);
    expect(markup).toContain(`data-testid="thread-proposal-requested-${OTHER_THREAD_ID}"`);
    expect(markup).toContain("提案を求められています");
    const sentence = markup.slice(
      markup.indexOf(`data-testid="thread-proposal-requested-${OTHER_THREAD_ID}"`) - 200,
      markup.indexOf(`data-testid="thread-proposal-requested-${OTHER_THREAD_ID}"`),
    );
    expect(sentence).toContain("font-semibold");
    expect(sentence).toContain("text-wire-text");
    expect(sentence).not.toContain("rounded-chip");
  });
});

describe("list container for in-page navigation", () => {
  /** The opening tag around a testid, whatever order its attributes come in. */
  const tagOf = (markup: string, testId: string): string => {
    const at = markup.indexOf(`data-testid="${testId}"`);
    return at < 0 ? "" : markup.slice(markup.lastIndexOf("<", at), markup.indexOf(">", at) + 1);
  };

  it("starts the list idle without relative positioning or pending indicators and keeps links available", () => {
    const markup = renderMessages({ ...baseData, total: 120, page: 2 });
    expect(tagOf(markup, "messages-lens")).toContain('aria-busy="false"');
    expect(tagOf(markup, "messages-lens")).not.toMatch(/\brelative\b/);
    expect(markup.match(/data-testid="messages-lens"/g)).toHaveLength(1);
    expect(markup).not.toContain('data-testid="tab-pending"');
    // The lens sits inside the pane, below the rail, and holds range line, list and pager.
    const paneAt = markup.indexOf('data-testid="messages-list-pane"');
    const railAt = markup.indexOf('data-testid="message-tabs"');
    const lensAt = markup.indexOf('data-testid="messages-lens"');
    expect(railAt).toBeGreaterThan(paneAt);
    expect(lensAt).toBeGreaterThan(railAt);
    expect(markup.indexOf('data-testid="pagination-range"')).toBeGreaterThan(lensAt);
    expect(markup.indexOf('data-testid="messages-list"')).toBeGreaterThan(lensAt);
    expect(markup.indexOf('aria-label="ページ送り"')).toBeGreaterThan(lensAt);
    for (const tab of ["mine", "all", "open", "in_progress", "closed"]) {
      expect(tabTag(markup, tab)).not.toContain("aria-busy");
      expect(tabTag(markup, tab)).not.toContain("disabled");
    }
    for (const link of markup
      .slice(markup.indexOf('aria-label="ページ送り"'))
      .match(/<a [^>]*>/g) ?? []) {
      expect(link).not.toContain("aria-busy");
      expect(link).not.toContain("disabled");
    }
  });

  it("wraps the empty state in the same container", () => {
    const markup = renderMessages({ ...baseData, entries: [], total: 0 });
    expect(tagOf(markup, "messages-lens")).toContain('aria-busy="false"');
    const lensAt = markup.indexOf('data-testid="messages-lens"');
    expect(markup.indexOf('data-testid="messages-empty"')).toBeGreaterThan(lensAt);
    expect(markup).not.toContain('data-testid="tab-pending"');
  });
});
