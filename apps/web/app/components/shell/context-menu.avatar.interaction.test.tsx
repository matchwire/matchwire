// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import type { AppShellIdentity } from "./app-shell";
import { ShellContextMenu } from "./context-menu";

/**
 * The image chip's load-error fallback: a broken presign (an expired URL in
 * a long-lived tab) must land back on the initials chip, never a broken
 * image. Static markup cannot fire `onError`, so this runs in jsdom.
 */

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const identity: AppShellIdentity = {
  realm: "candidate",
  name: "Minato Aizawa",
  email: "minato@example.com",
  onboarded: true,
  avatarUrl: "https://signed.example/avatars/p/avatar-1a2b3c4d.jpg",
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root !== null) act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe("ShellContextMenu avatar fallback", () => {
  it("an image load error falls back to the initials chip", () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(
        <I18nextProvider i18n={jaTestInstance()}>
          <MemoryRouter initialEntries={["/profile"]}>
            <ShellContextMenu identity={identity} />
          </MemoryRouter>
        </I18nextProvider>,
      );
    });
    const image = container.querySelector('[data-testid="shell-avatar-image"]');
    expect(image).not.toBeNull();
    act(() => {
      image?.dispatchEvent(new Event("error"));
    });
    expect(container.querySelector('[data-testid="shell-avatar-image"]')).toBeNull();
    expect(container.textContent).toContain("M");
  });
});
