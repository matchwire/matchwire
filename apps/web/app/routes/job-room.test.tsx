import { jobRoomJobRefusedPoint, jobRoomMatchesPausedPoint } from "@matchwire/edition";
import type { EmployerDecision } from "@matchwire/schema";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { parseFragment } from "parse5";
import { createRoutesStub } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RECORD_TONE_CLASSES } from "../components/ui/state-chip";
import { jaTestInstance } from "../i18n/test-instance";
import type { RoomMatchedRow } from "../jobs.server";
import { byTestId, texts } from "../testing/markup-tree";
import type { Route } from "./+types/job-room";
import JobRoomPage from "./job-room";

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

/**
 * A fake fragment at the job's refused point: records what the
 * page handed it and stands as a paragraph wearing the handed name, as the
 * module's own does — so the tests of the rows under it read the place by
 * the name the page gave.
 */
function RefusedFragment(props: { testId: string }) {
  handed.push(props);
  return <p data-testid={props.testId} />;
}

/** The band with the module's refused fragment at its point, as a build with the module renders it. */
function withRefusedFragment<T>(run: () => T): T {
  table.components = { [jobRoomJobRefusedPoint.id]: RefusedFragment };
  try {
    return run();
  } finally {
    table.components = {};
    handed.length = 0;
  }
}

/** The table of a build made without a module: the file as it is. */
async function communityTable(): Promise<void> {
  const actual = await vi.importActual<typeof import("../edition-web-fragment-table")>(
    "../edition-web-fragment-table",
  );
  table.components = actual.editionWebFragmentComponents;
}

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const VIEWER = { personId: uuid(1), name: "Hajime Hoshino" };
const OTHER = { personId: uuid(2), name: "Minoru Sato" };
const JOB_ID = uuid(77);

const advanceDecision = (addressees: { personId: string; name: string }[]): EmployerDecision =>
  ({
    kind: "advance",
    ref: uuid(400),
    waitingSince: new Date(Date.now() - 3 * 86_400_000),
    jobId: JOB_ID,
    addressees,
    subject: { candidateName: "Taro Candidate", personId: null, jobTitle: "SRE" },
    state: "applied",
  }) as unknown as EmployerDecision;

/** One matched row of the band: the seam's company read as the band renders it. */
function matchedRow(
  n: number,
  overrides: Partial<Record<string, unknown>> & { kind?: "identified" | "anonymous" } = {},
): RoomMatchedRow {
  const { kind = "identified", ...rest } = overrides;
  const shared = {
    ref: uuid(900 + n),
    personId: uuid(n),
    personToken: `tok-${n}`,
    origin: { kind: "matched" as const, at: new Date("2026-07-01T00:00:00Z") },
    interestArrivedAt: null,
    note: null,
    fit: { salary: "fit", workstyle: "near", occupation: "out", location: "none" } as const,
  };
  return {
    ...shared,
    ...(kind === "identified"
      ? { kind: "identified" as const, name: `Candidate ${n}` }
      : { kind: "anonymous" as const, handle: `H${n}` }),
    ...rest,
  } as unknown as RoomMatchedRow;
}

/** Read the count element in the heading so a number elsewhere cannot satisfy the check. */
function roomPeopleCount(markup: string): string | undefined {
  return /data-testid="room-people-count"[^>]*>([^<]*)</.exec(markup)?.[1];
}

