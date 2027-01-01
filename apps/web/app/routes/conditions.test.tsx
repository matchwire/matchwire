import { FULL_OFFICE_FREQUENCY } from "@matchwire/schema";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { parseFragment } from "parse5";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { profileEmploymentTypeLabels } from "../components/profile-labels";
import { jaTestInstance } from "../i18n/test-instance";
import { parentOfTestId, texts } from "../testing/markup-tree";
import { classesByTestId, STANDALONE_LINK_BOX } from "../testing/tag-classes";
import type { Route } from "./+types/conditions";
import ConditionsPanel, {
  locationChangeSubmission,
  locationChangeUpdate,
  type SaveData,
  shouldReflectFrameCount,
  shouldToastSaved,
} from "./conditions";

type LoaderData = Route.ComponentProps["loaderData"];

const BASE_PROFILE: LoaderData["profile"] = {
  mobility: null,
  sideJobDesire: null,
  desiredOccupations: [],
  desiredLocations: ["JP"],
  desiredSalaryRows: [],
  desiredOfficeFrequency: FULL_OFFICE_FREQUENCY,
  desiredEmploymentTypes: [],
  currentSalary: null,
};

function renderConditions(
  overrides: Partial<LoaderData>,
  initialEntries: string[] = ["/conditions"],
): string {
  const loaderData: LoaderData = {
    metaTitle: "Terms — matchwire",
    version: 3,
    profile: BASE_PROFILE,
    verification: {},
    privateConditionRows: [],
    initialCount: { total: 15, byCurrency: [], newLast7Days: 2 },
    ...overrides,
  };
  const Stub = createRoutesStub([
    {
      path: "/conditions",
      Component: () => <ConditionsPanel {...({ loaderData } as unknown as Route.ComponentProps)} />,
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={initialEntries} />
    </I18nextProvider>,
  );
}

describe("deep links from preference consultation", () => {
  it("highlights only location and desired salary for focus=salary", () => {
    const markup = renderConditions({}, ["/conditions?focus=salary"]);
    const focused = markup.match(/data-focused="true"[^>]*data-testid="([^"]+)"/g) ?? [];
    expect(focused).toHaveLength(1);
    expect(focused[0]).toContain("conditions-section-location-salary");
  });

  it("highlights work style for focus=workstyle and nothing for unknown dimensions", () => {
    const workstyle = renderConditions({}, ["/conditions?focus=workstyle"]);
    expect(workstyle.match(/data-focused="true"[^>]*data-testid="([^"]+)"/g)?.[0]).toContain(
      "conditions-section-workstyle",
    );
    const garbage = renderConditions({}, ["/conditions?focus=band"]);
    expect(garbage).not.toContain("data-focused");
  });
});

