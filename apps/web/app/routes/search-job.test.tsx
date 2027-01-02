import { jobPostingSchema, JOB_POSTING_VERSION, publicJobPostingView } from "@matchwire/schema";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { parseFragment } from "parse5";
import { createRoutesStub } from "react-router";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { localeTestInstance } from "../i18n/test-instance";
import { AMBER_BUTTON_CLASSES } from "../components/ui/button";
import enDecisions from "../locales/en/decisions.json";
import enIntent from "../locales/en/intent.json";
import enJobs from "../locales/en/jobs.json";
import enSearch from "../locales/en/search.json";
import jaIntent from "../locales/ja/intent.json";
import jaJobs from "../locales/ja/jobs.json";
import jaSearch from "../locales/ja/search.json";
import zhHansIntent from "../locales/zh-Hans/intent.json";
import zhHansJobs from "../locales/zh-Hans/jobs.json";
import zhHantIntent from "../locales/zh-Hant/intent.json";
import zhHantJobs from "../locales/zh-Hant/jobs.json";
import {
  attr,
  byTestId,
  childElements,
  childTags,
  elements,
  headingBoxTexts,
  parentOfTestId,
  tagsBesideTitle,
  texts,
} from "../testing/markup-tree";
import type { Route } from "./+types/search-job";
import SearchJobPage from "./search-job";

/**
 * Static route tests cover navigation context, action states, intent controls,
 * preference fit, company information, skill axes, and related public jobs.
 * Database read-through is covered by the server integration suite.
 */

const JOB_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_JOB_ID = "33333333-3333-4333-8333-333333333333";
const THREAD_ID = "44444444-4444-4444-8444-444444444444";
const CANDIDACY_ID = "55555555-5555-4555-8555-555555555555";
const DECISION_REF = "66666666-6666-4666-8666-666666666666";

const posting = jobPostingSchema.parse({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Platform Engineer",
  description: "Build data infrastructure with TypeScript.",
  hiringOrganization: { name: "Acme Ltd." },
});

const SEARCH_FROM = { value: "search" as const, backHref: "/search", carry: "" };

const baseData = {
  metaTitle: "Platform Engineer — matchwire",
  jobId: JOB_ID,
  posting,
  publishedAt: new Date().toISOString(),
  mine: {},
  mutual: false,
  note: null as string | null,
  standing: null as {
    draft: string | null;
    origin: "round" | "proposal";
    proposalOfferedAt: Date | null;
  } | null,
  outreachDraft: null as string | null,
  fit: null,
  candidacy: null,
  companyIntro: null as string | null,
  frameProfile: {},
  otherJobs: [] as unknown[],
  threadId: null as string | null,
  interestPreview: { name: "opens", email: "private", phone: "unavailable", documents: [] },
  from: SEARCH_FROM,
};

