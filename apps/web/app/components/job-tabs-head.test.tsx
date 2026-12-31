import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import type { JobsTabFacts } from "../lib/jobs-list-lens";
import { JOB_TAB_KEYS, JobTabsHead, type JobTabKey } from "./job-tabs-head";
import {
  Tabs,
  TabsList,
  TabsTrigger,
  UNDERLINE_TAB_ACTIVE_CLASSES,
  UNDERLINE_TAB_LIST_CLASSES,
  UNDERLINE_TAB_TRIGGER_CLASSES,
} from "./ui/tabs";

const JOB_ID = "00000000-0000-4000-8000-0000000000aa";

const OPEN_FACTS: JobsTabFacts = {
  requisitionState: "open",
  published: true,
  hasConvertedHire: false,
};

function renderHead(active: JobTabKey, facts: JobsTabFacts = OPEN_FACTS): string {
  const Stub = createRoutesStub([
    {
      path: "/",
      Component: () => (
        <JobTabsHead
          jobId={JOB_ID}
          title="Site Reliability Engineer"
          facts={facts}
          active={active}
        />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/"]} />
    </I18nextProvider>,
  );
}

/** Occurrence count without regex literals — the body-parser sweep's lexer
 * treats a quote inside a regex literal as blinding (fail-closed), so the
 * assertions here stay on plain string operations. */
const countOf = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

describe("five tab links and current location (AC1)", () => {
  it("maps all five links directly to existing URLs", () => {
    const markup = renderHead("overview");
    expect(markup).toContain(`href="/jobs/${JOB_ID}"`);
    expect(markup).toContain(`href="/jobs/${JOB_ID}/pipeline"`);
    expect(markup).toContain(`href="/jobs/${JOB_ID}/brief"`);
    expect(markup).toContain(`href="/jobs/${JOB_ID}/tell"`);
    expect(markup).toContain(`href="/jobs/${JOB_ID}/settings"`);
  });

  it("marks only the current link with aria-current=page and data-state=active", () => {
    for (const active of JOB_TAB_KEYS) {
      const markup = renderHead(active);
      expect(countOf(markup, 'aria-current="page"')).toBe(1);
      expect(countOf(markup, 'data-state="active"')).toBe(1);
      const tab = markup.slice(markup.indexOf(`data-testid="job-tab-${active}"`) - 400);
      expect(tab.slice(0, tab.indexOf(`data-testid="job-tab-${active}"`))).toContain(
        'aria-current="page"',
      );
    }
  });

  it("uses labeled navigation for separate pages without Radix tab roles", () => {
    const markup = renderHead("brief");
    expect(markup).toContain("<nav");
    expect(markup).toContain('aria-label="この求人のページ"');
    expect(markup).not.toContain('role="tablist"');
    expect(markup).not.toContain('role="tab"');
  });

  it("shows the job title as the page-level h1", () => {
    const markup = renderHead("overview");
    const h1 = markup.slice(markup.indexOf("<h1"), markup.indexOf("</h1>"));
    expect(h1).toContain("Site Reliability Engineer");
    expect(h1).toContain("text-page");
  });
});

describe("four status chip values shared with the list (AC1)", () => {
  const chipText = (facts: JobsTabFacts): string => {
    const markup = renderHead("overview", facts);
    const at = markup.indexOf('data-testid="job-head-state"');
    const from = markup.indexOf(">", at) + 1;
    return markup.slice(from, markup.indexOf("<", from));
  };

  it("published", () => {
    expect(chipText(OPEN_FACTS)).toBe("公開中");
  });

  it("unpublished draft", () => {
    expect(chipText({ requisitionState: "open", published: false, hasConvertedHire: false })).toBe(
      "下書き",
    );
  });

  it("closed after publication", () => {
    expect(chipText({ requisitionState: "closed", published: true, hasConvertedHire: false })).toBe(
      "掲載終了",
    );
  });

  it("filled including derived fulfillment", () => {
    expect(chipText({ requisitionState: "filled", published: true, hasConvertedHire: true })).toBe(
      "充足",
    );
    expect(chipText({ requisitionState: "open", published: false, hasConvertedHire: true })).toBe(
      "充足",
    );
  });
});

describe("shared underline tab styles (AC2)", () => {
  /** The class attribute of the element whose open tag holds `marker`. */
  const classOfTag = (markup: string, marker: string): string => {
    const at = markup.indexOf(marker);
    expect(at).toBeGreaterThan(-1);
    const tag = markup.slice(markup.lastIndexOf("<", at), markup.indexOf(">", at));
    const from = tag.indexOf('class="') + 'class="'.length;
    return tag.slice(from, tag.indexOf('"', from));
  };

  it("uses three ui/tabs constants for JobTabsHead navigation and links", () => {
    // Rendered, not read from source: the nav wears the list constant and
    // every tab link wears the trigger and active constants.
    const markup = renderHead("overview");
    expect(classOfTag(markup, "<nav")).toBe(UNDERLINE_TAB_LIST_CLASSES);
    for (const tab of JOB_TAB_KEYS) {
      const tabClass = classOfTag(markup, `data-testid="job-tab-${tab}"`);
      expect(tabClass).toContain(UNDERLINE_TAB_TRIGGER_CLASSES);
      expect(tabClass).toContain(UNDERLINE_TAB_ACTIVE_CLASSES);
    }
  });

  it("uses the same constants on TabsTrigger", () => {
    const markup = renderToStaticMarkup(
      <Tabs defaultValue="a">
        <TabsList>
          <TabsTrigger value="a">A</TabsTrigger>
        </TabsList>
      </Tabs>,
    );
    const triggerClass = classOfTag(markup, 'role="tab"');
    expect(triggerClass).toContain(UNDERLINE_TAB_TRIGGER_CLASSES);
    expect(triggerClass).toContain(UNDERLINE_TAB_ACTIVE_CLASSES);
  });

  it("matches TabsTrigger styling including text-meta at 13.5px, px-3.5 py-1.5, border-b-2 and active wire semibold", () => {
    expect(UNDERLINE_TAB_TRIGGER_CLASSES).toContain("border-b-2");
    expect(UNDERLINE_TAB_TRIGGER_CLASSES).toContain("px-3.5 py-1.5");
    expect(UNDERLINE_TAB_TRIGGER_CLASSES).toContain("text-meta");
    expect(UNDERLINE_TAB_ACTIVE_CLASSES).toContain(
      "data-[state=active]:border-wire data-[state=active]:font-semibold data-[state=active]:text-wire-text",
    );
  });
});