describe("four top-level sections", () => {
  const markup = renderConditions({});

  it("shows intent, occupations, location and salary, and work style instead of the two former sections", () => {
    for (const section of ["intent", "occupations", "location-salary", "workstyle"]) {
      expect(markup).toContain(`data-testid="conditions-section-${section}"`);
    }
    expect(markup).not.toContain('data-testid="conditions-section-locations"');
    expect(markup).not.toContain('data-testid="conditions-section-salary"');
    expect(markup).not.toContain('-required"');
  });

  it("groups location and salary under a combined heading with h3 subheadings", () => {
    expect(markup).toContain("勤務地と希望年収");
    expect(markup).toMatch(/<h3[^>]*>勤務地<\/h3>/);
    expect(markup).toMatch(/<h3[^>]*>希望年収<\/h3>/);
  });

  it("omits the umbrella heading and start date input", () => {
    expect(markup).not.toContain("希望の枠");
    expect(markup).not.toContain("いちばん早い開始時期");
    expect(markup).not.toContain("最短稼働開始日");
    expect(markup).not.toContain('type="date"');
  });

  it("places three h3 groups for mobility, employment types and side jobs under the intent h2", () => {
    expect(markup).toMatch(/<h2[^>]*>意欲<\/h2>/);
    expect(markup).toMatch(/<h3[^>]*>転職意欲<\/h3>/);
    expect(markup).toMatch(/<h3[^>]*>希望する雇用形態<\/h3>/);
    expect(markup).toMatch(/<h3[^>]*>副業意欲<\/h3>/);
    const cardAt = markup.search(/<h2[^>]*>意欲<\/h2>/);
    const mobilityHeadingAt = markup.indexOf(">転職意欲</h3>");
    const employmentHeadingAt = markup.indexOf(">希望する雇用形態</h3>");
    const sideJobHeadingAt = markup.indexOf(">副業意欲</h3>");
    expect(cardAt).toBeGreaterThan(-1);
    expect(mobilityHeadingAt).toBeGreaterThan(cardAt);
    expect(employmentHeadingAt).toBeGreaterThan(mobilityHeadingAt);
    expect(sideJobHeadingAt).toBeGreaterThan(employmentHeadingAt);
  });

  it("uses real employment checkboxes in approved order without redundant role explanations", () => {
    expect(markup).toContain('data-testid="conditions-employment"');
    expect(markup).not.toContain("本業として移る場合に受け入れられる形です。複数選べます。");
    const order = ["FULL_TIME", "TEMPORARY", "CONTRACTOR", "PART_TIME", "INTERN"];
    const positions = order.map((type) =>
      markup.indexOf(`data-testid="conditions-employment-${type}"`),
    );
    for (const at of positions) expect(at).toBeGreaterThan(-1);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    // Real checkboxes, not aria-pressed buttons (the persisted chip form).
    const chipTag = markup.match(
      /<input[^>]*data-testid="conditions-employment-FULL_TIME"[^>]*>/,
    )?.[0];
    if (chipTag === undefined) throw new Error("employment chip not rendered");
    expect(chipTag).toContain('type="checkbox"');
    // The profile and intent card use the same “Contract employee” label for TEMPORARY.
    expect(intentCardSlice(markup)).toContain("正社員");
    expect(intentCardSlice(markup)).toContain("契約社員");
  });

  it("puts coarse-hit-target on employment type labels instead of inputs", () => {
    const chips = [
      ...markup.matchAll(
        /<label([^>]*)>\s*<input([^>]*data-testid="conditions-employment-(?:FULL_TIME|TEMPORARY|CONTRACTOR|PART_TIME|INTERN)"[^>]*)>/g,
      ),
    ];
    expect(chips).toHaveLength(5);
    for (const [, labelAttributes, inputAttributes] of chips) {
      expect(labelAttributes).toMatch(/class="[^"]*\bcoarse-hit-target\b/);
      expect(inputAttributes).not.toContain("coarse-hit-target");
    }
  });

  it("puts coarse-hit-target on mobility labels instead of inputs", () => {
    const options = [
      ...markup.matchAll(
        /<label([^>]*)>\s*<input([^>]*data-testid="conditions-mobility-\w+"[^>]*)>/g,
      ),
    ];
    expect(options).toHaveLength(3);
    for (const [, labelAttributes, inputAttributes] of options) {
      expect(labelAttributes).toMatch(/class="[^"]*\bcoarse-hit-target\b/);
      expect(inputAttributes).not.toContain("coarse-hit-target");
    }
  });

  it("disables employment chips with an explanation for not_looking while retaining heading and selection", () => {
    const off = renderConditions({
      profile: {
        ...BASE_PROFILE,
        mobility: "not_looking",
        desiredEmploymentTypes: ["CONTRACTOR"],
      },
    });
    expect(off).toContain('data-testid="conditions-employment-unused-note"');
    expect(off).toContain("転職意欲が「転職意欲なし」の間、この設定は使われません。");
    const chipTags = off.match(
      /<input[^>]*data-testid="conditions-employment-(?:FULL_TIME|TEMPORARY|CONTRACTOR|PART_TIME|INTERN)"[^>]*>/g,
    );
    if (chipTags === null) throw new Error("employment chips not rendered");
    expect(chipTags).toHaveLength(5);
    for (const tag of chipTags) expect(tag).toContain("disabled");
    // The saved selection stays visible (retained, never cleared).
    const contractorTag = off.match(
      /<input[^>]*data-testid="conditions-employment-CONTRACTOR"[^>]*>/,
    )?.[0];
    expect(contractorTag).toContain("checked");
    // Editable states carry no dependency note.
    expect(markup).not.toContain('data-testid="conditions-employment-unused-note"');
  });

  it("names the mobility fieldset and side job selector accessibly without a visible select label", () => {
    const fieldsetTag = markup.match(/<fieldset[^>]*data-testid="conditions-mobility"[^>]*>/)?.[0];
    if (fieldsetTag === undefined) throw new Error("mobility fieldset not rendered");
    expect(fieldsetTag).toContain('aria-label="転職意欲"');
    const selectTag = markup.match(/<select[^>]*data-testid="conditions-side-job"[^>]*>/)?.[0];
    if (selectTag === undefined) throw new Error("side-job select not rendered");
    expect(selectTag).toContain('aria-label="副業意欲"');
    expect(markup).not.toContain('for="conditions-side-job"');
  });

  it("defaults the separate side job control to no interest on unset profiles", () => {
    expect(markup).toContain('data-testid="conditions-side-job"');
    expect(markup).not.toContain("転職意欲とは別に、副業を受け入れるかどうかの意向です。");
    const selectTag = markup.match(
      /<select[^>]*data-testid="conditions-side-job"[\s\S]*?<\/select>/,
    )?.[0];
    if (selectTag === undefined) throw new Error("side-job select not rendered");
    expect(selectTag).toContain("副業意欲なし");
    expect(selectTag).toContain("副業に前向き");
    // The unset placeholder retired with the state it named: no unset
    // option, no empty value — not_open renders SELECTED instead.
    expect(selectTag).not.toContain("未設定");
    expect(selectTag).not.toContain('value=""');
    const notOpenOption = selectTag.match(/<option[^>]*value="not_open"[^>]*>/)?.[0];
    if (notOpenOption === undefined) throw new Error("not_open option not rendered");
    expect(notOpenOption).toContain("selected");
  });

  it("preselects full-time work on unset profiles", () => {
    const fullTimeChip = markup.match(
      /<input[^>]*data-testid="conditions-employment-FULL_TIME"[^>]*>/,
    )?.[0];
    if (fullTimeChip === undefined) throw new Error("employment chip not rendered");
    expect(fullTimeChip).toContain("checked");
    for (const type of ["TEMPORARY", "CONTRACTOR", "PART_TIME", "INTERN"]) {
      const chip = markup.match(
        new RegExp(`<input[^>]*data-testid="conditions-employment-${type}"[^>]*>`),
      )?.[0];
      expect(chip).toBeDefined();
      expect(chip).not.toContain("checked");
    }
  });

  it("orders mobility before side jobs without a ledger note or link while open", () => {
    const open = renderConditions({
      profile: { ...BASE_PROFILE, mobility: "open_to_move" },
    });
    const mobilityAt = open.indexOf('data-testid="conditions-mobility"');
    const sideJobAt = open.indexOf('data-testid="conditions-side-job"');
    expect(mobilityAt).toBeGreaterThan(-1);
    expect(sideJobAt).toBeGreaterThan(mobilityAt);
    expect(open).not.toContain('data-testid="delegation-ledger-link"');
  });

  it("uses one h2 and three h3 headings without a delegation heading while open", () => {
    const open = renderConditions({
      profile: { ...BASE_PROFILE, mobility: "open_to_move" },
    });
    const card = intentCardSlice(open);
    expect(card).not.toContain("任せ方 — あなたの名前で外に出る一手");
    expect(card.match(/<h2/g)).toHaveLength(1);
    expect(card.match(/<h3/g)).toHaveLength(3);
    expect(card).not.toMatch(/<h[4-6]/);
  });

  it("omits the placeholder once side job preference is set", () => {
    const withSideJob = renderConditions({
      profile: { ...BASE_PROFILE, sideJobDesire: "open" },
    });
    expect(withSideJob).not.toContain("未設定へ");
    const selectTag = withSideJob.match(
      /<select[^>]*data-testid="conditions-side-job"[\s\S]*?<\/select>/,
    )?.[0];
    if (selectTag === undefined) throw new Error("side-job select not rendered");
    expect(selectTag).not.toContain('value=""');
  });

  it("omits a standalone weekly hours input", () => {
    expect(markup).not.toContain("週あたり稼働可能時間");
  });

  it("saves per section without a page-wide footer", () => {
    expect(markup).not.toContain("保存する");
  });
});

describe("preferred occupation limit", () => {
  const occupationsOf = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      id: `00000000-0000-4000-8000-0000000000${index.toString(16).padStart(2, "0")}`,
      name: `Occupation ${index}`,
    }));
  const occupationsInputOf = (markup: string): string => {
    const tag = markup.match(/<input[^>]*data-testid="conditions-occupations-input"[^>]*>/)?.[0];
    if (tag === undefined) throw new Error("occupations input not rendered");
    return tag;
  };

  it("disables input at 20 occupations and explains why without numbers or limit terminology", () => {
    const markup = renderConditions({
      profile: { ...BASE_PROFILE, desiredOccupations: occupationsOf(20) },
    });
    expect(markup).toContain('data-testid="conditions-occupations-ceiling-note"');
    expect(markup).toContain("これ以上は追加できません。追加するには、いずれかを外してください。");
    expect(occupationsInputOf(markup)).toContain('disabled=""');
    expect(markup).not.toContain("上限");
    expect(markup).not.toContain("最大20");
  });

  it("waits for hydration without showing a limit note at 19", () => {
    const markup = renderConditions({
      profile: { ...BASE_PROFILE, desiredOccupations: occupationsOf(19) },
    });
    expect(markup).not.toContain('data-testid="conditions-occupations-ceiling-note"');
    expect(occupationsInputOf(markup)).toContain('disabled=""');
  });
});

