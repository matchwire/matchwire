import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import type { Route } from "./+types/job-new";
import JobNewPage from "./job-new";

/**
 * The new-job page keeps an empty import rail in the same slot as the brief,
 * submits to `/jobs/new`, and opens its narrow-screen drawer by default. The
 * registration, draft creation, and redirect path is covered by the integration
 * test.
 */

function renderJobNew(
  duplicateSources: Array<{ jobId: string; title: string }> = [],
  actionData: unknown = undefined,
  storageConfigured = true,
): string {
  const loaderData = {
    metaTitle: "New job — matchwire",
    organizationName: "Harukawa",
    companyIntro: null,
    memberOptions: [{ personId: "00000000-0000-4000-8000-000000000001", name: "Hajime Hoshino" }],
    creator: { personId: "00000000-0000-4000-8000-000000000001", name: "Hajime Hoshino" },
    storageConfigured,
    duplicateSources,
  };
  const Stub = createRoutesStub([
    {
      path: "/jobs/new",
      Component: () => (
        <JobNewPage {...({ loaderData, actionData } as unknown as Route.ComponentProps)} />
      ),
    },
    { path: "/candidates/count", loader: () => ({ count: 0 }) },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/jobs/new"]} />
    </I18nextProvider>,
  );
}

describe("import rail on /jobs/new", () => {
  const markup = renderJobNew();

  it("renders the empty rail in the same position as the brief", () => {
    expect(markup).toContain('data-testid="brief-import-rail-slot"');
    expect(markup).toContain('data-testid="import-rail"');
    // An empty source list renders no tray rows.
    expect(markup).not.toContain('data-testid="import-tray-rows"');
  });

  it("expands the narrow-screen drawer by default during creation", () => {
    const at = markup.indexOf('data-testid="import-drawer-toggle"');
    expect(at).toBeGreaterThan(-1);
    expect(markup.slice(markup.lastIndexOf("<button", at), markup.indexOf(">", at))).toContain(
      'aria-expanded="true"',
    );
  });
});

describe("file input on the new job import rail", () => {
  it("accepts documents but not JSON when storage is configured", () => {
    const markup = renderJobNew();
    const at = markup.indexOf('data-testid="import-dropzone"');
    expect(at).toBeGreaterThan(-1);
    const seat = markup.slice(markup.lastIndexOf("<label", at), markup.indexOf("</label>", at));
    expect(seat).toContain(".pdf");
    expect(seat).not.toContain(".json");
    expect(seat).not.toContain("disabled");
    expect(seat).toContain("求人票・職務記述書など（PDF・Word・テキスト）");
  });

  it("preserves URL, paste and submit without file input when storage is absent", () => {
    const markup = renderJobNew([], undefined, false);
    expect(markup).not.toContain('data-testid="import-dropzone"');
    expect(markup).not.toContain('data-testid="import-file"');
    expect(markup).toContain('data-testid="import-url-input"');
    expect(markup).toContain('data-testid="import-paste-input"');
    expect(markup).toContain('data-testid="import-submit"');
    expect(markup).toContain("URL・テキストをまとめて渡せます");
    expect(markup).not.toContain("ストレージ");
  });
});

describe("job creation errors (D-215)", () => {
  it("AC11: the action's fieldErrors render the summary with the field's name and the inline error", () => {
    const markup = renderJobNew([], {
      fieldErrors: [{ path: "title", message: "Required." }],
    });
    const summaryAt = markup.indexOf('data-testid="field-errors"');
    expect(summaryAt).toBeGreaterThan(-1);
    const summary = markup.slice(summaryAt, markup.indexOf("</ul>", summaryAt));
    expect(summary).toContain('role="alert"');
    expect(summary).toContain("修正が必要な項目が1件あります");
    expect(summary).toContain("求人タイトル: Required.");
    expect(summary).toContain('href="#field-posting-title"');
    expect(markup).toContain('data-testid="posting-title-error"');
    // The summary sits before the form it summarizes.
    expect(summaryAt).toBeLessThan(markup.indexOf('data-testid="posting-title"'));
  });

  it("renders no summary without a failure", () => {
    expect(renderJobNew()).not.toContain('data-testid="field-errors"');
  });
});

describe("new job terminology", () => {
  it("matches metaTitle to the new job page heading and list action", () => {
    const t = jaTestInstance().t;
    expect(t("jobs:new.metaTitle")).toContain(t("jobs:list.create"));
  });
});

describe("duplication section on /jobs/new", () => {
  it("renders existing jobs as options", () => {
    const markup = renderJobNew([
      { jobId: "00000000-0000-4000-8000-0000000000b1", title: "Accounting staff" },
      { jobId: "00000000-0000-4000-8000-0000000000b2", title: "SRE" },
    ]);
    expect(markup).toContain('data-testid="duplicate-job"');
    expect(markup).toContain('data-testid="duplicate-source"');
    expect(markup).toContain('data-testid="duplicate-submit"');
    expect(markup).toContain("Accounting staff</option>");
    expect(markup).toContain("SRE</option>");
    expect(markup).toContain('value="duplicate-job"');
  });

  it("omits the section without existing jobs", () => {
    expect(renderJobNew()).not.toContain('data-testid="duplicate-job"');
  });

  it("defaults to an empty prompt and disables duplication until selection", () => {
    const markup = renderJobNew([
      { jobId: "00000000-0000-4000-8000-0000000000b1", title: "Accounting staff" },
    ]);
    const selectAt = markup.indexOf('data-testid="duplicate-source"');
    const firstOption = markup.slice(
      markup.indexOf("<option", selectAt),
      markup.indexOf("</option>", selectAt),
    );
    expect(firstOption).toContain('value=""');
    expect(firstOption).toContain("選んでください");
    expect(markup).toContain("required");
    const submitAt = markup.indexOf('data-testid="duplicate-submit"');
    expect(markup.slice(markup.lastIndexOf("<button", submitAt), submitAt)).toContain("disabled");
  });
});
