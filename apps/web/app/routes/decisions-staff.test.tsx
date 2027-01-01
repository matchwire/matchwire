import type { EmployerDecision, EmployerDecisionKind } from "@matchwire/schema";
import { EMPLOYER_DECISION_KINDS } from "@matchwire/schema";
import { decisionsMatchedPausedPoint } from "@matchwire/edition";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { parseFragment } from "parse5";
import { createRoutesStub } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AMBER_BUTTON_CLASSES } from "../components/ui/button";
import type { StaffDecidedRecord } from "../employer-decisions.server";
import { jaTestInstance } from "../i18n/test-instance";
import {
  elements,
  headingBoxTexts,
  tagsBesideTitle,
  texts,
  textsAroundList,
} from "../testing/markup-tree";
import type { Route } from "./+types/decisions";
import DecisionsPage from "./decisions";

const table = vi.hoisted(() => ({ components: {} as Record<string, unknown> }));
vi.mock("../edition-web-fragment-table", () => ({
  get editionWebFragmentComponents() {
    return table.components;
  },
}));

/** The props the fake fragment was handed, one entry per render. */
const handed: object[] = [];

/** A fake fragment at the paused point: records what the page handed it and stands as a paragraph. */
function PausedFragment(props: object) {
  handed.push(props);
  return <p data-testid="test-ee-fragment" />;
}

/** The table of a build made without a module: the file as it is. */
async function communityTable(): Promise<void> {
  const actual = await vi.importActual<typeof import("../edition-web-fragment-table")>(
    "../edition-web-fragment-table",
  );
  table.components = actual.editionWebFragmentComponents;
}

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const addressee = { personId: uuid(900), name: "Staff One" };
const t = jaTestInstance().t;

const scheduleEntry = (n: number): EmployerDecision =>
  ({
    kind: "schedule",
    ref: uuid(300 + n),
    waitingSince: new Date("2026-07-02T00:00:00Z"),
    jobId: uuid(320 + n),
    addressees: [addressee],
    subject: { candidateName: `Hanako ${n}`, personId: null, jobTitle: "SRE" },
    slots: [{ slotId: uuid(340 + n), startsAt: new Date("2026-08-01T02:00:00Z"), endsAt: null }],
  }) as unknown as EmployerDecision;

const advanceEntry = (n: number): EmployerDecision =>
  ({
    kind: "advance",
    ref: uuid(400 + n),
    waitingSince: new Date("2026-07-03T00:00:00Z"),
    jobId: uuid(420 + n),
    addressees: [addressee],
    subject: { candidateName: `Jiro ${n}`, personId: null, jobTitle: "PM" },
    state: "applied",
  }) as unknown as EmployerDecision;

const replyEntry = (n: number): EmployerDecision =>
  ({
    kind: "reply",
    ref: uuid(500 + n),
    waitingSince: new Date("2026-07-04T00:00:00Z"),
    jobId: uuid(520 + n),
    addressees: [addressee],
    subject: { candidateName: `Shiro ${n}`, personId: null, jobTitle: "QA" },
    latestMessageAt: new Date("2026-07-04T00:00:00Z"),
    preview: "May I ask one question?",
  }) as unknown as EmployerDecision;

const evaluateEntry = (n: number): EmployerDecision =>
  ({
    kind: "evaluate",
    ref: uuid(600 + n),
    waitingSince: new Date("2026-07-05T00:00:00Z"),
    jobId: uuid(620 + n),
    addressees: [addressee],
    subject: { candidateName: null, personId: null, jobTitle: "Backend Engineer" },
    itemCount: 3,
    evaluatedCount: 1,
  }) as unknown as EmployerDecision;

const scheduleRecord: StaffDecidedRecord = {
  recordType: "schedule",
  ref: uuid(701),
  decidedAt: new Date("2026-07-09T00:00:00Z"),
  decidedByName: null,
  agreementId: null,
  subject: { candidateName: "Hanako 1", personId: null, jobTitle: "SRE" },
  outcome: "confirmed",
  slotStatus: "confirmed",
  interviewStartsAt: new Date("2026-07-20T01:00:00Z"),
  started: false,
};

const cancelledConfirmationRecord: StaffDecidedRecord = {
  ...scheduleRecord,
  ref: uuid(707),
  subject: { candidateName: "Hanako 7", personId: null, jobTitle: "SRE" },
  slotStatus: "cancelled",
};
const cancellationRecord: StaffDecidedRecord = {
  ...cancelledConfirmationRecord,
  decidedAt: new Date("2026-07-11T00:00:00Z"),
  decidedByName: "Staff Seven",
  outcome: "cancelled",
};