/** The intent card's markup: from its section testid to the next section's. */
function intentCardSlice(markup: string): string {
  const start = markup.indexOf('data-testid="conditions-section-intent"');
  const end = markup.indexOf('data-testid="conditions-section-occupations"');
  if (start === -1 || end === -1) throw new Error("intent card slice unavailable");
  return markup.slice(start, end);
}

/**
 * The right rail's condition rows onward. The rail is the last block of the
 * page grid, so everything from its state block on belongs to the rail (and
 * the footer below it), never to the module on the left.
 */
function railSlice(markup: string): string {
  const start = markup.indexOf('data-testid="conditions-rail-state"');
  if (start === -1) throw new Error("rail slice unavailable");
  return markup.slice(start);
}

/** The markup of one `data-testid` element's opening tag through its content. */
function testidSlice(markup: string, testid: string): string {
  const start = markup.indexOf(`data-testid="${testid}"`);
  if (start === -1) throw new Error(`${testid} not rendered`);
  return markup.slice(start, markup.indexOf("</span>", start));
}

describe("delegation, disclosure and derived intent text", () => {
  it("shows only the disclosure sentence for open states without visibility or employer notes", () => {
    const markup = renderConditions({
      profile: { ...BASE_PROFILE, mobility: "open_to_move" },
    });
    const noteAt = markup.indexOf('data-testid="conditions-disclosure-note"');
    const disclosureAt = markup.indexOf(
      "検討の場面で、転職意欲と働き方の条件が相手企業の代理人AIに表示されます。",
    );
    expect(noteAt).toBeGreaterThan(-1);
    expect(disclosureAt).toBeGreaterThan(noteAt);
    expect(markup).not.toContain('data-testid="conditions-disclosure-guard"');
    expect(markup).not.toContain("現在の所属企業");
    expect(markup).not.toContain('data-testid="conditions-intent-privacy-note"');
    expect(markup).not.toContain('data-testid="conditions-intent-privacy-link"');
    expect(markup).toContain("検討の場面で、意欲と働き方の条件が相手企業の代理人AIに表示されます");
  });

  it("offers three canonical mobility choices without open_to_info or ready_to_move", () => {
    const markup = renderConditions({});
    for (const level of ["not_looking", "open_to_move", "actively_looking"]) {
      expect(markup).toContain(`data-testid="conditions-mobility-${level}"`);
    }
    expect(markup).not.toContain('data-testid="conditions-mobility-open_to_info"');
    expect(markup).not.toContain('data-testid="conditions-mobility-ready_to_move"');
    expect(markup.match(/data-testid="conditions-mobility-/g)).toHaveLength(3);
  });

  it("omits ledger links, disclosure and guard text when not seeking a job", () => {
    const markup = renderConditions({
      profile: { ...BASE_PROFILE, mobility: "not_looking" },
    });
    expect(markup).not.toContain('data-testid="delegation-ledger-link"');
    expect(markup).not.toContain("任せ方 — あなたの名前で外に出る一手");
    expect(markup).not.toContain('data-testid="conditions-disclosure-note"');
    expect(markup).not.toContain('data-testid="conditions-disclosure-guard"');
    // The guard rides the same state-dependent block: a non-outward intent
    // leaves the intent card free of disclosure-and-audience copy.
    expect(intentCardSlice(markup)).not.toContain("公開範囲");
    expect(intentCardSlice(markup)).not.toContain("守る");
    expect(markup).toContain("マッチングの対象外です");
    expect(markup).toContain("相手企業には何も共有されない");
  });

  it("omits disclosure, safeguards and visibility text when unset", () => {
    const markup = renderConditions({});
    expect(markup).not.toContain('data-testid="conditions-disclosure-note"');
    expect(markup).not.toContain('data-testid="conditions-disclosure-guard"');
    expect(intentCardSlice(markup)).not.toContain("公開範囲");
    expect(intentCardSlice(markup)).not.toContain("守る");
  });

  it("omits delegation controls, notes and links for all intent levels", () => {
    for (const mobility of ["open_to_move", "not_looking", null] as const) {
      const markup = renderConditions({
        profile: { ...BASE_PROFILE, mobility },
      });
      // The retired controls: the section, its rows, its segments — absent,
      // not hidden (their home is the settings coordinator tab's ledger now).
      expect(markup).not.toContain('data-testid="delegation-settings"');
      expect(markup).not.toContain('data-testid="delegation-row-');
      expect(markup).not.toContain('data-testid="delegate-');
      expect(markup).not.toContain('data-testid="consult-');
      expect(markup).not.toContain("任せ方 — あなたの名前で外に出る一手");
      expect(markup).not.toContain('data-testid="delegation-ledger-link"');
      expect(markup).not.toContain("設定を開く");
      expect(markup).not.toContain("面接枠に");
    }
  });

  it("distinguishes four titles including unset and not_looking with clear employer visibility and ineligibility", () => {
    // The derivation names only what matching does with the intent — whether
    // the person is in it and which label a company sees — never what an
    // agent would do next (product canon §7 subject rule).
    const expected: Record<string, string> = {
      not_looking: "マッチングの対象外です",
      open_to_move: "マッチングの対象になり、「良い話があれば」と見えます",
      actively_looking: "マッチングの対象になり、「積極的に活動中」と見えます",
    };
    for (const [mobility, title] of Object.entries(expected)) {
      expect(
        renderConditions({
          profile: { ...BASE_PROFILE, mobility: mobility as LoaderData["profile"]["mobility"] },
        }),
      ).toContain(title);
    }
    const unset = renderConditions({ profile: { ...BASE_PROFILE, mobility: null } });
    expect(unset).toContain("転職意欲はまだ決めていません");
    expect(unset).toContain("選ぶまではマッチングの対象外で、企業には何も表示されません。");
    expect(unset).not.toContain("マッチングの対象外です");
  });
});

describe("derives rail and disclosure from both intent dimensions", () => {
  it("limits matches to jobs allowing side work and shows disclosure for not_looking with side work open", () => {
    const markup = renderConditions({
      profile: { ...BASE_PROFILE, mobility: "not_looking", sideJobDesire: "open" },
    });
    expect(markup).toContain("副業を受け入れる求人だけがマッチングの対象です");
    expect(markup).not.toContain("マッチングの対象外です");
    expect(markup).toContain("検討の場面で、意欲と働き方の条件が相手企業の代理人AIに表示されます");
    expect(markup).not.toContain("相手企業には何も共有されない");
  });

  it("prioritizes side job eligibility over an unset mobility state", () => {
    const markup = renderConditions({
      profile: { ...BASE_PROFILE, sideJobDesire: "open" },
    });
    expect(markup).toContain("副業を受け入れる求人だけがマッチングの対象です");
    expect(markup).not.toContain("転職意欲はまだ決めていません");
  });

  it("excludes not_looking from matching and disclosure with closed or unset side work", () => {
    for (const sideJobDesire of ["not_open", null] as const) {
      const markup = renderConditions({
        profile: { ...BASE_PROFILE, mobility: "not_looking", sideJobDesire },
      });
      expect(markup, String(sideJobDesire)).toContain("マッチングの対象外です");
      expect(markup, String(sideJobDesire)).toContain(
        "マッチングが行われず、相手企業には何も共有されません。",
      );
      expect(markup, String(sideJobDesire)).toContain("相手企業には何も共有されない");
    }
  });

  it("keeps full matching when both interests are open", () => {
    const markup = renderConditions({
      profile: { ...BASE_PROFILE, mobility: "open_to_move", sideJobDesire: "open" },
    });
    expect(markup).toContain("マッチングの対象になり、「良い話があれば」と見えます");
    expect(markup).not.toContain("副業を受け入れる求人だけがマッチングの対象です");
  });
});

describe("conditional side job disclosure", () => {
  it("shows disclosure only for open side job interest without an own-employer warning", () => {
    const markup = renderConditions({
      profile: { ...BASE_PROFILE, sideJobDesire: "open" },
    });
    const noteAt = markup.indexOf('data-testid="conditions-side-job-disclosure-note"');
    const disclosureAt = markup.indexOf(
      "検討の場面で、副業意欲と働き方の条件が相手企業の代理人AIに表示されます。",
    );
    expect(noteAt).toBeGreaterThan(-1);
    expect(disclosureAt).toBeGreaterThan(noteAt);
    expect(markup).not.toContain('data-testid="conditions-side-job-disclosure-guard"');
    expect(markup).not.toContain("現在の所属企業には表示されません。");
  });

  it("omits disclosure with no or unset side job interest", () => {
    for (const sideJobDesire of ["not_open", null] as const) {
      const markup = renderConditions({
        profile: { ...BASE_PROFILE, sideJobDesire },
      });
      expect(markup, String(sideJobDesire)).not.toContain(
        'data-testid="conditions-side-job-disclosure-note"',
      );
      expect(markup, String(sideJobDesire)).not.toContain("現在の所属企業には表示されません。");
    }
  });
});

function expectRailMirrorsAxes(markup: string) {
  const rail = railSlice(markup);
  expect(testidSlice(rail, "conditions-rail-employment")).toContain("正社員");
  expect(testidSlice(rail, "conditions-rail-side-job")).toContain("副業に前向き");
  expect(rail).not.toContain("使われません");
}

describe("labels side job interest independently of job change interest", () => {
  it("labels openness to side work consistently without implying exclusivity across mobility states", () => {
    for (const mobility of ["not_looking", "open_to_move", "actively_looking", null] as const) {
      const markup = renderConditions({
        profile: { ...BASE_PROFILE, mobility, sideJobDesire: "open" },
      });
      expect(markup, String(mobility)).toContain("副業に前向き");
      expect(markup, String(mobility)).not.toContain("副業のみ前向き");
    }
  });

  it("shows both intent selections and the side_job_only card for side work without job change interest", () => {
    const markup = renderConditions({
      profile: { ...BASE_PROFILE, mobility: "not_looking", sideJobDesire: "open" },
    });
    expect(markup).toContain("副業に前向き");
    expect(markup).toContain("副業意欲なし");
    expect(markup).toContain("副業を受け入れる求人だけがマッチングの対象です");
    expect(markup).not.toContain("副業のみ前向き");
    expectRailMirrorsAxes(markup);
  });
});

describe("hides desired salary without locations", () => {
  // Currencies derive from the desired locations, so with none the salary
  // subsection has nothing to offer: neither its heading nor the primitive
  // renders, and the location subsection no longer prompts in prose — zero
  // chips are the whole "not yet set" story.
  it("keeps only the location picker and current salary without desired locations, prompts or salary suggestions", () => {
    const markup = renderConditions({ profile: { ...BASE_PROFILE, desiredLocations: [] } });
    expect(markup).not.toContain('data-testid="conditions-salary"');
    // Keep the “Work location and desired salary” H2. Only the H3 goes.
    expect(markup).not.toContain(">希望年収</h3>");
    expect(markup).toContain(">勤務地と希望年収</h2>");
    expect(markup).not.toContain("税込・年額。");
    expect(markup).not.toContain('data-testid="conditions-locations-empty"');
    expect(markup).not.toContain("勤務地を選んでください");
    expect(markup).toContain('data-testid="conditions-locations"');
    expect(markup).toContain('data-testid="conditions-current-salary"');
    // Nor another sentence that asks. Goes in the pull request that supersedes D-072.
    expect(
      texts(parentOfTestId(parseFragment(markup), "conditions-locations")),
      "the sentence that asks for a first location is retired (D-072)",
    ).toEqual(["勤務地", "国、または国と地域で選びます。"]);
  });

  it("hides saved desired salary without discarding it when locations are empty", () => {
    const markup = renderConditions({
      profile: {
        ...BASE_PROFILE,
        desiredLocations: [],
        desiredSalaryRows: [{ currency: "USD", min: 100000, unit: "YEAR" }],
      },
    });
    expect(markup).not.toContain('data-testid="conditions-salary"');
    expect(markup).not.toContain(">希望年収</h3>");
    expect(markup).toContain('data-testid="conditions-current-salary"');
  });
});

describe("current salary row", () => {
  it("orders LocationPicker, SalaryRows and CurrentSalaryRow with currency and amount controls", () => {
    const markup = renderConditions({});
    const sectionAt = markup.indexOf('data-testid="conditions-section-location-salary"');
    const locationsAt = markup.indexOf('data-testid="conditions-locations"');
    const salaryRowsAt = markup.indexOf('data-testid="conditions-salary"');
    const currentSalaryAt = markup.indexOf('data-testid="conditions-current-salary"');
    expect(markup).toContain("現在の年収");
    expect(markup).toContain('data-testid="conditions-current-salary-currency"');
    expect(markup).toContain('data-testid="conditions-current-salary-amount"');
    expect(currentSalaryAt).toBeGreaterThan(salaryRowsAt);
    expect(salaryRowsAt).toBeGreaterThan(locationsAt);
    expect(locationsAt).toBeGreaterThan(sectionAt);
  });

  it("populates currency and amount from saved data", () => {
    const markup = renderConditions({
      profile: {
        ...BASE_PROFILE,
        currentSalary: { currency: "JPY", amount: 8000000, provenance: "provided" },
      },
    });
    expect(markup).toContain('value="8000000"');
  });

  it("shows VerificationBadge only with verification notes", () => {
    const withBadge = renderConditions({
      verification: {
        "/currentSalary": {
          label: "verified",
          method: "document_review",
          verifiedAt: "2026-07-01T00:00:00.000Z",
        },
      },
    });
    expect(withBadge).toContain('data-testid="current-salary-trust"');

    const without = renderConditions({});
    expect(without).not.toContain('data-testid="current-salary-trust"');
  });
});

describe("initial selections from saved values only", () => {
  // The route no longer derives a country or currency from residence or
  // locale: the loader carries no such field (the type pins that), so the
  // ja SSR of a candidate without a residence — and of one with — starts
  // from the placeholder. Saved values are the only seed.
  function countrySelect(markup: string): string {
    const select = markup.match(
      /<select[^>]*data-testid="conditions-locations-country"[\s\S]*?<\/select>/,
    )?.[0];
    if (select === undefined) throw new Error("country select not rendered");
    return select;
  }
  function currencySelect(markup: string): string {
    const select = markup.match(
      /<select[^>]*data-testid="conditions-current-salary-currency"[\s\S]*?<\/select>/,
    )?.[0];
    if (select === undefined) throw new Error("currency select not rendered");
    return select;
  }

  it("AC1: starts Japanese SSR with an unselected country and no region or whole-country action", () => {
    const markup = renderConditions({});
    const select = countrySelect(markup);
    expect(select).toMatch(/<option value=""[^>]*selected/);
    expect(select).not.toMatch(/<option value="(JP|US|CN|TW)"[^>]*selected/);
    // No country selected → no region select for ANY country, not just Japan.
    expect(markup).not.toContain("の地域を選ぶ");
    expect(markup).not.toContain("（全体）を追加");
  });

  it("R3: sorts countries only by collation without preferring residence or locale", () => {
    const select = countrySelect(renderConditions({}));
    const order = [...select.matchAll(/<option value="(JP|US|CN|TW)"/g)].map((m) => m[1]);
    expect(order).toEqual(["US", "TW", "CN", "JP"]);
  });

  it("AC1: renders saved location chips independently of the initial country selector", () => {
    const markup = renderConditions({});
    expect(markup).toContain('data-testid="conditions-locations-chip');
    expect(markup).toContain("日本");
    expect(countrySelect(markup)).toMatch(/<option value=""[^>]*selected/);
  });

  it("AC2: selects the currency placeholder during SSR without a saved current salary", () => {
    const select = currencySelect(renderConditions({}));
    expect(select).toMatch(/<option[^>]*value=""[^>]*selected|<option[^>]*selected[^>]*value=""/);
    expect(select).toContain(">通貨を選ぶ<");
    expect(select).not.toMatch(/<option value="(JPY|USD|CNY|TWD)"[^>]*selected/);
  });

  it("AC2: initializes currency exclusively from its saved value", () => {
    const markup = renderConditions({
      profile: {
        ...BASE_PROFILE,
        currentSalary: { currency: "USD", amount: 120000, provenance: "provided" },
      },
    });
    expect(currencySelect(markup)).toMatch(/<option value="USD"[^>]*selected/);
  });
});

describe("compatibility option for unlisted currencies", () => {
  it("prepends a selected raw EUR option and preserves four market options", () => {
    const markup = renderConditions({
      profile: {
        ...BASE_PROFILE,
        currentSalary: { currency: "EUR", amount: 60000, provenance: "provided" },
      },
    });
    const select = markup.match(
      /<select[^>]*data-testid="conditions-current-salary-currency"[\s\S]*?<\/select>/,
    )?.[0];
    if (select === undefined) throw new Error("currency select not rendered");
    expect(select).toMatch(/<option value="EUR"[^>]*selected[^>]*>EUR<\/option>/);
    // The legacy option is prepended before the four market options.
    expect(select.indexOf('value="EUR"')).toBeLessThan(select.indexOf('value="CNY"'));
    expect(select.match(/<option /g)).toHaveLength(5);
  });

  it("keeps four options for a saved market currency", () => {
    const markup = renderConditions({
      profile: {
        ...BASE_PROFILE,
        currentSalary: { currency: "JPY", amount: 8000000, provenance: "provided" },
      },
    });
    const select = markup.match(
      /<select[^>]*data-testid="conditions-current-salary-currency"[\s\S]*?<\/select>/,
    )?.[0];
    expect(select?.match(/<option /g)).toHaveLength(4);
  });
});

describe("remaining rail content without counts", () => {
  it("omits counts, breakdowns and explanations even with multiple currency totals", () => {
    const markup = renderConditions({
      profile: {
        ...BASE_PROFILE,
        desiredLocations: ["JP", "US"],
        desiredSalaryRows: [{ currency: "JPY", min: 5000000, unit: "YEAR" }],
      },
      initialCount: {
        total: 24,
        byCurrency: [
          { currency: "JPY", count: 21, applied: "matched", bandSatisfied: 18 },
          { currency: "USD", count: 3, applied: "no_row", bandSatisfied: 0 },
        ],
        newLast7Days: 0,
      },
    });
    expect(markup).not.toContain('data-testid="conditions-frame-count"');
    expect(markup).not.toContain('data-testid="conditions-rail-breakdown"');
    expect(markup).not.toContain(
      "いまの希望に合う公開求人(職種・勤務地・年収・働き方で絞った集計)。",
    );
    expect(markup).not.toContain("live-count-pill");
  });

  it("retains derived text, condition statuses and revised search link", () => {
    const markup = renderConditions({});
    expect(markup).toContain('data-testid="conditions-derived"');
    expect(markup).toContain('data-testid="conditions-rail-state"');
    expect(markup).toContain('data-testid="conditions-rail-disclosure"');
    expect(markup).toContain('data-testid="conditions-rail-employment"');
    expect(markup).toContain('data-testid="conditions-rail-side-job"');
    const rail = railSlice(markup);
    expect(rail).toContain("雇用形態");
    expect(rail).toContain("副業意欲");
    expect(rail).toContain("職種");
    expect(rail).toContain("勤務地");
    expect(rail).toContain("年収");
    expect(rail).toContain("働き方");
    expect(markup).toContain('data-testid="conditions-rail-open-search"');
    // Every state row is one shape: a row, the label on its floor and up to
    // half the row, folding inside its box; the value folds anywhere.
    const rows = [
      ...rail.matchAll(
        /<div class="([^"]*)"><span class="([^"]*)">([^<]*)<\/span><span class="([^"]*)">/g,
      ),
    ];
    expect(rows.map((row) => row[3])).toEqual([
      "共有",
      "雇用形態",
      "副業意欲",
      "職種",
      "勤務地",
      "年収",
      "働き方",
    ]);
    for (const [, row = "", label = "", , value = ""] of rows) {
      expect(row.split(" ")).toEqual(expect.arrayContaining(["flex", "items-baseline", "gap-2"]));
      expect(row.split(" ")).not.toContain("flex-col");
      expect(label.split(" ")).toEqual(
        expect.arrayContaining(["min-w-rail-label", "max-w-1/2", "shrink-0", "wrap-break-word"]),
      );
      expect(label.split(" ")).not.toContain("whitespace-nowrap");
      expect(value.split(" ")).toEqual(expect.arrayContaining(["min-w-0", "wrap-anywhere"]));
    }
    expect(markup).toContain("この条件で「探す」を開く");
    expect(markup).not.toContain("この件数を「探す」で開く");
  });

  it("orders sharing, employment, side jobs and occupations and defaults to full-time without side jobs", () => {
    const rail = railSlice(renderConditions({}));
    // BASE_PROFILE has no desired employment types: the route reads the empty
    // set as FULL_TIME, and an unset side-job desire reads as not_open.
    expect(testidSlice(rail, "conditions-rail-employment")).toContain("正社員");
    expect(testidSlice(rail, "conditions-rail-side-job")).toContain("副業意欲なし");
    const disclosureAt = rail.indexOf('data-testid="conditions-rail-disclosure"');
    const employmentAt = rail.indexOf('data-testid="conditions-rail-employment"');
    const sideJobAt = rail.indexOf('data-testid="conditions-rail-side-job"');
    const occupationsAt = rail.indexOf("職種");
    expect(disclosureAt).toBeGreaterThan(-1);
    expect(employmentAt).toBeGreaterThan(disclosureAt);
    expect(sideJobAt).toBeGreaterThan(employmentAt);
    expect(occupationsAt).toBeGreaterThan(sideJobAt);
  });

  it("uses chip order and profile catalog labels for employment types", () => {
    const rail = railSlice(
      renderConditions({
        profile: { ...BASE_PROFILE, desiredEmploymentTypes: ["PART_TIME", "FULL_TIME"] },
      }),
    );
    const t = jaTestInstance().getFixedT(null, "profile");
    const labels = profileEmploymentTypeLabels(t);
    // Chip order (FULL_TIME before PART_TIME), not the saved order, joined by
    // the rail's separator; both names read from the catalog, never spelled.
    expect(testidSlice(rail, "conditions-rail-employment")).toContain(
      `${labels.FULL_TIME}・${labels.PART_TIME}`,
    );
  });
});

