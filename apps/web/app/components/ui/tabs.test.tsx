import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import {
  LinkTab,
  LinkTabs,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  UNDERLINE_TAB_LIST_CLASSES,
  UNDERLINE_TAB_TRIGGER_CLASSES,
} from "./tabs";

/**
 * Selected tabs use the accepted mock's wire underline and faint counts. Radix owns
 * roving focus; styleguide E2E covers switching.
 */
describe("Tabs", () => {
  function render(): string {
    return renderToStaticMarkup(
      <Tabs defaultValue="interviewing">
        <TabsList>
          <TabsTrigger value="applied" count={12}>
            Applied
          </TabsTrigger>
          <TabsTrigger value="interviewing" count={5}>
            Interviewing
          </TabsTrigger>
        </TabsList>
        <TabsContent value="interviewing">Candidates interviewing</TabsContent>
      </Tabs>,
    );
  }

  it("marks the selected trigger with the wire underline classes", () => {
    const markup = render();
    expect(markup).toContain('data-state="active"');
    expect(markup).toContain("data-[state=active]:border-wire");
    expect(markup).toContain("data-[state=active]:text-wire-text");
    expect(markup).toContain('role="tablist"');
    expect(markup).toContain("Candidates interviewing");
  });

  it("renders counts in the muted neutral color — the trigger draws tint under hover and selection (§4, D-206)", () => {
    const markup = render();
    expect(markup).toContain('<span class="text-fg-muted">12</span>');
    expect(markup).toContain('<span class="text-fg-muted">5</span>');
    expect(markup).not.toContain("text-fg-faint");
  });

  it("uses a vertical surface-2 rail with wire-tint pills from sm up and underlines below sm", () => {
    const markup = renderToStaticMarkup(
      <Tabs defaultValue="general" orientation="vertical">
        <TabsList variant="rail">
          <TabsTrigger value="general" variant="rail">
            General
          </TabsTrigger>
        </TabsList>
        <TabsContent value="general">Content</TabsContent>
      </Tabs>,
    );
    expect(markup).toContain('aria-orientation="vertical"');
    // The rail face (sm+).
    expect(markup).toContain("sm:flex-col");
    expect(markup).toContain("sm:bg-surface-2");
    expect(markup).toContain("sm:rounded-full");
    expect(markup).toContain("sm:data-[state=active]:bg-wire-tint");
    // The mobile face keeps the underline grammar.
    expect(markup).toContain("border-b-2");
    expect(markup).toContain("data-[state=active]:border-wire");
  });

  it("every trigger is its own coarse target through the shared constant (D-207)", () => {
    expect(UNDERLINE_TAB_TRIGGER_CLASSES.split(" ")).toContain("coarse-hit-target");
    const underline = render();
    expect(
      underline.match(/<button[^>]*role="tab"[^>]*class="[^"]*coarse-hit-target/g),
    ).toHaveLength(2);
    const rail = renderToStaticMarkup(
      <Tabs defaultValue="general" orientation="vertical">
        <TabsList variant="rail">
          <TabsTrigger value="general" variant="rail">
            General
          </TabsTrigger>
        </TabsList>
        <TabsContent value="general">Content</TabsContent>
      </Tabs>,
    );
    expect(rail.match(/<button[^>]*role="tab"[^>]*class="[^"]*coarse-hit-target/g)).toHaveLength(1);
  });

  it("defaults to underline without rail classes", () => {
    const markup = render();
    expect(markup).not.toContain("sm:bg-surface-2");
    expect(markup).not.toContain("sm:rounded-full");
  });
});

/**
 * The link grammar for a same-route `?tab=` rail that draws no panel: a
 * named `<nav>` of links, the current one saying `aria-current="page"`, no
 * tablist/tab roles and therefore no `aria-controls` pointing at a panel
 * that never renders — while the underline grammar stays the Radix rail's
 * own constants.
 */
describe("LinkTabs", () => {
  function renderRail(current: "open" | "draft"): string {
    const Stub = createRoutesStub([
      {
        path: "/",
        Component: () => (
          <LinkTabs aria-label="Job status">
            <LinkTab to="/jobs" current={current === "open"} count={3} data-testid="tab-open">
              Published
            </LinkTab>
            <LinkTab
              to="/jobs?tab=draft"
              current={current === "draft"}
              count={2}
              data-testid="tab-draft"
            >
              Draft
            </LinkTab>
          </LinkTabs>
        ),
      },
    ]);
    return renderToStaticMarkup(<Stub initialEntries={["/"]} />);
  }

  it("renders a named nav of links — no tablist, no tab role, no aria-controls", () => {
    const markup = renderRail("open");
    expect(markup.slice(0, markup.indexOf(">"))).toContain('<nav class="');
    expect(markup.slice(0, markup.indexOf(">"))).toContain('aria-label="Job status"');
    expect(markup).toContain('href="/jobs"');
    expect(markup).toContain('href="/jobs?tab=draft"');
    expect(markup).not.toContain('role="tablist"');
    expect(markup).not.toContain('role="tab"');
    expect(markup).not.toContain("aria-controls");
    expect(markup).not.toContain("aria-selected");
  });

  it("only the current tab carries aria-current=page and data-state=active; the rest are inactive", () => {
    // Plain string operations only — the body-parser sweep's lexer treats a
    // quote inside a regex literal as blinding (job-tabs-head.test.tsx).
    const tagOf = (markup: string, testId: string): string => {
      const at = markup.indexOf(`data-testid="${testId}"`);
      return markup.slice(markup.lastIndexOf("<a ", at), markup.indexOf(">", at));
    };
    const open = renderRail("open");
    expect(open.split('aria-current="page"').length - 1).toBe(1);
    expect(tagOf(open, "tab-open")).toContain('aria-current="page"');
    expect(tagOf(open, "tab-open")).toContain('data-state="active"');
    expect(tagOf(open, "tab-draft")).not.toContain("aria-current");
    expect(tagOf(open, "tab-draft")).toContain('data-state="inactive"');
    const draft = renderRail("draft");
    expect(tagOf(draft, "tab-draft")).toContain('aria-current="page"');
    expect(tagOf(draft, "tab-draft")).toContain('data-state="active"');
    expect(tagOf(draft, "tab-open")).toContain('data-state="inactive"');
  });

  it("shares the Radix rail's underline constants and renders faint counts (§6)", () => {
    const markup = renderRail("open");
    expect(markup).toContain(UNDERLINE_TAB_LIST_CLASSES);
    // The link tabs are coarse targets through the same constant (D-207).
    expect(markup.match(/<a [^>]*class="[^"]*coarse-hit-target/g)).toHaveLength(2);
    expect(markup).toContain("data-[state=active]:border-wire");
    expect(markup).toContain("data-[state=active]:text-wire-text");
    // LinkTab sits on paper, never on a tint: its count keeps §6's faint (D-206).
    expect(markup).toContain('<span class="text-fg-faint">3</span>');
    expect(markup).toContain('<span class="text-fg-faint">2</span>');
  });
});