const startedScheduleRecord: StaffDecidedRecord = {
  ...scheduleRecord,
  ref: uuid(706),
  subject: { candidateName: "Hanako 3", personId: null, jobTitle: "SRE" },
  interviewStartsAt: new Date("2026-07-09T01:00:00Z"),
  started: true,
};

const advanceRecord: StaffDecidedRecord = {
  recordType: "advance",
  ref: uuid(702),
  decidedAt: new Date("2026-07-08T00:00:00Z"),
  decidedByName: "Staff Two",
  agreementId: null,
  subject: { candidateName: "Jiro 1", personId: null, jobTitle: "PM" },
  outcome: "screening_passed",
  started: false,
};

const agreementDeclineRecord: StaffDecidedRecord = {
  recordType: "advance",
  ref: uuid(704),
  decidedAt: new Date("2026-07-06T00:00:00Z"),
  decidedByName: "Staff Four",
  agreementId: uuid(714),
  subject: { candidateName: "Saburo 1", personId: null, jobTitle: null },
  outcome: "declined",
  started: false,
};

/** A slot confirmed on the agreed terms: the seat changes the subject line, never the undo (ADR-0138's table reads no seat). */
const agreementScheduleRecord: StaffDecidedRecord = {
  recordType: "schedule",
  ref: uuid(705),
  decidedAt: new Date("2026-07-05T00:00:00Z"),
  decidedByName: "Staff Five",
  agreementId: uuid(715),
  subject: { candidateName: "Saburo 1", personId: null, jobTitle: null },
  outcome: "confirmed",
  slotStatus: "confirmed",
  interviewStartsAt: new Date("2026-07-21T01:00:00Z"),
  started: false,
};

/** A reproposal has no faithful inverse and is therefore not undoable (ADR-0108). */
const reproposedRecord: StaffDecidedRecord = {
  recordType: "schedule",
  ref: uuid(703),
  decidedAt: new Date("2026-07-07T00:00:00Z"),
  decidedByName: "Staff Three",
  agreementId: null,
  subject: { candidateName: "Hanako 2", personId: null, jobTitle: "SRE" },
  outcome: "reproposed",
  slotStatus: null,
  interviewStartsAt: null,
  started: false,
};

const zeroCounts = Object.fromEntries(EMPLOYER_DECISION_KINDS.map((kind) => [kind, 0])) as Record<
  EmployerDecisionKind,
  number
>;