describe("pure stale response check", () => {
  it("applies only the response to the most recently submitted frame", () => {
    const base = {
      fetcherState: "idle" as const,
      hasData: true,
      dispatchedFrameKey: "frame-a",
      editedFrameKey: "frame-a",
    };
    expect(shouldReflectFrameCount(base)).toBe(true);
    // Ignore a response after editing has advanced to another frame.
    expect(shouldReflectFrameCount({ ...base, editedFrameKey: "frame-b" })).toBe(false);
    // In-flight, absent, or never-dispatched responses cannot apply.
    expect(shouldReflectFrameCount({ ...base, fetcherState: "loading" })).toBe(false);
    expect(shouldReflectFrameCount({ ...base, hasData: false })).toBe(false);
    expect(shouldReflectFrameCount({ ...base, dispatchedFrameKey: null })).toBe(false);
  });
});

describe("salary rows after location changes", () => {
  const jpyRow = { currency: "JPY", min: 5000000, unit: "YEAR" as const };
  const usdRow = { currency: "USD", min: 145000, unit: "YEAR" as const };

  it("removes the USD row and its value when removing the US", () => {
    const updated = locationChangeUpdate(["JP", "US"], ["JP"], [jpyRow, usdRow]);
    expect(updated.locations).toEqual(["JP"]);
    expect(updated.salaryRows).toEqual([jpyRow]);
  });

  it("preserves manually added rows unrelated to locations", () => {
    const gbpRow = { currency: "GBP", min: 70000, unit: "YEAR" as const };
    const updated = locationChangeUpdate(["JP", "US"], ["JP"], [jpyRow, gbpRow]);
    expect(updated.salaryRows).toEqual([jpyRow, gbpRow]);
  });
});

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");

