import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { CriteriaList } from "./criteria-list";

function render(node: React.ReactElement): string {
  const Stub = createRoutesStub([{ path: "/", Component: () => node }]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/"]} />
    </I18nextProvider>,
  );
}

describe("CriteriaList brief link", () => {
  it("shows a link for no_brief with briefHref and only text otherwise", () => {
    const withDoor = render(
      <CriteriaList state={{ kind: "no_brief" }} briefHref="/jobs/j1/tell" />,
    );
    expect(withDoor).toContain('data-testid="criteria-brief-door"');
    expect(withDoor).toContain('href="/jobs/j1/tell"');
    const without = render(<CriteriaList state={{ kind: "no_brief" }} />);
    expect(without).toContain('data-testid="criteria-no-brief"');
    expect(without).not.toContain('data-testid="criteria-brief-door"');
  });
});
