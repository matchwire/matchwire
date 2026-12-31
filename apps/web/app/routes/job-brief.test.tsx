import type { JobPosting } from "@matchwire/schema";
import {
  JOB_EXTERNAL_PUBLICATION_ITEM_IDS,
  JOB_POSTING_VERSION,
  jobPostingSchema,
} from "@matchwire/schema";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import type { Route } from "./+types/job-brief";
import JobBriefPage from "./job-brief";

const importPoll = vi.hoisted(() => ({ useImportPoll: vi.fn(), useRereadAfterRefusal: vi.fn() }));
vi.mock("../lib/import-poll", () => importPoll);
afterEach(() => {
  importPoll.useImportPoll.mockClear();
});

/**
 * A filled or closed seat receives a read-only replacement instead of the
 * workspace. The edit form, save and publish buttons, and import rail have no
 * render path in that state; an open seat retains the editing workspace.
 */

const JOB_ID = "00000000-0000-4000-8000-000000000077";

const POSTING: JobPosting = jobPostingSchema.parse({
  schemaVersion: JOB_POSTING_VERSION,
  title: "SRE",
  description: "Keep the service reliable",
  hiringOrganization: { name: "Acme Ltd." },
});

/** The internet-listing view of a never-granted, ready, market-published posting. */
const EXTERNAL_PUBLICATION = {
  permission: {
    jobId: JOB_ID,
    organizationId: "00000000-0000-4000-8000-000000000001",
    mode: "market-only" as const,
    version: 0,
    policyVersion: null,
    originalPublishedAt: null,
    firstPublishedAt: null,
    contentUpdatedAt: null,
    validThrough: null,
    stopReason: null,
    permissionStatus: "not-permitted" as const,
    evaluatedAt: "2026-09-13T00:00:00.000000Z",
  },
  readiness: {
    ready: true,
    items: JOB_EXTERNAL_PUBLICATION_ITEM_IDS.map((id) => ({ id, met: true })),
  },
  postingVersion: 1,
  publishedAt: "2026-09-01T00:00:00.000Z",
  publicUrl: `https://app.matchwire.example/public/jobs/${JOB_ID}`,
};