function walk(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(path));
    else if (/\.(tsx?|json)$/.test(entry.name)) files.push(path);
  }
  return files;
}

// Read during collection so filesystem latency stays outside each test's timeout.
const APP_SOURCES = walk(appDir).map((file) => ({ file, content: readFileSync(file, "utf8") }));

function expectNoLocaleFallbackDerivation(content: string, file: string) {
  expect(content, file).not.toContain("conditionDefaultsForLocale");
  expect(content, file).not.toContain("marketResidence");
  expect(content, file).not.toContain("localeDefaults");
}

describe("removed conditions terminology in source", () => {
  it("excludes obsolete start date, preference and currency wording from web code and catalogs", () => {
    for (const { file, content } of APP_SOURCES) {
      if (file.endsWith("conditions.test.tsx")) continue; // Exclude this test's own probes.
      expect(content, file).not.toContain("いちばん早い開始時期");
      expect(content, file).not.toContain("希望の枠");
      expect(content, file).not.toContain("働きたい国の通貨ごとに決めます");
      expect(content, file).not.toContain("その国の通貨の行が現れます");
      expect(content, file).not.toContain("DEFAULT_COUNTRY_OF_LOCALE");
      expectNoLocaleFallbackDerivation(content, file);
    }
  });
});

describe("save feedback triggers", () => {
  const ok: SaveData = { ok: true, saved: "conditions", version: 4 };

  it("toasts on idle success for intent and conditions", () => {
    for (const saved of ["intent", "conditions"] as const) {
      expect(
        shouldToastSaved({
          fetcherState: "idle",
          data: { ok: true, saved },
          lastToasted: undefined,
        }),
      ).toBe(true);
    }
  });

  it("leaves 409 and 400 errors to the banner without toasting", () => {
    expect(
      shouldToastSaved({
        fetcherState: "idle",
        data: { error: "Updated elsewhere. Reload the page." },
        lastToasted: undefined,
      }),
    ).toBe(false);
  });

  it("never toasts twice for the same response object", () => {
    expect(shouldToastSaved({ fetcherState: "idle", data: ok, lastToasted: ok })).toBe(false);
    // A distinct success may notify again; the dedupe key replaces rapid toasts.
    const next: SaveData = { ok: true, saved: "conditions", version: 5 };
    expect(shouldToastSaved({ fetcherState: "idle", data: next, lastToasted: ok })).toBe(true);
  });

  it("skips toasts during submission, loading or before a response", () => {
    expect(shouldToastSaved({ fetcherState: "submitting", data: ok, lastToasted: undefined })).toBe(
      false,
    );
    expect(
      shouldToastSaved({ fetcherState: "idle", data: undefined, lastToasted: undefined }),
    ).toBe(false);
  });
});

