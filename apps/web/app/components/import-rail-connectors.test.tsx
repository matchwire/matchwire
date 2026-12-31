import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { type ConnectorLaneView, ImportRail, mergeConnectorPicks } from "./import-rail";

function renderRail(options: { connectors?: ConnectorLaneView[] }): string {
  const Stub = createRoutesStub([
    {
      path: "/",
      Component: () => (
        <ImportRail
          sources={[]}
          hasPending={false}
          storageConfigured={true}
          action="/jobs/new"
          acceptJson={false}
          allowPaste
          defaultExpanded
          {...options}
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

function expectStaffConnectionsTab(markup: string) {
  expect(markup).toContain('href="/org?settings=connections"');
  expect(markup).not.toContain('"/?settings=connections"');
  expect(markup).not.toContain("/org/connections");
}

describe("the rail's connector lane", () => {
  it("is absent entirely without configured providers (the env gate's mirror)", () => {
    const markup = renderRail({});
    expect(markup).not.toContain('data-testid="import-connectors"');
    expect(markup).not.toContain("外部ソース");
  });

  it("offers the picker for a live connection", () => {
    const markup = renderRail({
      connectors: [{ provider: "google_drive", connected: true, invalid: false }],
    });
    expect(markup).toContain('data-testid="import-connectors"');
    expect(markup).toContain('data-testid="connector-pick-google_drive"');
    expect(markup).toContain("Google Drive");
    expect(markup).not.toContain('data-testid="connector-settings-link-google_drive"');
  });

  it("not connected: every full-staff viewer gets the settings-modal link", () => {
    const lanes: ConnectorLaneView[] = [{ provider: "notion", connected: false, invalid: false }];
    const markup = renderRail({ connectors: lanes });
    expect(markup).toContain('data-testid="connector-settings-link-notion"');
    expectStaffConnectionsTab(markup);
    expect(markup).not.toContain('data-testid="connector-pick-notion"');
  });

  it("invalid: neutral reconnection chip, picker withheld", () => {
    const markup = renderRail({
      connectors: [{ provider: "google_drive", connected: false, invalid: true }],
    });
    expect(markup).toContain('data-testid="connector-lane-invalid-google_drive"');
    expect(markup).toContain("再接続が必要");
    expect(markup).toContain('data-testid="connector-settings-link-google_drive"');
    expect(markup).not.toContain('data-testid="connector-pick-google_drive"');
  });
});

describe("mergeConnectorPicks", () => {
  it("folds a repeated (provider, ref) and keeps the first label", () => {
    const merged = mergeConnectorPicks(
      [{ provider: "google_drive", ref: "file-1", label: "Job posting" }],
      [
        { provider: "google_drive", ref: "file-1", label: "Job posting (select again)" },
        { provider: "google_drive", ref: "file-2", label: "Interview notes" },
        { provider: "notion", ref: "file-1", label: "Another provider with the same ID" },
      ],
    );
    expect(merged).toEqual([
      { provider: "google_drive", ref: "file-1", label: "Job posting" },
      { provider: "google_drive", ref: "file-2", label: "Interview notes" },
      { provider: "notion", ref: "file-1", label: "Another provider with the same ID" },
    ]);
  });
});