function renderRoom(overrides: Record<string, unknown>, search = ""): string {
  const loaderData = {
    metaTitle: "Job overview — matchwire",
    title: "SRE",
    published: true,
    requisitionState: "open" as const,
    rawRequisitionState: "open" as const,
    hasConvertedHire: false,
    canRepublish: false,
    decisions: [],
    decisionsCount: 0,
    advanceVerdicts: {},
    pipelineSummary: [],
    converted: [],
    market: { fit: 12, new7d: 3 },
    week: { considered: 4, interested: 2, replied: 0 },
    roomMatches: [],
    matchExclusions: null,
    matchEvaluations: {},
    matchStaffPersonIds: [],
    matchReturnNotes: {},
    roomKnown: [],
    roomOrigins: {},
    roomProposals: {},
    viewerIsOwner: false,
    matchingPaused: false,
    jobRefused: false,
    readiness: { ready: false, items: [{ id: "wage", met: false }] },
    viewer: { ...VIEWER, isAdmin: false },
    ...overrides,
  };
  const Stub = createRoutesStub([
    {
      path: "/jobs/:jobId",
      Component: () => (
        <JobRoomPage
          {...({ loaderData, params: { jobId: JOB_ID } } as unknown as Route.ComponentProps)}
        />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={[`/jobs/${JOB_ID}${search}`]} />
    </I18nextProvider>,
  );
}

describe("JobTabsHead header", () => {
  it("shows job title, one status chip and five overview-first tabs without legacy headers or chips", () => {
    const markup = renderRoom({});
    expect(markup).toContain('data-testid="job-tabs-head"');
    expect(markup).toContain('data-testid="job-head-state"');
    // The overview link is the current location.
    const active = markup.slice(markup.indexOf('data-testid="job-tab-overview"') - 400);
    expect(active.slice(0, active.indexOf('data-testid="job-tab-overview"'))).toContain(
      'aria-current="page"',
    );
    expect(markup).not.toContain("パンくず");
  });

  it("matches list states for published, draft, closed and filled jobs", () => {
    const chipText = (markup: string): string => {
      const at = markup.indexOf('data-testid="job-head-state"');
      const from = markup.indexOf(">", at) + 1;
      return markup.slice(from, markup.indexOf("<", from));
    };
    expect(chipText(renderRoom({}))).toBe("公開中");
    expect(chipText(renderRoom({ published: false, requisitionState: "open", market: null }))).toBe(
      "下書き",
    );
    expect(
      chipText(
        renderRoom({
          requisitionState: "closed",
          rawRequisitionState: "closed",
          market: null,
        }),
      ),
    ).toBe("掲載終了");
    expect(
      chipText(
        renderRoom({
          requisitionState: "filled",
          rawRequisitionState: "filled",
          hasConvertedHire: true,
          market: null,
        }),
      ),
    ).toBe("充足");
  });
});

function expectDecisionPipelineAgentZonesOmitted(markup: string) {
  expect(markup).not.toContain('data-testid="room-decisions"');
  expect(markup).not.toContain('data-testid="room-pipeline"');
  expect(markup).not.toContain('data-testid="room-agent"');
}

describe("distinct draft, preparing and active layouts", () => {
  it("shows draft progress and resume editing without AI, selection or rail markup", () => {
    const markup = renderRoom({
      published: false,
      market: null,
    });
    expect(markup).toContain('data-testid="room-preparing"');
    expect(markup).toContain("この求人はまだ公開されていません。マッチングも動いていません。");
    expect(markup).toContain("残り1項目");
    expect(markup).toContain("続きを書く");
    // Draft rooms structurally omit agent, decision, and pipeline zones; the
    // pipeline facts live on the selection tab (one click on the permanent map).
    expect(markup).not.toContain('data-testid="room-agent"');
    expect(markup).not.toContain('data-testid="room-decisions"');
    expect(markup).not.toContain('data-testid="room-pipeline"');
    expect(markup).not.toContain("送信枠");
    // The rail exists only for the full room.
    expect(markup).not.toContain('data-testid="rail-market"');
    expect(markup).not.toContain('data-testid="rail-pipeline-summary"');
  });

  it("opens the full room when a job is published", () => {
    const markup = renderRoom({});
    expect(markup).not.toContain('data-testid="room-preparing"');
    expect(markup).toContain('data-testid="room-decisions"');
    expect(markup).not.toContain("承認");
  });

  it("shows closed history and inactive AI status without a rail after filling or closing", () => {
    const markup = renderRoom({
      requisitionState: "filled",
      rawRequisitionState: "filled",
      converted: [{ candidacyId: uuid(801), personName: "Hana Candidate" }],
      market: null,
    });
    expect(markup).toContain('data-testid="room-closed"');
    expect(markup).toContain("Hana Candidateさん");
    expect(markup).toContain("求人ではマッチングは動きません。");
    expect(markup).not.toContain('data-testid="room-agent"');
    expect(markup).not.toContain('data-testid="rail-pipeline-summary"');
    // A genuinely filled seat cannot be reopened from this surface; its seat
    // moves live on the Settings tab.
    expect(markup).not.toContain('data-testid="room-republish"');
    expect(markup).not.toContain('data-testid="room-seat-to-');
  });

  it("offers republishing for eligible derived filled jobs", () => {
    const markup = renderRoom({
      requisitionState: "filled", // Loader-derived display state; the raw seat remains open.
      published: false,
      canRepublish: true,
      hasConvertedHire: true,
      converted: [{ candidacyId: uuid(801), personName: "Hana Candidate" }],
      market: null,
    });
    expect(markup).toContain('data-testid="room-closed"');
    expect(markup).toContain("この求人は充足しました");
    expect(markup).toContain("Hana Candidateさん");
    // The head chip pairs a derived filled state with filled (the ledger word).
    expect(markup).toContain("充足");
    // A filled job can reopen only through the explicit republish action.
    expect(markup).toContain('data-testid="room-republish"');
    expect(markup).toContain("再公開して募集を再開する");
    // Closed rooms structurally omit decision, pipeline, and agent zones.
    expectDecisionPipelineAgentZonesOmitted(markup);
  });
});

function expectAnonymousArmDoor(markup: string) {
  expect(markup).toContain(`data-testid="room-match-door-${uuid(72)}"`);
  expect(markup).toContain(`href="/jobs/${JOB_ID}?panel=${uuid(72)}"`);
  expect(markup).toContain("匿名の候補者K7F2");
}

function expectNeutralExclusionsFooter(markup: string) {
  const at = markup.indexOf('data-testid="room-matches-exclusions"');
  const footer = markup.slice(at, markup.indexOf("</ul>", at));
  expect(footer).not.toContain("amber");
  expect(footer).not.toContain("error-text");
  expect(footer).not.toContain("success-text");
}

describe("active job room", () => {
  it("shows decision controls and recipient details on the viewer's turn", () => {
    const markup = renderRoom({ decisions: [advanceDecision([VIEWER])] });
    expect(markup).toContain('data-testid="room-decisions"');
    expect(markup).toContain('data-testid="decision-addressee-note"');
    // D-310: the addressee chip folds inside its own box, anywhere when no line holds a name.
    expect(markup).toMatch(
      /<span class="[^"]*max-w-full whitespace-normal[^"]*wrap-anywhere" data-testid="decision-addressee-note">/,
    );
    expect(markup).toContain("Hajime Hoshinoさんの番");
    expect(markup).not.toContain("さんの番・");
    expect(markup).toContain('data-testid="decision-waiting-line"');
    expect(markup).toContain("3日待っています");
    // The viewer's advance decision remains actionable.
    const enabledTag =
      /<button[^>]*data-testid="decision-advance-pass"[^>]*>|<button[^>]*disabled[^>]*data-testid="decision-advance-pass"[^>]*>/.exec(
        markup,
      )?.[0] ?? "";
    expect(enabledTag).toContain("decision-advance-pass");
    expect(enabledTag).not.toContain('disabled=""');
  });

  it("shows another person's decision without controls", () => {
    const markup = renderRoom({ decisions: [advanceDecision([OTHER])] });
    expect(markup).toContain("Minoru Satoさんの番");
    expect(markup).toMatch(/<button[^>]*disabled[^>]*data-testid="decision-advance-pass"/);
  });

  it("shows the empty decisions message", () => {
    const markup = renderRoom({});
    expect(markup).toContain("いま決めることはありません。");
    expect(markup).toContain('data-testid="room-decisions-empty"');
    expect(markup).toContain("判断が届くとここに並びます。");
    expect(markup).toContain("この求人の判断");
  });

  it("shows this week's three numbers and their note above the inbox link", () => {
    const markup = renderRoom({});
    const card = markup.slice(markup.indexOf('data-testid="room-agent"'));
    const numbers = [...card.matchAll(/data-testid="job-match-(\w+)-[^"]*">([^<]*)<\/b>/g)];
    expect(numbers.map(([, key, value]) => [key, value])).toEqual([
      ["reviewed", "4"],
      ["interested", "2"],
      ["replies", "0"],
    ]);
    const noteAt = card.indexOf("今週の検討は求人と初めてマッチした候補者");
    expect(noteAt).toBeGreaterThan(card.indexOf("job-match-replies-"));
    expect(noteAt).toBeLessThan(card.indexOf('data-testid="room-agent-inbox"'));
    expect(markup).toContain("メッセージを開く");
    // The report names its stage so; the room's card has its own label.
    expect(markup).not.toContain("返事があった");
  });

  it("shows match links with job context, chips, badges and notes without score, evidence or send links", () => {
    const markup = renderRoom({
      roomMatches: [
        matchedRow(70, { name: "Candidate Alpha" }),
        matchedRow(72, { kind: "anonymous", handle: "K7F2" }),
      ],
      matchEvaluations: { [uuid(70)]: { grade: "A" } },
      matchStaffPersonIds: [uuid(70)],
    });
    expect(markup).toContain('data-testid="room-matches"');
    expect(markup).toContain("この求人の相手");
    expect(markup).not.toContain("この求人へのマッチ");
    expect(markup).toContain('data-testid="room-people-count"');
    expect(markup).toContain("2人");
    expect(markup).not.toContain('data-testid="room-matches-topk"');
    expect(markup).toContain(`data-testid="room-match-door-${uuid(70)}"`);
    expect(markup).toContain(`href="/jobs/${JOB_ID}?panel=${uuid(70)}"`);
    expect(markup).not.toContain(`href="/candidates/${uuid(70)}?job=${JOB_ID}"`);
    // The row carries no send link: the interested verb is made in the room,
    // where the judgment material is (ADR-0135).
    expect(markup).not.toContain(`data-testid="room-match-conversation-${uuid(70)}"`);
    expect(markup).not.toContain(`/candidates/${uuid(70)}/scout`);
    expect(markup).toContain(`data-testid="room-match-${uuid(70)}-fit-salary"`);
    expect(markup).toContain(`data-testid="room-match-${uuid(72)}-fit-workstyle"`);
    expect(markup).not.toContain(`data-testid="room-match-${uuid(70)}-fit-location"`);
    expect(markup).not.toContain('data-testid="match-score-band"');
    expect(markup).not.toContain('data-testid="room-matches-computing"');
    expect(markup).not.toContain('data-testid="room-matches-preparing"');
    // Not an owner: no hands on the rows.
    expect(markup).not.toContain('data-testid="decision-matched-propose-');
    expect(markup).not.toContain('data-testid="decision-matched-pass-');
    // Badges: internal grade and the staff marker (shared card vocabulary).
    expect(markup).toContain(`data-testid="eval-grade-${uuid(70)}"`);
    expect(markup).toContain(`data-testid="staff-badge-${uuid(70)}"`);
    // Goes in the pull request that supersedes D-090.
    expect(
      texts(byTestId(parseFragment(markup), `room-match-${uuid(70)}`)),
      "a rank or a score on a matched person's row is retired (D-090)",
    ).toEqual([
      "Candidate Alpha",
      "スタッフ",
      "評価: A",
      "年収",
      "合う",
      "働き方・出社",
      "近い",
      "職種",
      "外",
      "提案なし",
    ]);
    // The anonymous arm is a person too: the same door, the handle in place
    // of the name (ADR-0200).
    expectAnonymousArmDoor(markup);
    // The honest line: the engine reads meaning, not the condition filter.
    expect(markup).toContain('data-testid="room-matches-note"');
  });

  it("offers owners propose and pass actions and quotes dated incoming interest", () => {
    const markup = renderRoom({
      viewerIsOwner: true,
      roomMatches: [
        matchedRow(70, {
          name: "Candidate Alpha",
          interestArrivedAt: new Date("2026-07-05T00:00:00Z"),
          note: "I am interested in your infrastructure.",
        }),
        matchedRow(71, { name: "Candidate Beta" }),
      ],
    });
    const tagOf = (id: string) =>
      new RegExp(`<button[^>]*data-testid="${id}"[^>]*>[^<]*`).exec(markup)?.[0] ?? "";
    expect(tagOf(`decision-matched-propose-${uuid(70)}`)).toContain("提案する");
    expect(tagOf(`decision-matched-pass-${uuid(70)}`)).toContain("見送る");
    expect(tagOf(`decision-matched-pass-${uuid(71)}`)).toContain("見送る");
    expect(markup).toContain(`data-testid="room-match-${uuid(70)}-interest"`);
    expect(markup).toContain("興味ありが届きました・");
    expect(markup).toContain(`data-testid="room-match-${uuid(70)}-note"`);
    expect(markup).toContain("候補者から: I am interested in your infrastructure.");
    expect(markup).not.toContain(`data-testid="room-match-${uuid(71)}-interest"`);
    expect(markup).not.toContain(`data-testid="room-match-${uuid(71)}-note"`);
    // The picker opens on demand; closed, the rows carry no picker.
    expect(markup).not.toContain('data-testid="decision-matched-picker-');
  });

  it("keeps owner actions enabled and idle on initial render", () => {
    const markup = renderRoom({
      viewerIsOwner: true,
      roomMatches: [matchedRow(72, { name: "Candidate Gamma" })],
    });
    const openingTagOf = (id: string) =>
      new RegExp(`<button[^>]*data-testid="${id}"[^>]*>`).exec(markup)?.[0] ?? "";
    const propose = openingTagOf(`decision-matched-propose-${uuid(72)}`);
    const pass = openingTagOf(`decision-matched-pass-${uuid(72)}`);
    // The attributes' own spelling (a class carries `disabled:` variants), pinned on a planted hit.
    const DISABLED = / disabled=""/;
    const BUSY = / aria-busy="true"/;
    const planted = renderToStaticMarkup(<button type="button" disabled aria-busy="true" />);
    expect(planted).toMatch(DISABLED);
    expect(planted).toMatch(BUSY);
    expect(propose).not.toBe("");
    expect(pass).not.toBe("");
    expect(propose).not.toMatch(DISABLED);
    expect(propose).not.toMatch(BUSY);
    expect(pass).not.toMatch(DISABLED);
    expect(pass).not.toMatch(BUSY);
  });

  it("styles match and search origins separately without markers or work state chips (D-066)", () => {
    const markup = renderRoom({
      roomMatches: [
        matchedRow(70, { name: "Candidate Alpha" }),
        matchedRow(71, { name: "Candidate Beta" }),
      ],
      roomKnown: [
        {
          personToken: "tok-80",
          person: { kind: "identified", personId: uuid(80), name: "Kito Search" },
        },
      ],
      roomOrigins: {
        [uuid(70)]: { kind: "matched", at: "2026-07-01T00:00:00Z" },
        [uuid(80)]: { kind: "expressed_interest", at: "2026-07-03T00:00:00Z" },
      },
    });
    const chipOf = (personId: string) =>
      markup.match(
        new RegExp(`<span[^>]*data-testid="room-people-origin-${personId}"[^>]*>[^<]*</span>`),
      )?.[0];
    const matched = chipOf(uuid(70));
    expect(matched).toContain("マッチング・2026/07/01");
    expect(matched).toContain("bg-wire-tint");
    const interested = chipOf(uuid(80));
    expect(interested).toContain("検索から興味あり・2026/07/03");
    expect(interested).toContain("bg-ink-tint");
    expect(interested).not.toContain("bg-wire-tint");
    // No formed pair on this job (an offer-only pair) = no origin chip.
    expect(markup).not.toContain(`data-testid="room-people-origin-${uuid(71)}"`);
    // The band's count is the rows shown on both arms (§6).
    expect(markup).toContain("3人");
    // The progress chip left this band (D-027): the ledger says the same fact.
    expect(markup).not.toContain('data-testid="work-state-');
    expect(markup).not.toContain("検討中");
  });

  it("distinguishes waiting and mutual chips, plain declines, independent terms and empty proposals (D-066)", () => {
    const markup = renderRoom({
      roomMatches: [
        matchedRow(70, { name: "Candidate Alpha" }),
        matchedRow(71, { name: "Candidate Beta" }),
        matchedRow(72, { name: "Candidate Gamma" }),
      ],
      roomProposals: {
        [uuid(72)]: [{ kind: "terms", current: { state: "passed", at: "2026-07-02T00:00:00Z" } }],
        [uuid(70)]: [
          {
            kind: "job",
            jobId: uuid(90),
            title: "SRE",
            current: { state: "waiting", at: "2026-07-01T00:00:00Z" },
          },
          { kind: "terms", current: { state: "waiting", at: "2026-07-02T00:00:00Z" } },
          {
            kind: "job",
            jobId: uuid(91),
            title: "Accounting",
            current: { state: "passed", at: "2026-07-03T00:00:00Z" },
          },
          {
            kind: "job",
            jobId: uuid(92),
            title: "Sales",
            current: { state: "mutual", at: "2026-07-04T00:00:00Z" },
          },
        ],
      },
    });
    const entryOf = (personId: string, key: string) =>
      markup.match(
        new RegExp(
          `<span[^>]*data-testid="room-people-proposal-${personId}-${key}"[^>]*>[^<]*</span>`,
        ),
      )?.[0];
    const waiting = entryOf(uuid(70), uuid(90));
    expect(waiting).toContain("SRE — 答え待ち");
    expect(waiting).toContain("bg-ink-tint");
    const terms = entryOf(uuid(70), "terms");
    expect(terms).toContain("求人によらない条件で — 答え待ち");
    expect(entryOf(uuid(72), "terms")).toContain("求人によらない条件で — 見送り</span>");
    const mutual = entryOf(uuid(70), uuid(92));
    expect(mutual).toContain("Sales — 両想い");
    expect(mutual).toContain("bg-wire-tint");
    // decline is a plain line (D-058): the picker's words, no chip face, no amber.
    const passed = entryOf(uuid(70), uuid(91));
    expect(passed).toContain("Accountingは見送り。もう一度提案できます。");
    expect(passed).toContain("text-fg-muted");
    expect(passed).not.toContain("bg-ink-tint");
    expect(passed).not.toContain("bg-wire-tint");
    for (const amber of RECORD_TONE_CLASSES) expect(passed).not.toContain(amber);
    // The ledger keeps the arrival order: waiting, terms, passed, mutual.
    const order = [uuid(90), "terms", uuid(91), uuid(92)].map((key) =>
      markup.indexOf(`data-testid="room-people-proposal-${uuid(70)}-${key}"`),
    );
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // No standing proposal: the faint line.
    expect(markup).toContain(`data-testid="room-people-proposals-${uuid(71)}"`);
    expect(markup).toContain("提案なし");
    expect(markup).not.toContain(`data-testid="room-people-proposal-${uuid(71)}`);
  });

  it("lists known people after matches with links, origins and history only, using handles when anonymous (D-066)", () => {
    const markup = renderRoom({
      roomMatches: [matchedRow(70, { name: "Candidate Alpha" })],
      roomKnown: [
        {
          personToken: "tok-80",
          person: { kind: "identified", personId: uuid(80), name: "Kito Search" },
        },
        {
          personToken: "tok-81",
          person: { kind: "anonymous", personId: uuid(81), handle: "Q9ZT" },
        },
      ],
      roomOrigins: {
        [uuid(70)]: { kind: "matched", at: "2026-07-01T00:00:00Z" },
        [uuid(80)]: { kind: "expressed_interest", at: "2026-07-03T00:00:00Z" },
      },
      roomProposals: {
        [uuid(81)]: [
          {
            kind: "job",
            jobId: uuid(90),
            title: "SRE",
            current: { state: "waiting", at: "2026-07-05T00:00:00Z" },
          },
        ],
      },
    });
    expect(markup).toContain(`data-testid="room-match-${uuid(80)}"`);
    expect(markup).toContain(`data-testid="room-match-door-${uuid(80)}"`);
    expect(markup).toContain(`href="/jobs/${JOB_ID}?panel=${uuid(80)}"`);
    expect(markup).toContain("Kito Search");
    expect(markup).toContain(`data-testid="room-match-door-${uuid(81)}"`);
    expect(markup).toContain("匿名の候補者Q9ZT");
    // Engine rows first, then the known people.
    expect(markup.indexOf(`room-match-${uuid(70)}"`)).toBeLessThan(
      markup.indexOf(`room-match-${uuid(80)}"`),
    );
    // The fit chips ride the matched row alone — a proposed row has no engine reading.
    expect(markup).toContain(`data-testid="room-match-${uuid(70)}-fit"`);
    expect(markup).not.toContain(`data-testid="room-match-${uuid(80)}-fit"`);
    expect(markup).not.toContain('data-testid="match-score-band"');
    // The offer-only anonymous row: no origin chip, a waiting ledger entry.
    expect(markup).not.toContain(`data-testid="room-people-origin-${uuid(81)}"`);
    expect(markup).toContain(`data-testid="room-people-proposal-${uuid(81)}-${uuid(90)}"`);
    expect(markup).toContain("3人");
    expect(markup).toContain('data-testid="room-matches-note"');
  });

  it("retains known-only lists without ordering notes during job pauses and shows only pause text without slots", () => {
    const known = [
      {
        personToken: "tok-80",
        person: { kind: "identified" as const, personId: uuid(80), name: "Kito Search" },
      },
    ];
    const onlyKnown = renderRoom({ roomMatches: [], roomKnown: known });
    expect(onlyKnown).toContain('data-testid="room-matches-list"');
    expect(onlyKnown).toContain(`data-testid="room-match-${uuid(80)}"`);
    expect(onlyKnown).not.toContain('data-testid="room-matches-empty"');
    expect(onlyKnown).not.toContain('data-testid="room-matches-preparing"');
    expect(onlyKnown).not.toContain('data-testid="room-matches-note"');
    expect(onlyKnown).toContain("1人");
    // Zero credit (D-136 (2)): the known rows fold too — no list, no count.
    const paused = renderRoom({ roomMatches: [], roomKnown: known, matchingPaused: true });
    expect(paused).not.toContain('data-testid="room-matches-job-refused"');
    expect(roomPeopleCount(paused)).toBeUndefined();
    expect(paused).not.toContain(`data-testid="room-match-${uuid(80)}"`);
    expect(paused).not.toContain('data-testid="room-matches-list"');
    // The job's own "no" keeps the known rows under the module's notice at its point.
    const jobRefused = withRefusedFragment(() =>
      renderRoom({ roomMatches: [], roomKnown: known, jobRefused: true }),
    );
    expect(jobRefused).toContain('data-testid="room-matches-job-refused"');
    expect(jobRefused).toContain(`data-testid="room-match-${uuid(80)}"`);
    expect(roomPeopleCount(jobRefused)).toBe("1人");
    // A standing card beside the proposal at zero credit: both fold alike.
    const bothPaused = renderRoom({
      roomMatches: [matchedRow(70, { name: "Candidate Alpha" })],
      roomKnown: known,
      matchingPaused: true,
    });
    expect(roomPeopleCount(bothPaused)).toBeUndefined();
    expect(bothPaused).not.toContain(`data-testid="room-match-${uuid(70)}"`);
  });

  it("keeps the match heading and shows EmptyState with no matches", () => {
    const markup = renderRoom({ roomMatches: [] });
    expect(markup).toContain('data-testid="room-matches"');
    expect(markup).toContain("この求人の相手");
    expect(markup).toContain('data-testid="room-matches-empty"');
    expect(markup).toContain("この求人にご提案できる候補者はまだいません。");
    expect(markup).not.toContain('data-testid="room-matches-list"');
  });

  it("shows prior reasons and changes inline with a renewed contact suggestion when timing permits", () => {
    const markup = renderRoom({
      roomMatches: [
        matchedRow(70, { name: "Returning Alpha" }),
        matchedRow(71, { name: "Reunited Beta" }),
        matchedRow(72, { name: "New Gamma" }),
      ],
      matchReturnNotes: {
        [uuid(70)]: { kind: "requirements_unmet", cause: "released" },
        [uuid(71)]: { kind: "timing_not_now", cause: "resume_at_arrived" },
      },
    });
    expect(markup).toContain('data-testid="room-match-return-note"');
    // The generic line: prior reason kind + the cause-grade change phrase.
    expect(markup).toContain("前回「この求人の要件に合わない」で見送り・担当者の解除により再登場");
    // The timing return is a positive reunion proposal, not a retry.
    expect(markup).toContain(
      "指定していた時期になりました。再会のご提案です。前回は「今はタイミングではない」でした。",
    );
    // Exactly the two annotated rows carry the note; the fresh row does not.
    expect(markup.split('data-testid="room-match-return-note"')).toHaveLength(3);
  });

  it("omits notes for rows without a return reason", () => {
    const markup = renderRoom({
      roomMatches: [matchedRow(70, { name: "New Alpha" })],
    });
    expect(markup).not.toContain('data-testid="room-match-return-note"');
  });

  it("shows exclusion counts and reasons in a disclosure unless zero or null", () => {
    const rows = [matchedRow(70, { name: "Candidate Alpha" })];
    const markup = renderRoom({
      roomMatches: rows,
      matchExclusions: {
        active_candidacy_elsewhere: 2,
        closed_org_member: 1,
        declined: 1,
        self: 1,
        no_profile_material: 1,
        no_desired_locations: 1,
        job_rule_hit: 0,
      },
    });
    expect(markup).toContain('data-testid="room-matches-exclusions"');
    expect(markup).toContain('data-testid="room-matches-exclusions-toggle"');
    expect(markup).toContain("除外中: 7人");
    expect(markup).toContain("希望勤務地が未設定: 1人");
    expect(markup).toContain("ほかの求人で選考中: 2人");
    expect(markup).toContain("転職意欲を公開していない組織メンバー: 1人");
    expect(markup).toContain("見送りを登録済み: 1人");
    expect(markup).toContain("自分自身: 1人");
    expect(markup).toContain("職歴も学歴も未登録: 1人");
    // Section 6 uses neutral fg-faint for counts without semantic colors or amber.
    expectNeutralExclusionsFooter(markup);

    const zero = renderRoom({
      roomMatches: rows,
      matchExclusions: {
        active_candidacy_elsewhere: 0,
        closed_org_member: 0,
        declined: 0,
        self: 0,
        no_profile_material: 0,
        no_desired_locations: 0,
        job_rule_hit: 0,
      },
    });
    expect(zero).not.toContain('data-testid="room-matches-exclusions"');
    const absent = renderRoom({ roomMatches: rows, matchExclusions: null });
    expect(absent).not.toContain('data-testid="room-matches-exclusions"');
  });

  it("keeps exclusions visible even on an empty rail", () => {
    const markup = renderRoom({
      roomMatches: [],
      matchExclusions: {
        active_candidacy_elsewhere: 3,
        closed_org_member: 0,
        declined: 0,
        self: 0,
        no_profile_material: 0,
        no_desired_locations: 0,
        job_rule_hit: 0,
      },
    });
    expect(markup).toContain('data-testid="room-matches-empty"');
    expect(markup).toContain('data-testid="room-matches-exclusions"');
    expect(markup).toContain("除外中: 3人");
  });

  it("retains existing matches, chips and owner actions below the job pause extension", () => {
    const markup = withRefusedFragment(() =>
      renderRoom({
        jobRefused: true,
        viewerIsOwner: true,
        roomMatches: [matchedRow(70, { name: "Candidate Alpha" })],
      }),
    );
    const face = "room-matches-job-refused";
    expect(markup).toContain(`data-testid="${face}"`);
    expect(markup).toContain('data-testid="room-matches-list"');
    expect(markup.indexOf(`data-testid="${face}"`)).toBeLessThan(
      markup.indexOf('data-testid="room-matches-list"'),
    );
    expect(markup).toContain(`data-testid="room-match-${uuid(70)}"`);
    expect(markup).toContain(`data-testid="room-match-${uuid(70)}-fit"`);
    expect(markup).toContain(`data-testid="decision-matched-pass-${uuid(70)}"`);
    expect(markup).toContain("1人");
    expect(markup).not.toContain('data-testid="room-matches-empty"');
  });

  it("hides all match lists, counts, ranking notes and exclusions without slots", () => {
    const markup = renderRoom({
      matchingPaused: true,
      viewerIsOwner: true,
      roomMatches: [matchedRow(70, { name: "Candidate Alpha" })],
      roomKnown: [
        {
          personToken: "tok-80",
          person: { kind: "identified" as const, personId: uuid(80), name: "Kito Search" },
        },
      ],
      matchExclusions: {
        active_candidacy_elsewhere: 2,
        closed_org_member: 1,
        declined: 1,
        self: 1,
        no_profile_material: 1,
        no_desired_locations: 1,
        job_rule_hit: 0,
      },
    });
    expect(markup).toContain('data-testid="room-matches"');
    expect(markup).not.toContain('data-testid="room-matches-list"');
    expect(markup).not.toContain('data-testid="room-people-count"');
    expect(markup).not.toContain(`data-testid="room-match-${uuid(70)}"`);
    expect(markup).not.toContain(`data-testid="room-match-${uuid(80)}"`);
    expect(markup).not.toContain('data-testid="room-matches-note"');
    expect(markup).not.toContain('data-testid="room-matches-exclusions"');
    expect(markup).not.toContain('data-testid="room-matches-empty"');
    expect(markup).not.toContain('data-testid="room-matches-job-refused"');
  });

  it("keeps linked known candidates during job pauses but collapses them during organization pauses (D-066, D-136)", () => {
    const known = [
      {
        personToken: "tok-80",
        person: { kind: "identified" as const, personId: uuid(80), name: "Kito Search" },
      },
      {
        personToken: "tok-81",
        person: { kind: "anonymous" as const, personId: uuid(81), handle: "Q9ZT" },
      },
    ];
    const sidecars = {
      roomOrigins: { [uuid(80)]: { kind: "expressed_interest", at: "2026-07-03T00:00:00Z" } },
      roomProposals: {
        [uuid(81)]: [
          {
            kind: "job",
            jobId: JOB_ID,
            title: "SRE",
            current: { state: "waiting", at: "2026-07-02T00:00:00Z" },
          },
        ],
      },
    };
    const folded = renderRoom({
      roomMatches: [],
      roomKnown: known,
      ...sidecars,
      matchingPaused: true,
    });
    expect(folded).not.toContain('data-testid="room-matches-job-refused"');
    expect(folded).not.toContain('data-testid="room-matches-list"');
    expect(folded).not.toContain(`data-testid="room-match-door-${uuid(80)}"`);
    const faces = [["room-matches-job-refused", { jobRefused: true }]] as const;
    for (const [face, pause] of faces) {
      const markup = withRefusedFragment(() =>
        renderRoom({ roomMatches: [], roomKnown: known, ...sidecars, ...pause }),
      );
      // The notice explains the ENGINE's silence; the known people stand under it.
      expect(markup).toContain(`data-testid="${face}"`);
      expect(markup).toContain('data-testid="room-matches-list"');
      expect(markup.indexOf(`data-testid="${face}"`)).toBeLessThan(
        markup.indexOf('data-testid="room-matches-list"'),
      );
      expect(markup).toContain(`data-testid="room-match-door-${uuid(80)}"`);
      expect(markup).toContain(`data-testid="room-match-door-${uuid(81)}"`);
      expect(markup).toContain("匿名の候補者Q9ZT");
      expect(markup).toContain(`data-testid="room-people-origin-${uuid(80)}"`);
      expect(markup).toContain("検索から興味あり・2026/07/03");
      expect(markup).toContain(`data-testid="room-people-proposal-${uuid(81)}-${JOB_ID}"`);
      expect(markup).toContain("SRE — 答え待ち");
      expect(markup).toContain("2人");
      // No empty face and no ranking note: nothing the engine served is on the list.
      expect(markup).not.toContain('data-testid="room-matches-empty"');
      expect(markup).not.toContain('data-testid="room-matches-note"');
    }
  });
});

describe("summary rail", () => {
  it("shows stage counts and a selection tab link without a separate link card", () => {
    const markup = renderRoom({
      pipelineSummary: [
        { state: "applied", count: 2 },
        { state: "interviewing", count: 1 },
      ],
    });
    expect(markup).toContain('data-testid="rail-pipeline-summary"');
    expect(markup).toContain("選考の現在");
    expect(markup).toContain('data-testid="rail-pipeline-counts"');
    expect(markup).toContain("選考開始");
    expect(markup).toContain("2人");
    expect(markup).toContain("面接中");
    expect(markup).toContain('data-testid="rail-pipeline-door"');
    expect(markup).toContain(`href="/jobs/${JOB_ID}/pipeline"`);
    expect(markup).toContain("選考タブでくわしく");
  });

  it("keeps the selection card with empty text at zero", () => {
    const markup = renderRoom({ pipelineSummary: [] });
    expect(markup).toContain('data-testid="rail-pipeline-summary"');
    expect(markup).toContain('data-testid="rail-pipeline-empty"');
    expect(markup).toContain("選考中の候補者はいません。");
    expect(markup).not.toContain('data-testid="rail-pipeline-counts"');
  });

  it("links reports and derives fit and new7d from the same snapshot", () => {
    const markup = renderRoom({});
    expect(markup).toContain('data-testid="rail-market"');
    expect(markup).toContain("この条件に合う候補者はいま12人。");
    expect(markup).toContain('data-testid="rail-market-new7d"');
    expect(markup).toContain("(この7日で+3人)");
    expect(markup).toContain("レポートでくわしく");
    // Preserve the job context when linking to the detailed report.
    expect(markup).toContain(`href="/report?job=${JOB_ID}"`);
    expect(markup).not.toContain('href="/analytics"');
  });

  it("displays measured new7d zero explicitly", () => {
    const markup = renderRoom({ market: { fit: 12, new7d: 0 } });
    expect(markup).toContain("(この7日で+0人)");
  });
});

describe("job-room.matches-paused extension without slots", () => {
  /** The match band's own markup, from its opening tag to its closing one. */
  const bandOf = (markup: string): string => {
    const at = markup.indexOf('data-testid="room-matches"');
    return at < 0 ? "" : markup.slice(at, markup.indexOf("</section>", at) + "</section>".length);
  };

  afterEach(() => {
    table.components = {};
    handed.length = 0;
  });

  it("renders the paused component under the heading with only the room-matches-paused test id", () => {
    table.components = { [jobRoomMatchesPausedPoint.id]: PausedFragment };
    const band = bandOf(renderRoom({ matchingPaused: true, roomMatches: [] }));
    expect(band).toContain('</h2><p data-testid="test-ee-fragment"></p>');
    expect(handed).toStrictEqual([{ testId: "room-matches-paused" }]);
    expect(band).not.toContain('data-testid="room-matches-list"');
    expect(band).not.toContain('data-testid="room-matches-empty"');
  });

  it("keeps only the paused heading without a registered component", async () => {
    await communityTable();
    const band = bandOf(
      renderRoom({ matchingPaused: true, viewerIsOwner: true, roomMatches: [matchedRow(70)] }),
    );
    expect(band).toContain("</h2>");
    expect(band).not.toContain("<p");
    expect(band).not.toContain("test-ee-fragment");
    expect(band).not.toContain('data-testid="room-matches-list"');
    expect(band).not.toContain('data-testid="room-people-count"');
    expect(band).not.toContain('data-testid="room-matches-empty"');
    expect(handed).toStrictEqual([]);
  });

  it("omits the organization extension when only the job is paused and leaves no fallback paragraph", () => {
    table.components = { [jobRoomMatchesPausedPoint.id]: PausedFragment };
    const open = renderRoom({ roomMatches: [] });
    expect(open).not.toContain("test-ee-fragment");
    expect(open).toContain('data-testid="room-matches-empty"');
    const jobRefused = renderRoom({ jobRefused: true, roomMatches: [] });
    expect(jobRefused).not.toContain("test-ee-fragment");
    expect(jobRefused).not.toContain('data-testid="room-matches-job-refused"');
    expect(handed).toStrictEqual([]);
  });
});

describe("job-room.job-refused extension during job pauses", () => {
  /** The match band's own markup, from its opening tag to its closing one. */
  const bandOf = (markup: string): string => {
    const at = markup.indexOf('data-testid="room-matches"');
    return at < 0 ? "" : markup.slice(at, markup.indexOf("</section>", at) + "</section>".length);
  };
  const known = [
    {
      personToken: "tok-80",
      person: { kind: "identified" as const, personId: uuid(80), name: "Kito Search" },
    },
  ];

  afterEach(() => {
    table.components = {};
    handed.length = 0;
  });

  it("renders the job pause component with room-matches-job-refused above known candidates", () => {
    table.components = { [jobRoomJobRefusedPoint.id]: PausedFragment };
    const band = bandOf(renderRoom({ jobRefused: true, roomMatches: [], roomKnown: known }));
    expect(band).toContain('</h2><p data-testid="test-ee-fragment"></p>');
    expect(handed).toStrictEqual([{ testId: "room-matches-job-refused" }]);
    expect(band).toContain('data-testid="room-matches-list"');
    expect(band).toContain(`data-testid="room-match-${uuid(80)}"`);
    expect(band.indexOf("test-ee-fragment")).toBeLessThan(
      band.indexOf('data-testid="room-matches-list"'),
    );
    expect(band).not.toContain('data-testid="room-matches-empty"');
    expect(band).not.toContain('data-testid="room-matches-exclusions"');
  });

  it("preserves known candidates without a fallback paragraph, engine rows or empty state when unregistered", async () => {
    await communityTable();
    const empty = bandOf(renderRoom({ jobRefused: true, roomMatches: [] }));
    expect(empty).toContain("</h2>");
    expect(empty).not.toContain("<p");
    expect(empty).not.toContain("test-ee-fragment");
    expect(empty).not.toContain('data-testid="room-matches-list"');
    expect(empty).not.toContain('data-testid="room-matches-empty"');
    const withKnown = bandOf(renderRoom({ jobRefused: true, roomMatches: [], roomKnown: known }));
    expect(withKnown).toContain('data-testid="room-matches-list"');
    expect(withKnown).toContain(`data-testid="room-match-${uuid(80)}"`);
    expect(withKnown).not.toContain("<p");
    expect(handed).toStrictEqual([]);
  });

  it("omits the registered extension outside the paused branch", () => {
    table.components = { [jobRoomJobRefusedPoint.id]: PausedFragment };
    const open = renderRoom({ roomMatches: [] });
    expect(open).not.toContain("test-ee-fragment");
    expect(open).toContain('data-testid="room-matches-empty"');
    expect(handed).toStrictEqual([]);
  });

  it("prioritizes the organization pause over the job pause component", () => {
    table.components = {
      [jobRoomMatchesPausedPoint.id]: PausedFragment,
      [jobRoomJobRefusedPoint.id]: RefusedFragment,
    };
    const both = renderRoom({ matchingPaused: true, jobRefused: true, roomMatches: [] });
    expect(both).toContain('data-testid="test-ee-fragment"');
    expect(both).not.toContain('data-testid="room-matches-job-refused"');
    expect(handed).toStrictEqual([{ testId: "room-matches-paused" }]);
  });
});
