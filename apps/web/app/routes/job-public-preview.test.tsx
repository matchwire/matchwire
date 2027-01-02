import {
  JOB_POSTING_VERSION,
  jobExternalPublicationReadiness,
  jobPostingSchema,
  PUBLIC_JOB_POSTING_FIELDS,
  publicJobPostingView,
} from "@matchwire/schema";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import type { Route } from "./+types/job-public-preview";
import JobPublicPreviewPage, { publicPreviewOf } from "./job-public-preview";

const JOB_ID = "00000000-0000-4000-8000-000000000101";

const POSTING = jobPostingSchema.parse({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Product Engineer",
  description: "Help grow an AI-native talent marketplace.",
  occupations: [{ id: "00000000-0000-4000-8000-00000000a001", name: "Software Engineer" }],
  hiringOrganization: {
    name: "VRT Ltd.",
    address: "10F Marunouchi Building, 1-1-1 Marunouchi, Chiyoda, Tokyo",
  },
  contact: { email: "careers@example.com" },
  employmentType: "FULL_TIME",
  jobLocations: ["JP-13"],
  baseSalary: { currency: "JPY", min: 8_000_000, max: 14_000_000, unit: "YEAR" },
  skillRequirements: [
    { name: "TypeScript", necessity: "required" },
    { name: "PostgreSQL", necessity: "preferred" },
  ],
  materialRequirements: [{ kind: "resume", stage: "match", necessity: "required" }],
  laborConditions: {
    placeOfWork: "Head office, 1-1-1 Marunouchi, Chiyoda, Tokyo",
    contractPeriod: { type: "indefinite" },
    socialInsurance: ["health_insurance", "employees_pension"],
  },
});

function renderPreview(posting = POSTING): string {
  const loaderData = {
    metaTitle: "Public page preview — matchwire",
    ...publicPreviewOf(posting, "River Works"),
  };
  const Stub = createRoutesStub([
    {
      path: "/jobs/:jobId/public-preview",
      Component: () => (
        <JobPublicPreviewPage
          {...({
            loaderData,
            actionData: undefined,
            params: { jobId: JOB_ID },
          } as unknown as Route.ComponentProps)}
        />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={[`/jobs/${JOB_ID}/public-preview`]} />
    </I18nextProvider>,
  );
}

describe("publicPreviewOf — the loader's body", () => {
  it("shows only public fields and replaces only the employer name", () => {
    const expected = publicJobPostingView(POSTING);
    expected.hiringOrganization.name = "River Works";
    const body = publicPreviewOf(POSTING, "River Works");
    expect(body.view).toEqual(expected);
    expect(POSTING.hiringOrganization.name).toBe("VRT Ltd.");
    expect(
      Object.keys(body.view).every((key) =>
        (PUBLIC_JOB_POSTING_FIELDS as readonly string[]).includes(key),
      ),
    ).toBe(true);
    expect(Object.hasOwn(body.view, "occupations")).toBe(false);
    expect(Object.hasOwn(body.view, "materialRequirements")).toBe(false);
    expect(Object.hasOwn(body.view, "schemaVersion")).toBe(false);
    expect(body.readiness).toEqual(jobExternalPublicationReadiness(POSTING));
    expect(Object.keys(body).sort()).toEqual(["readiness", "view"]);
  });

  it("cannot use a display name to satisfy a missing employer name in the posting", () => {
    const incomplete = {
      ...POSTING,
      hiringOrganization: { ...POSTING.hiringOrganization, name: "" },
    };
    const body = publicPreviewOf(incomplete, "River Works");
    expect(body.readiness.ready).toBe(false);
    expect(body.readiness.items).toContainEqual({ id: "employer_name", met: false });
  });
});

describe("public preview page", () => {
  it("draws the band, the one hand back to the brief, the public face and the footer — and none of the non-public keys", () => {
    const markup = renderPreview();
    expect(markup).toContain('data-testid="public-preview-band"');
    // The band is a label, not a heading: the posting's title below is the h1.
    expect(markup).toMatch(/<p [^>]*>公開される姿<\/p>/);
    expect(markup).not.toContain("公開される姿</h2>");
    expect(markup).toContain(`href="/jobs/${JOB_ID}/brief"`);
    expect(markup).toContain("募集内容へ戻る");
    expect(markup).toContain('data-testid="public-job-title">Product Engineer</h1>');
    expect(markup).toContain('data-testid="public-job-organization">River Works</p>');
    expect(markup).toContain("Help grow an AI-native talent marketplace.");
    expect(markup).toContain(
      'data-testid="public-job-condition-employer_address">10F Marunouchi Building, 1-1-1 Marunouchi, Chiyoda, Tokyo</dd>',
    );
    expect(markup).toContain("careers@example.com");
    expect(markup).toContain("必須: TypeScript");
    expect(markup).toContain("歓迎: PostgreSQL");
    expect(markup).toContain(
      'data-testid="public-job-condition-social_insurance">健康保険・厚生年金</dd>',
    );
    expect(markup).toContain(
      'data-testid="public-preview-footer">このページの情報は募集企業が掲載しています。</footer>',
    );
    // A ready posting carries no readiness sentence.
    expect(markup).not.toContain('data-testid="public-preview-missing"');
    // Non-public keys have no prop to arrive in: the occupation and the submission material never render.
    expect(markup).not.toContain("Software Engineer");
    expect(markup).not.toContain("resume");
    // The page has no market hands: no interest, no proposal, no assignee.
    expect(markup).not.toContain("興味あり");
    expect(markup).not.toContain('data-testid="section-people"');
  });

  it("names the unmet items in the readiness sentence when the content falls short", () => {
    const short = jobPostingSchema.parse({
      ...POSTING,
      hiringOrganization: { name: "VRT Ltd." },
      contact: undefined,
    });
    const markup = renderPreview(short);
    expect(markup).toContain(
      'data-testid="public-preview-missing">募集主の住所・問い合わせ先を入力すると掲載できます。</p>',
    );
    expect(markup).toContain('data-testid="public-job-condition-employer_address">未入力</dd>');
  });
});