function renderBrief(overrides: Record<string, unknown>): string {
  const loaderData = {
    metaTitle: "Posting content — matchwire",
    importTray: { sources: [], hasPending: false, storageConfigured: false, drafts: {} },
    revision: null,
    posting: POSTING,
    version: 1,
    publishedAt: null,
    people: { owners: [], interviewers: [] },
    delegation: { status: "unstarted" },
    tellFilled: 0,
    memberOptions: [],
    organizationName: "Acme Ltd.",
    companyIntro: null,
    jobConditionRows: [],
    externalPublication: EXTERNAL_PUBLICATION,
    requisitionState: "open" as const,
    closed: false,
    ...overrides,
  };
  const Stub = createRoutesStub([
    {
      path: "/jobs/:jobId/brief",
      Component: () => (
        <JobBriefPage
          {...({
            loaderData,
            actionData: undefined,
            params: { jobId: JOB_ID },
          } as unknown as Route.ComponentProps)}
        />
      ),
    },
    { path: "/candidates/count", loader: () => ({ count: 0 }) },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={[`/jobs/${JOB_ID}/brief`]} />
    </I18nextProvider>,
  );
}

describe("read-only replacements for closed and filled jobs", () => {
  it("replaces closed editing, saving, publishing and imports with a job link", () => {
    const markup = renderBrief({ requisitionState: "closed", closed: true });
    expect(markup).toContain('data-testid="brief-closed"');
    expect(markup).toContain("この求人はクローズして閉じています。");
    expect(markup).toContain("閉じた求人の募集の内容は手直しできません。");
    expect(markup).toContain('data-testid="brief-closed-room-link"');
    expect(markup).toContain(`href="/jobs/${JOB_ID}"`);
    // The read-only branch structurally excludes the workspace.
    expect(markup).not.toContain('data-testid="section-basics"');
    expect(markup).not.toContain('data-testid="posting-save"');
    expect(markup).not.toContain('data-testid="brief-import-rail-slot"');
    expect(markup).not.toContain('data-testid="delegation-tell-row"');
    expect(markup).not.toContain('data-testid="job-conditions-section"');
    expect(markup).not.toContain('data-testid="job-external-publication-section"');
  });

  it("uses the same replacement with a filled heading", () => {
    const markup = renderBrief({ requisitionState: "filled", closed: true });
    expect(markup).toContain('data-testid="brief-closed"');
    expect(markup).toContain("この求人は充足して閉じています。");
  });

  it("preserves the workspace for open jobs", () => {
    const markup = renderBrief({});
    expect(markup).not.toContain('data-testid="brief-closed"');
    expect(markup).toContain('data-testid="section-basics"');
    expect(markup).toContain('data-testid="posting-save"');
  });
});

describe("five-second refresh during material processing", () => {
  const pendingTray = { sources: [], hasPending: true, storageConfigured: true, drafts: {} };

  it("starts the timer for pending items on open jobs", () => {
    renderBrief({ importTray: pendingTray });
    expect(importPoll.useImportPoll.mock.calls).toEqual([[true]]);
  });

  it("skips the timer without pending items on open jobs", () => {
    renderBrief({});
    expect(importPoll.useImportPoll.mock.calls).toEqual([[false]]);
  });

  it("skips the timer on closed and filled views even with pending items", () => {
    renderBrief({ requisitionState: "closed", closed: true, importTray: pendingTray });
    renderBrief({ requisitionState: "filled", closed: true, importTray: pendingTray });
    expect(importPoll.useImportPoll.mock.calls).toEqual([[false], [false]]);
  });
});

describe("registered job conditions section", () => {
  it("shows conditions after the open editor with a single candidate visibility notice", () => {
    const markup = renderBrief({
      jobConditionRows: [
        {
          id: "row-1",
          text: "Fully remote work is unavailable",
          classification: "auto",
          enabled: true,
        },
      ],
    });
    const editorAt = markup.indexOf('data-testid="section-basics"');
    const sectionAt = markup.indexOf('data-testid="job-conditions-section"');
    expect(editorAt).toBeGreaterThan(-1);
    expect(sectionAt).toBeGreaterThan(editorAt);
    expect(markup).toContain(
      'data-testid="job-conditions-privacy-note">候補者には表示されません。</p>',
    );
    expect(markup).toContain("Fully remote work is unavailable");
    expect(markup).not.toContain("remote-work");
  });
});

describe("external publication section", () => {
  it("places publication-status after editor and conditions outside the version key", () => {
    const markup = renderBrief({});
    const editorAt = markup.indexOf('data-testid="section-basics"');
    const conditionsAt = markup.indexOf('data-testid="job-conditions-section"');
    const sectionAt = markup.indexOf('data-testid="job-external-publication-section"');
    expect(editorAt).toBeGreaterThan(-1);
    expect(conditionsAt).toBeGreaterThan(editorAt);
    expect(sectionAt).toBeGreaterThan(conditionsAt);
    expect(markup).toContain('id="publication-status"');
    expect(markup).toContain('data-testid="external-publication-status">− 未掲載</p>');
    // The editor's address field is the scroll target the section links to.
    expect(markup).toContain('id="posting-hiring-organization-address"');
    expect(markup).toContain('data-testid="section-hiring-organization"');
  });

  it("omits publication for a null grant on an open job", () => {
    const markup = renderBrief({ externalPublication: null });
    expect(markup).not.toContain('data-testid="job-external-publication-section"');
    expect(markup).toContain('data-testid="job-conditions-section"');
  });
});

describe("file input on the job brief materials rail", () => {
  it("preserves URL, paste and submit without file input when storage is absent", () => {
    const markup = renderBrief({});
    expect(markup).toContain('data-testid="import-rail"');
    expect(markup).not.toContain('data-testid="import-dropzone"');
    expect(markup).not.toContain('data-testid="import-file"');
    expect(markup).toContain('data-testid="import-url-input"');
    expect(markup).toContain('data-testid="import-paste-input"');
    expect(markup).toContain('data-testid="import-submit"');
    expect(markup).toContain("URL・テキストをまとめて渡せます");
    expect(markup).not.toContain("ストレージ");
  });

  it("accepts documents with storage configured", () => {
    const markup = renderBrief({
      importTray: { sources: [], hasPending: false, storageConfigured: true, drafts: {} },
    });
    const at = markup.indexOf('data-testid="import-dropzone"');
    expect(at).toBeGreaterThan(-1);
    const seat = markup.slice(markup.lastIndexOf("<label", at), markup.indexOf("</label>", at));
    expect(seat).toContain(".pdf");
    expect(seat).not.toContain(".json");
    expect(seat).not.toContain("disabled");
  });
});

describe("job brief materials rail", () => {
  it("shows fetch_failed reasons and retry when the brief allows it", () => {
    const failed = {
      id: "22222222-2222-4222-8222-222222222222",
      label: "https://example.com/jd",
      status: "failed" as const,
      stage: null,
      error: "fetch_failed" as const,
      draftCount: 0,
      resolvedCount: 0,
    };
    const markup = renderBrief({
      importTray: { sources: [failed], hasPending: false, storageConfigured: false, drafts: {} },
    });
    expect(markup).toContain('data-testid="import-row-error"');
    expect(markup).toContain(
      "ページを取得できませんでした。接続できないか、サイトがページを返していません。もう一度お試しください。",
    );
    expect(markup).toContain(`data-testid="import-row-retry-${failed.id}"`);
  });
});