describe("shows all blocks to candidates without employer-specific projection", () => {
  it("prunes currency rows on location changes and submits both keys", () => {
    const rows = [{ currency: "USD", min: 100_000, unit: "YEAR" as const }];
    const updated = locationChangeSubmission(["US"], ["JP"], rows);
    expect(updated.fields).toEqual({ desiredLocations: ["JP"], desiredSalaries: [] });
    expect(updated.salaryRows).toEqual([]);
  });
});

describe("checks retired open_to_info and not_looking wording in all four locales", () => {
  const locales = ["en", "ja", "zh-Hans", "zh-Hant"] as const;
  /** ADR-0135 removed scout sending. No locale may still promise forwarding. */
  const conversationPhrase: Record<(typeof locales)[number], RegExp> = {
    en: /scout/i,
    ja: /スカウト/,
    "zh-Hans": /招聘邀约/,
    "zh-Hant": /招募邀約/,
  };

  it("keeps weekly and scout forwarding promises absent and unset keys present in every locale", () => {
    for (const locale of locales) {
      const catalog = JSON.parse(
        readFileSync(join(appDir, `locales/${locale}/conditions.json`), "utf8"),
      ) as { derived: Record<string, { title: string; body: string }> };
      const body = catalog.derived.not_looking?.body ?? "";
      expect(body.length, `${locale}:not_looking`).toBeGreaterThan(0);
      expect(body, `${locale}:not_looking`).not.toMatch(/週次|weekly|周报|每週/i);
      expect(body, `${locale}:not_looking`).not.toMatch(conversationPhrase[locale]);
      expect(catalog.derived.unset?.title?.length, `${locale}:unset.title`).toBeGreaterThan(0);
      expect(catalog.derived.unset?.body?.length, `${locale}:unset.body`).toBeGreaterThan(0);
    }
  });
});

