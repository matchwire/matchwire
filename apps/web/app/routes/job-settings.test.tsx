import { parseFragment } from "parse5";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JOB_SETTINGS_PANELS } from "../components/job-settings-panels";
import { jaTestInstance } from "../i18n/test-instance";
import { attr, classes, elements } from "../testing/markup-tree";
import type { Route } from "./+types/job-settings";
import JobSettingsPage from "./job-settings";

const moduleTabs = vi.hoisted(() => ({
  tabs: [] as readonly { seat: string; tab: string; label: string; testId: string }[],
  components: {} as Record<string, unknown>,
}));
vi.mock("../edition-web-tab-table", () => ({
  get editionWebTabs() {
    return moduleTabs.tabs;
  },
}));
vi.mock("../edition-web-tab-components", () => ({
  get editionWebTabComponents() {
    return moduleTabs.components;
  },
}));

/** A fake panel for the module's tab: one paragraph, no props. */
function TestEePanel(props: Record<string, unknown>) {
  return <p data-testid="test-ee-panel">test-ee {Object.keys(props).length}</p>;
}

afterEach(() => {
  moduleTabs.tabs = [];
  moduleTabs.components = {};
});

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const JOB_ID = uuid(77);

function renderSettings(overrides: Record<string, unknown> = {}, search = "?panel=seat"): string {
  const loaderData = {
    form: { doc: [], interview: [] },
    metaTitle: "Job settings — matchwire",
    title: "SRE",
    published: true,
    requisitionState: "open" as const,
    hasConvertedHire: false,
    canRepublish: false,
    ...overrides,
  };
  const Stub = createRoutesStub([
    {
      path: "/jobs/:jobId/settings",
      Component: () => (
        <JobSettingsPage
          {...({ loaderData, params: { jobId: JOB_ID } } as unknown as Route.ComponentProps)}
        />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={[`/jobs/${JOB_ID}/settings${search}`]} />
    </I18nextProvider>,
  );
}

describe("JobTabsHead settings tab", () => {
  it("shows job title and active settings tab without PageHeader or breadcrumbs", () => {
    const markup = renderSettings();
    expect(markup).toContain('data-testid="job-tabs-head"');
    const active = markup.slice(markup.indexOf('data-testid="job-tab-settings"') - 400);
    expect(active.slice(0, active.indexOf('data-testid="job-tab-settings"'))).toContain(
      'aria-current="page"',
    );
    expect(markup).not.toContain("パンくず");
  });
});

describe("requisition actions follow ADR-0066 transitions", () => {
  const seatButtons = (markup: string): string[] =>
    [...markup.matchAll(/data-testid="room-seat-to-([a-z_]+)"/g)].map((m) => m[1] ?? "");

  // The ADR-0066 edges, spelled out from the spec — never derived from the
  // implementation's own allowlist.
  const EDGES: Record<string, string[]> = {
    open: ["on_hold", "filled", "closed"],
    on_hold: ["open", "filled", "closed"],
    filled: ["open"],
    closed: ["open"],
  };

  for (const [raw, expected] of Object.entries(EDGES)) {
    it(`raw state ${raw}: buttons match allowed state transitions exactly`, () => {
      const markup = renderSettings({ requisitionState: raw });
      expect(seatButtons(markup).sort()).toEqual([...expected].sort());
    });
  }

  it("offers a neutral pause action for open jobs", () => {
    const markup = renderSettings();
    expect(markup).toContain('data-testid="settings-seat"');
    expect(markup).toContain("一時停止にする");
    expect(markup).not.toContain('data-testid="room-seat-to-open"');
  });

  it("omits confirmation prompts and actions until invoked after SSR", () => {
    const typeOf = (markup: string, testId: string): string => {
      const at = markup.indexOf(`data-testid="${testId}"`);
      expect(at).toBeGreaterThan(-1);
      return markup.slice(markup.lastIndexOf("<button", at), at).match(/type="(\w+)"/)?.[1] ?? "";
    };
    for (const raw of ["open", "on_hold"]) {
      const markup = renderSettings({ requisitionState: raw });
      expect(markup).not.toContain('data-testid="room-seat-question-');
      expect(markup).not.toContain('data-testid="room-seat-confirm-');
      expect(markup).not.toContain('data-confirm-armed="true"');
    }
    // The three moves off acceptance are plain triggers that cannot submit
    // their form; reopening stays the one-press submit.
    const open = renderSettings({ requisitionState: "open" });
    for (const to of ["on_hold", "filled", "closed"]) {
      expect(typeOf(open, `room-seat-to-${to}`)).toBe("button");
    }
    expect(typeOf(renderSettings({ requisitionState: "on_hold" }), "room-seat-to-open")).toBe(
      "submit",
    );
  });

  it("hides controls for derived closure and leaves republication to overview", () => {
    const markup = renderSettings({
      requisitionState: "open",
      published: false,
      hasConvertedHire: true,
      canRepublish: true,
    });
    expect(seatButtons(markup)).toEqual([]);
    // The card itself remains, naming the current state.
    expect(markup).toContain('data-testid="settings-seat"');
  });
});

describe("left rail and panel registry", () => {
  it("orders links by JOB_SETTINGS_PANELS", () => {
    const markup = renderSettings({}, "");
    const order = [...markup.matchAll(/data-testid="settings-panel-link-([a-z-]+)"/g)].map(
      (m) => m[1],
    );
    expect(order).toEqual(JOB_SETTINGS_PANELS.map((panel) => panel.key));
    expect(JOB_SETTINGS_PANELS.map((panel) => panel.key)).toEqual([
      "doc-eval",
      "interview-eval",
      "seat",
    ]);
  });

  it("applies coarse-hit-target directly to every rail link", () => {
    const markup = renderSettings({}, "");
    const anchors = (markup.match(/<a [^>]*>/g) ?? []).filter((a) =>
      a.includes('data-testid="settings-panel-link-'),
    );
    expect(anchors).toHaveLength(JOB_SETTINGS_PANELS.length);
    for (const anchor of anchors) expect(anchor).toMatch(/class="[^"]*\bcoarse-hit-target\b/);
  });

  it("wraps links below 981px without nowrap or a gap at 980px", () => {
    const root = parseFragment(renderSettings({}, ""));
    const anchors = elements(root).filter(
      (element) =>
        element.tagName === "a" &&
        (attr(element, "data-testid") ?? "").startsWith("settings-panel-link-"),
    );
    expect(anchors).toHaveLength(JOB_SETTINGS_PANELS.length);
    for (const anchor of anchors) {
      const words = classes(anchor);
      expect(words).toContain("max-[981px]:break-words");
      expect(words.filter((word) => word.startsWith("max-[980px]:"))).toEqual([]);
      expect(words).not.toContain("whitespace-nowrap");
      // The chip shape and the column switch at one number: every bracketed
      // ceiling on the link is the rail's own floor.
      const ceilings = words.filter((word) => word.startsWith("max-["));
      expect(ceilings.length).toBeGreaterThan(0);
      expect(ceilings.filter((word) => !word.startsWith("max-[981px]:"))).toEqual([]);
    }
  });

  it("defaults missing or unknown panels to doc-eval and supports seat", () => {
    const bare = renderSettings({}, "");
    expect(bare).toContain('data-testid="settings-doc-eval"');
    expect(bare).not.toContain('data-testid="settings-seat"');
    expect(bare).toContain(
      "書類選考の観点はまだありません。足すと、書類の判断と評価の画面に並びます。",
    );
    const evalTag = bare.slice(
      bare.lastIndexOf("<a ", bare.indexOf('data-testid="settings-panel-link-doc-eval"')),
      bare.indexOf('data-testid="settings-panel-link-doc-eval"'),
    );
    expect(evalTag).toContain('aria-current="page"');
    const seat = renderSettings({}, "?panel=seat");
    expect(seat).toContain('data-testid="settings-seat"');
    expect(seat).not.toContain('data-testid="settings-doc-eval"');
    const unknown = renderSettings({}, "?panel=garbage");
    expect(unknown).toContain('data-testid="settings-doc-eval"');
  });

  it("appends a registered extension with its testId, resolves its key and renders without props", () => {
    moduleTabs.tabs = [
      { seat: "staff-settings.tabs", tab: "other", label: "x:other", testId: "settings-tab-other" },
      {
        seat: "job-settings.panels",
        tab: "test-ee",
        label: "x:panel",
        testId: "settings-panel-link-test-ee",
      },
    ];
    moduleTabs.components = {
      "job-settings.panels/test-ee": TestEePanel,
      "staff-settings.tabs/other": TestEePanel,
    };
    const bare = renderSettings({}, "");
    const order = [...bare.matchAll(/data-testid="settings-panel-link-([a-z-]+)"/g)].map(
      (m) => m[1],
    );
    // After the core panels, in the module's order; the other seat's tab is not this rail's.
    expect(order).toEqual([...JOB_SETTINGS_PANELS.map((panel) => panel.key), "test-ee"]);
    expect(bare).not.toContain("settings-tab-other");
    expect(bare).toContain('data-testid="settings-doc-eval"');
    expect(bare).not.toContain('data-testid="test-ee-panel"');
    const opened = renderSettings({}, "?panel=test-ee");
    expect(opened).toContain('data-testid="test-ee-panel"');
    expect(opened).toContain("test-ee 0");
    expect(opened).not.toContain('data-testid="settings-doc-eval"');
    expect(opened).not.toContain('data-testid="settings-seat"');
    const tag = opened.slice(
      opened.lastIndexOf("<a ", opened.indexOf('data-testid="settings-panel-link-test-ee"')),
      opened.indexOf('data-testid="settings-panel-link-test-ee"'),
    );
    expect(tag).toContain('aria-current="page"');
    expect(opened).toContain(`href="/jobs/${JOB_ID}/settings?panel=test-ee"`);
  });

  it("defaults unknown extension keys to the three core panels without a bundle", () => {
    const markup = renderSettings({}, "?panel=test-ee");
    expect(markup).toContain('data-testid="settings-doc-eval"');
    const order = [...markup.matchAll(/data-testid="settings-panel-link-([a-z-]+)"/g)].map(
      (m) => m[1],
    );
    expect(order).toEqual(["doc-eval", "interview-eval", "seat"]);
  });

  it("maps interview-eval and legacy eval to the interview panel", () => {
    for (const search of ["?panel=interview-eval", "?panel=eval"]) {
      const markup = renderSettings({}, search);
      expect(markup).toContain('data-testid="settings-interview-eval"');
      expect(markup).not.toContain('data-testid="settings-doc-eval"');
      expect(markup).toContain("面談の観点はまだありません。足すと、評価の画面に並びます。");
      const tag = markup.slice(
        markup.lastIndexOf(
          "<a ",
          markup.indexOf('data-testid="settings-panel-link-interview-eval"'),
        ),
        markup.indexOf('data-testid="settings-panel-link-interview-eval"'),
      );
      expect(tag).toContain('aria-current="page"');
    }
  });

  it("previews configured criteria as answer rows and labels the navigation", () => {
    const markup = renderSettings(
      {
        form: {
          doc: [
            {
              type: "choice",
              label: "Screening impression",
              required: true,
              options: ["Meet", "Pass"],
            },
            { type: "text", label: "Screening feedback", required: false },
          ],
          interview: [],
        },
      },
      "",
    );
    expect(markup).toContain('aria-label="求人の設定の目次"');
    expect((markup.match(/data-testid="doc-aspects-row"/g) ?? []).length).toBe(2);
    expect(markup).toContain("Screening impression");
    // The required mark spells the shared legend (Design notes ①), never a raw ※.
    expect(markup).toContain("必須");
    expect(markup).not.toContain("※");
    // The text aspect renders the free-text box; choice renders its options.
    expect(markup).toContain("自由記述");
    expect(markup).toContain("Meet");
  });
});