function renderJob(
  loaderData: Record<string, unknown>,
  actionData?: Record<string, unknown>,
  locale: "en" | "ja" = "ja",
): string {
  const Stub = createRoutesStub([
    {
      path: "/search/:jobId",
      Component: () => (
        <SearchJobPage {...({ loaderData, actionData } as unknown as Route.ComponentProps)} />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={localeTestInstance(locale)}>
      <Stub initialEntries={[`/search/${JOB_ID}`]} />
    </I18nextProvider>,
  );
}

/** The text of the verdict node carrying `data-testid="<id>"` (the whole node, so a positive verdict never matches inside its negation). */
function verdictText(markup: string, id: string): string | undefined {
  return markup.match(new RegExp(`data-testid="${id}"[^>]*>([^<]*)<`))?.[1];
}

describe("/search/:jobId locale-aware list separators", () => {
  const occupation = (label: string, ordinal: number) => ({
    id: `00000000-0000-4000-8000-00000000000${ordinal}`,
    name: label,
  });

  it("shows occupations on the employer side of the comparison and social insurance on the public conditions card with locale-specific separators", () => {
    const localizedPosting = jobPostingSchema.parse({
      ...posting,
      occupations: [occupation("Backend Engineer", 1), occupation("Designer", 2)],
      laborConditions: {
        socialInsurance: ["health_insurance", "employees_pension"],
      },
    });
    const ja = renderJob({ ...baseData, posting: localizedPosting });
    const en = renderJob({ ...baseData, posting: localizedPosting }, undefined, "en");
    // The job's occupations have no row of their own any more: the
    // comparison’s “The job” line is the only place that names them.
    expect(ja).toContain("Backend Engineer・Designer");
    expect(ja.match(/>職種</g)).toHaveLength(1);
    expect(ja).not.toContain(
      'data-testid="posting-facts"><span data-testid="posting-org">Acme Ltd.</span><span class="inline-flex',
    );
    expect(ja).toContain(
      'data-testid="public-job-condition-social_insurance">健康保険・厚生年金</dd>',
    );
    expect(en).toContain("Backend Engineer, Designer");
    // Complete English catalog entries keep labels and separators in one language.
    expect(en).toContain(
      'data-testid="public-job-condition-social_insurance">Health insurance / Employees&#x27; pension</dd>',
    );
  });

  it("renders a single occupation and insurance without an extra separator", () => {
    const localizedPosting = jobPostingSchema.parse({
      ...posting,
      occupations: [occupation("Backend Engineer", 1)],
      laborConditions: { socialInsurance: ["health_insurance"] },
    });
    for (const locale of ["ja", "en"] as const) {
      const markup = renderJob({ ...baseData, posting: localizedPosting }, undefined, locale);
      expect(markup).toContain(">Backend Engineer<");
      expect(markup).not.toContain("Backend Engineer・");
      expect(markup).not.toContain("Backend Engineer, ");
      expect(markup).not.toContain("健康保険・");
      expect(markup).not.toContain("Health insurance /");
    }
  });
});

describe("/search/:jobId public requirements card", () => {
  it("a posting with skillRequirements shows required and preferred skills on the public card without the flat mirror", () => {
    const twoAxis = jobPostingSchema.parse({
      ...posting,
      skills: ["TypeScript", "PostgreSQL", "Terraform"],
      skillRequirements: [
        { name: "TypeScript", necessity: "required" },
        { name: "PostgreSQL", necessity: "required" },
        { name: "Terraform", necessity: "preferred" },
      ],
    });
    const markup = renderJob({ ...baseData, posting: twoAxis });
    expect(markup).toContain('data-testid="public-job-requirements"');
    expect(markup).toContain(">応募要件</h2>");
    expect(markup).toContain(
      'data-testid="public-job-skills-required">必須: TypeScript・PostgreSQL</p>',
    );
    expect(markup).toContain('data-testid="public-job-skills-preferred">歓迎: Terraform</p>');
    // The candidate view omits the duplicate required-skills label and flat list.
    expect(markup).not.toContain("必須スキル");
    expect(markup).not.toContain(">スキル<");
    expect(markup).not.toContain("TypeScript・PostgreSQL・Terraform");
  });

  it("one-sided skillRequirements renders only the populated line", () => {
    const requiredOnly = jobPostingSchema.parse({
      ...posting,
      skillRequirements: [{ name: "Go", necessity: "required" }],
    });
    const markup = renderJob({ ...baseData, posting: requiredOnly });
    expect(markup).toContain("必須: Go");
    expect(markup).not.toContain('data-testid="public-job-skills-preferred"');

    const preferredOnly = jobPostingSchema.parse({
      ...posting,
      skillRequirements: [{ name: "Rust", necessity: "preferred" }],
    });
    const preferredMarkup = renderJob({ ...baseData, posting: preferredOnly });
    expect(preferredMarkup).toContain("歓迎: Rust");
    expect(preferredMarkup).not.toContain('data-testid="public-job-skills-required"');
  });

  it("a legacy posting (flat skills only) draws no requirements card — the public face's own rule", () => {
    const legacy = jobPostingSchema.parse({
      ...posting,
      skills: ["Kubernetes", "Terraform"],
    });
    const markup = renderJob({ ...baseData, posting: legacy });
    expect(markup).not.toContain('data-testid="public-job-requirements"');
    expect(markup).not.toContain("Kubernetes・Terraform");
    expect(markup).not.toContain("応募要件");
  });
});

describe("/search/:jobId document requirements", () => {
  const declared = jobPostingSchema.parse({
    ...posting,
    materialRequirements: [
      { kind: "work_history", stage: "match", necessity: "required" },
      {
        kind: "portfolio",
        detail: "Work samples from the last two years",
        stage: "scheduling",
        necessity: "optional",
      },
      {
        kind: "other",
        detail: "Reference letter",
        stage: "interview_passed",
        necessity: "required",
      },
    ],
  });

  it("shows declared document types, details, stage chips, required status and one explanatory sentence", () => {
    const markup = renderJob({ ...baseData, posting: declared });
    expect(markup).toContain('data-testid="posting-materials"');
    expect(markup).toContain(">提出書類</h2>");
    // Row 0: kind only, stage chip, necessity text.
    expect(markup).toContain(">職務経歴書<");
    expect(markup).toContain(">両想い後<");
    // Row 1: detail rides the shared parenthetical.
    expect(markup).toContain("ポートフォリオ（Work samples from the last two years）");
    expect(markup).toContain(">日程調整開始後<");
    expect(markup).toContain(">任意<");
    // Row 2: other is named by its detail.
    expect(markup).toContain("その他（Reference letter）");
    expect(markup).toContain(">面接通過後<");
    expect(markup).toContain(">必須<");
    // The one closing note, in the candidate's own response vocabulary.
    expect(markup).toContain('data-testid="posting-materials-note"');
    expect(markup).toContain(
      "自動で応じる設定の段階より早い共有リクエストには、その時点で承認をお願いします",
    );
  });

  it("uses a quiet Chip for the stage without amber or state-machine styling", () => {
    const markup = renderJob({ ...baseData, posting: declared });
    const stageChip = markup.slice(
      markup.indexOf('data-testid="posting-material-stage-0"'),
      markup.indexOf('data-testid="posting-material-1"'),
    );
    expect(stageChip).not.toContain("amber");
  });

  it("omits the section and note without a declaration", () => {
    const markup = renderJob(baseData);
    expect(markup).not.toContain('data-testid="posting-materials"');
    expect(markup).not.toContain("提出書類");
    expect(markup).not.toContain(
      "自動で応じる設定の段階より早い共有リクエストには、その時点で承認をお願いします",
    );
  });

  it("orders company copy, conditions, candidate-only documents after the main content, then other jobs", () => {
    const withConditions = jobPostingSchema.parse({
      ...declared,
      laborConditions: { placeOfWork: "Tokyo headquarters" },
    });
    const markup = renderJob({
      ...baseData,
      posting: withConditions,
      otherJobs: [
        {
          jobId: OTHER_JOB_ID,
          orgName: "Acme Ltd.",
          publishedAt: new Date().toISOString(),
          facts: { title: "Data Engineer", summary: null, occupations: [], published: true },
        },
      ],
      from: { value: "eng", backHref: `/engagements/${JOB_ID}`, carry: `?from=eng&e=${JOB_ID}` },
    });
    const description = markup.indexOf('data-testid="posting-description"');
    const conditions = markup.indexOf('data-testid="public-job-conditions"');
    const materials = markup.indexOf('data-testid="posting-materials"');
    const others = markup.indexOf('data-testid="other-postings"');
    expect(description).toBeGreaterThan(-1);
    expect(conditions).toBeGreaterThan(description);
    expect(materials).toBeGreaterThan(conditions);
    expect(others).toBeGreaterThan(materials);
    // The materials card keeps the body's own `#materials` anchor.
    expect(markup).toContain('id="materials" data-testid="posting-materials"');
    // The carried context still rides the other-posting links.
    expect(markup).toContain(`href="/search/${OTHER_JOB_ID}?from=eng&amp;e=${JOB_ID}"`);
    // The retired candidate-only lists are gone.
    expect(markup).not.toContain('data-testid="labor-conditions"');
    expect(markup).not.toContain("労働条件");
  });
});

describe("/search/:jobId about the company", () => {
  it("renders the optional block between the summary and the job posting <dl>", () => {
    const intro = "### About us\nOur small team simplifies order processing.";
    const markup = renderJob({ ...baseData, companyIntro: intro });
    expect(markup).toContain('data-testid="posting-company-about"');
    expect(markup).toContain("会社について");
    expect(markup).toContain("Our small team simplifies order processing.");
    // Body order is the company's words, the company introduction, then the
    // public conditions card; the card keeps the body's own `#company` anchor.
    const description = markup.indexOf('data-testid="posting-description"');
    const about = markup.indexOf('data-testid="posting-company-about"');
    const conditions = markup.indexOf('data-testid="public-job-conditions"');
    expect(description).toBeGreaterThan(-1);
    expect(about).toBeGreaterThan(description);
    expect(conditions).toBeGreaterThan(about);
    expect(markup).toContain('id="company" data-testid="posting-company-about"');
    // Company copy uses the shared Markdown renderer.
    expect(markup).toContain("About us</h3>");
    expect(markup).not.toContain("### About us");
  });

  it("omits the block entirely when the organization has no intro (no empty heading)", () => {
    const markup = renderJob(baseData);
    expect(markup).not.toContain('data-testid="posting-company-about"');
    expect(markup).not.toContain("会社について");
  });
});

describe("/search/:jobId actions by application status", () => {
  it("before applying, shows only interest and the star with one <form>, no apply test IDs and no in-progress state", () => {
    const markup = renderJob(baseData);
    // One prefix pins the whole retired family at once: apply, apply-confirm,
    // apply-draft-*, apply-materials*, apply-recorded, apply-undo.
    expect(markup).not.toContain('data-testid="apply');
    expect(markup).not.toContain('data-testid="in-progress"');
    expect(markup).not.toContain("選考へ進む");
    expect(markup).toContain('data-testid="job-star"');
    expect(markup).toContain('data-testid="verb-interested"');
    // The star writes through its own fetcher, never a form: the interest hand is the one form.
    expect(markup.match(/<form\b/g)).toHaveLength(1);
    // The hands open the card themselves: no lead block, no divider above
    // (the divider's own class run, so a chip's border-transparent cannot
    // satisfy or spoil the pin).
    expect(markup).not.toContain("border-border-soft border-t pt-4");
  });

  it("an active application shows a direct engagement link and omits the apply button from the DOM", () => {
    const markup = renderJob({
      ...baseData,
      candidacy: { candidacyId: CANDIDACY_ID, state: "applied", active: true },
      threadId: THREAD_ID,
    });
    expect(markup).not.toContain('data-testid="apply"');
    expect(markup).toContain('data-testid="in-progress"');
    // The posting links directly to the engagement instead of a redirecting candidacy URL.
    expect(markup).toContain(`href="/engagements/${JOB_ID}"`);
    expect(markup).toContain('data-testid="applied-link"');
    expect(markup).toContain(`href="/conversations/${THREAD_ID}"`);
    expect(markup).toContain('data-testid="open-thread"');
    // The private mark remains available during an active candidacy, below
    // the lead block's divider.
    expect(markup).toContain('data-testid="job-star"');
    expect(markup).toContain("mt-4 border-border-soft border-t pt-4");
  });

  it("hides the conversation link without a thread even for an active application", () => {
    const markup = renderJob({
      ...baseData,
      candidacy: { candidacyId: CANDIDACY_ID, state: "applied", active: true },
    });
    expect(markup).not.toContain('data-testid="open-thread"');
  });

  it("shows the automatically opened mutual conversation when a thread exists without a candidacy (ADR-0142)", () => {
    const markup = renderJob({
      ...baseData,
      candidacy: null,
      threadId: THREAD_ID,
    });
    // No candidacy: the conversation door leads the card, above the two
    // hands — thread presence alone opens it.
    expect(markup).toContain(`href="/conversations/${THREAD_ID}"`);
    expect(markup).toContain('data-testid="open-thread"');
    expect(markup).not.toContain('data-testid="in-progress"');
    expect(markup).not.toContain('data-testid="apply');
    // The door is a lead block: the hands sit below its divider.
    expect(markup).toContain("mt-4 border-border-soft border-t pt-4");
    expect(markup).toContain('data-testid="verb-interested"');
  });
});

describe("/search/:jobId decision grid", () => {
  it("pins the 941px layout, 300px minimum rail, rail-first order and exact container width token", () => {
    const markup = renderJob(baseData);
    expect(markup).toContain("--decision-cols:minmax(0,2fr) minmax(300px,1fr)");
    expect(markup).toContain("min-[941px]:grid-cols-(--decision-cols)");
    expect(markup).toContain("order-first");
    expect(markup).toContain("min-[941px]:order-last");
    expect(markup).toContain('data-testid="posting-body"');
    // The page width rides the container tokens, not an inline px: the canonical
    // The candidate-wide two-layer frame (§2) puts max-w-shell on both the
    // outer <main> and the inner canvas, with no style bridge on the frame.
    const mainTag = markup.slice(
      markup.indexOf("<main"),
      markup.indexOf(">", markup.indexOf("<main")),
    );
    expect(mainTag).toContain("max-w-shell");
    expect(mainTag).not.toContain("style=");
    expect(markup).toContain('class="mx-auto w-full max-w-shell space-y-4"');
    expect(markup).not.toContain("max-w-decision");
  });
});

function expectMatchPage(outside: string) {
  expect(outside).toContain('data-testid="posting-match-chip"');
  expect(/<button[^>]*data-testid="verb-interested"[^>]*>/.exec(outside)?.[0]).toContain(
    AMBER_BUTTON_CLASSES[0],
  );
  expect(outside).toContain('data-testid="verb-pass-match"');
}

function expectStrongVerbKeepsWord() {
  const both = renderJob({ ...baseData, mine: { strong: "interested", weak: "saved" } });
  const verb = /<span[^>]*data-testid="my-verb"[^>]*>[^<]*/.exec(both)?.[0] ?? "";
  expect(verb).toContain("興味あり");
  expect(verb).not.toContain("保存");
}

describe("/search/:jobId intent actions", () => {
  it("self-discovered jobs show an editor, one draft button when empty, a hint, outlined interest with consequences and a star row, without rewrite, pass or chips", () => {
    const markup = renderJob(baseData);
    // The private mark is a star with its word in the title row (D-153) —
    // the text button and its sentence are retired, and the button names
    // its next operation instead of toggling (no `aria-pressed`).
    const star = /<button[^>]*data-testid="job-star"[^>]*>/.exec(markup)?.[0] ?? "";
    expect(star).not.toContain("aria-pressed");
    expect(star).toContain('aria-label="気になる"');
    expect(star).toContain('data-saved="false"');
    expect(
      /<button[^>]*data-testid="job-star"[^>]*>[\s\S]*?<\/button>/.exec(markup)?.[0],
    ).toContain("</svg>気になる</button>");
    expect(markup).toContain("自分だけの印。相手には伝わりません");
    expect(markup).not.toContain('data-testid="verb-saved"');
    expect(markup).not.toContain("相手には伝わらず、自分の記録にだけ残ります。");
    // The note box and its ONE pill (D-115): the box is empty, so the pill
    // offers to draft a note for the named company. There is no “Rewrite” action.
    expect(markup).toContain('data-testid="posting-note"');
    expect(markup).toContain('aria-label="Acme Ltd.への一言"');
    expect(markup).toContain("></textarea>");
    const pill = /<button[^>]*data-testid="posting-polish"[^>]*>/.exec(markup)?.[0] ?? "";
    expect(pill).toContain('data-mode="draft"');
    expect(pill).toContain('aria-label="matchwireにAcme Ltd.への一言の下書きを作ってもらう"');
    expect(markup).toContain("下書きを作る");
    expect(markup).not.toContain('data-testid="posting-redraft"');
    expect(markup).not.toContain("書き直す");
    // No note under the box (D-144); the consequence line under the hand stays.
    expect(markup).not.toContain("この一言は、両想いの前に会社が読みます。");
    const interested = /<button[^>]*data-testid="verb-interested"[^>]*>/.exec(markup)?.[0] ?? "";
    expect(interested).not.toContain(AMBER_BUTTON_CLASSES[0]);
    expect(markup).toContain("興味ありを伝える");
    expect(markup).toContain("相手に伝わります。");
    expect(markup).not.toContain('data-testid="verb-pass-match"');
    expect(markup).not.toContain('data-testid="posting-match-chip"');
    // No reader exists for a negative response, so the button is absent from
    // the DOM even though the verb remains in the contract and MCP surface.
    expect(markup).not.toContain('data-testid="verb-pass"');
    expect(markup).not.toContain('value="not_interested"');
    // The star stands in the title row (the header's actions slot): after the
    // title, before the rail's hands.
    expect(markup.indexOf('data-testid="posting-title"')).toBeLessThan(
      markup.indexOf('data-testid="job-star"'),
    );
    expect(markup.indexOf('data-testid="job-star"')).toBeLessThan(
      markup.indexOf('data-testid="verb-interested"'),
    );
  });

  it("prefills from the card draft, own draft or empty text, excludes nightly application text and ignores outreach drafts with an open card", () => {
    const assessment = {
      verdicts: {
        occupation: "no_condition",
        location: "no_condition",
        salary: "no_condition",
        workstyle: "no_condition",
      },
      claims: [],
      gaps: [],
      unanswered: [],
    };
    const outreachDraft = "Your instrumentation work prompted me to get in touch.";
    // The kept draft is the found job's text; the nightly row is not a step.
    const kept = renderJob({ ...baseData, outreachDraft, assessment });
    expect(kept).toContain(`${outreachDraft}</textarea>`);
    // No kept draft: an empty box, whatever the nightly row holds.
    expect(renderJob({ ...baseData, outreachDraft: null })).toContain("></textarea>");
    expect(renderJob({ ...baseData, outreachDraft: null, assessment })).toContain("></textarea>");
    // While a card stands the box is the card's — never the reaching-out tone.
    const card = renderJob({
      ...baseData,
      outreachDraft,
      standing: {
        draft: "I am interested in your infrastructure renewal.",
        origin: "round",
        proposalOfferedAt: null,
      },
    });
    expect(card).toContain("I am interested in your infrastructure renewal.</textarea>");
    expect(card).not.toContain(outreachDraft);
    // A card with no draft yet opens empty: never the kept reaching-out
    // draft, never the nightly application draft.
    const bare = renderJob({
      ...baseData,
      outreachDraft,
      standing: { draft: null, origin: "round", proposalOfferedAt: null },
      assessment,
    });
    expect(bare).toContain("></textarea>");
    expect(bare).not.toContain(outreachDraft);
  });

  it("the action panel starts with a new proposal chip inside the batch, a standard proposal chip outside it and no chip without a proposal", () => {
    // A date outside the current year is shown with its year.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-03-06T03:00:00.000Z") });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const offeredAt = new Date("2026-03-05T03:00:00.000Z");
    const chipOf = (markup: string) =>
      /<span[^>]*data-testid="posting-proposal-chip"[^>]*>(.*?)<\/span>\s*<\/p>/.exec(
        markup,
      )?.[1] ?? null;
    const arrived = renderJob({
      ...baseData,
      standing: { draft: null, origin: "round", proposalOfferedAt: offeredAt },
    });
    expect(chipOf(arrived)).toContain("会社から提案が届きました・3/5");
    const outside = renderJob({
      ...baseData,
      standing: { draft: null, origin: "proposal", proposalOfferedAt: offeredAt },
    });
    expect(chipOf(outside)).toContain("会社からの提案・3/5");
    // The proposed job's page is the match's own page: the headline chip, the amber hand, the pass.
    expectMatchPage(outside);
    // The chip leads the box: before the note box and the hands.
    expect(outside.indexOf('data-testid="posting-proposal-chip"')).toBeLessThan(
      outside.indexOf('data-testid="posting-note"'),
    );
    const plain = renderJob({
      ...baseData,
      standing: { draft: null, origin: "round", proposalOfferedAt: null },
    });
    expect(plain).not.toContain('data-testid="posting-proposal-chip"');
  });

  it("active and mutual interest hide the draft editor and its button", () => {
    for (const mutual of [false, true]) {
      const markup = renderJob({
        ...baseData,
        mine: { strong: "interested" },
        mutual,
        outreachDraft: "Previous draft",
      });
      expect(markup).not.toContain('id="posting-application"');
      expect(markup).not.toContain('data-testid="posting-note"');
      expect(markup).not.toContain('data-testid="posting-polish"');
      expect(markup).not.toContain("Previous draft");
    }
  });

  it("matched jobs show a heading chip, prefilled editor, one polish button for existing text, hint, amber interest button and pass", () => {
    const markup = renderJob({
      ...baseData,
      standing: {
        draft: "I am interested in your infrastructure renewal.",
        origin: "round",
        proposalOfferedAt: null,
      },
    });
    expect(markup).toContain('data-testid="posting-match-chip"');
    expect(markup).toContain(`>${jaSearch.job.matchChip}<`);
    expect(markup).toContain("I am interested in your infrastructure renewal.</textarea>");
    const pill = /<button[^>]*data-testid="posting-polish"[^>]*>/.exec(markup)?.[0] ?? "";
    expect(pill).toContain('data-mode="polish"');
    expect(pill).toContain('aria-label="matchwireに文章を整えてもらう"');
    expect(markup).toContain("整える");
    expect(markup).not.toContain('data-testid="posting-redraft"');
    expect(markup).not.toContain("書き直す");
    expect(markup).not.toContain("下書きを作る");
    const interested = /<button[^>]*data-testid="verb-interested"[^>]*>/.exec(markup)?.[0] ?? "";
    expect(interested).toContain(AMBER_BUTTON_CLASSES[0]);
    expect(markup).toContain('data-testid="verb-pass-match"');
    expect(markup).toContain('name="_action" value="pass-match"');
    const pass = /<button[^>]*data-testid="verb-pass-match"[^>]*>/.exec(markup)?.[0] ?? "";
    expect(pass).not.toContain(AMBER_BUTTON_CLASSES[0]);
    expect(markup.match(/<form\b/g)).toHaveLength(2);
  });

  it("after responding, my-verb shows interest and quotes the sent note", () => {
    const markup = renderJob({
      ...baseData,
      mine: { strong: "interested" },
      note: "I am interested in your infrastructure renewal.",
    });
    const verb = /<span[^>]*data-testid="my-verb"[^>]*>[^<]*/.exec(markup)?.[0] ?? "";
    expect(verb).toContain("興味あり");
    expect(verb).not.toContain("気になる");
    expect(markup).toContain('data-testid="my-note"');
    expect(markup).toContain("送った一言");
    expect(markup).toContain("I am interested in your infrastructure renewal.</span>");
    // Without a note, no quote.
    expect(renderJob({ ...baseData, mine: { strong: "interested" } })).not.toContain(
      'data-testid="my-note"',
    );
  });

  it("interest consequences mention name disclosure on mutual interest only under the default policy", () => {
    // Every road to a mutual keeps the person's own screen naming the
    // disclosure — the interest verb can complete the pair.
    const named = renderJob(baseData);
    expect(named).toContain("相手に伝わります。両想いになったら氏名が開示されます。");
    const deferred = renderJob({
      ...baseData,
      interestPreview: { ...baseData.interestPreview, name: "private" },
    });
    expect(deferred).toContain("相手に伝わります。");
    expect(deferred).not.toContain("両想いになったら氏名が開示されます");
  });

  it("interest consequences consult records first and omit disclosure for people already granted or denied access", () => {
    for (const name of ["open", "stopped"] as const) {
      const markup = renderJob({
        ...baseData,
        interestPreview: { ...baseData.interestPreview, name },
      });
      expect(markup).toContain("相手に伝わります。");
      expect(markup).not.toContain("両想いになったら氏名が開示されます");
    }
    expect(renderJob({ ...baseData, interestPreview: baseData.interestPreview })).toContain(
      "相手に伝わります。両想いになったら氏名が開示されます。",
    );
  });

  it("saved state shows only a filled undo star named Undo save, without a note or saved chip (D-153)", () => {
    const markup = renderJob({ ...baseData, mine: { weak: "saved" } });
    const star = /<button[^>]*data-testid="job-star"[^>]*>/.exec(markup)?.[0] ?? "";
    expect(star).not.toContain("aria-pressed");
    expect(star).toContain('aria-label="気になるを取り消す"');
    expect(star).not.toContain("text-star");
    const element =
      /<button[^>]*data-testid="job-star"[^>]*>[\s\S]*?<\/button>/.exec(markup)?.[0] ?? "";
    expect(element).toMatch(/<svg[^>]*text-star/);
    expect(element).toContain('fill="currentColor"');
    expect(element).toContain("</svg>取り消す</button>");
    expect(markup).toContain('data-saved="true"');
    expect(markup).not.toContain("気になるを外す");
    expect(markup).not.toContain("saved-note");
    expect(markup).not.toContain('href="/search?tab=interests"');
    expect(markup).not.toContain("に残っています");
    // The one line stays private: the tooltip and the sr-only line, and no
    // visible note in the rail (D-153 retires the rail's star and its note).
    expect(markup.match(/自分だけの印。相手には伝わりません/g)).toHaveLength(2);
    // Saving a job alone no longer shows a “Save” status chip in the rail.
    expect(markup).not.toContain('data-testid="my-verb"');
    expect(markup).not.toContain(">保存<");
    expectStrongVerbKeepsWord();
  });

  it("active interest replaces the editor, primary button and consequences with outlined withdrawal below the chip and quote, mutual interest hides actions and unset or withdrawn restores the primary button", () => {
    const standingInterest = renderJob({
      ...baseData,
      mine: { strong: "interested" },
      note: "I am interested in your infrastructure renewal.",
    });
    expect(standingInterest).toContain('data-testid="verb-withdraw-interest"');
    expect(standingInterest).toContain('name="_action" value="undo-interest"');
    expect(standingInterest).toContain(`>${jaSearch.job.withdrawInterest}<`);
    expect(standingInterest).not.toContain('data-testid="verb-interested"');
    expect(standingInterest).not.toContain('data-testid="posting-note"');
    expect(standingInterest).not.toContain(jaSearch.job.interestedConsequence);
    expect(standingInterest).not.toContain(jaSearch.job.interestedConsequenceMutualOpens);
    // The hand is the outline secondary, never amber, and it follows the quote.
    const withdraw =
      /<button[^>]*data-testid="verb-withdraw-interest"[^>]*>/.exec(standingInterest)?.[0] ?? "";
    expect(withdraw).not.toContain(AMBER_BUTTON_CLASSES[0]);
    expect(standingInterest.indexOf('data-testid="my-note"')).toBeLessThan(
      standingInterest.indexOf('data-testid="verb-withdraw-interest"'),
    );

    const mutual = renderJob({ ...baseData, mine: { strong: "interested" }, mutual: true });
    expect(mutual).not.toContain('data-testid="verb-withdraw-interest"');
    expect(mutual).not.toContain('data-testid="verb-interested"');
    expect(mutual).not.toContain('data-testid="posting-note"');
    expect(mutual).toContain('data-testid="mutual-badge"');

    for (const mine of [{}, { strong: "withdrawn" }]) {
      const today = renderJob({ ...baseData, mine });
      expect(today).toContain('data-testid="verb-interested"');
      expect(today).toContain('data-testid="posting-note"');
      expect(today).not.toContain('data-testid="verb-withdraw-interest"');
    }
  });

  it("after a withdrawal shows the chat, the chips, the sent note, the box and one button in that order", () => {
    const markup = renderJob(
      {
        ...baseData,
        mine: { strong: "interested" },
        mutual: true,
        canRenew: true,
        note: "I like your roadmap.",
        candidacy: { candidacyId: CANDIDACY_ID, state: "withdrawn", active: false },
        threadId: THREAD_ID,
      },
      undefined,
      "en",
    );
    const order = [
      'id="posting-application"',
      'data-testid="open-thread"',
      'data-testid="my-verb"',
      'data-testid="mutual-badge"',
      'data-testid="my-withdrawn-selection"',
      'data-testid="my-note"',
      'data-testid="posting-note"',
      'data-testid="verb-interested"',
    ].map((mark) => markup.indexOf(mark));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    const wording = texts(parseFragment(markup)).join(" ");
    expect(wording).toContain(enDecisions.preview.renewal.replace("{company}", "Acme Ltd."));
    expect(wording).toContain(enSearch.job.tellInterestedAgain);
    expect(wording).toContain(enSearch.job.interestedAgainConsequenceOpens);
    expect(wording).not.toContain(enSearch.job.interestedConsequenceMutualOpens);
    expect(markup).not.toContain('data-testid="verb-withdraw-interest"');
    const button = /<button[^>]*data-testid="verb-interested"[^>]*>/.exec(markup)?.[0] ?? "";
    expect(button).not.toContain(AMBER_BUTTON_CLASSES[0]);
    expect(button).toContain('aria-describedby="posting-application"');
  });

  it("after a withdrawal says that the name opens only when it does", () => {
    for (const name of ["open", "private", "stopped"]) {
      const markup = renderJob({
        ...baseData,
        mine: { strong: "interested" },
        mutual: true,
        canRenew: true,
        interestPreview: { ...baseData.interestPreview, name },
      });
      expect(markup).toContain(jaSearch.job.interestedConsequence);
      expect(markup).not.toContain(jaSearch.job.interestedAgainConsequenceOpens);
    }
  });

  it("after a withdrawal words the name, contact and chat lines for this act, not for a mutual interest to come", () => {
    const renewing = { ...baseData, mine: { strong: "interested" }, mutual: true, canRenew: true };
    const { preview } = enDecisions;
    for (const [email, phone, line] of [
      ["opens", "opens", preview.renewalShareBoth],
      ["opens", "private", preview.renewalShareEmail],
      ["private", "opens", preview.renewalSharePhone],
    ] as const) {
      const interestPreview = { ...baseData.interestPreview, email, phone };
      const wording = texts(
        parseFragment(renderJob({ ...renewing, interestPreview }, undefined, "en")),
      ).join(" ");
      expect(wording).toContain(line);
      expect(wording).toContain(preview.access.opensOnRenewal);
      expect(wording).toContain(preview.renewalChat);
      expect(wording).toContain(preview.renewalConditions);
      for (const first of [
        preview.shareBoth,
        preview.shareEmail,
        preview.sharePhone,
        preview.access.opens,
        preview.chat,
        preview.conditions,
      ]) {
        expect(wording).not.toContain(first);
      }
    }
  });

  it("offers nothing on a mutual pair that cannot renew, whatever record stands", () => {
    for (const candidacy of [null, "withdrawn", "declined"]) {
      const markup = renderJob({
        ...baseData,
        mine: { strong: "interested" },
        mutual: true,
        canRenew: false,
        candidacy: candidacy && { candidacyId: CANDIDACY_ID, state: candidacy, active: false },
        threadId: THREAD_ID,
      });
      expect(markup).not.toContain('data-testid="verb-interested"');
      expect(markup).not.toContain('data-testid="posting-note"');
      expect(markup).not.toContain('data-testid="my-withdrawn-selection"');
      expect(markup).not.toContain('id="posting-application"');
      expect(markup).toContain('data-testid="open-thread"');
    }
  });

  it("the state chips share one row (my-verb / mutual); with no verb the row is gone", () => {
    const markup = renderJob({ ...baseData, mine: { strong: "interested" }, mutual: true });
    const row =
      /<p(?:\s[^>]*)?>(?:(?!<\/p>).)*data-testid="my-verb"(?:(?!<\/p>).)*<\/p>/s.exec(
        markup,
      )?.[0] ?? "";
    expect(row).toContain('data-testid="my-verb"');
    expect(row).toContain('data-testid="mutual-badge"');

    const none = renderJob({ ...baseData, mine: {} });
    expect(none).not.toContain('data-testid="my-verb"');
    expect(none).not.toContain("my-verb-none");
    expect(none).not.toContain('data-testid="mutual-badge"');
    expect(none).not.toContain("まだ意思表明していません。");
  });

  it("weak=dismissed alone hides my-verb and outlines the star while any strong value keeps its label", () => {
    const unstarred = renderJob({ ...baseData, mine: { weak: "dismissed" } });
    expect(unstarred).not.toContain('data-testid="my-verb"');
    expect(unstarred).not.toContain("非表示");
    const star = /<button[^>]*data-testid="job-star"[^>]*>/.exec(unstarred)?.[0] ?? "";
    expect(star).toContain('data-saved="false"');

    const withdrawn = renderJob({
      ...baseData,
      mine: { strong: "withdrawn", weak: "dismissed" },
    });
    const verb = /<span[^>]*data-testid="my-verb"[^>]*>[^<]*/.exec(withdrawn)?.[0] ?? "";
    expect(verb).toContain("辞退済み");
  });

  it("the headline carries the company and the public head's four facts in its order — wage, location, office, employment — and no published-ago chip", () => {
    const markup = renderJob({
      ...baseData,
      posting: jobPostingSchema.parse({
        ...posting,
        baseSalary: { currency: "JPY", min: 8_000_000, max: 13_000_000, unit: "YEAR" },
        jobLocation: "JP-13",
        remote: "full",
        employmentType: "FULL_TIME",
      }),
    });
    expect(markup).not.toContain("posting-published-chip");
    const header = markup.slice(markup.indexOf("<header"), markup.indexOf("</header>"));
    expect(header).toContain('data-testid="posting-org"');
    expect(header).not.toContain("掲載");
    const facts = header.slice(header.indexOf('data-testid="posting-facts"'));
    const at = (text: string) => {
      const index = facts.indexOf(text);
      expect(facts, text).toContain(text);
      return index;
    };
    expect(at("Acme Ltd.")).toBeLessThan(at("800万円〜1,300万円"));
    expect(at("800万円〜1,300万円")).toBeLessThan(at("東京都"));
    expect(at("東京都")).toBeLessThan(at("フルリモート"));
    expect(at("フルリモート")).toBeLessThan(at("正社員"));
    // The facts wear quiet chips, never the public head's tier-2 chips.
    expect(facts).not.toContain('data-testid="public-job-chips"');
  });

  it("the act card has no kicker of its own; the rail's name and the match card's kicker stay", () => {
    const markup = renderJob(baseData);
    expect(markup).not.toContain(">手を打つ<");
    expect(markup).toContain('aria-label="求人への操作と希望条件の照合"');
    expect(markup).toContain("自分の希望との照合");
  });
});

/** The card of the rail that holds `needle`. */
const cardWith = (markup: string, needle: string) => {
  const at = markup.indexOf(needle);
  expect(at, needle).toBeGreaterThan(-1);
  return parseFragment(
    markup.slice(markup.lastIndexOf("<section", at), markup.indexOf("</section>", at)),
  );
};

// Each goes in the pull request that supersedes the decision it names.
describe("elements that stay off /search/:jobId", () => {
  it("omits back navigation above the title and the posting date in the header (D-093, D-094)", () => {
    const markup = renderJob(baseData);
    expect(
      [...headingBoxTexts(markup), ...tagsBesideTitle(markup)],
      "the way back above the title (D-093) and the posting date (D-094) are retired",
    ).toEqual(["Platform Engineer", "Acme Ltd.", "header", "div", "div"]);
  });

  it("unmarked and starred jobs show only the preview, note and action (D-094, D-095)", () => {
    for (const mine of [{}, { weak: "dismissed" }, { weak: "saved" }]) {
      const markup = renderJob({ ...baseData, mine });
      const [card] = childElements(cardWith(markup, 'data-testid="posting-note"'));
      const summary = elements(parseFragment(markup)).find(
        (el) => attr(el, "id") === "posting-application",
      );
      expect(texts(summary).join(" ")).toContain("応募を取り消せます");
      expect(markup.indexOf('id="posting-application"')).toBeLessThan(
        markup.indexOf("この企業に見える情報"),
      );
      expect(attr(byTestId(parseFragment(markup), "verb-interested"), "aria-describedby")).toBe(
        "posting-application",
      );
      const [preview, note] = childElements(childElements(card)[0]);
      expect(texts(elements(preview).find((el) => el.tagName === "button"))).toContain(
        "この企業に見える情報",
      );
      expect(elements(note).some((el) => attr(el, "data-testid") === "posting-note")).toBe(true);
      const beside = parentOfTestId(parseFragment(markup), "job-star")?.parentNode ?? undefined;
      expect(
        [card, ...childElements(card), beside].map(childTags),
        "the sentence for an unmarked job (D-094) and the note under the star (D-095) are retired",
      ).toEqual([["div"], ["div", "div", "form"], ["span"]]);
    }
  });

  it("the comparison card contains only the comparison without a preferences link or draft text (D-088, D-094, D-096)", () => {
    const draft = "I am interested in your infrastructure renewal.";
    const standing = { draft, origin: "round", proposalOfferedAt: null };
    const markup = renderJob({ ...baseData, standing });
    const card = cardWith(markup, "自分の希望との照合");
    const retired =
      "the way to the conditions (D-094) and a draft shown as reading matter (D-088, D-096) are retired";
    expect(
      childElements(childElements(card)[0]).map((part) => texts(part)[0]),
      retired,
    ).toEqual(["自分の希望との照合", "職種"]);
    expect(
      elements(card).filter(({ tagName }) => tagName === "a"),
      retired,
    ).toEqual([]);
    // The draft is the box's own text and nothing else.
    expect(markup.split(draft), retired).toHaveLength(2);
  });

  it("omits a separate conditions summary outside the public body (D-134)", () => {
    const body = byTestId(parseFragment(renderJob(baseData)), "posting-body");
    expect(
      childElements(body).map((child) => attr(child, "data-testid") ?? texts(child)[0]),
      "a second summary of terms beside the public body is retired (D-134)",
    ).toEqual(["posting-description", "public-job-conditions"]);
  });
});

describe("/search/:jobId from context", () => {
  it("no breadcrumb, whatever the from; the whole markup stays identical", () => {
    const searchMarkup = renderJob(baseData);
    const decideMarkup = renderJob({
      ...baseData,
      from: {
        value: "decide",
        backHref: `/decisions/apply/${DECISION_REF}`,
        carry: `?from=decide&d=apply/${DECISION_REF}`,
      },
    });
    for (const markup of [searchMarkup, decideMarkup]) {
      expect(markup).not.toContain("back-link");
      expect(markup.match(/<nav\b/g)).toBeNull();
      expect(markup).not.toContain('data-testid="posting-read-nav"');
      expect(markup).not.toContain('aria-label="求人の内容"');
      expect(markup).not.toContain("パンくず");
      expect(markup).not.toContain("判断の詳細");
      expect(markup).not.toContain("求人をさがす");
    }
    expect(decideMarkup).not.toContain(`href="/decisions/apply/${DECISION_REF}"`);
    // otherJobs is empty — the carried context only rides other-posting links.
    expect(decideMarkup).toBe(searchMarkup);
  });
});

describe("/search/:jobId comparison with preferences", () => {
  it("stacks each field and assessment above its values without a horizontal scroll container or <table>", () => {
    const markup = renderJob(baseData);
    expect(markup).toContain('data-testid="match-list"');
    for (const key of ["occupation", "location", "salary", "workstyle"]) {
      const rowAt = markup.indexOf(`data-testid="match-row-${key}"`);
      const verdictAt = markup.indexOf(`data-testid="match-verdict-${key}"`);
      const valueAt = markup.indexOf("自分の希望", rowAt);
      expect(verdictAt).toBeGreaterThan(rowAt);
      expect(valueAt).toBeGreaterThan(-1);
      expect(verdictAt).toBeLessThan(valueAt);
    }
    // Scoped to the match card (heading → the posting body that follows the
    // rail): no sideways scroller, no <table> — other faces may scroll their own.
    const cardStart = markup.indexOf("自分の希望との照合");
    const cardEnd = markup.indexOf('data-testid="posting-body"');
    expect(cardEnd).toBeGreaterThan(cardStart);
    const card = markup.slice(cardStart, cardEnd);
    expect(card).not.toContain("overflow-x-auto");
    expect(card).not.toContain("<table");
  });

  it("reachable remotely outside the desired region with full remote work and an eligible applicant country", () => {
    const reachable = jobPostingSchema.parse({
      ...posting,
      jobLocation: "US-CA",
      remote: "full",
      applicantLocation: { type: "anywhere" },
    });
    const markup = renderJob({
      ...baseData,
      posting: reachable,
      frameProfile: { desiredLocations: ["JP-13"] },
    });
    expect(markup).toContain('data-testid="match-verdict-location"');
    expect(markup).toContain("リモートで届く");
  });

  it("undisclosed pay overrides any preferred amount and never claims a match", () => {
    const markup = renderJob({
      ...baseData,
      frameProfile: { desiredSalaries: [{ currency: "JPY", min: 5_000_000, unit: "YEAR" }] },
    });
    // Check the whole verdict to distinguish a match from a mismatch.
    expect(verdictText(markup, "match-verdict-salary")).toBe("非開示");
  });

  it("marks undisclosed occupations unknown even with preferences and displays the original job title", () => {
    const markup = renderJob({
      ...baseData,
      frameProfile: {
        desiredOccupations: [
          { id: "00000000-0000-4000-8000-00000000e001", name: "Software engineer" },
        ],
      },
    });
    const verdictCell = markup.slice(
      markup.indexOf('data-testid="match-verdict-occupation"'),
      markup.indexOf('data-testid="match-row-location"'),
    );
    expect(verdictText(markup, "match-verdict-occupation")).toBe("不明");
    expect(verdictCell).toContain(posting.title);
    expect(markup).not.toContain("その他");
  });

  it("keeps all three undisclosed dimensions distinct from unrestricted or matched even with empty preferences", () => {
    const markup = renderJob(baseData);
    for (const key of ["location", "salary", "workstyle"]) {
      const start = markup.indexOf(`data-testid="match-row-${key}"`);
      const end = markup.indexOf('data-testid="match-row-', start + 1);
      const row = markup.slice(start, end === -1 ? undefined : end);
      expect(row).toContain("非開示");
      expect(row).not.toContain("条件なし");
      expect(row).not.toContain("一致");
    }
  });

  it("omits the edit preferences link because the shell provides it under Profile › Preferences", () => {
    const markup = renderJob(baseData);
    expect(markup).not.toContain('href="/conditions"');
  });
});

describe("/search/:jobId side job availability", () => {
  it("available=true adds a side jobs allowed chip only to the signed-in header and omits the detail row", () => {
    const markup = renderJob({
      ...baseData,
      posting: {
        ...posting,
        sideJobAcceptance: { available: true, detail: "Up to 10 hours per week" },
      },
    });
    expect(markup).toContain('data-testid="posting-side-job-chip"');
    expect(markup).toContain("副業可");
    expect(markup).not.toContain("副業の受け入れ");
    expect(markup).not.toContain("受け入れる");
    expect(markup).not.toContain("Up to 10 hours per week");
  });

  it("available=false shows neither a chip nor a row", () => {
    const markup = renderJob({
      ...baseData,
      posting: { ...posting, sideJobAcceptance: { available: false } },
    });
    expect(markup).not.toContain('data-testid="posting-side-job-chip"');
    expect(markup).not.toContain("受け入れない");
  });

  it("undeclared availability omits both the chip and detail row", () => {
    const markup = renderJob(baseData);
    expect(markup).not.toContain('data-testid="posting-side-job-chip"');
    expect(markup).not.toContain("副業の受け入れ");
  });
});

describe("/search/:jobId other public jobs", () => {
  const otherRow = {
    jobId: OTHER_JOB_ID,
    orgName: "Acme Ltd.",
    publishedAt: new Date().toISOString(),
    facts: {
      title: "Data Engineer",
      summary: null,
      remote: "full",
      employmentType: "FULL_TIME",
      occupations: [],
      published: true,
    },
  };

  it("renders links that carry the current from context", () => {
    const markup = renderJob({
      ...baseData,
      otherJobs: [otherRow],
      from: { value: "eng", backHref: `/engagements/${JOB_ID}`, carry: `?from=eng&e=${JOB_ID}` },
    });
    expect(markup).toContain('data-testid="other-postings"');
    expect(markup).toContain(`href="/search/${OTHER_JOB_ID}?from=eng&amp;e=${JOB_ID}"`);
    expect(markup).toContain("Data Engineer");
  });

  it("hides the entire section for zero jobs", () => {
    const markup = renderJob(baseData);
    expect(markup).not.toContain('data-testid="other-postings"');
  });
});

describe("job contact details at the end of the public conditions card", () => {
  it("shows tel:/mailto: links and a note in the last conditions row when provided", () => {
    const markup = renderJob({
      ...baseData,
      posting: jobPostingSchema.parse({
        ...posting,
        contact: {
          phone: "03-1234-5678",
          email: "hr@acme.example",
          note: "Direct recruiting contact",
        },
      }),
    });
    const conditions = markup.indexOf('data-testid="public-job-conditions"');
    const address = markup.indexOf('data-testid="public-job-condition-employer_address"');
    const contact = markup.indexOf('data-testid="public-job-condition-employer_contact"');
    expect(conditions).toBeGreaterThan(-1);
    expect(address).toBeGreaterThan(conditions);
    expect(contact).toBeGreaterThan(address);
    expect(markup).toContain(">問い合わせ先</dt>");
    expect(markup).toContain('href="tel:03-1234-5678"');
    expect(markup).toContain('href="mailto:hr@acme.example"');
    expect(markup).toContain(
      '・<span data-testid="public-job-contact-line-note">Direct recruiting contact</span>',
    );
    expect(markup).not.toContain('data-testid="posting-contact"');
  });

  it("keeps the row marked missing when blank as on the public page", () => {
    const markup = renderJob(baseData);
    expect(markup).toContain('data-testid="public-job-condition-employer_contact">未入力</dd>');
    expect(markup).not.toContain('data-testid="public-job-contact-line"');
  });
});

function expectPublicConditionsCard(markup: string) {
  expect(markup).toContain(">募集条件</h2>");
  expect(markup).toContain(
    'data-testid="public-job-condition-place_of_work">Tokyo headquarters</dd>',
  );
  expect(markup).toContain(
    'data-testid="public-job-condition-contract_period">期間の定めなし</dd>',
  );
  expect(markup).toContain('data-testid="public-job-condition-probation">未入力</dd>');
  expect(markup).toContain('data-testid="public-job-condition-employer_name">Acme Ltd.</dd>');
  expect(markup).toContain('data-testid="public-job-condition-employer_address">未入力</dd>');
}

function expectPublicHeadNotDrawn(markup: string) {
  expect(markup).not.toContain('data-testid="public-job-title"');
  expect(markup).not.toContain('data-testid="public-job-organization"');
  expect(markup).not.toContain('data-testid="public-job-posting"');
}

describe("/search/:jobId uses the public projection for its body", () => {
  it("renders duties as Markdown without visible heading syntax, a separate job <dl> or a separate working conditions section", () => {
    const written = jobPostingSchema.parse({
      ...posting,
      description:
        "Backend engineering for research SaaS.\n\n### Business and product\nWe import laboratory instrument data.\n\n### Our team\n- Design the instrument data API\n- Interview researchers",
      laborConditions: {
        placeOfWork: "Tokyo headquarters",
        contractPeriod: { type: "indefinite" },
      },
    });
    const markup = renderJob({ ...baseData, posting: written });
    const body = markup.slice(
      markup.indexOf('data-testid="posting-description"'),
      markup.indexOf('data-testid="public-job-conditions"'),
    );
    expect(markup).toContain('id="work" data-testid="posting-description"');
    expect(body).toContain("Business and product</h3>");
    expect(body).toContain("<li>Design the instrument data API</li>");
    expect(body).not.toContain("### Business and product");
    expect(body).not.toContain("whitespace-pre-wrap");
    // The retired candidate-only lists and their headings.
    expect(markup).not.toContain('data-testid="labor-conditions"');
    expect(markup).not.toContain(">求人票</h2>");
    expect(markup).not.toContain("労働条件（法定明示項目）");
    expect(markup).not.toContain("募集者</dt>");
    // The public conditions card in its place: the statutory pairs, stated
    // or blank, the employer's name row, the address and the contact.
    expectPublicConditionsCard(markup);
    // The public page's own head is not drawn twice: the page's PageHeader owns the title.
    expectPublicHeadNotDrawn(markup);
    // The shared cards wear the candidate face's section-heading step (D-111).
    expect(markup).toContain('<h2 class="m-0 mb-2.5 font-bold text-fg text-title">募集条件</h2>');
  });

  it("omits a rail table of contents and retains IDs work, company, conditions and materials in body order only for present sections", () => {
    const plain = renderJob(baseData);
    expect(plain).not.toContain("<nav");
    expect(plain).not.toContain('data-testid="posting-read-nav"');
    expect(plain).not.toContain('aria-label="求人の内容"');
    // The rail ends on the comparison card; the body follows it directly.
    expect(plain.indexOf('data-testid="match-list"')).toBeLessThan(
      plain.indexOf('data-testid="posting-body"'),
    );
    expect(plain).toContain('id="work" data-testid="posting-description"');
    expect(plain).toContain('id="conditions"');
    expect(plain).not.toContain('id="company"');
    expect(plain).not.toContain('id="materials"');

    const full = renderJob({
      ...baseData,
      companyIntro: "Our small team simplifies order processing.",
      posting: jobPostingSchema.parse({
        ...posting,
        materialRequirements: [{ kind: "resume", stage: "match", necessity: "required" }],
      }),
    });
    expect(full).not.toContain("<nav");
    const order = ['id="work"', 'id="company"', 'id="conditions"', 'id="materials"'].map((id) =>
      full.indexOf(id),
    );
    expect(order.every((index) => index > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
});

describe("opening the match card panel response as a document", () => {
  const panelView = {
    kind: "match" as const,
    jobId: JOB_ID,
    title: "Platform Engineer",
    organizationName: "Acme Ltd.",
    posting: publicJobPostingView(posting),
    companyIntro: "We build research software.",
    materialRequirements: undefined,
    otherJobs: [],
  };

  it("renders only body components without PageHeader, star or the rail for actions and preferences", () => {
    const markup = renderJob({ realm: "candidate", view: panelView });
    expect(markup).toContain('data-testid="posting-description"');
    expect(markup).toContain('data-testid="posting-company-about"');
    expect(markup).not.toContain('data-testid="posting-title"');
    expect(markup).not.toContain('data-testid="job-star"');
    expect(markup).not.toContain('aria-label="求人への操作と希望条件の照合"');
    expect(markup).not.toContain('data-testid="verb-interested"');
    expect(markup).not.toContain('data-testid="match-list"');
  });

  it("renders the D-084 inactive view without actions or a single sentence for a missing job", () => {
    const paused = renderJob({
      realm: "candidate",
      view: {
        kind: "match-face",
        face: "paused",
        title: "Platform Engineer",
        organizationName: "Acme Ltd.",
      },
    });
    expect(paused).toContain('data-testid="panel-job-paused"');
    expect(paused).toContain('data-face="paused"');
    expect(paused).not.toContain('data-testid="search-job-face-browse"');
    const missing = renderJob({ realm: "candidate", view: null });
    expect(missing).toContain('data-testid="panel-not-found"');
    expect(missing).not.toContain('data-testid="posting-description"');
  });
});

describe("inactive job view", () => {
  const face = (kind: "closed" | "paused") => ({
    jobId: JOB_ID,
    face: kind,
    metaTitle: "Platform Engineer — matchwire",
    title: "Platform Engineer",
    organizationName: "Acme Ltd.",
  });

  it.each(["closed", "paused"] as const)(
    "%s: shows only a heading, one sentence, title · company and a link to /search without body, interest form or other jobs",
    (kind) => {
      const markup = renderJob(face(kind));
      expect(markup).toContain(`data-testid="search-job-${kind}"`);
      expect(markup).toContain(
        kind === "closed" ? "この求人の募集は終了しました" : "この求人は現在、募集を停止しています",
      );
      expect(markup).toContain("現在、この求人に興味ありを伝えることはできません。");
      expect(markup).toContain(
        'data-testid="public-job-face-meta">Platform Engineer · Acme Ltd.</p>',
      );
      const browse = markup.match(
        /<a [^>]*data-testid="search-job-face-browse"[^>]*>ほかの求人を探す<\/a>/,
      )?.[0];
      expect(browse).toBeDefined();
      expect(browse).toContain('href="/search"');
      expect(browse).toContain("bg-wire-solid");
      for (const absent of [
        "verb-interested",
        "verb-saved",
        "posting-body",
        "posting-description",
        "other-postings",
        "<form",
        "Build data infrastructure with TypeScript.",
      ]) {
        expect(markup, absent).not.toContain(absent);
      }
    },
  );

  it("shows stale-tab refusals in the existing Banner (AC9 rendering)", () => {
    const markup = renderJob(face("closed"), {
      error: "You cannot express interest in this job.",
    });
    expect(markup).toContain('data-testid="interest-error"');
    expect(markup).toContain("You cannot express interest in this job.");
  });
});

describe("/search/:jobId avoids billing terms in the inactive view and refusal message", () => {
  // The product's own billing vocabulary, English and the three CJK catalogs
  // alike — the words its billing pages use, not only the ADR's.
  const BILLING_WORDS =
    /credit|billing|balance|purchase|paid|payment|invoice|charge|replenish|クレジット|残高|枠|購入|支払|請求|課金|自動補充|名额|名額|余额|餘額|额度|額度|付款|支付|账单|帳單|充值|儲值/i;
  const locales = [
    { name: "en", jobs: enJobs, intent: enIntent },
    { name: "ja", jobs: jaJobs, intent: jaIntent },
    { name: "zh-Hans", jobs: zhHansJobs, intent: zhHansIntent },
    { name: "zh-Hant", jobs: zhHantJobs, intent: zhHantIntent },
  ];

  it.each(locales)("$name: the reused keys exist and carry no billing word", ({ jobs, intent }) => {
    const face = jobs.public.face;
    const reused = [
      face.paused.title,
      face.body,
      face.browse,
      face.meta,
      intent.refusal.job_not_accepting,
    ];
    for (const sentence of reused) {
      expect(sentence.trim()).not.toBe("");
      expect(sentence).not.toMatch(BILLING_WORDS);
    }
  });
});
