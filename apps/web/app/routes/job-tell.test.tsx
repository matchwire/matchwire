import type { JobBrief } from "@matchwire/schema";
import { JOB_POSTING_VERSION, jobPostingSchema } from "@matchwire/schema";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import type { Route } from "./+types/job-tell";
import JobTellPage from "./job-tell";

const JOB_ID = "00000000-0000-4000-8000-000000000077";

const POSTING = jobPostingSchema.parse({
  schemaVersion: JOB_POSTING_VERSION,
  title: "SRE",
  description: "Keep the service reliable",
  hiringOrganization: { name: "Acme Ltd." },
  jobLocation: "JP-13",
  baseSalary: { currency: "JPY", min: 8_000_000, max: 11_000_000, unit: "YEAR" },
  skillRequirements: [
    { name: "Kubernetes", necessity: "required" },
    { name: "Terraform", necessity: "preferred" },
  ],
});

const FIELDS = ["meetCriteria", "declineCriteria", "salaryLatitude", "talkingPoints"] as const;

interface OrgRowStub {
  id: string;
  field: (typeof FIELDS)[number];
  categoryLabel: string;
  text: string;
  state: "inherited" | "overridden" | "suppressed";
  overrideText: string | null;
  recheck: boolean;
}

function renderTell(overrides: {
  brief?: JobBrief | null;
  closed?: boolean;
  actionData?: Record<string, unknown>;
  orgRows?: OrgRowStub[];
}): string {
  const loaderData = {
    metaTitle: "Brief — matchwire",
    title: "SRE",
    posting: POSTING,
    published: !(overrides.closed ?? false),
    rawRequisitionState: (overrides.closed ?? false) ? ("closed" as const) : ("open" as const),
    hasConvertedHire: false,
    brief: overrides.brief ?? null,
    version: 0,
    closed: overrides.closed ?? false,
    orgRows: overrides.orgRows ?? [],
    draft: null,
  };
  const Stub = createRoutesStub([
    {
      path: "/jobs/:jobId/tell",
      Component: () => (
        <JobTellPage
          {...({
            loaderData,
            actionData: overrides.actionData,
            params: { jobId: JOB_ID },
          } as unknown as Route.ComponentProps)}
        />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={[`/jobs/${JOB_ID}/tell`]} />
    </I18nextProvider>,
  );
}

function expectCatalogWording(markup: string) {
  expect(markup).toContain("会う基準");
  expect(markup).toContain("どんな人なら会うと決めるかを書きます。");
  expect(markup).toContain("例: SREを監視ツールの運用と同義に考えている場合は見送り");
  expect(markup).toContain("年収の裁量");
  expect(markup).toContain("実際にいくらまで出せるかを、同僚に引き継ぐときの言葉で書きます。");
  expect(markup).toContain("この求人で特に語ること");
}

describe("open job editor", () => {
  it("renders four textareas, guidance, breadcrumbs and save without structured inputs", () => {
    const markup = renderTell({});
    for (const field of FIELDS) {
      expect(markup).toContain(`data-testid="tell-field-${field}"`);
    }
    expect(markup.match(/<textarea/g)).toHaveLength(4);
    expect(markup).not.toContain("<select");
    expect(markup).not.toContain('type="radio"');
    expect(markup).not.toContain('type="checkbox"');
    // The lead distinguishes criteria from staff notes and states who can see them.
    expect(markup).toContain("伝えること");
    expect(markup).toContain(
      "会う基準と見送る条件は、候補者の評価に使います。年収の裁量と特に語ることは、担当者が評価画面で確認できます。どの欄も候補者には公開されません。",
    );
    // The tab head is the map: h1 = job title, current location = agent instructions.
    expect(markup).toContain('data-testid="job-tabs-head"');
    expect(markup).toContain(`href="/jobs/${JOB_ID}"`);
    expect(markup).toContain("SRE");
    const active = markup.slice(markup.indexOf('data-testid="job-tab-tell"') - 400);
    expect(active.slice(0, active.indexOf('data-testid="job-tab-tell"'))).toContain(
      'aria-current="page"',
    );
    // Labels and placeholders retain the catalog wording.
    expectCatalogWording(markup);
    // The form has one explicit persistence action.
    expect(markup).toContain('data-testid="tell-save"');
    expect(markup).toContain("保存する");
  });

  it("prefills saved brief values", () => {
    const markup = renderTell({
      brief: {
        meetCriteria: "Experience operating distributed systems",
        declineCriteria: null,
        salaryLatitude: "Up to 9.5 million yen",
        talkingPoints: null,
      },
    });
    expect(markup).toContain("Experience operating distributed systems");
    expect(markup).toContain("Up to 9.5 million yen");
  });

  it("omits static success markup after moving save feedback to toasts", () => {
    const markup = renderTell({ actionData: { ok: true } });
    expect(markup).not.toContain('data-testid="tell-saved"');
    expect(markup).not.toContain("保存しました。");
  });

  it("preserves form values and reports prohibited wording in an error banner", () => {
    const markup = renderTell({
      brief: {
        meetCriteria: null,
        declineCriteria: "Decline applicants aged 35 or younger",
        salaryLatitude: null,
        talkingPoints: null,
      },
      actionData: {
        error:
          "Cannot save prohibited criteria. Decline criteria: age 35 or younger. Describe the applicant’s aptitude, ability, experience or working conditions instead.",
      },
    });
    expect(markup).toContain('data-testid="tell-error"');
    expect(markup).toContain("Cannot save prohibited criteria");
    // The refusal never blanks the workspace: the form and the writer's own
    // text stay in place for the rewrite (controlled state, no remount).
    expect(markup).toContain('data-testid="tell-field-declineCriteria"');
    expect(markup).toContain("Decline applicants aged 35 or younger");
    expect(markup).toContain('data-testid="tell-save"');
  });

  it("displays mapped refusals in an error banner", () => {
    const markup = renderTell({
      actionData: { error: "You cannot write notes for a closed job." },
    });
    expect(markup).toContain('data-testid="tell-error"');
    expect(markup).toContain("You cannot write notes for a closed job.");
  });
});

describe("job highlights rail", () => {
  it("summarizes occupation, salary, location and skills with a brief link and a 720px reading column", () => {
    const markup = renderTell({});
    expect(markup).toContain('data-testid="tell-essentials"');
    expect(markup).toContain("募集の要点");
    // The posting's effective values (the retired rail-posting card's read half).
    expect(markup).toContain("800万円〜1,100万円");
    expect(markup).toContain("Kubernetes");
    expect(markup).not.toContain("Terraform");
    expect(markup).toContain("東京都");
    expect(markup).toContain('data-testid="tell-essentials-brief-link"');
    expect(markup).toContain(`href="/jobs/${JOB_ID}/brief"`);
    // The vessel is the one page canvas with the writing column at reading width.
    expect(markup).toContain("max-w-shell");
    expect(markup).toContain("minmax(0,720px)");
  });
});

describe("closed job refusal", () => {
  it("shows only refusal and tabs without textareas or save", () => {
    const markup = renderTell({ closed: true });
    expect(markup).toContain('data-testid="tell-closed"');
    expect(markup).toContain("閉じた求人に伝えることは書けません。");
    // The tab head stays the map.
    expect(markup).toContain('data-testid="job-tabs-head"');
    // Refusal and form are mutually exclusive render paths.
    expect(markup).not.toContain("<textarea");
    expect(markup).not.toContain('data-testid="tell-save"');
    expect(markup).not.toContain("保存する");
  });
});

/**
 * Every editable field exposes quick and instructed rewrite controls with a
 * closed field ID. Empty instructions cannot run, and closed seats expose no
 * editing or rewrite form.
 */
describe("polishing and guided rewriting", () => {
  it("provides rewrite actions and instructions for all four job.tell fields", () => {
    const markup = renderTell({});
    for (const field of FIELDS) {
      expect(markup).toContain(`data-rewrite-field="job.tell.${field}"`);
      expect(markup).toContain(`data-testid="tell-rewrite-${field}-beautify"`);
      expect(markup).toContain(`data-testid="tell-rewrite-${field}-instruction"`);
      expect(markup).toContain(`data-testid="tell-rewrite-${field}-run"`);
    }
    // Rewrite controls share candidate-side accessible labeling and icon treatment.
    expect(markup).toContain('aria-label="matchwireに文章を整えてもらう"');
    expect(markup).toContain("整える");
    expect(markup).toContain("指示を添えて書き直させる");
  });

  it("disables both actions with blank text and instructions initially", () => {
    const markup = renderTell({});
    // Empty fields disable beautify, and empty instructions disable instructed rewrite.
    for (const field of FIELDS) {
      expect(markup).toMatch(
        new RegExp(`<button[^>]*" disabled=""[^>]*data-testid="tell-rewrite-${field}-beautify"`),
      );
      expect(markup).toMatch(
        new RegExp(`<button[^>]*" disabled=""[^>]*data-testid="tell-rewrite-${field}-run"`),
      );
    }
  });

  it("omits tools and form on closed jobs", () => {
    const markup = renderTell({ closed: true });
    expect(markup).not.toContain("data-rewrite-field");
    expect(markup).not.toContain("tell-rewrite-");
  });
});

function expectNeutralRecheckMark(markup: string, ROW_B: "00000000-0000-4000-9000-000000000012") {
  expect(markup).toContain(`data-testid="tell-org-recheck-${ROW_B}"`);
  expect(markup).toContain("全社既定が変わりました。");
  expect(markup).toContain(`href="/jobs/${JOB_ID}/brief"`);
  expect(markup).not.toContain("amber");
}

function expectTargetFieldBlocks(markup: string) {
  expect(markup).toContain('data-testid="tell-org-block-meetCriteria"');
  expect(markup).toContain('data-testid="tell-org-block-salaryLatitude"');
  expect(markup).toContain('data-testid="tell-org-block-talkingPoints"');
  expect(markup).not.toContain('data-testid="tell-org-block-declineCriteria"');
}

describe("organization default attribution", () => {
  const ROW_A = "00000000-0000-4000-9000-000000000011";
  const ROW_B = "00000000-0000-4000-9000-000000000012";
  const ROW_C = "00000000-0000-4000-9000-000000000013";
  const rows: OrgRowStub[] = [
    {
      id: ROW_A,
      field: "meetCriteria",
      categoryLabel: "Who to meet",
      text: "Meet self-starters",
      state: "inherited",
      overrideText: null,
      recheck: false,
    },
    {
      id: ROW_B,
      field: "salaryLatitude",
      categoryLabel: "Salary policy",
      text: "Up to 9 million yen",
      state: "overridden",
      overrideText: "Up to 12 million yen for this role",
      recheck: true,
    },
    {
      id: ROW_C,
      field: "talkingPoints",
      categoryLabel: "Phrases to avoid",
      text: "Pressure through comparisons",
      state: "suppressed",
      overrideText: null,
      recheck: false,
    },
  ];

  it("distinguishes inherited rows, overrides with reset and suppressed notes by test id", () => {
    const markup = renderTell({ orgRows: rows });
    // R11 semantics, once for the block, with the editor link.
    expect(markup).toContain(
      "全社の既定から継承した行です。会社の既定を変更しても、求人の作業場で変更を反映するまでは、以前の版で候補者を評価します。この求人だけ内容を変えるには「上書き」を選んでください。",
    );
    expect(markup).toContain('href="/company/tell"');
    // Inherited: quiet text + provenance label, override/suppress hands.
    expect(markup).toContain(`data-testid="tell-org-row-${ROW_A}"`);
    expect(markup).toContain("全社の既定");
    expect(markup).toContain(`data-testid="tell-org-override-${ROW_A}"`);
    expect(markup).toContain(`data-testid="tell-org-suppress-${ROW_A}"`);
    // Overridden: chip + the job's own text + back-to-inherited.
    expect(markup).toContain(`data-testid="tell-org-chip-${ROW_B}"`);
    expect(markup).toContain("上書き中");
    expect(markup).toContain("Up to 12 million yen for this role");
    expect(markup).toContain(`data-testid="tell-org-revert-${ROW_B}"`);
    // Suppressed: the R11 sentence and the revert hand.
    expect(markup).toContain("この求人では適用しませんが、全社側には残ります");
    expect(markup).toContain(`data-testid="tell-org-revert-${ROW_C}"`);
    // The recheck mark is neutral and links to the workspace, never a verdict here.
    expectNeutralRecheckMark(markup, ROW_B);
    // Rows sit inside their target field's block.
    expectTargetFieldBlocks(markup);
  });

  it("shows only the standard four fields without organization defaults", () => {
    const markup = renderTell({});
    expect(markup).not.toContain("tell-org-block-");
    expect(markup).not.toContain('data-testid="tell-org-semantics"');
  });
});