function renderStaff(overrides: Record<string, unknown>): string {
  const entries = (overrides.entries as EmployerDecision[] | undefined) ?? [];
  const counted = { ...zeroCounts };
  for (const entry of entries) counted[entry.kind] += 1;
  const counts = (overrides.counts as Record<EmployerDecisionKind, number> | undefined) ?? counted;
  const tabs = EMPLOYER_DECISION_KINDS.filter((kind) => counts[kind] > 0);
  const loaderData = {
    realm: "staff" as const,
    metaTitle: "matchwire",
    shell: {
      email: "staff@example.com",
      orgName: "Example Corp",
      isAdmin: false,
      isEvaluator: false,
      decisionCount: 2,
      editionNavItems: [],
    },
    tab: tabs[0] ?? null,
    tabs,
    counts,
    kindTotal: tabs[0] === undefined ? 0 : counts[tabs[0]],
    page: 1,
    pageCount: 1,
    entries: [],
    advanceVerdicts: {},
    logEntries: [],
    logPage: 1,
    logPageCount: 1,
    logTotal: ((overrides.logEntries as unknown[] | undefined) ?? []).length,
    railRecords: [],
    matchingPaused: false,
    ...overrides,
  };
  const Stub = createRoutesStub([
    {
      path: "/org/decisions",
      Component: () => <DecisionsPage {...({ loaderData } as unknown as Route.ComponentProps)} />,
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/org/decisions"]} />
    </I18nextProvider>,
  );
}

describe("empty staff decisions", () => {
  it("shows only history and an empty state with a job room link when no kinds remain", () => {
    const empty = renderStaff({});
    expect(empty).toContain('data-testid="decisions-empty"');
    expect(empty).toContain('data-testid="decisions-empty-jobs-link"');
    expect(empty).toContain('href="/jobs"');
    expect(empty).toContain("求人を見る");
    expect(empty).not.toContain('data-testid="decisions-empty-requests-link"');
    expect(empty).not.toContain('data-testid="decisions-tab-queue"');
    expect(empty).not.toMatch(
      /data-testid="decisions-tab-(schedule|reply|advance|evaluate|matched)"/,
    );
    expect(empty).toContain('data-testid="decisions-tab-log"');
  });

  it("keeps the active tab with its empty state after the final answer", () => {
    const emptied = renderStaff({
      counts: { ...zeroCounts, advance: 0 },
      tabs: ["advance"],
      tab: "advance",
      kindTotal: 0,
      entries: [],
    });
    expect(emptied).toContain('data-testid="decisions-tab-advance"');
    expect(emptied).toContain('data-testid="decisions-tab-empty"');
    expect(emptied).not.toContain('data-testid="decisions-empty"');
  });
});

describe("staff decision access denied", () => {
  it("shows an in-shell permission message without tabs or an empty state for unlisted staff (ADR-0185)", () => {
    const loaderData = {
      realm: "staff-refused" as const,
      metaTitle: t("common:forbidden.metaTitle"),
      shell: {
        email: "staff@example.com",
        orgName: "Example Corp",
        isAdmin: false,
        isEvaluator: false,
        decisionCount: 0,
        onboarded: true,
        editionNavItems: [],
      },
      message: t("org:forbidden.notOrgMember"),
    };
    const Stub = createRoutesStub([
      {
        path: "/org/decisions",
        Component: () => <DecisionsPage {...({ loaderData } as unknown as Route.ComponentProps)} />,
      },
    ]);
    const refused = renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/org/decisions?tab=log"]} />
      </I18nextProvider>,
    );
    const face = /<main[^>]*data-testid="staff-decisions-refused"[\s\S]*?<\/main>/.exec(
      refused,
    )?.[0];
    expect(face).toBeDefined();
    expect(face).toContain(">権限がありません</h1>");
    expect(face).toContain("この組織のメンバーではないため閲覧できません。");
    expect(face).toContain("開く必要がある場合は、組織の管理者に依頼してください。");
    expect(face).toMatch(/<a[^>]*href="\/org"[^>]*>ホームへ戻る<\/a>/);
    // The shell stands around the face; nothing of the list does.
    expect(refused).toContain('data-testid="shell-header"');
    expect(refused).not.toMatch(/data-testid="decisions-tab-/);
    expect(refused).not.toContain('data-testid="decisions-empty"');
    expect(refused).not.toContain('data-testid="decisions-tab-empty"');
  });
});

/** The matched trigger's own markup — the count span lives inside it. */
const matchedTrigger = (markup: string): string =>
  /data-testid="decisions-tab-matched"[^>]*>([\s\S]*?)<\/button>/.exec(markup)?.[1] ?? "";

describe("matched candidate tab with no available slots", () => {
  it("places the unnumbered paused tab after populated tabs without changing normal order", () => {
    const paused = renderStaff({
      matchingPaused: true,
      counts: { ...zeroCounts, advance: 2 },
      tabs: ["advance", "matched"],
      tab: "advance",
      kindTotal: 2,
      entries: [],
    });
    expect(paused.indexOf('data-testid="decisions-tab-advance"')).toBeLessThan(
      paused.indexOf('data-testid="decisions-tab-matched"'),
    );
    expect(matchedTrigger(paused)).not.toContain('<span class="text-fg-muted">');
    const open = renderStaff({
      counts: { ...zeroCounts, matched: 3 },
      tabs: ["matched"],
      tab: "matched",
      kindTotal: 3,
      entries: [],
    });
    // The count rides the TabsTrigger, whose rail variant tints under hover and selection; one trigger
    // serves both variants, so the count is muted, never faint (§4, D-206).
    expect(matchedTrigger(open)).toContain('<span class="text-fg-muted">3</span>');
    expect(matchedTrigger(open)).not.toContain("text-fg-faint");
  });
});

describe("staff decision tabs by kind", () => {
  const markup = renderStaff({
    counts: { ...zeroCounts, schedule: 1, reply: 1, advance: 11, evaluate: 1 },
    tabs: ["schedule", "reply", "advance", "evaluate"],
    tab: "advance",
    kindTotal: 11,
    page: 1,
    pageCount: 2,
    entries: Array.from({ length: 10 }, (_, index) => advanceEntry(index + 1)),
    railRecords: [scheduleRecord],
  });
  const withEveryKind = renderStaff({
    counts: { ...zeroCounts, schedule: 1, reply: 1, advance: 1, evaluate: 1 },
    tabs: ["schedule", "reply", "advance", "evaluate"],
    tab: "schedule",
    kindTotal: 4,
    entries: [scheduleEntry(1), advanceEntry(1), replyEntry(1), evaluateEntry(1)],
    railRecords: [scheduleRecord],
  });

  it("renders one idle panel without disabled or busy tabs or progress indicators", () => {
    const panelAt = markup.indexOf('data-testid="decisions-tab-panel"');
    expect(panelAt).toBeGreaterThan(-1);
    const panelTag = markup.slice(
      markup.lastIndexOf("<div", panelAt),
      markup.indexOf(">", panelAt),
    );
    expect(panelTag).toContain('aria-busy="false"');
    expect(panelTag).toContain('role="tabpanel"');
    expect(markup.match(/data-testid="decisions-tab-panel"/g)).toHaveLength(1);
    expect(markup).not.toContain('data-testid="tab-pending"');
    const listAt = markup.indexOf('role="tablist"');
    const listTag = markup.slice(listAt, markup.indexOf(">", listAt));
    expect(listTag).not.toContain("aria-busy");
    expect(listTag).not.toContain("disabled");
    for (const trigger of markup.match(/<button[^>]*data-testid="decisions-tab-\w+"[^>]*>/g) ??
      []) {
      expect(trigger).not.toContain("aria-busy");
      expect(trigger).not.toContain("disabled");
    }
  });

  it("orders tabs and counts canonically without obsolete summaries and uses tab counts for pagination", () => {
    const order = ["schedule", "reply", "advance", "evaluate"].map((kind) =>
      markup.indexOf(`data-testid="decisions-tab-${kind}"`),
    );
    expect(order.every((at) => at > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(markup).not.toContain('data-testid="decisions-tab-queue"');
    expect(markup).not.toContain('data-testid="decision-kind-chip"');
    expect(markup).not.toContain("件が待っています");
    expect(markup).toContain('data-testid="pagination-range">11件中1〜10件</p>');
    expect(markup).not.toContain('data-testid="decisions-range"');
    expect(markup).toContain('href="/org/decisions?tab=advance&amp;page=2"');
    expect(markup).not.toContain('href="/decisions?tab=advance&amp;page=2"');
    expect(markup).not.toContain('href="/org/decisions?page=2"');
    // Goes in the pull request that supersedes D-090.
    expect(
      [...headingBoxTexts(markup), ...tagsBesideTitle(markup)],
      "the line that counts what waits above the tabs is retired (D-090)",
    ).toEqual(["決めること", "header", "div"]);
    // Goes in the pull request that supersedes D-180.
    expect(
      textsAroundList(markup, "decisions-tab-panel", "decisions-queue"),
      "a second range line around the queue is retired (D-180)",
    ).toEqual(["11件中1〜10件", "前へ", "1", "2", "次へ"]);
  });

  it("offers the actions for each kind of decision", () => {
    const markup = withEveryKind;
    const testIds = Array.from(
      markup.matchAll(/data-testid="([^"]+)"/gi),
      (match) => match[1] ?? "",
    );
    expect(testIds.filter((id) => /^decision-.*approv/is.test(id))).toEqual([]);
    expect(markup).toContain('data-testid="decision-advance-pass"');
    expect(markup).toContain('data-testid="decision-advance-decline"');
    expect(markup).toContain(`data-testid="decision-schedule-confirm-${uuid(341)}"`);
    expect(markup).toMatch(/<button[^>]*data-testid="decision-open"[^>]*>チャットを開く<\/button>/);
    expect(markup).not.toContain(`href="/messages/${uuid(501)}"`);
    expect(testIds.filter((id) => id.startsWith("decision-reply-"))).toEqual([
      "decision-reply-body",
      "decision-reply-send",
    ]);
    expect(markup).toContain('data-testid="decision-evaluate-open"');
    expect(markup).toContain(`href="/evaluation-requests/${uuid(601)}"`);
    // The retired second door and the wait chip appear on no card.
    expect(markup).not.toContain('data-testid="decision-detail-link"');
    expect(markup).not.toContain('data-testid="decision-waiting-chip"');
  });

  it("shows recent records and mentions undo only for eligible schedules", () => {
    expect(markup).toContain('data-testid="decisions-rail"');
    expect(markup).toContain('data-testid="rail-note"');
    expect(markup).toContain(t("staffDecisions:rail.undoNote") as string);
    const noUndoable = renderStaff({ railRecords: [advanceRecord] });
    expect(noUndoable).not.toContain(t("staffDecisions:rail.undoNote") as string);
    // A reproposal alone must not imply that an inverse operation exists.
    const reproposedOnly = renderStaff({ railRecords: [advanceRecord, reproposedRecord] });
    expect(reproposedOnly).not.toContain(t("staffDecisions:rail.undoNote") as string);
    const startedOnly = renderStaff({ railRecords: [startedScheduleRecord] });
    expect(startedOnly).not.toContain(t("staffDecisions:rail.undoNote") as string);
    const cancelledOnly = renderStaff({
      railRecords: [cancellationRecord, cancelledConfirmationRecord],
    });
    expect(cancelledOnly).not.toContain(t("staffDecisions:rail.undoNote") as string);
  });
});

describe("cancellation history rows", () => {
  const markup = renderStaff({
    tab: "log",
    logEntries: [cancellationRecord, cancelledConfirmationRecord, scheduleRecord],
  });

  it("distinguishes cancellation by chip, time, actor and key from confirmation of the same slot without undo actions", () => {
    expect(markup).toContain(`data-testid="decided-record-${uuid(707)}:cancelled"`);
    expect(markup).toContain(`data-testid="record-outcome-${uuid(707)}:cancelled"`);
    expect(markup).toContain("面談を取り消し");
    expect(markup).toContain(`data-testid="record-decided-by-${uuid(707)}:cancelled"`);
    expect(markup).toContain("Staff Seven");
    // The confirmation's own row stays — history is an append (ADR-0138).
    expect(markup).toContain(`data-testid="decided-record-${uuid(707)}"`);
    expect(markup).toContain(`data-testid="record-outcome-${uuid(707)}"`);
    expect(markup).not.toContain(`data-testid="record-undo-${uuid(707)}"`);
    expect(markup).not.toContain(`data-testid="record-undo-${uuid(707)}:cancelled"`);
    expect(markup).not.toContain(`data-testid="record-started-${uuid(707)}"`);
    // A still-confirmed row keeps its hand.
    expect(markup).toContain(`data-testid="record-undo-${uuid(701)}"`);
  });
});

describe("staff decision history tab", () => {
  const markup = renderStaff({
    tab: "log",
    logEntries: [
      scheduleRecord,
      advanceRecord,
      reproposedRecord,
      agreementDeclineRecord,
      agreementScheduleRecord,
      startedScheduleRecord,
    ],
  });

  it("replaces undo with a message for started slots while preserving future and reproposed rows", () => {
    expect(markup).not.toContain(`data-testid="record-undo-${uuid(706)}"`);
    expect(markup).toContain(`data-testid="record-started-${uuid(706)}"`);
    expect(markup).toContain("面談の時間になりました。変更や取り消しはできません。");
    expect(markup).toContain(`data-testid="record-undo-${uuid(701)}"`);
    expect(markup).not.toContain(`data-testid="record-started-${uuid(701)}"`);
    expect(markup).not.toContain(`data-testid="record-started-${uuid(703)}"`);
  });

  it("labels agreement rows as agreed terms without job paths or links", () => {
    expect(markup).toContain(`data-testid="record-agreed-terms-${uuid(704)}"`);
    expect(markup).toContain(`data-testid="record-agreed-terms-${uuid(705)}"`);
    expect(markup).toContain(t("messages:thread.topicAgreedTerms") as string);
    expect(markup).toContain("Saburo 1");
    expect(markup).toContain(`data-testid="record-outcome-${uuid(704)}"`);
    // The job rows keep their title and never borrow the topic word.
    expect(markup).not.toContain(`data-testid="record-agreed-terms-${uuid(702)}"`);
    // No pipeline route off an agreement-seat record (D-061 / D-069).
    expect(markup).not.toContain(`/jobs/${uuid(714)}`);
    expect(markup).not.toContain(`/jobs/${uuid(715)}`);
  });

  it("allows undo on agreement slot confirmations but not declines (ADR-0138)", () => {
    expect(markup).not.toContain(`data-testid="record-undo-${uuid(704)}"`);
    expect(markup).toContain(`data-testid="record-undo-${uuid(705)}"`);
  });

  it("names the decision maker only when decidedByName is present", () => {
    expect(markup).toContain(`data-testid="record-decided-by-${uuid(702)}"`);
    expect(markup).toContain("Staff Two");
    expect(markup).not.toContain(`data-testid="record-decided-by-${uuid(701)}"`);
  });

  it("hides the confirmation question and destructive action until cancellation is requested", () => {
    expect(markup).toMatch(
      new RegExp(`<button[^>]*type="button"[^>]*data-testid="record-undo-${uuid(701)}"`),
    );
    expect(markup).not.toContain(`data-testid="record-undo-confirm-${uuid(701)}"`);
    expect(markup).not.toContain(`data-testid="record-undo-question-${uuid(701)}"`);
  });

  it("shows cancellation only on confirmed schedules", () => {
    expect(markup).toContain(`data-testid="record-undo-${uuid(701)}"`);
    expect(markup).toContain("日程確定を取り消す");
    expect(markup).not.toContain(`data-testid="record-undo-${uuid(702)}"`);
    // Reproposal is compensated by another proposal, not a faithful inverse (ADR-0108).
    expect(markup).not.toContain(`data-testid="record-undo-${uuid(703)}"`);
  });

  it("labels reproposals with a distinct history chip", () => {
    expect(markup).toContain(t("staffDecisions:record.reproposed") as string);
  });
});

describe("staff history pagination", () => {
  const tenRecords = Array.from({ length: 10 }, (_, index) => ({
    ...advanceRecord,
    ref: uuid(900 + index),
  }));
  const navOf = (markup: string): string =>
    /<nav aria-label="ページ送り"[\s\S]*?<\/nav>/.exec(markup)?.[0] ?? "";

  it("shows 1–10 of 25 above three page links with ?tab=log&logPage=2 for page two", () => {
    const markup = renderStaff({
      tab: "log",
      logEntries: tenRecords,
      logPage: 1,
      logPageCount: 3,
      logTotal: 25,
    });
    expect(markup).toContain('data-testid="pagination-range">25件中1〜10件</p>');
    expect(markup.indexOf('data-testid="pagination-range"')).toBeLessThan(
      markup.indexOf('data-testid="decisions-log"'),
    );
    expect(markup.indexOf('data-testid="decisions-log"')).toBeLessThan(
      markup.indexOf('aria-label="ページ送り"'),
    );
    const nav = navOf(markup);
    expect(nav).toContain('href="/org/decisions?tab=log&amp;logPage=2"');
    expect(nav).toContain('href="/org/decisions?tab=log&amp;logPage=3"');
    expect(nav).not.toContain("logPage=4");
    // Goes in the pull request that supersedes D-180.
    expect(
      textsAroundList(markup, "decisions-tab-panel", "decisions-log"),
      "a pager without numbers around the history is retired (D-180)",
    ).toEqual(["25件中1〜10件", "前へ", "1", "2", "3", "次へ"]);
    expect(markup).not.toContain("decisions-log-pager");
    expect(markup).not.toContain("履歴のページ");
  });

  it("sets aria-current on page three", () => {
    const nav = navOf(
      renderStaff({
        tab: "log",
        logEntries: tenRecords.slice(0, 5),
        logPage: 3,
        logPageCount: 3,
        logTotal: 25,
      }),
    );
    expect(nav).toMatch(/aria-current="page"[^>]*>3</);
  });

  it("keeps the range without navigation for one page and shows only the empty state at zero", () => {
    const single = renderStaff({
      tab: "log",
      logEntries: tenRecords.slice(0, 5),
      logTotal: 5,
    });
    expect(single).toContain('data-testid="pagination-range">5件中1〜5件</p>');
    expect(single).not.toContain('aria-label="ページ送り"');
    const empty = renderStaff({ tab: "log", logEntries: [], logTotal: 0 });
    expect(empty).toContain('data-testid="decisions-log-empty"');
    expect(empty).not.toContain('data-testid="pagination-range"');
    expect(empty).not.toContain('aria-label="ページ送り"');
  });

  it("links to the last history page and shows its partial range", () => {
    const log = { tab: "log" as const, logPageCount: 7, logTotal: 65 };
    const first = renderStaff({ ...log, logEntries: tenRecords, logPage: 1 });
    expect(navOf(first)).toContain('href="/org/decisions?tab=log&amp;logPage=7"');
    const last = renderStaff({ ...log, logEntries: tenRecords.slice(0, 5), logPage: 7 });
    expect(last).toContain('data-testid="pagination-range">65件中61〜65件</p>');
    expect(navOf(last)).toMatch(/aria-current="page"[^>]*>7</);
  });
});

describe("two stages of hiring reminders", () => {
  const stalledEntry = (state: "offered" | "accepted"): EmployerDecision =>
    ({
      ...(advanceEntry(state === "offered" ? 7 : 8) as unknown as Record<string, unknown>),
      state,
      doneSlot: null,
    }) as unknown as EmployerDecision;

  it("offers recording and two-step decline without interview actions on offered cards", () => {
    const markup = renderStaff({ total: 1, entries: [stalledEntry("offered")] });
    expect(markup).toContain('data-testid="decision-advance-record-decision"');
    expect(markup).toContain(t("staffDecisions:action.recordDecision") as string);
    expect(markup).toContain('data-testid="decision-advance-decline"');
    expect(markup).not.toContain('data-testid="decision-advance-pass"');
    expect(markup).not.toContain('data-testid="decision-advance-offer"');
    // The brief is the ledger-completion fact, not the generic from→next line.
    expect(markup).toContain("内定から");
  });

  it("requires a start date and two-step confirmation to record accepted hires", () => {
    const markup = renderStaff({ total: 1, entries: [stalledEntry("accepted")] });
    expect(markup).toContain('data-testid="decision-advance-hire-date"');
    expect(markup).toContain('data-testid="decision-advance-hire-open"');
    // Terminal two-step: the confirm appears only after opening.
    expect(markup).not.toContain('data-testid="decision-advance-hire-confirm"');
    expect(markup).not.toContain('data-testid="decision-advance-pass"');
    expect(markup).toContain("決定から");
  });
});

describe("amber action styling", () => {
  it("uses amber only for primary decision actions and one record chip, excluding secondary actions and evaluation links", () => {
    const markup = renderStaff({
      total: 4,
      entries: [scheduleEntry(1), advanceEntry(1), replyEntry(1), evaluateEntry(1)],
      railRecords: [advanceRecord],
    });
    // advance-pass + schedule-confirm + reply-send + the recorded outcome chip.
    const amber = markup.match(new RegExp(AMBER_BUTTON_CLASSES[0], "g")) ?? [];
    expect(amber).toHaveLength(4);
    const tagOf = (testId: string) =>
      new RegExp(`<(?:button|a)[^>]*data-testid="${testId}"[^>]*>`).exec(markup)?.[0] ?? "";
    expect(tagOf("decision-advance-pass")).toContain(AMBER_BUTTON_CLASSES[0]);
    expect(tagOf(`decision-schedule-confirm-${uuid(341)}`)).toContain(AMBER_BUTTON_CLASSES[0]);
    expect(tagOf("decision-reply-send")).toContain(AMBER_BUTTON_CLASSES[0]);
    for (const neutral of [
      "decision-advance-decline",
      "decision-schedule-repropose",
      "decision-evaluate-open",
      "decision-open",
    ]) {
      expect(tagOf(neutral)).not.toBe("");
      expect(tagOf(neutral)).not.toContain(AMBER_BUTTON_CLASSES[0]);
    }
  });
});

describe("evaluator decisions", () => {
  const evaluatorShell = {
    email: "evaluator@example.com",
    isAdmin: false,
    isEvaluator: true,
    decisionCount: 0,
  };

  it("links the empty state to evaluation requests instead of jobs", () => {
    const markup = renderStaff({ shell: evaluatorShell });
    expect(markup).toContain('data-testid="decisions-empty"');
    expect(markup).toContain("評価依頼が届くとここに並びます。");
    const link = /<a [^>]*data-testid="decisions-empty-requests-link"[^>]*>([^<]*)<\/a>/.exec(
      markup,
    );
    expect(link?.[0]).toContain('href="/evaluation-requests"');
    expect(link?.[1]).toBe("評価依頼を見る");
    expect(markup).not.toContain('data-testid="decisions-empty-jobs-link"');
    expect(markup).not.toContain('href="/jobs"');
  });

  it("renders one column without history or a right rail even when records are supplied (AC3)", () => {
    const markup = renderStaff({
      shell: evaluatorShell,
      railRecords: [scheduleRecord, advanceRecord],
      logEntries: [scheduleRecord],
    });
    expect(markup).toContain('data-testid="decisions-empty"');
    expect(markup).not.toContain('data-testid="decisions-tab-log"');
    expect(markup).not.toContain('data-testid="decisions-rail"');
    expect(markup).not.toContain('data-testid="rail-see-all"');
    expect(markup).not.toContain('data-testid="rail-note"');
    expect(markup).not.toContain('data-testid="decisions-log"');
    expect(markup).not.toContain('data-testid="decisions-log-empty"');
    // The 340px rail column is not raised: the class that reads the bridge variable is absent.
    expect(markup).not.toContain("min-[1001px]:grid-cols-(--decisions-cols)");
    // Nor under another name. Goes in the pull request that supersedes D-191.
    const page = elements(parseFragment(markup)).find(({ tagName }) => tagName === "main");
    expect(texts(page), "the decision history for evaluators is retired (D-191)").toEqual([
      "決めること",
      "いま決めることはありません。",
      "評価依頼が届くとここに並びます。",
      "評価依頼を見る",
    ]);
    // The records' actors and subjects never reach the markup.
    expect(markup).not.toContain("Hanako 1");
    expect(markup).not.toContain("Staff Two");
    expect(markup).not.toContain("Jiro 1");
  });

  it("retains two columns with the rail and history tab for members with the same records", () => {
    const markup = renderStaff({ railRecords: [scheduleRecord, advanceRecord] });
    expect(markup).toContain('data-testid="decisions-tab-log"');
    expect(markup).toContain('data-testid="decisions-rail"');
    expect(markup).toContain('data-testid="rail-see-all"');
    expect(markup).toContain("min-[1001px]:grid-cols-(--decisions-cols)");
  });
});

describe("decisions.matched-paused extension for matched candidates without slots", () => {
  /** The matched tab open at zero credit: the fold, with nothing in it. */
  const pausedMatchedTab = (): string =>
    renderStaff({
      matchingPaused: true,
      counts: { ...zeroCounts },
      tabs: ["matched"],
      tab: "matched",
      kindTotal: 0,
      entries: [],
    });

  afterEach(() => {
    table.components = {};
    handed.length = 0;
  });

  it("renders the registered component inside the paused tab's mt-4 container with only the decisions-matched-paused test id", () => {
    table.components = { [decisionsMatchedPausedPoint.id]: PausedFragment };
    const paused = pausedMatchedTab();
    expect(paused).toContain('<div class="mt-4"><p data-testid="test-ee-fragment"></p></div>');
    expect(handed).toStrictEqual([{ testId: "decisions-matched-paused" }]);
    expect(paused).not.toContain('data-testid="decisions-tab-empty"');
    expect(paused).not.toContain('data-testid="decisions-queue"');
  });

  it("keeps an unnumbered paused tab and empty container without an extension", async () => {
    await communityTable();
    const paused = pausedMatchedTab();
    expect(paused).toContain('data-testid="decisions-tab-matched"');
    expect(matchedTrigger(paused)).not.toContain('<span class="text-fg-muted">');
    expect(paused).toContain('<div class="mt-4"></div>');
    expect(paused).not.toContain("test-ee-fragment");
    expect(paused).not.toContain('data-testid="decisions-tab-empty"');
    expect(paused).not.toContain('data-testid="decisions-empty"');
    expect(paused).not.toContain('data-testid="decisions-queue"');
    expect(handed).toStrictEqual([]);
  });

  it("omits the registered extension outside the paused branch", () => {
    table.components = { [decisionsMatchedPausedPoint.id]: PausedFragment };
    const open = renderStaff({
      counts: { ...zeroCounts, matched: 3 },
      tabs: ["matched"],
      tab: "matched",
      kindTotal: 3,
      entries: [],
    });
    expect(open).not.toContain("test-ee-fragment");
    expect(handed).toStrictEqual([]);
    // Another tab open while paused: the matched tab's fold is not on the page either.
    const elsewhere = renderStaff({
      matchingPaused: true,
      counts: { ...zeroCounts, advance: 2 },
      tabs: ["advance", "matched"],
      tab: "advance",
      kindTotal: 2,
      entries: [],
    });
    expect(elsewhere).not.toContain("test-ee-fragment");
    expect(handed).toStrictEqual([]);
  });
});