describe("derived mobility text follows the canonical subject rule in all four locales", () => {
  const locales = ["en", "ja", "zh-Hans", "zh-Hant"] as const;
  type Locale = (typeof locales)[number];
  type DerivedLeaf = { title: string; body: string };
  type Catalog = { derived: Record<string, DerivedLeaf>; workstyle: { capNote: string } };
  const DERIVED_KEYS = [
    "actively_looking",
    "open_to_move",
    "not_looking",
    "side_job_only",
    "unset",
  ] as const;
  const NEGOTIATION_RE = /negotiat|すり合わせ|擦り合わせ|协商|協商|谈判|談判|交渉/i;
  // A description of matching must not imply that an agent takes action.
  const AGENT_RE = /代理人|代理|agent|representative/i;

  const readCatalog = (locale: Locale): Catalog =>
    JSON.parse(readFileSync(join(appDir, `locales/${locale}/conditions.json`), "utf8"));

  const leaves = (node: unknown, path: string, out: Array<[string, string]>) => {
    if (typeof node === "string") out.push([path, node]);
    else if (node && typeof node === "object")
      for (const [key, value] of Object.entries(node)) leaves(value, `${path}.${key}`, out);
    return out;
  };

  it("R3a: excludes negotiation terminology from every conditions.json leaf in all four locales", () => {
    for (const locale of locales) {
      const hits = leaves(readCatalog(locale), locale, []).filter(([, value]) =>
        NEGOTIATION_RE.test(value),
      );
      expect(hits, `${locale}: ${hits.map(([path]) => path).join(", ")}`).toEqual([]);
    }
  });

  it("R3b: keeps five keys and avoids AI as subject across ten derived leaves in all four locales", () => {
    for (const locale of locales) {
      const derived = readCatalog(locale).derived;
      expect(Object.keys(derived).sort(), `${locale}:keys`).toEqual([...DERIVED_KEYS].sort());
      for (const key of DERIVED_KEYS) {
        for (const field of ["title", "body"] as const) {
          const leaf = derived[key]?.[field];
          const value = leaf ?? "";
          expect(value.length, `${locale}:derived.${key}.${field}`).toBeGreaterThan(0);
          expect(value, `${locale}:derived.${key}.${field}`).not.toMatch(AGENT_RE);
        }
      }
    }
  });

  it("marks not_looking and unset ineligible across locales and preserves unset.title", () => {
    const expected: Record<Locale, { notLooking: DerivedLeaf; unset: DerivedLeaf }> = {
      en: {
        notLooking: {
          title: "Outside matching",
          body: "You are excluded from matching, and nothing is shared with companies.",
        },
        unset: {
          title: "Mobility is not set yet",
          body: "Until you choose, you are outside matching and nothing is shown to companies.",
        },
      },
      ja: {
        notLooking: {
          title: "マッチングの対象外です",
          body: "マッチングが行われず、相手企業には何も共有されません。",
        },
        unset: {
          title: "転職意欲はまだ決めていません",
          body: "選ぶまではマッチングの対象外で、企業には何も表示されません。",
        },
      },
      "zh-Hans": {
        notLooking: {
          title: "不在匹配范围内",
          body: "你不在匹配范围内，不会与公司共享任何信息。",
        },
        unset: {
          title: "求职意愿尚未设置",
          body: "在你选择之前，你不在匹配范围内，也不会向公司显示任何内容。",
        },
      },
      "zh-Hant": {
        notLooking: {
          title: "不在配對範圍內",
          body: "您不在配對範圍內，不會與公司共享任何內容。",
        },
        unset: {
          title: "轉職意願尚未設定",
          body: "在您選擇之前，您不在配對範圍內，也不會向公司顯示任何內容。",
        },
      },
    };
    for (const locale of locales) {
      const derived = readCatalog(locale).derived;
      expect(derived.not_looking, `${locale}:not_looking`).toEqual(expected[locale].notLooking);
      expect(derived.unset, `${locale}:unset`).toEqual(expected[locale].unset);
    }
  });

  it("states that the person or AI checks in chat without negotiation language in workstyle.capNote", () => {
    const expected: Record<Locale, string> = {
      en: "Job postings have no standard field for “a workplace that can support remote work,” so confirm it with the company in chat, yourself or through your representative AI.",
      ja: "「在宅にできる環境」の有無は求人票に決まった形がないため、あなた自身か代理人AIがチャットで相手に確かめます。",
      "zh-Hans":
        "招聘信息没有“可支持远程办公环境”的统一字段，请由你本人或你的AI代理人在聊天中向公司确认。",
      "zh-Hant":
        "職缺資訊沒有「可支援遠距工作環境」的統一欄位，請由您本人或您的AI代理人在聊天中向公司確認。",
    };
    for (const locale of locales) {
      const capNote = readCatalog(locale).workstyle.capNote;
      expect(capNote, `${locale}:capNote`).toBe(expected[locale]);
    }
  });
});

