import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { classesByTestId } from "../testing/tag-classes";
import { PublicChrome } from "./public-chrome";

function renderChrome(): string {
  const Stub = createRoutesStub([
    {
      path: "/public/jobs",
      Component: () => (
        <PublicChrome signInHref="/signin">
          <main />
        </PublicChrome>
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/public/jobs"]} />
    </I18nextProvider>,
  );
}

describe("public header pointer targets (D-207)", () => {
  it("gives the logo link a 44×44 coarse target and vertically centers the lockup", () => {
    const markup = renderChrome();
    expect(classesByTestId(markup, "public-chrome-home")).toEqual(
      expect.arrayContaining(["coarse-hit-target", "inline-flex", "items-center"]),
    );
    expect(markup).toContain('href="/"');
  });

  it("uses the same bounds for Sign in while preserving custom styling", () => {
    expect(classesByTestId(renderChrome(), "public-chrome-signin")).toEqual(
      expect.arrayContaining(["coarse-hit-target", "inline-flex", "underline-offset-4"]),
    );
  });

  it("wraps language, theme and sign-in controls within the available width", () => {
    expect(classesByTestId(renderChrome(), "public-chrome-furniture")).toEqual(
      expect.arrayContaining(["flex", "flex-wrap", "max-w-full", "justify-end", "shrink-0"]),
    );
  });
});
