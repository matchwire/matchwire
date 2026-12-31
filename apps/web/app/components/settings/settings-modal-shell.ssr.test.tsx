import { renderToStaticMarkup } from "react-dom/server";
import { useRef } from "react";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { SettingsModalShell } from "./settings-modal-shell";

function Host() {
  const returnFocusRef = useRef<HTMLButtonElement>(null);
  return (
    <SettingsModalShell
      realm="candidate"
      returnFocusRef={returnFocusRef}
      renderPanels={() => null}
    />
  );
}

it("renders invalid settings link recovery before effects for SSR and no JavaScript", () => {
  const Stub = createRoutesStub([{ path: "/profile", Component: Host }]);
  const markup = renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/profile?settings=bogus"]} />
    </I18nextProvider>,
  );
  expect(markup).toContain('data-testid="settings-invalid-recovery"');
  expect(markup).toContain("アカウント設定から開き直せます");
});
