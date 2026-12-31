import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { classesByTestId } from "../../testing/tag-classes";
import { LocaleSwitcher } from "./locale-switcher";

/**
 * The entrance and public-chrome language pill is its own coarse hit box
 * (D-273) and keeps the face it shares with the theme pill. Its options are
 * `DropdownMenuItem`s, pinned with the part; opening and submitting run in
 * the e2e.
 */
describe("LocaleSwitcher", () => {
  it("the pill carries the coarse hit box on its own face", () => {
    const Stub = createRoutesStub([{ path: "/signin", Component: () => <LocaleSwitcher /> }]);
    const markup = renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/signin"]} />
      </I18nextProvider>,
    );
    const classes = classesByTestId(markup, "locale-switcher");
    for (const token of ["coarse-hit-target", "rounded-full", "text-fg-muted", "text-meta"]) {
      expect(classes).toContain(token);
    }
  });
});
