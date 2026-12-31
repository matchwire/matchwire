import {
  type JobFrameListRow,
  jobPostingSchema,
  JOB_POSTING_VERSION,
  publicJobPostingView,
} from "@matchwire/schema";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { classesByTestId, STANDALONE_LINK_BOX } from "../testing/tag-classes";
import { JobPostingBody } from "./job-posting-body";

const JOB_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_JOB_ID = "33333333-3333-4333-8333-333333333333";

const posting = jobPostingSchema.parse({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Platform Engineer",
  description: "Build data infrastructure with TypeScript.",
  hiringOrganization: { name: "Acme Ltd." },
  laborConditions: { placeOfWork: "Tokyo headquarters" },
  skillRequirements: [{ name: "TypeScript", necessity: "required" }],
  materialRequirements: [
    { kind: "work_history", stage: "match", necessity: "required" },
    {
      kind: "portfolio",
      detail: "Work samples from the last two years",
      stage: "scheduling",
      necessity: "optional",
    },
  ],
});

const otherRow: JobFrameListRow = {
  jobId: OTHER_JOB_ID,
  orgName: "Acme Ltd.",
  publishedAt: new Date(),
  facts: { title: "Data Engineer", summary: null, occupations: [], published: true },
};

type Props = Parameters<typeof JobPostingBody>[0];

const fullProps: Props = {
  view: publicJobPostingView(posting),
  companyIntro: "### About us\nOur small team simplifies order processing.",
  materialRequirements: posting.materialRequirements,
  otherJobs: [otherRow],
  carry: `?from=eng&e=${JOB_ID}`,
};

function render(props: Props): string {
  const Stub = createRoutesStub([
    { path: "/search/:jobId", Component: () => <JobPostingBody {...props} /> },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={[`/search/${JOB_ID}`]} />
    </I18nextProvider>,
  );
}

function expectMarkdownRendered(markup: string) {
  expect(markup).toContain("Build data infrastructure with TypeScript.");
  expect(markup).toContain("About us</h3>");
  expect(markup).not.toContain("### About us");
}

describe("JobPostingBody", () => {
  it("draws the sections in D-134's order, each on the anchor the public cards share (A8)", () => {
    const markup = render(fullProps);
    const order = [
      "posting-description",
      "posting-company-about",
      "public-job-requirements",
      "public-job-conditions",
      "posting-materials",
      "other-postings",
    ].map((id) => markup.indexOf(`data-testid="${id}"`));
    expect(order.every((index) => index > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(markup).toContain('id="work" data-testid="posting-description"');
    expect(markup).toContain('id="company" data-testid="posting-company-about"');
    expect(markup).toContain('id="conditions"');
    expect(markup).toContain('id="materials" data-testid="posting-materials"');
    // The company's words and the introduction go through the shared Markdown renderer.
    expectMarkdownRendered(markup);
  });

  it("omits the introduction, the materials and the other jobs when there are none (A9)", () => {
    const markup = render({
      ...fullProps,
      companyIntro: null,
      materialRequirements: undefined,
      otherJobs: [],
    });
    expect(markup).toContain('data-testid="posting-description"');
    expect(markup).toContain('data-testid="public-job-requirements"');
    expect(markup).toContain('data-testid="public-job-conditions"');
    expect(markup).not.toContain('data-testid="posting-company-about"');
    expect(markup).not.toContain("会社について");
    expect(markup).not.toContain('data-testid="posting-materials"');
    expect(markup).not.toContain('data-testid="posting-materials-note"');
    expect(markup).not.toContain("提出書類");
    expect(markup).not.toContain('data-testid="other-postings"');
    expect(markup).not.toContain('id="company"');
    expect(markup).not.toContain('id="materials"');
  });

  it("threads `carry` onto the same-company links only; an empty carry leaves the bare job URL (A10)", () => {
    const carried = render(fullProps);
    expect(carried).toContain(`href="/search/${OTHER_JOB_ID}?from=eng&amp;e=${JOB_ID}"`);
    expect(carried).toContain(`data-testid="other-posting-${OTHER_JOB_ID}"`);
    // The row's first line is the link alone: the standalone box (D-212).
    expect(classesByTestId(carried, `other-posting-${OTHER_JOB_ID}`)).toEqual(
      expect.arrayContaining([...STANDALONE_LINK_BOX, "text-meta"]),
    );
    expect(carried).toContain("Data Engineer");
    const bare = render({ ...fullProps, carry: "" });
    expect(bare).toContain(`href="/search/${OTHER_JOB_ID}"`);
    expect(bare).not.toContain(`href="/search/${OTHER_JOB_ID}?`);
  });

  it("wears the candidate face's section-heading step (D-111) and no amber on the stage chips (A11)", () => {
    const markup = render(fullProps);
    expect(markup).toContain('<h2 class="m-0 mb-2.5 font-bold text-fg text-title">募集条件</h2>');
    expect(markup).toContain('<h2 class="m-0 mb-2.5 font-bold text-fg text-title">提出書類</h2>');
    expect(markup).toContain(
      '<h2 class="m-0 mb-2.5 font-bold text-fg text-title">会社について</h2>',
    );
    const materials = markup.slice(
      markup.indexOf('data-testid="posting-materials"'),
      markup.indexOf('data-testid="other-postings"'),
    );
    expect(materials).toContain('data-testid="posting-material-stage-0"');
    expect(materials).toContain(">両想い後<");
    expect(materials).toContain("ポートフォリオ（Work samples from the last two years）");
    expect(materials).not.toContain("amber");
  });

  it("takes the public projection, never the posting itself (A7, ADR-0082)", () => {
    const Rejected = () => (
      <JobPostingBody
        {...fullProps}
        // @ts-expect-error — `posting` is not a prop: a key the public page would not show has no way in.
        posting={posting}
      />
    );
    expect(Rejected).toBeTypeOf("function");
  });
});
