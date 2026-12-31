import { describe, expect, it } from "vitest";
import { Button } from "./button";
import { renderJa } from "./i18n.test-helper";
import { PageHeader } from "./page-header";

/**
 * PageHeader renders a page-scale title, labeled breadcrumbs on nested pages,
 * and a right-aligned action slot.
 */
const H1_LANDING = '<h1 tabindex="-1" class="m-0 font-bold text-fg text-page outline-none">';

describe("PageHeader", () => {
  it("renders title (text-page), breadcrumbs nav and the actions slot", () => {
    const markup = renderJa(
      <PageHeader
        breadcrumbs={[{ label: "Job", href: "/jobs" }, { label: "Senior backend engineer" }]}
        title="Senior backend engineer"
        description="Job details and hiring pipeline."
        actions={<Button>Edit</Button>}
      />,
    );
    expect(markup).toContain('aria-label="パンくず"');
    expect(markup).toContain('href="/jobs"');
    // The current breadcrumb is unlinked and marked with `aria-current`.
    expect(markup).toContain('aria-current="page"');
    expect(markup).toMatch(/<h1[^>]*class="[^"]*text-page[^"]*"/);
    expect(markup).toContain("Job details and hiring pipeline.");
    expect(markup).toContain("Edit");
  });

  it("omits breadcrumbs, description and actions when absent on a top-level page", () => {
    const markup = renderJa(<PageHeader title="Candidate search" />);
    expect(markup).toContain("Candidate search");
    expect(markup).not.toContain("<nav");
    expect(markup).not.toContain("aria-current");
  });

  it("a linked crumb wears the standalone link's coarse hit box as an inline-flex box (D-212)", () => {
    const markup = renderJa(
      <PageHeader
        breadcrumbs={[{ label: "Job", href: "/jobs" }, { label: "Current location" }]}
        title="Current location"
      />,
    );
    const crumb = /<a[^>]*href="\/jobs"[^>]*>/.exec(markup)?.[0] ?? "";
    expect(crumb).toMatch(/class="[^"]*\binline-link\b/);
    expect(crumb).toMatch(/class="[^"]*\bcoarse-hit-target\b/);
    expect(crumb).toMatch(/class="[^"]*\binline-flex\b/);
    expect(crumb).toMatch(/class="[^"]*\bitems-center\b/);
  });

  it("never links the last crumb even when it carries an href", () => {
    const markup = renderJa(
      <PageHeader
        breadcrumbs={[
          { label: "Candidate", href: "/candidates" },
          { label: "Current location", href: "/candidates/self" },
        ]}
        title="Current location"
      />,
    );
    expect(markup).toContain('href="/candidates"');
    expect(markup).not.toContain('href="/candidates/self"');
  });
});

/**
 * `titleAside`: chips and counts beside the title are the h1's SIBLING,
 * so the heading's accessible name is the title text alone; without it the
 * DOM is unchanged.
 */
describe("PageHeader titleAside", () => {
  it("renders the aside outside the h1, on the same row; the h1 holds the title alone", () => {
    const markup = renderJa(
      <PageHeader
        title="Job"
        titleAside={
          <span data-testid="jobs-count" className="text-fg-muted text-meta">
            16 jobs
          </span>
        }
      />,
    );
    expect(markup).toContain(
      `<div class="flex flex-wrap items-center gap-2">${H1_LANDING}Job</h1><span data-testid="jobs-count"`,
    );
    expect(markup.indexOf("</h1>")).toBeLessThan(markup.indexOf('data-testid="jobs-count"'));
  });

  it("without titleAside the h1 is the column's direct child, as before", () => {
    const markup = renderJa(<PageHeader title="Candidate search" />);
    expect(markup).toContain(
      `<div class="flex min-w-0 flex-col gap-1">${H1_LANDING}Candidate search</h1></div>`,
    );
    expect(markup).not.toContain("flex flex-wrap items-center gap-2");
  });
});
