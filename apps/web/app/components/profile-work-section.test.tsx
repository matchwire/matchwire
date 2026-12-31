import type { WorkEntry } from "@matchwire/schema";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import {
  appendFactLine,
  groupConsecutiveByName,
  rewriteTargetLabel,
  WorkEntryForm,
  WorkRewriteDraftCard,
  WorkRewritePanel,
  WorkSection,
} from "./profile-work-section";
import {
  FactAskCard,
  InstructedRewrite,
  REWRITE_PRESET_KEYS,
  type RewriteControl,
} from "./rewrite-parts";

/**
 * The work form requires only company and title. New manual entries default to
 * full-time, while existing entries preserve an absent employment type. Periods
 * use year/month controls, current employment removes the end controls, and the
 * browser suite owns interactive behavior.
 */

function render(node: ReactNode): string {
  const Stub = createRoutesStub([{ path: "/profile", Component: () => <>{node}</> }]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/profile"]} />
    </I18nextProvider>,
  );
}

const noop = () => {};

describe("WorkEntryForm (new manual entry)", () => {
  const markup = render(<WorkEntryForm index={0} version={1} onClose={noop} />);

  it("marks company and title required and leaves department and duties plain without footnote symbols", () => {
    expect(markup).toContain('会社名<span class="text-fg-faint text-legend">必須</span>');
    // A Field's badge is a separate word in the name (D-215); the combobox
    // shell above is Field-less and keeps its own row.
    expect(markup).toContain('肩書き(役職) <span class="text-legend text-fg-faint">必須</span>');
    expect(markup).toContain("部署・担当");
    expect(markup).not.toContain("部署・担当<span");
    expect(markup).not.toContain("※");
    // Team is intentionally not exposed by the form.
    expect(markup).not.toContain('data-testid="work-form-team"');
  });

  it("defaults to full-time employment without unset or optional labels", () => {
    expect(markup).toContain('<option value="FULL_TIME" selected="">正社員</option>');
    expect(markup).not.toContain("未設定");
    expect(markup).not.toContain("(任意)");
    expect(markup).toContain('<option value="TEMPORARY">契約社員</option>');
    expect(markup).toContain("パート・アルバイト");
  });

  it("uses labeled start and end year-month selects without free-text dates", () => {
    expect(markup).toContain(">開始</span>");
    expect(markup).toContain(">終了</span>");
    expect(markup).toMatch(/<select[^>]*data-testid="work-form-start-year"/);
    expect(markup).toMatch(/<select[^>]*data-testid="work-form-start-month"/);
    expect(markup).toMatch(/<select[^>]*data-testid="work-form-end-year"/);
    // No text/month input carries the period (grep AC).
    expect(markup).not.toMatch(/<input[^>]*data-testid="work-form-start/);
    expect(markup).not.toMatch(/<input[^>]*type="month"/);
    expect(markup).not.toContain("YYYY-MM");
    expect(markup).toContain("現在も在籍");
    // The checkbox label explains itself; no period legend is rendered.
    expect(markup).not.toContain("period-legend");
  });

  it("adds bottom spacing to the outer current employment label and centers the box and text", () => {
    const label = markup.match(
      /<label[^>]*>\s*<input[^>]*data-testid="work-form-current"[^>]*>現在も在籍<\/label>/,
    )?.[0];
    const input = markup.match(/<input[^>]*data-testid="work-form-current"[^>]*>/)?.[0];
    expect(label).toBeDefined();
    expect(label).toContain("inline-flex");
    expect(label).toContain("items-center");
    expect(label).toContain("mb-2");
    expect(input).toBeDefined();
    expect(input).not.toContain("mb-2");
  });

  it("shows only the achievements label and a placeholder suggesting even one line", () => {
    expect(markup).toContain("実績");
    expect(markup).toContain('placeholder="1行でもかまいません"');
    expect(markup).not.toContain("担当と実績。");
  });

  it("adds an example placeholder to department and duties but not company name", () => {
    const department = markup.match(/<input[^>]*data-testid="work-form-department"[^>]*>/)?.[0];
    expect(department).toContain('placeholder="例: 開発部 決済チーム"');
    const company = markup.match(/<input[^>]*data-testid="work-form-name-input"[^>]*>/)?.[0];
    expect(company).toBeDefined();
    // The class utility placeholder:text-fg-faint is not a placeholder attribute.
    expect(company).not.toContain('placeholder="');
  });

  it("places the polish button beside achievements and disables it when empty", () => {
    const button = markup.match(/<button[^>]*data-testid="work-form-beautify"[^>]*>/)?.[0];
    expect(button).toBeDefined();
    expect(button).toContain('disabled=""');
    expect(button).toContain('aria-label="matchwireに文章を整えてもらう"');
    expect(markup).toContain("✦");
    expect(markup).toContain(">整える</button>");
  });
});

describe("WorkEntryForm (existing entries)", () => {
  it("shows unset for missing stored employment type without defaulting to full-time", () => {
    const entry: WorkEntry = {
      name: "Inferred Ltd.",
      position: "Engineer",
      provenance: "inferred",
    };
    const markup = render(<WorkEntryForm initial={entry} index={0} version={1} onClose={noop} />);
    expect(markup).toContain('<option value="" selected="">未設定</option>');
    expect(markup).toContain('<option value="FULL_TIME">正社員</option>');
  });

  it("keeps stored values selected and removes end controls for current roles", () => {
    const entry: WorkEntry = {
      name: "ACME",
      position: "Engineer",
      employmentType: "CONTRACTOR",
      startDate: "2020-04",
      provenance: "provided",
    };
    const markup = render(<WorkEntryForm initial={entry} index={0} version={1} onClose={noop} />);
    expect(markup).toContain('<option value="CONTRACTOR" selected="">業務委託</option>');
    expect(markup).toMatch(/<input[^>]*data-testid="work-form-current"[^>]*checked=""/);
    expect(markup).not.toContain('data-testid="work-form-end-year"');
  });

  it("preserves explicit current: false with an end date without legacy inference", () => {
    const entry: WorkEntry = {
      name: "ACME",
      position: "Engineer",
      startDate: "2020-04",
      endDate: "2024-03",
      current: false,
      provenance: "provided",
    };
    const markup = render(<WorkEntryForm initial={entry} index={0} version={1} onClose={noop} />);
    const checkbox = markup.match(/<input[^>]*data-testid="work-form-current"[^>]*>/)?.[0];
    expect(checkbox).toBeDefined();
    expect(checkbox).not.toContain('checked=""');
    expect(markup).toContain('data-testid="work-form-end-year"');
  });

  it("checks explicit current: true regardless of inferred end date", () => {
    const entry: WorkEntry = {
      name: "ACME",
      position: "Engineer",
      startDate: "2020-04",
      current: true,
      provenance: "provided",
    };
    const markup = render(<WorkEntryForm initial={entry} index={0} version={1} onClose={noop} />);
    expect(markup).toMatch(/<input[^>]*data-testid="work-form-current"[^>]*checked=""/);
    expect(markup).not.toContain('data-testid="work-form-end-year"');
  });

  it("prefills the company from prefillName when adding a department or role", () => {
    const markup = render(
      <WorkEntryForm index={2} version={1} insert prefillName="Harukawa" onClose={noop} />,
    );
    expect(markup).toMatch(/<input[^>]*data-testid="work-form-name-input"[^>]*value="Harukawa"/);
  });

  it("enables polishing for entries with achievements", () => {
    const entry: WorkEntry = {
      name: "ACME",
      position: "Engineer",
      summary: "Built a payment API in TypeScript.",
      provenance: "provided",
    };
    const markup = render(<WorkEntryForm initial={entry} index={0} version={1} onClose={noop} />);
    const button = markup.match(/<button[^>]*data-testid="work-form-beautify"[^>]*>/)?.[0];
    expect(button).toBeDefined();
    expect(button).not.toContain('disabled=""');
  });
});

describe("groupConsecutiveByName", () => {
  it("groups only CONSECUTIVE entries with the same name, preserving indices", () => {
    const entry = (name: string, position: string): WorkEntry => ({
      name,
      position,
      provenance: "provided",
    });
    const groups = groupConsecutiveByName([
      entry("Company A", "One"),
      entry("Company A", "Two"),
      entry("Company B", "Three"),
      entry("Company A", "Four"),
    ]);
    expect(groups.map((group) => group.name)).toEqual(["Company A", "Company B", "Company A"]);
    expect(groups[0]?.items.map((item) => item.index)).toEqual([0, 1]);
    expect(groups[2]?.items.map((item) => item.index)).toEqual([3]);
  });
});

/**
 * Covers the persistent rewrite entry point, target selection, presets, pending
 * draft actions, and fact requests. Pure-logic tests and the browser suite own
 * the interactive transitions (ADR-0057).
 */

const workEntries: readonly WorkEntry[] = [
  {
    name: "Acme Inc.",
    position: "Engineer",
    startDate: "2020-04",
    summary: "Built a payment API in TypeScript.",
    provenance: "provided",
  },
  { name: "Beta LLC", position: "Support", startDate: "2018-01", provenance: "provided" },
];

describe("WorkSection rewrite access", () => {
  it("always shows work-rewrite-open in section actions with at least one entry", () => {
    const markup = render(<WorkSection entries={workEntries} version={1} />);
    const button = markup.match(/<button[^>]*data-testid="work-rewrite-open"[^>]*>/)?.[0];
    expect(button).toBeDefined();
    expect(markup).toContain(">書き直させる</button>");
    expect(markup).not.toContain('data-testid="work-rewrite-panel"');
  });

  it("omits the action without entries", () => {
    const markup = render(<WorkSection entries={[]} version={1} />);
    expect(markup).not.toContain('data-testid="work-rewrite-open"');
  });
});

describe("WorkRewritePanel", () => {
  const markup = render(
    <WorkRewritePanel entries={workEntries} version={1} onDraft={noop} onClose={noop} />,
  );

  it("uses a target selector without a kicker and disables entries without achievements", () => {
    // The old panel kicker moved under the input as the empty hint.
    expect(markup).not.toContain("どう書き直しますか");
    expect(markup).toContain("書き直す職歴");
    const select = markup.slice(
      markup.indexOf('data-testid="work-rewrite-target"'),
      markup.indexOf("</select>"),
    );
    // Select the first entry with rewriteable material by default.
    expect(select).toMatch(/<option[^>]*value="0"[^>]*selected=""/);
    // Entries without achievements cannot be rewritten.
    expect(select).toMatch(/<option[^>]*value="1"[^>]*disabled=""/);
    // Target labels identify the role by title, company, and period.
    expect(select).toContain("Engineer");
    expect(select).toContain("Acme Inc.");
  });

  it("shows three preset insertion buttons without aria-pressed or selection marks", () => {
    for (const key of ["concise", "resultsFirst", "addNumbers"]) {
      const chip = markup.match(
        new RegExp(`<button[^>]*data-testid="work-rewrite-preset-${key}"[^>]*>`),
      )?.[0];
      expect(chip).toBeDefined();
    }
    expect(markup).not.toContain("aria-pressed");
    expect(markup).not.toContain("✓");
    expect(markup).toContain('aria-label="定型の指示"');
    expect(markup).toContain("簡潔に");
    expect(markup).toContain("成果を先頭に");
    expect(markup).toContain("数字を足したい");
  });

  it("disables and outlines Request rewrite with linked emptyHint and Cancel when instructions are empty", () => {
    const run = markup.match(/<button[^>]*data-testid="work-rewrite-run"[^>]*>/)?.[0];
    expect(run).toBeDefined();
    expect(run).toContain('disabled=""');
    // Empty instruction keeps the run on the outline face; solid needs text.
    expect(run).not.toContain("bg-wire-solid");
    expect(markup).toContain('aria-describedby="work-rewrite-empty-hint"');
    expect(markup).toContain('data-testid="work-rewrite-empty-hint"');
    expect(markup).toContain("指示がないと変わりません");
    expect(markup).toContain(">書き直しを頼む</button>");
    expect(markup).toContain('data-testid="work-rewrite-cancel"');
    expect(markup).toContain(">やめる</button>");
    expect(markup).not.toContain('data-testid="work-rewrite-fact-ask"');
  });
});

describe("WorkRewriteDraftCard", () => {
  it("shows the rewrite, source note and three shared DraftActs controls from import review", () => {
    const markup = render(
      <WorkRewriteDraftCard
        draft={{ text: "Shorter text.", instruction: "Shorten" }}
        index={0}
        busy={false}
        onApply={noop}
        onEdit={noop}
        onDismiss={noop}
      />,
    );
    expect(markup).toContain('data-testid="work-rewrite-draft-0"');
    expect(markup).toContain("書き直し案: Shorter text.");
    expect(markup).toContain(
      "指示「Shorten」で書き直した下書きです。反映するまで元の文はそのままです",
    );
    // The SAME ops row as the import review — labels and testid scheme.
    expect(markup).toContain("そのまま反映");
    expect(markup).toContain("編集して反映");
    expect(markup).toContain("入れない");
    expect(markup).toContain('data-testid="import-apply-rewrite-0"');
    expect(markup).toContain('data-testid="import-edit-rewrite-0"');
    expect(markup).toContain('data-testid="import-dismiss-rewrite-0"');
  });
});

describe("WorkEntryForm prefillSummary", () => {
  it("prefills only achievements from the draft and preserves the remaining fields", () => {
    const markup = render(
      <WorkEntryForm
        initial={workEntries[0]}
        index={0}
        version={1}
        prefillSummary="Shorter text."
        onClose={noop}
      />,
    );
    expect(markup).toContain(">Shorter text.</textarea>");
    expect(markup).toMatch(/<input[^>]*data-testid="work-form-name-input"[^>]*value="Acme Inc."/);
  });
});

describe("FactAskCard", () => {
  it("shows the question, single-line input, Add fact disabled when empty and Later", () => {
    const markup = render(
      <FactAskCard
        question="The original text has no figure. Do you know the improvement rate?"
        busy={false}
        onAdd={noop}
        onLater={noop}
        testId="work-rewrite-fact-ask"
      />,
    );
    expect(markup).toContain('data-testid="work-rewrite-fact-ask"');
    expect(markup).toContain("Do you know the improvement rate?");
    expect(markup).toContain("あるなら、その場で1行");
    const add = markup.match(/<button[^>]*data-testid="work-rewrite-fact-ask-add"[^>]*>/)?.[0];
    expect(add).toBeDefined();
    expect(add).toContain('disabled=""');
    expect(markup).toContain(">この事実を足す</button>");
    expect(markup).toContain(">あとで</button>");
  });
});

describe("work rewrite pure helpers", () => {
  it("rewriteTargetLabel combines title, company and dates while omitting missing parts", () => {
    const t = jaTestInstance().t;
    expect(
      rewriteTargetLabel(t, {
        name: "Acme Inc.",
        position: "Engineer",
        startDate: "2020-04",
        provenance: "provided",
      }),
    ).toBe("Engineer・Acme Inc.・2020年4月〜現在");
    expect(
      rewriteTargetLabel(t, { name: "Beta", position: "Support", provenance: "provided" }),
    ).toBe("Support・Beta");
  });

  it("appendFactLine appends unchanged input on a new line or as the first line for empty achievements", () => {
    expect(appendFactLine("Existing achievement.", "Reduced p99 latency by 42%")).toBe(
      "Existing achievement.\nReduced p99 latency by 42%",
    );
    expect(appendFactLine(undefined, "First line")).toBe("First line");
    expect(appendFactLine("", "First line")).toBe("First line");
  });
});

describe("InstructedRewrite presets opt-in", () => {
  const control: RewriteControl = {
    busy: false,
    disabled: false,
    beautify: noop,
    instructed: noop,
  };

  it("shows unselected preset chips above instructions when import review opts in", () => {
    const markup = render(
      <InstructedRewrite
        control={control}
        testId="import-rewrite-k"
        presets={REWRITE_PRESET_KEYS}
      />,
    );
    for (const key of ["concise", "resultsFirst", "addNumbers"]) {
      expect(markup).toContain(`data-testid="import-rewrite-k-preset-${key}"`);
    }
    // Insert buttons carry no toggle state; the input alone holds the truth.
    expect(markup).not.toContain("aria-pressed");
    // The instruction input starts empty, so the run stays disabled.
    const run = markup.match(/<button[^>]*data-testid="import-rewrite-k-run"[^>]*>/)?.[0];
    expect(run).toContain('disabled=""');
  });

  it("omits chips without presets on all three employer RewriteHands views", () => {
    const markup = render(<InstructedRewrite control={control} testId="tell-rewrite" />);
    expect(markup).not.toContain("-preset-");
    expect(markup).toContain('data-testid="tell-rewrite-instruction"');
    expect(markup).toContain('data-testid="tell-rewrite-run"');
  });
});
