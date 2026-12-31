import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import {
  StaffConnectionsSettings,
  type StaffConnectionsSettingsData,
} from "./staff-connections-settings";

/**
 * The staff connections tab's import source rows, as markup: what holds the
 * row's fold (D-307). The armed disconnect and the wire are the settings
 * modal's interaction suite's.
 */

function render(connectors: StaffConnectionsSettingsData["connectors"]): string {
  const data: StaffConnectionsSettingsData = {
    isEvaluator: false,
    calendar: { configured: false, connections: [] },
    connectors,
  };
  const Stub = createRoutesStub([
    {
      path: "/host",
      Component: () => (
        <StaffConnectionsSettings data={data} action="/api/org-settings-connections" />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/host"]} />
    </I18nextProvider>,
  );
}

const classesOf = (markup: string, tag: string, testId: string): string[] | undefined =>
  markup.match(new RegExp(`<${tag} class="([^"]*)" data-testid="${testId}">`))?.[1]?.split(/\s+/);

describe("employer connections import source wrapping (D-307)", () => {
  it("wraps controls below long names and breaks oversized words within the name column without shrinking it to zero", () => {
    const markup = render([
      {
        provider: "google_drive",
        connection: { accountLabel: "recruit@example.com", invalid: true },
      },
      { provider: "notion", connection: null },
    ]);
    for (const provider of ["google_drive", "notion"]) {
      expect(classesOf(markup, "li", `source-row-${provider}`)).toContain("flex-wrap");
      const name = classesOf(markup, "div", `source-name-${provider}`);
      expect(name).toBeDefined();
      // `min-w-0` lets a flex column shrink under its longest word: the word
      // then leaves the column and the row never wraps.
      expect(name).toContain("flex-1");
      expect(name?.filter((entry) => entry.includes("min-w-"))).toEqual([]);
      expect(name).not.toContain("overflow-hidden");
      // The row's own width caps the column, and a word wider than that breaks.
      expect(name).toContain("max-w-full");
      expect(name).toContain("wrap-break-word");
      // `wrap-anywhere` would make the longest word one character wide: the row would never wrap.
      expect(name).not.toContain("wrap-anywhere");
    }
  });

  it("groups one or two buttons with wrapping and lets an expanded confirmation use the full row", () => {
    const markup = render([
      {
        provider: "google_drive",
        connection: { accountLabel: "recruit@example.com", invalid: true },
      },
      { provider: "notion", connection: { accountLabel: "Recruiting", invalid: false } },
    ]);
    const actions = (provider: string) => {
      const from = markup.indexOf(`data-testid="source-actions-${provider}"`);
      return markup.slice(from, markup.indexOf("</li>", from));
    };
    expect(actions("google_drive")).toContain("source-reconnect-google_drive");
    expect(actions("google_drive")).toContain("source-disconnect-start-google_drive");
    expect(actions("notion")).not.toContain("source-reconnect-");
    expect(actions("notion")).toContain("source-disconnect-start-notion");
    for (const provider of ["google_drive", "notion"]) {
      const set = classesOf(markup, "div", `source-actions-${provider}`);
      expect(set).toContain("flex-wrap");
      // Two buttons wider than the row fold inside the set instead of leaving it.
      expect(set).not.toContain("shrink-0");
      expect(set).toContain("has-data-confirm-armed:contents");
    }
  });

  it("groups the single Connect button identically on disconnected rows", () => {
    const markup = render([{ provider: "notion", connection: null }]);
    const from = markup.indexOf('data-testid="source-actions-notion"');
    expect(from).toBeGreaterThan(-1);
    expect(markup.slice(from, markup.indexOf("</li>", from))).toContain("source-connect-notion");
  });
});
