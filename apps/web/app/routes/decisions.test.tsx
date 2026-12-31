import type { OwnDecidedRecord } from "../decisions.server";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { candidateDecisionDetailHref, candidateDecisionsHref } from "../lib/candidate-home";
import { hrefAttr } from "../testing/anchor-href";
import { headingBoxTexts, tagsBesideTitle, textsAroundList } from "../testing/markup-tree";
import type { Route } from "./+types/decisions";
import DecisionsPage, { QueueVerdictSkipsNote } from "./decisions";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const continueEntry = {
  kind: "continue" as const,
  ref: uuid(600),
  waitingSince: new Date("2026-07-02T00:00:00Z"),
  subject: { companyName: "Company 600", jobTitle: "Job 600" },
  jobId: uuid(650),
  agreementId: null,
  threadId: null,
  slotId: uuid(660),
};

const slotRecord: OwnDecidedRecord = {
  recordType: "slot",
  ref: uuid(2),
  decidedAt: new Date("2026-07-10T00:00:00Z"),
  subject: { companyName: "Acme Ltd.", jobTitle: "Backend Engineer" },
  outcome: "accepted",
  slotStatus: "proposed",
  interviewStartsAt: new Date("2026-07-20T01:00:00Z"),
  started: false,
};

const confirmedSlotRecord: OwnDecidedRecord = {
  ...slotRecord,
  ref: uuid(12),
  slotStatus: "confirmed",
  started: false,
};
const startedSlotRecord: OwnDecidedRecord = {
  ...slotRecord,
  ref: uuid(13),
  slotStatus: "confirmed",
  started: true,
};
const cancelledSlotRecord: OwnDecidedRecord = {
  ...slotRecord,
  ref: uuid(14),
  slotStatus: "cancelled",
  started: false,
};
/** The person's own cancellation line, sharing its slot's ref with the confirmation's line. */
const interviewCancelledRecord: OwnDecidedRecord = {
  recordType: "interview",
  ref: uuid(14),
  decidedAt: new Date("2026-07-11T00:00:00Z"),
  subject: { companyName: "Acme Ltd.", jobTitle: "Backend Engineer" },
  interviewStartsAt: new Date("2026-07-20T01:00:00Z"),
  started: false,
};

const interestRecordWithThread: OwnDecidedRecord = {
  recordType: "interest",
  via: "conversation",
  ref: uuid(3),
  decidedAt: new Date("2026-07-09T00:00:00Z"),
  subject: { companyName: "Acme Ltd.", jobTitle: "SRE" },
  jobId: uuid(103),
  outcome: "interested",
  started: false,
};

const interestRecordComposed: OwnDecidedRecord = {
  recordType: "interest",
  via: "conversation",
  ref: uuid(4),
  decidedAt: new Date("2026-07-08T00:00:00Z"),
  subject: { companyName: "Acme Ltd.", jobTitle: "PM" },
  jobId: uuid(104),
  outcome: "interested",
  started: false,
};

// Withdrawn interest records keep their thread link for later context.
const interestRecordWithdrawn: OwnDecidedRecord = {
  recordType: "interest",
  via: "conversation",
  ref: uuid(7),
  decidedAt: new Date("2026-07-06T00:00:00Z"),
  subject: { companyName: "Acme Ltd.", jobTitle: "QA" },
  jobId: uuid(107),
  outcome: "withdrawn",
  started: false,
};

const factWrittenRecord: OwnDecidedRecord = {
  recordType: "fact",
  ref: uuid(21),
  decidedAt: new Date("2026-07-11T00:00:00Z"),
  subject: { companyName: "", jobTitle: null },
  ruleKey: "skills_empty",
  sourceRef: "skills",
  outcome: "written",
  started: false,
};
const factNoneRecord: OwnDecidedRecord = {
  ...factWrittenRecord,
  ref: uuid(22),
  ruleKey: "desired_salary_empty",
  sourceRef: "desiredSalary",
  outcome: "none",
  started: false,
};
const factLaterRecord: OwnDecidedRecord = {
  ...factWrittenRecord,
  ref: uuid(23),
  ruleKey: "skill_proficiency_missing",
  sourceRef: "proficiency:typescript",
  outcome: "later",
  started: false,
};

const applyRecord: OwnDecidedRecord = {
  recordType: "apply",
  ref: uuid(5),
  decidedAt: new Date("2026-07-07T00:00:00Z"),
  subject: { companyName: "Acme Ltd.", jobTitle: "Backend Engineer" },
  started: false,
};

const withdrawnRecord: OwnDecidedRecord = {
  recordType: "continue",
  ref: uuid(8),
  decidedAt: new Date("2026-07-05T00:00:00Z"),
  subject: { companyName: "Acme Ltd.", jobTitle: "Backend Engineer" },
  started: false,
};

type LoaderData = Route.ComponentProps["loaderData"];