describe("side job interest labels across all four locales", () => {
  const locales = ["en", "ja", "zh-Hans", "zh-Hant"] as const;
  const expected: Record<(typeof locales)[number], { not_open: string; open: string }> = {
    en: { not_open: "Not open to side work", open: "Open to side work" },
    ja: { not_open: "副業意欲なし", open: "副業に前向き" },
    "zh-Hans": { not_open: "不考虑兼职", open: "愿意考虑兼职" },
    "zh-Hant": { not_open: "不考慮兼職", open: "願意考慮兼職" },
  };

  it("preserves both intent:sideJob labels in all four locales", () => {
    for (const locale of locales) {
      const intent = JSON.parse(
        readFileSync(join(appDir, `locales/${locale}/intent.json`), "utf8"),
      ) as { sideJob: Record<string, string> };
      expect(intent.sideJob.not_open, `${locale}:not_open`).toBe(expected[locale].not_open);
      expect(intent.sideJob.open, `${locale}:open`).toBe(expected[locale].open);
    }
  });
});

describe("removed count wording across all four catalogs", () => {
  const locales = ["en", "ja", "zh-Hans", "zh-Hant"] as const;
  it("states that salary suggestions exist without a count variable", () => {
    for (const locale of locales) {
      const salary = JSON.parse(
        readFileSync(join(appDir, `locales/${locale}/salary.json`), "utf8"),
      ) as { suggestion: string };
      expect(salary.suggestion, `${locale}:suggestion`).not.toContain("{jobCount");
      expect(salary.suggestion, `${locale}:suggestion`).toContain("{currency}");
    }
  });
});

describe("intent card headings across all four locales", () => {
  const locales = ["en", "ja", "zh-Hans", "zh-Hant"] as const;
  type Locale = (typeof locales)[number];
  const intentOf = (locale: Locale): Record<string, string> =>
    (
      JSON.parse(readFileSync(join(appDir, `locales/${locale}/conditions.json`), "utf8")) as {
        intent: Record<string, string>;
      }
    ).intent;

  it("retains heading and mobilityHeading in all four locales", () => {
    const expected: Record<Locale, Record<string, string>> = {
      en: {
        heading: "Intent",
        mobilityHeading: "Mobility",
      },
      ja: {
        heading: "意欲",
        mobilityHeading: "転職意欲",
      },
      "zh-Hans": {
        heading: "意愿",
        mobilityHeading: "求职意愿",
      },
      "zh-Hant": {
        heading: "意願",
        mobilityHeading: "轉職意願",
      },
    };
    for (const locale of locales) {
      const intent = intentOf(locale);
      for (const [key, value] of Object.entries(expected[locale])) {
        expect(value.length, `${locale}:${key}`).toBeGreaterThan(0);
        expect(intent[key], `${locale}:${key}`).toBe(value);
      }
    }
  });
});

// Supply onboarded through the candidate-shell loader bridge. Static render
// cannot await loaders, so hydrationData provides it synchronously.
function renderWithShell(onboarded: boolean, profile: Partial<LoaderData["profile"]> = {}): string {
  const shell = { shell: { name: "Minato Aizawa", onboarded } };
  const loaderData: LoaderData = {
    metaTitle: "Terms — matchwire",
    version: 3,
    profile: { ...BASE_PROFILE, ...profile },
    verification: {},
    privateConditionRows: [],
    initialCount: { total: 15, byCurrency: [], newLast7Days: 2 },
  };
  const Stub = createRoutesStub([
    {
      id: "layouts/candidate-shell",
      path: "/",
      loader: () => shell,
      children: [
        {
          path: "conditions",
          Component: () => (
            <ConditionsPanel {...({ loaderData } as unknown as Route.ComponentProps)} />
          ),
        },
      ],
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub
        initialEntries={["/conditions"]}
        hydrationData={{ loaderData: { "layouts/candidate-shell": shell } }}
      />
    </I18nextProvider>,
  );
}

describe("onboarding page chrome", () => {
  it("shows main without chrome and a separate progress footer during onboarding", () => {
    const markup = renderWithShell(false);
    expect(markup.match(/<main/g)).toHaveLength(1);
    expect(markup).toContain('data-testid="conditions-panel"');
    expect(markup).toContain('data-testid="onboarding-conditions-footer"');
    // The footer sits OUTSIDE the padded main so w-full resolves against the viewport.
    const mainClose = markup.indexOf("</main>");
    expect(markup.indexOf('data-testid="onboarding-conditions-footer"')).toBeGreaterThan(mainClose);
  });

  it("shows standard main without the footer after onboarding", () => {
    const markup = renderWithShell(true);
    expect(markup.match(/<main/g)).toHaveLength(1);
    expect(markup).not.toContain("onboarding-conditions-footer");
  });

  it("offers deferral without locations and immediate setup with locations based on current edits", () => {
    const empty = renderWithShell(false, { desiredLocations: [] });
    expect(empty).toContain('data-testid="onboarding-conditions-skip"');
    expect(empty).toContain('data-testid="onboarding-conditions-skip-note"');
    expect(empty).not.toContain('data-testid="onboarding-conditions-next"');
    expect(empty).not.toContain('data-testid="onboarding-conditions-note"');

    // BASE_PROFILE carries one location.
    const withLocation = renderWithShell(false);
    expect(withLocation).toContain('data-testid="onboarding-conditions-next"');
    expect(withLocation).toContain('data-testid="onboarding-conditions-note"');
    expect(withLocation).not.toContain('data-testid="onboarding-conditions-skip"');
    expect(withLocation).not.toContain('data-testid="onboarding-conditions-skip-note"');
  });
});

describe("avoids unreachable links during onboarding", () => {
  it("renders the same link-free intent card in both contexts", () => {
    const onboarding = renderWithShell(false, { mobility: "open_to_move" });
    const onboarded = renderWithShell(true, { mobility: "open_to_move" });
    const onboardingCard = intentCardSlice(onboarding);
    const onboardedCard = intentCardSlice(onboarded);
    expect(onboardedCard).toBe(onboardingCard);
    expect(onboarding).not.toContain('data-testid="delegation-ledger-link"');
    expect(onboarded).not.toContain('data-testid="delegation-ledger-link"');
    expect(onboardingCard).toContain('data-testid="conditions-disclosure-note"');
    expect(onboardingCard).not.toContain('data-testid="conditions-disclosure-guard"');
    expect(onboardingCard).not.toContain("<a ");
    expect(onboarding).not.toContain('data-testid="conditions-intent-privacy-note"');
    expect(onboarding).not.toContain('data-testid="conditions-intent-privacy-link"');
  });

  it("hides the search link in the onboarding rail", () => {
    const markup = renderWithShell(false);
    expect(markup).not.toContain('data-testid="conditions-rail-open-search"');
    expect(markup).not.toContain('href="/search"');
  });

  it("shows the search link after onboarding", () => {
    const markup = renderWithShell(true);
    expect(markup).toContain('data-testid="conditions-rail-open-search"');
    // Alone on its line under the rule: the standalone box (D-212).
    expect(classesByTestId(markup, "conditions-rail-open-search")).toEqual(
      expect.arrayContaining([...STANDALONE_LINK_BOX, "text-meta"]),
    );
    expect(markup).toContain('href="/search"');
  });
});
