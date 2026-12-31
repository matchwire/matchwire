// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub, useLoaderData } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { OrgDefaultsPanel, type OrgDefaultsPanelView } from "./org-defaults-panel";
import { settleOverlayOpenFocus } from "./ui/overlay-open-focus.test-helper";

/**
 * After the adopt press lands, the caught-up pin leaves the loader and the
 * panel keeps only the outcome banner: its sentence says whether the
 * effective document moved (with the new brief version) or only the pin did.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const BEHIND: OrgDefaultsPanelView = {
  toVersion: 3,
  changes: [
    {
      kind: "added",
      rowId: "00000000-0000-4000-9000-000000000021",
      categoryLabel: "Shared decline criteria",
      currentText: null,
      nextText: "Decline passive candidates",
      unaffected: false,
    },
  ],
  effectiveChanges: true,
  impact: null,
};

let container: HTMLElement;
let root: Root;

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

/** Draw the panel behind a loader that goes null once the action answered `answer`. */
async function mount(
  answer: Record<string, unknown> | Promise<Record<string, unknown>>,
): Promise<void> {
  let view: OrgDefaultsPanelView | null = BEHIND;
  function Host() {
    const data = useLoaderData() as { view: OrgDefaultsPanelView | null };
    return <OrgDefaultsPanel view={data.view} />;
  }
  const Stub = createRoutesStub([
    {
      path: "/jobs/:jobId/brief",
      Component: Host,
      loader: () => ({ view }),
      action: async () => {
        const settled = await answer;
        if ("ok" in settled) view = null;
        return settled;
      },
    },
  ]);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/jobs/j1/brief"]} />
      </I18nextProvider>,
    );
  });
  await flush();
}

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function pressAdopt(): Promise<void> {
  const button = container.querySelector<HTMLButtonElement>("[data-testid='org-defaults-adopt']");
  if (button === null) throw new Error("adopt button not mounted");
  await act(async () => {
    button.click();
  });
  await flush();
}

const banner = () =>
  container.querySelector("[data-testid='org-defaults-adopted']")?.textContent ?? null;

describe("result banner after applying changes", () => {
  it("announces a new brief revision and rerun when effective behavior changes", async () => {
    await mount({ ok: true, adoptedVersion: 3, effectiveChanged: true });
    expect(banner()).toBeNull();
    await pressAdopt();
    expect(container.querySelector("[data-testid='org-defaults-panel']")).toBeNull();
    expect(banner()).toBe("反映しました。判定をやり直します。");
  });

  it("announces only a pin update when effective behavior is unchanged", async () => {
    await mount({ ok: true, adoptedVersion: 3, effectiveChanged: false });
    await pressAdopt();
    expect(banner()).toBe("反映しました。この求人に適用する内容は変わりません。");
  });

  it("announces only a pin update when no change is reported", async () => {
    await mount({ ok: true, adoptedVersion: 3 });
    await pressAdopt();
    expect(banner()).toBe("反映しました。この求人に適用する内容は変わりません。");
  });
});

describe("applying changes as a new revision", () => {
  const hand = () =>
    container.querySelector<HTMLButtonElement>("[data-testid='org-defaults-adopt']");

  it("spins with focus during submission and focuses the same section when a banner replaces the panel", async () => {
    let release: (value: Record<string, unknown>) => void = () => {};
    await mount(new Promise((resolve) => (release = resolve)));
    const section = container.querySelector("section");
    hand()?.focus();
    await act(async () => hand()?.click());
    expect(hand()?.getAttribute("aria-busy")).toBe("true");
    expect(hand()?.disabled).toBe(false);
    expect(document.activeElement).toBe(hand());
    await act(async () => release({ ok: true, adoptedVersion: 3 }));
    await flush();
    await settleOverlayOpenFocus();
    expect(hand()).toBeNull();
    expect(document.activeElement).toBe(section);
    expect(section?.getAttribute("aria-label")).toBe("全社既定の再確認");
    expect(section?.contains(container.querySelector("[data-testid='org-defaults-adopted']"))).toBe(
      true,
    );
  });

  it("retains focus on the triggering control after refusal", async () => {
    await mount({ error: "Could not apply changes" });
    hand()?.focus();
    await act(async () => hand()?.click());
    await flush();
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(hand());
    expect(hand()?.getAttribute("aria-busy")).toBeNull();
  });
});