function renderDecisions(overrides: Partial<LoaderData>): string {
  const loaderData = {
    metaTitle: "My decisions",
    tab: null,
    tabs: [],
    counts: {
      proposal: 0,
      agreement: 0,
      slot: 0,
      continue: 0,
      material: 0,
      match: 0,
      frame: 0,
      fact: 0,
    },
    kindTotal: 0,
    matchRoundNote: null,
    page: 1,
    pageCount: 1,
    entries: [],
    logEntries: [],
    logPage: 1,
    logPageCount: 1,
    logTotal: 0,
    railRecords: [],
    availabilitySlots: [],
    timeZone: null,
    interestThreadByJob: {},
    ...overrides,
  };
  const Stub = createRoutesStub([
    {
      path: "/decisions",
      Component: () => <DecisionsPage {...({ loaderData } as unknown as Route.ComponentProps)} />,
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/decisions"]} />
    </I18nextProvider>,
  );
}

it("uses the same full-width canvas as home for decisions", () => {
  const markup = renderDecisions({});
  expect(markup).toContain('class="mx-auto w-full max-w-shell space-y-3"');
  expect(markup).not.toContain("max-w-7xl");
});

describe("preference consultation card", () => {
  const frameEntry = {
    kind: "frame" as const,
    ref: "salary" as const,
    waitingSince: new Date("2026-07-01T00:00:00Z"),
    subject: { companyName: "", jobTitle: null },
    admittedCount: 4,
  };
  const markup = renderDecisions({
    tab: "frame",
    tabs: ["frame"],
    counts: {
      proposal: 0,
      agreement: 0,
      slot: 0,
      continue: 0,
      material: 0,
      match: 0,
      frame: 1,
      fact: 0,
    },
    kindTotal: 1,
    entries: [frameEntry],
  });

  it("shows only the condition and accurate count with direct navigation to details", () => {
    expect(markup).toContain('data-testid="decision-card-frame-salary"');
    expect(markup).toContain('data-testid="decision-frame-brief"');
    expect(markup).toContain("年収");
    expect(markup).toContain("年収の条件を見直すと、あなたに近い求人が4件入ります。");
    // The queue door navigates to the seat (never the panel — its exits
    // post to the seat's own action).
    expect(markup).toContain(hrefAttr(candidateDecisionDetailHref("frame", "salary")));
  });

  it("shows only the frame summary and leaves the actions on the detail page", () => {
    const testIds = Array.from(
      markup.matchAll(/data-testid="([^"]+)"/gi),
      (match) => match[1] ?? "",
    );
    expect(testIds.filter((id) => id.startsWith("decision-frame-"))).toEqual([
      "decision-frame-brief",
    ]);
  });
});

describe("profile fact cards", () => {
  const factEntry = {
    kind: "fact" as const,
    ref: "proficiency:typescript",
    waitingSince: new Date("2026-07-01T00:00:00Z"),
    subject: { companyName: "", jobTitle: null },
    suggestion: {
      ruleKey: "skill_proficiency_missing" as const,
      target: { sectionId: "proficiency" as const },
      factName: "TypeScript",
      sourceEvent: {
        occurredAt: new Date("2026-07-01T00:00:00Z"),
        jobId: uuid(101),
        threadId: null,
        count: 1,
      },
      sourceRef: "proficiency:typescript",
    },
  };
  const markup = renderDecisions({
    tab: "fact",
    tabs: ["proposal", "fact"],
    counts: {
      proposal: 1,
      agreement: 0,
      slot: 0,
      continue: 0,
      material: 0,
      match: 0,
      frame: 0,
      fact: 1,
    },
    kindTotal: 1,
    entries: [factEntry],
    factSourceNames: { [uuid(101)]: { title: "Backend Engineer", companyName: "Acme Ltd." } },
  });

  it("counts fact cards without type chips in the tab and links directly with encoded references", () => {
    expect(markup).toContain('data-testid="decision-card-fact-proficiency:typescript"');
    expect(markup).toContain("TypeScriptの習熟度が書かれていません");
    expect(markup).toContain("1件中1〜1件");
    expect(markup).toContain('data-testid="pagination-range"');
    expect(markup).not.toContain('data-testid="decisions-range"');
    expect(markup).toContain('data-testid="decisions-tab-fact"');
    expect(markup).toContain('data-testid="decisions-tab-proposal"');
    expect(markup).not.toContain('data-testid="decision-kind-chip"');
    expect(markup).toContain('data-testid="decision-card-fact-proficiency:typescript-source"');
    expect(markup).toContain("matchwireが読んだ求人「Backend Engineer」");
    expect(markup).toContain('data-testid="decision-card-fact-proficiency:typescript-no"');
    expect(markup).toContain(
      hrefAttr(candidateDecisionDetailHref("fact", "proficiency:typescript")),
    );
    expect(markup).not.toContain("panel=fact:");
  });
});

describe("proposal card name disclosure", () => {
  const proposalEntry = {
    kind: "proposal" as const,
    ref: uuid(700),
    waitingSince: new Date("2026-07-04T00:00:00Z"),
    subject: { companyName: "Company 700", jobTitle: null },
    terms: {
      agreementId: uuid(750),
      offeredAt: new Date("2026-07-04T00:00:00Z"),
      answer: null,
    },
  };
  const counts = {
    proposal: 1,
    agreement: 0,
    slot: 0,
    continue: 0,
    material: 0,
    match: 0,
    frame: 0,
    fact: 0,
  };
  const render = (mutualOpensByOrganization: Record<string, boolean> | null) =>
    renderDecisions({
      tab: "proposal",
      tabs: ["proposal"],
      counts,
      kindTotal: 1,
      entries: [proposalEntry],
      mutualOpensByOrganization,
    });

  it("shows disclosure under actions only for proposals with a true organization flag", () => {
    const LINE = 'data-testid="decision-proposal-mutual-opens"';
    expect(render(null)).not.toContain(LINE);
    expect(render({ [uuid(700)]: false })).not.toContain(LINE);
    const named = render({ [uuid(700)]: true });
    expect(named).toContain(LINE);
    expect(named).toContain("両想いになったら氏名が開示されます。");
    expect(named.indexOf(LINE)).toBeGreaterThan(
      named.indexOf('data-testid="decision-proposal-pass-terms"'),
    );
  });
});

describe("preserves loader order for profile facts", () => {
  it("keeps skills, languages, education and certificates in the supplied order", () => {
    // The read model's order is the REVERSE of the refs' alphabetical order, so a sort on the page reddens this.
    const sections = [
      ["skills_empty", "skills"],
      ["languages_empty", "languages"],
      ["education_empty", "education"],
      ["certificates_empty", "certificates"],
    ] as const;
    const at = new Date("2026-07-01T00:00:00Z");
    const markup = renderDecisions({
      tab: "fact",
      tabs: ["fact"],
      counts: {
        proposal: 0,
        agreement: 0,
        slot: 0,
        continue: 0,
        material: 0,
        match: 0,
        frame: 0,
        fact: 4,
      },
      kindTotal: 4,
      entries: sections.map(([ruleKey, sectionId]) => ({
        kind: "fact" as const,
        ref: sectionId,
        waitingSince: at,
        subject: { companyName: "", jobTitle: null },
        suggestion: {
          ruleKey,
          target: { sectionId },
          factName: null,
          sourceEvent: { occurredAt: at, jobId: uuid(101), threadId: null, count: 1 },
          sourceRef: sectionId,
        },
      })),
      factSourceNames: {
        [uuid(101)]: { title: "Backend Engineer", companyName: "Acme Ltd." },
      },
    });
    const positions = sections.map(([, sectionId]) =>
      markup.indexOf(`data-testid="decision-card-fact-${sectionId}"`),
    );
    expect(positions.every((position) => position > -1)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(markup).toContain("4件中1〜4件");
  });
});

describe("empty decisions tab", () => {
  it("links the empty queue to job search", () => {
    const empty = renderDecisions({});
    expect(empty).toContain('data-testid="decisions-empty"');
    expect(empty).toContain('data-testid="decisions-empty-search-link"');
    expect(empty).toContain('href="/search"');
    expect(empty).toContain("求人を探す");
  });
});

describe("tabs by decision type", () => {
  const counts = {
    proposal: 0,
    agreement: 0,
    slot: 3,
    continue: 11,
    material: 0,
    match: 0,
    frame: 0,
    fact: 0,
  };
  const markup = renderDecisions({
    tab: "continue",
    tabs: ["slot", "continue"],
    counts,
    kindTotal: 11,
    page: 1,
    pageCount: 2,
    entries: [continueEntry],
  });

  it("lists populated tabs in home order with matching names and counts followed by history without type chips", () => {
    const slotAt = markup.indexOf('data-testid="decisions-tab-slot"');
    const continueAt = markup.indexOf('data-testid="decisions-tab-continue"');
    const logAt = markup.indexOf('data-testid="decisions-tab-log"');
    expect(slotAt).toBeGreaterThan(-1);
    expect(continueAt).toBeGreaterThan(slotAt);
    expect(logAt).toBeGreaterThan(continueAt);
    expect(markup).not.toContain('data-testid="decisions-tab-proposal"');
    expect(markup).not.toContain('data-testid="decisions-tab-queue"');
    // The trigger carries the kind's label from the catalog and its faint count.
    expect(markup).toMatch(/decisions-tab-continue[^>]*>[^<]+<span[^>]*>11</);
    expect(markup).not.toContain('data-testid="decision-kind-chip"');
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

  it("omits the global summary, counts within the tab and retains it across pages", () => {
    expect(markup).not.toContain("判断を待っています");
    expect(markup).toContain("11件中1〜10件");
    expect(markup).toContain('data-testid="pagination-range"');
    expect(markup.indexOf('data-testid="pagination-range"')).toBeLessThan(
      markup.indexOf('data-testid="decisions-queue"'),
    );
    expect(markup).toContain(hrefAttr(candidateDecisionsHref({ tab: "continue", page: 2 })));
    // Goes in the pull request that supersedes D-087.
    expect(
      [...headingBoxTexts(markup), ...tagsBesideTitle(markup)],
      "the line that counts what waits above the tabs is retired (D-087)",
    ).toEqual(["決めること", "header", "div"]);
    // Goes in the pull request that supersedes D-155.
    expect(
      textsAroundList(markup, "decisions-tab-panel", "decisions-queue"),
      "another pager around the queue is retired (D-155)",
    ).toEqual(["11件中1〜10件", "前へ", "1", "2", "次へ"]);
  });

  it("preserves a locally emptied tab with its own empty state", () => {
    const emptied = renderDecisions({
      tab: "continue",
      tabs: ["slot", "continue"],
      counts: { ...counts, continue: 0 },
      kindTotal: 0,
      entries: [],
    });
    expect(emptied).toContain('data-testid="decisions-tab-continue"');
    expect(emptied).toContain('data-testid="decisions-tab-empty"');
    expect(emptied).toContain("この種類の決めることは、いまありません。");
    expect(emptied).not.toContain('data-testid="decisions-empty"');
  });
});

describe("decision history pagination", () => {
  const tenRecords = Array.from({ length: 10 }, (_, index) => ({
    ...slotRecord,
    ref: uuid(200 + index),
  }));

  it("shows 1–10 of 25 above three page links with ?tab=log&logPage=2 for page two", () => {
    const markup = renderDecisions({
      tab: "log",
      logEntries: tenRecords,
      logPage: 1,
      logPageCount: 3,
      logTotal: 25,
    });
    expect(markup).toContain("25件中1〜10件");
    expect(markup.indexOf('data-testid="pagination-range"')).toBeLessThan(
      markup.indexOf('data-testid="decisions-log"'),
    );
    expect(markup).toContain('aria-label="ページ送り"');
    expect(markup).toContain(hrefAttr(candidateDecisionsHref({ tab: "log", logPage: 2 })));
    expect(markup).toContain(hrefAttr(candidateDecisionsHref({ tab: "log", logPage: 3 })));
    // Goes in the pull request that supersedes D-155.
    expect(
      textsAroundList(markup, "decisions-tab-panel", "decisions-log"),
      "a pager without numbers around the history is retired (D-155)",
    ).toEqual([
      "25件中1〜10件",
      "履歴は消えません。取り消し・撤回も新しい記録としてここに残ります。",
      ...["前へ", "1", "2", "3", "次へ"],
    ]);
    expect(markup).not.toContain("decisions-log-pager");
    expect(markup).not.toContain("記録のページ");
  });

  it("marks page three current and hides navigation but keeps the range for five records", () => {
    const third = renderDecisions({
      tab: "log",
      logEntries: [slotRecord],
      logPage: 3,
      logPageCount: 3,
      logTotal: 21,
    });
    const current = third.match(/<a[^>]*aria-current="page"[^>]*>3<\/a>/)?.[0] ?? "";
    expect(current).toContain(hrefAttr(candidateDecisionsHref({ tab: "log", logPage: 3 })));
    expect(third).toContain("21件中21〜21件");
    const single = renderDecisions({
      tab: "log",
      logEntries: tenRecords.slice(0, 5),
      logPage: 1,
      logPageCount: 1,
      logTotal: 5,
    });
    expect(single).toContain("5件中1〜5件");
    expect(single).not.toContain('aria-label="ページ送り"');
  });
});

describe("confirmed slot actions in decision history", () => {
  const markup = renderDecisions({
    tab: "log",
    logEntries: [
      slotRecord,
      confirmedSlotRecord,
      startedSlotRecord,
      cancelledSlotRecord,
      interviewCancelledRecord,
    ],
    timeZone: "Asia/Tokyo",
  });

  it("offers changes for proposals, cancellation before confirmed starts, a message after starts and nothing after cancellation", () => {
    expect(markup).toContain(`data-testid="record-compensate-${slotRecord.ref}"`);
    expect(markup.match(/data-testid="record-compensate-/g)).toHaveLength(1);
    expect(markup).toContain(`data-testid="record-cancel-${confirmedSlotRecord.ref}"`);
    expect(markup).toContain("面談を取り消す");
    expect(markup).not.toContain(`data-testid="record-cancel-${startedSlotRecord.ref}"`);
    expect(markup).toContain(`data-testid="record-started-${startedSlotRecord.ref}"`);
    expect(markup).toContain("面談の時間になりました。変更や取り消しはできません。");
    expect(markup).not.toContain(`data-testid="record-cancel-${cancelledSlotRecord.ref}"`);
    expect(markup).not.toContain(`data-testid="record-started-${cancelledSlotRecord.ref}"`);
    // Closed by default: no question and no line drawn until the hand is pressed.
    expect(markup).not.toContain(`data-testid="record-cancel-question-${confirmedSlotRecord.ref}"`);
  });

  it("shows an actionless cancellation beside confirmation with matching reference and distinct :cancelled key", () => {
    expect(markup).toContain(`data-testid="decided-record-${cancelledSlotRecord.ref}"`);
    expect(markup).toContain(`data-testid="decided-record-${cancelledSlotRecord.ref}:cancelled"`);
    // The slot is named the way the company's history row names it (formatZonedDateTime).
    expect(markup).toContain("Acme Ltd.の2026/07/20 10:00の面談を取り消した");
    expect(markup).toContain("Acme Ltd.の面談枠に合意");
    expect(markup).not.toContain(
      `data-testid="record-cancel-${interviewCancelledRecord.ref}:cancelled"`,
    );
  });
});

describe("decision history tab", () => {
  const markup = renderDecisions({
    tab: "log",
    logEntries: [
      slotRecord,
      interestRecordWithThread,
      interestRecordComposed,
      interestRecordWithdrawn,
      applyRecord,
      withdrawnRecord,
    ],
    railRecords: [slotRecord],
    interestThreadByJob: {
      [interestRecordWithThread.jobId]: uuid(900),
      [interestRecordWithdrawn.jobId]: uuid(902),
    },
  });

  it("restricts reversal actions to slot rows even for interest with a resolved chat", () => {
    expect(markup).toContain(`data-testid="record-compensate-${slotRecord.ref}"`);
    expect(markup).toContain("都合が悪いに変える");
    // The chat stands only after the pair became mutual, and a mutual pair is
    // fixed (D-059): the hand could never succeed, so no interest row carries one.
    for (const record of [
      interestRecordWithThread,
      interestRecordComposed,
      interestRecordWithdrawn,
    ]) {
      expect(markup).not.toContain(`data-testid="record-compensate-${record.ref}"`);
    }
    expect(markup).not.toContain("見送りに変える");
    expect(markup).not.toContain("承諾し直す");
    expect(markup).not.toContain(`data-testid="record-compensate-${applyRecord.ref}"`);
    expect(markup).not.toContain(`data-testid="record-compensate-${withdrawnRecord.ref}"`);
    expect(markup.match(/data-testid="record-compensate-/g)).toHaveLength(1);
  });

  it("shows candidate withdrawal with date and job title but no actions or room link and omits titles for agreements", () => {
    expect(markup).toContain("Acme Ltd.の選考を辞退した");
    expect(markup).toContain(`data-testid="record-sentence-${withdrawnRecord.ref}"`);
    expect(markup).not.toContain(`data-testid="record-thread-link-${withdrawnRecord.ref}"`);
    const seat = renderDecisions({
      tab: "log",
      logEntries: [
        {
          ...withdrawnRecord,
          ref: uuid(9),
          subject: { companyName: "Agreement Ltd.", jobTitle: null },
        },
      ],
    });
    expect(seat).toContain("Agreement Ltd.の選考を辞退した");
    expect(seat).not.toContain("Agreement Ltd.の選考を辞退した</span><span");
    expect(seat).not.toContain("log.sentence");
  });

  it("describes each recordType and outcome without unconditional status chips or scout acceptance", () => {
    // Expressing interest is distinct from agreeing to meet.
    expect(markup).toContain("Acme Ltd.に興味ありを伝えた");
    expect(markup).toContain("Acme Ltd.への興味ありを取り消した");
    expect(markup).not.toContain("との会話に「会う」");
    expect(markup).not.toContain("との会話を見送る");
    expect(markup).toContain("Acme Ltd.の面談枠に合意");
    expect(markup).toContain("Acme Ltd.の選考へ進む");
    expect(markup).not.toContain("スカウト承諾");
  });

  it("describes remaining recordType and outcome combinations without exposing raw keys", () => {
    // Exercise every remaining outcome branch so a missing translation cannot
    // leak a raw `log.sentence` key.
    const rest = renderDecisions({
      tab: "log",
      logEntries: [{ ...slotRecord, ref: uuid(11), outcome: "declined" }],
    });
    expect(rest).toContain("Acme Ltd.の面談枠を「都合が悪い」と返答");
    expect(rest).not.toContain("log.sentence"); // No raw translation key may leak.
  });

  it("uses fallback text for an empty companyName after organization removal", () => {
    const gone = renderDecisions({
      tab: "log",
      logEntries: [
        { ...applyRecord, ref: uuid(17), subject: { companyName: "", jobTitle: "SRE" } },
      ],
    });
    expect(gone).toContain("退会した企業の選考へ進む");
  });

  it("links interested and withdrawn rows to their rooms", () => {
    expect(markup).toContain(`data-testid="record-thread-link-${interestRecordWithThread.ref}"`);
    expect(markup).toContain(`href="/conversations/${uuid(900)}"`);
    expect(markup).toContain(`data-testid="record-thread-link-${interestRecordWithdrawn.ref}"`);
    expect(markup).toContain(`href="/conversations/${uuid(902)}"`);
  });

  it("omits room links for missing threads, slot and application records", () => {
    expect(markup).not.toContain(`data-testid="record-thread-link-${interestRecordComposed.ref}"`);
    expect(markup).not.toContain(`data-testid="record-thread-link-${slotRecord.ref}"`);
    expect(markup).not.toContain(`data-testid="record-thread-link-${applyRecord.ref}"`);
  });

  it("shows recent records and a link to all history in the rail", () => {
    expect(markup).toContain('data-testid="decisions-rail"');
    expect(markup).toContain('data-testid="rail-see-all"');
  });

  it("explains reversible records in the empty rail", () => {
    const empty = renderDecisions({ railRecords: [] });
    const t = jaTestInstance().t;
    expect(t("decisions:rail.empty") as string).toContain("一部の操作はここで取り消せます。");
    expect(empty).toContain(t("decisions:rail.empty") as string);
  });

  it("log and rail render the same saved-zone date", () => {
    const yearBoundaryRecord = {
      ...slotRecord,
      decidedAt: new Date("2026-01-01T00:00:00Z"),
    };
    const savedZoneMarkup = renderDecisions({
      tab: "log",
      timeZone: "America/Los_Angeles",
      logEntries: [yearBoundaryRecord],
      railRecords: [yearBoundaryRecord],
    });
    expect(savedZoneMarkup.split("2025/12/31").length - 1).toBe(2);
    expect(savedZoneMarkup).not.toContain("2026/1/1");
  });
});

describe("profile fact history", () => {
  const markup = renderDecisions({
    tab: "log",
    logEntries: [factWrittenRecord, factNoneRecord, factLaterRecord],
    railRecords: [factWrittenRecord, factNoneRecord, factLaterRecord],
  });

  it("names each fact for written, unavailable and deferred responses without undo or room links", () => {
    expect(markup).toContain("スキルを書いた");
    expect(markup).toContain("希望年収は書くことがないと答えた");
    expect(markup).toContain("typescriptの習熟度は「あとで」を選んだ");
    expect(markup).not.toContain("log.sentence");
    expect(markup).not.toContain("log.fact");
    for (const record of [factWrittenRecord, factNoneRecord, factLaterRecord]) {
      expect(markup).toContain(`data-testid="decided-record-${record.ref}"`);
      expect(markup).not.toContain(`data-testid="record-compensate-${record.ref}"`);
      expect(markup).not.toContain(`data-testid="record-thread-link-${record.ref}"`);
    }
    // The empty-name subject never prints the departed-company fallback.
    expect(markup).not.toContain("退会した企業");
  });

  it("names company-requested fields and preserves chat question labels for legacy message keys", () => {
    const askedWritten: OwnDecidedRecord = {
      ...factWrittenRecord,
      ref: uuid(24),
      ruleKey: "question_unanswered",
      sourceRef: "desiredSalary",
      started: false,
    };
    const askedNone: OwnDecidedRecord = {
      ...askedWritten,
      ref: uuid(25),
      sourceRef: "basics",
      outcome: "none",
      started: false,
    };
    const perMessageEra: OwnDecidedRecord = {
      ...askedWritten,
      ref: uuid(26),
      sourceRef: `question:${uuid(27)}`,
      outcome: "none",
      started: false,
    };
    const asked = renderDecisions({
      tab: "log",
      logEntries: [askedWritten, askedNone, perMessageEra],
      railRecords: [],
    });
    expect(asked).toContain("希望年収を書いた");
    expect(asked).toContain("自己紹介は書くことがないと答えた");
    expect(asked).toContain("チャットの問いは書くことがないと答えた");
    expect(asked).not.toContain("question:");
  });

  it("uses the same descriptions in the recent records rail", () => {
    expect(markup.split("スキルを書いた").length - 1).toBe(2);
    expect(markup.split("希望年収は書くことがないと答えた").length - 1).toBe(2);
  });
});

describe("subtle summary for missing assessments", () => {
  const renderNote = (advanceVerdicts: Record<string, unknown>): string =>
    renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <QueueVerdictSkipsNote
          advanceVerdicts={
            advanceVerdicts as Parameters<typeof QueueVerdictSkipsNote>[0]["advanceVerdicts"]
          }
        />
      </I18nextProvider>,
    );

  it("shows one muted fg-faint row counting absent assessments", () => {
    const markup = renderNote({
      a: { absent: "intent_undisclosed" },
      b: { absent: "job_gone" },
      c: {
        assessment: {
          occupation: "match",
          location: "inside",
          salary: "inside",
          workstyle: "inside",
          employment: "match",
        },
        reading: "positive",
        fit: null,
      },
    });
    expect(markup).toContain('data-testid="decisions-verdict-skips"');
    expect(markup).toContain("照合なし2件");
    expect(markup).toContain("text-fg-faint");
  });

  it("omits the row when none were skipped", () => {
    expect(renderNote({})).toBe("");
  });
});

describe("agreement card", () => {
  const AGREEMENT_ID = "99999999-9999-4999-8999-999999999999";
  const agreementEntry = {
    kind: "agreement" as const,
    ref: AGREEMENT_ID,
    waitingSince: new Date("2026-07-01T00:00:00Z"),
    subject: { companyName: "Acme Ltd.", jobTitle: null },
    threadId: "ffffffff-ffff-4fff-8fff-ffffffffffff",
  };
  const markup = renderDecisions({
    tab: "continue",
    tabs: ["continue"],
    kindTotal: 1,
    entries: [agreementEntry],
  });

  it("shows the agreement record, chat link, proceed and decline actions and a panel detail link", () => {
    expect(markup).toContain(`data-testid="decision-card-agreement-${AGREEMENT_ID}"`);
    expect(markup).toContain('data-testid="decision-agreement-recorded"');
    expect(markup).toContain('data-testid="decision-agreement-chat"');
    expect(markup).toContain('data-testid="decision-agreement-proceed"');
    expect(markup).toContain('data-testid="decision-agreement-decline"');
    expect(markup).toMatch(new RegExp(`href="/decisions\\?panel=agreement(:|%3A)${AGREEMENT_ID}"`));
  });
});

describe("matched job tab", () => {
  const matchEntry = {
    kind: "match" as const,
    ref: uuid(900),
    waitingSince: new Date("2026-07-09T00:00:00Z"),
    subject: { companyName: "Aoba Instruments Ltd.", jobTitle: "SRE" },
    jobId: uuid(900),
    organizationId: uuid(901),
    origin: "round" as const,
    proposal: null,
    round: 1,
    position: 0,
    facts: {
      title: "SRE",
      summary: null,
      baseSalary: { currency: "JPY", min: 8_000_000, max: 11_000_000, unit: "YEAR" as const },
      remote: "hybrid" as const,
      employmentType: "FULL_TIME" as const,
      jobLocation: "JP-13",
      published: true,
    },
    fit: {
      salary: "fit" as const,
      workstyle: "near" as const,
      occupation: "out" as const,
      location: "none" as const,
    },
    draft: null,
    cardId: "5c3a7d1e-2b4f-4a6c-8d9e-0f1a2b3c4d5e",
    saved: false,
  };
  const counts = {
    proposal: 0,
    agreement: 0,
    slot: 0,
    continue: 0,
    material: 0,
    match: 1,
    frame: 0,
    fact: 0,
  };
  const markup = renderDecisions({
    tab: "match",
    tabs: ["match"],
    counts,
    kindTotal: 1,
    matchRoundNote: { answered: 20, drawn: 1 },
    entries: [matchEntry],
  });

  it("shows name disclosure below actions only for flagged company cards", () => {
    const line = `data-testid="decision-card-match-${uuid(900)}-mutual-opens"`;
    expect(markup).not.toContain(line);
    const named = renderDecisions({
      tab: "match",
      tabs: ["match"],
      counts,
      kindTotal: 1,
      matchRoundNote: null,
      entries: [matchEntry],
      mutualOpensByOrganization: { [uuid(901)]: true },
    });
    expect(named).toContain(line);
    expect(named).toContain("両想いになったら氏名が開示されます。");
    expect(named.indexOf(line)).toBeGreaterThan(named.indexOf('data-testid="decision-match-pass"'));
    const closed = renderDecisions({
      tab: "match",
      tabs: ["match"],
      counts,
      kindTotal: 1,
      matchRoundNote: null,
      entries: [matchEntry],
      mutualOpensByOrganization: { [uuid(901)]: false },
    });
    expect(closed).not.toContain(line);
  });

  it("orders company, linked job, star, conditions, visible fit chips, draft tools, note, amber interest, pass and details", () => {
    expect(markup).toContain(`data-testid="decision-card-match-${uuid(900)}"`);
    expect(markup).toContain("Aoba Instruments Ltd.");
    const jobLink = /<a[^>]*data-testid="decision-match-job-link"[^>]*>/.exec(markup)?.[0] ?? "";
    expect(jobLink).toContain(`href="/search/${uuid(900)}"`);
    expect(markup).toContain(`data-testid="decision-card-match-${uuid(900)}-facts"`);
    const chip = (axis: string): string =>
      new RegExp(`<span[^>]*data-testid="decision-card-match-${uuid(900)}-fit-${axis}"[^>]*>`).exec(
        markup,
      )?.[0] ?? "";
    expect(chip("salary")).toContain('data-fit="fit"');
    expect(chip("workstyle")).toContain('data-fit="near"');
    expect(chip("occupation")).toContain('data-fit="out"');
    expect(chip("location")).toBe("");
    const salaryChip = chip("salary");
    expect(salaryChip).toContain("bg-success-tint");
    // The star with its word (D-153): off (an outline path), its state on
    // the word and data-saved — no aria-pressed — the one line reaching
    // nobody, at the heading row's right end.
    const star =
      new RegExp(`<button[^>]*data-testid="decision-card-match-${uuid(900)}-star"[^>]*>`).exec(
        markup,
      )?.[0] ?? "";
    expect(star).not.toContain("aria-pressed");
    expect(star).toContain('aria-label="気になる"');
    expect(star).toContain('title="自分だけの印。相手には伝わりません"');
    expect(star).toContain('data-saved="false"');
    expect(
      new RegExp(
        `<button[^>]*data-testid="decision-card-match-${uuid(900)}-star"[^>]*>[\\s\\S]*?</button>`,
      ).exec(markup)?.[0],
    ).toContain("</svg>気になる</button>");
    expect(markup).toMatch(
      new RegExp(
        `<span class="[^"]*ml-auto self-center[^"]*"><button[^>]*data-testid="decision-card-match-${uuid(900)}-star"`,
      ),
    );
    // The box (empty — no draft prepared), the two tools, the one line, the hands, the door.
    const noteBox =
      new RegExp(`<textarea[^>]*data-testid="decision-card-match-${uuid(900)}-note"[^>]*>`).exec(
        markup,
      )?.[0] ?? "";
    expect(noteBox).toContain('aria-label="Aoba Instruments Ltd.への一言"');
    expect(markup).toContain("会社への一言");
    // ONE pill (D-115): the box is empty, so it offers a draft — named for
    // the company. The card has no separate “Rewrite” action.
    const pill =
      new RegExp(`<button[^>]*data-testid="decision-card-match-${uuid(900)}-polish"[^>]*>`).exec(
        markup,
      )?.[0] ?? "";
    expect(pill).toContain('data-mode="draft"');
    expect(pill).toContain(
      'aria-label="matchwireにAoba Instruments Ltd.への一言の下書きを作ってもらう"',
    );
    expect(markup).toContain("下書きを作る");
    expect(markup).not.toContain(`data-testid="decision-card-match-${uuid(900)}-redraft"`);
    expect(markup).not.toContain("書き直す");
    // No note under the box: the label and the hand say who reads it and when (D-144).
    expect(markup).not.toContain("この一言は、両想いの前に会社が読みます。");
    // The two hands (the human-decision face of interest is pinned in decision-card.test.tsx).
    expect(markup).toContain('data-testid="decision-match-interest"');
    expect(markup).toContain("興味ありを伝える");
    expect(markup).toContain('data-testid="decision-match-pass"');
    const detail = /<a[^>]*data-testid="decision-detail-link"[^>]*>/.exec(markup)?.[0] ?? "";
    expect(detail).toContain(hrefAttr(`/decisions?panel=match%3A${uuid(900)}`));
    expect(detail).not.toContain(`href="/search/${uuid(900)}"`);
    // The order: star before the facts, the box before the tools, the tools before the hands, the door last.
    const at = (needle: string) => markup.indexOf(needle);
    expect(at(`decision-card-match-${uuid(900)}-star`)).toBeLessThan(
      at(`decision-card-match-${uuid(900)}-facts`),
    );
    expect(at(`decision-card-match-${uuid(900)}-note"`)).toBeLessThan(
      at(`decision-card-match-${uuid(900)}-polish`),
    );
    expect(at(`decision-card-match-${uuid(900)}-polish`)).toBeLessThan(
      at('data-testid="decision-match-interest"'),
    );
    expect(at('data-testid="decision-match-interest"')).toBeLessThan(
      at('data-testid="decision-match-pass"'),
    );
    expect(at('data-testid="decision-match-pass"')).toBeLessThan(
      at('data-testid="decision-detail-link"'),
    );
  });

  it("prefills the saved draft and renders an actionable filled star for saved jobs (D-153)", () => {
    const drafted = renderDecisions({
      tab: "match",
      tabs: ["match"],
      counts,
      kindTotal: 1,
      entries: [
        { ...matchEntry, draft: "I am interested in your infrastructure renewal.", saved: true },
      ],
    });
    expect(drafted).toContain("I am interested in your infrastructure renewal.</textarea>");
    const star =
      new RegExp(`<button[^>]*data-testid="decision-card-match-${uuid(900)}-star"[^>]*>`).exec(
        drafted,
      )?.[0] ?? "";
    expect(star).not.toContain("aria-pressed");
    expect(star).toContain('aria-label="気になるを取り消す"');
    expect(star).toContain('data-saved="true"');
    const element =
      new RegExp(
        `<button[^>]*data-testid="decision-card-match-${uuid(900)}-star"[^>]*>[\\s\\S]*?</button>`,
      ).exec(drafted)?.[0] ?? "";
    expect(element).toMatch(/<svg[^>]*text-star/);
    expect(element).toContain("</svg>取り消す</button>");
    expect(drafted).not.toContain("気になるを外す");
  });

  it("summarizes the completed batch before the next, explains no further matches and skips unanswered batches (R3)", () => {
    expect(markup).toContain('data-testid="decisions-match-round-note"');
    expect(markup).toContain("20件に答えました。次の1件を出しました。");
    const dry = renderDecisions({
      tab: "match",
      tabs: ["match"],
      counts: { ...counts, match: 0 },
      kindTotal: 0,
      matchRoundNote: { answered: 13, drawn: 0 },
      entries: [],
    });
    expect(dry).toContain("13件に答えました。いまは次のマッチがありません。");
    expect(dry).not.toContain('data-testid="decisions-tab-empty"');
    const expired = renderDecisions({
      tab: "match",
      tabs: ["match"],
      counts,
      kindTotal: 1,
      matchRoundNote: { answered: 0, drawn: 1 },
      entries: [matchEntry],
    });
    expect(expired).not.toContain('data-testid="decisions-match-round-note"');
  });
});
