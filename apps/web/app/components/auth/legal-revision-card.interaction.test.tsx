// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import type { LegalRevisionViewData } from "../../auth/legal-revision-route.server";
import { jaTestInstance } from "../../i18n/test-instance";
import jaCommon from "../../locales/ja/common.json";
import type { TransportFailed } from "../../lib/transport-failure";
import { LegalRevisionCard } from "./legal-revision-card";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const TERMS_URL = "https://matchwire.ai/legal/terms";
const PRIVACY_URL = "https://matchwire.ai/legal/privacy";

const FIRST: LegalRevisionViewData = {
  metaTitle: "Consent to terms — matchwire",
  name: "Minato",
  email: "minato@example.invalid",
  mode: "consent",
  firstConsent: true,
  documents: [
    { kind: "terms", url: TERMS_URL, version: "2026-09-01" },
    { kind: "privacy", url: PRIVACY_URL, version: "2026-09-01" },
  ],
  effectiveDates: [],
  summary: null,
};

const REVISION: LegalRevisionViewData = {
  ...FIRST,
  metaTitle: "Changes to the terms and privacy policy — matchwire",
  firstConsent: false,
  effectiveDates: [
    { kind: "terms", date: "2026年10月1日" },
    { kind: "privacy", date: "2026年10月1日" },
  ],
  summary: "Article 8 now explains when we share personal data with third parties.",
};

const CONSENT_REQUIRED = "続けるには、同意のチェックが必要です。";

let container: HTMLElement;
let root: Root;
let received: Array<Record<string, FormDataEntryValue>>;
let redraw: (data: LegalRevisionViewData) => void;
let setSendFailed: (sendFailed: TransportFailed | null) => void;

/** jsdom has no navigation: swallow a row's default after React has seen the click. */
const swallowNavigation = (event: Event) => {
  if (event.target instanceof Element && event.target.closest("a[href]") !== null) {
    event.preventDefault();
  }
};

async function mount(data: LegalRevisionViewData, testIdPrefix = "legal-notice"): Promise<void> {
  received = [];
  function Host() {
    const [current, setCurrent] = useState(data);
    const [sendFailed, setFailed] = useState<TransportFailed | null>(null);
    redraw = setCurrent;
    setSendFailed = setFailed;
    return (
      <LegalRevisionCard
        data={current}
        error={null}
        sendFailed={sendFailed}
        signOut={<span data-testid="stub-signout" />}
        testIdPrefix={testIdPrefix}
      />
    );
  }
  const Stub = createRoutesStub([
    {
      path: "/legal-notice",
      Component: Host,
      action: async ({ request }) => {
        received.push(Object.fromEntries((await request.formData()).entries()));
        return null;
      },
    },
  ]);
  container = document.createElement("div");
  document.body.appendChild(container);
  document.addEventListener("click", swallowNavigation);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/legal-notice"]} />
      </I18nextProvider>,
    );
  });
  await flush();
}

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  document.removeEventListener("click", swallowNavigation);
  container.remove();
});

/** Let the router process a submission before asserting. */
async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function byTestId<T extends HTMLElement = HTMLElement>(testId: string): T {
  const element = container.querySelector<T>(`[data-testid='${testId}']`);
  if (element === null) throw new Error(`${testId} missing`);
  return element;
}

function maybeByTestId(testId: string): HTMLElement | null {
  return container.querySelector<HTMLElement>(`[data-testid='${testId}']`);
}

const box = (prefix = "legal-notice") => byTestId<HTMLInputElement>(`${prefix}-consent`);
const row = (kind: "terms" | "privacy", prefix = "legal-notice") =>
  byTestId<HTMLAnchorElement>(`${prefix}-doc-${kind}-link`);
const state = (kind: "terms" | "privacy", prefix = "legal-notice") =>
  byTestId(`${prefix}-doc-${kind}-state`);

/** The row's right-edge word, without the sr-only suffix. */
function edgeWord(kind: "terms" | "privacy", prefix = "legal-notice"): string {
  const node = state(kind, prefix).cloneNode(true) as HTMLElement;
  for (const hidden of Array.from(node.querySelectorAll(".sr-only"))) hidden.remove();
  return node.textContent ?? "";
}

async function open(kind: "terms" | "privacy", prefix = "legal-notice"): Promise<void> {
  await act(async () => {
    row(kind, prefix).click();
  });
}

async function press(prefix = "legal-notice"): Promise<void> {
  await act(async () => {
    byTestId(`${prefix}-submit`).click();
  });
  await flush();
}

for (const [arm, data] of [
  ["initial consent", FIRST],
  ["renewed consent", REVISION],
] as const) {
  describe(`${arm} flow (AC1 / AC2)`, () => {
    it("disables the checkbox after hydration, marks each opened row and enables consent after both documents open", async () => {
      await mount(data);
      expect(box().disabled).toBe(true);
      expect(box().required).toBe(false);
      expect(edgeWord("terms")).toBe("開く");
      expect(edgeWord("privacy")).toBe("開く");
      expect(state("terms").dataset.opened).toBeUndefined();
      // The rows stay doors to the new tab: opening never preventDefaults.
      expect(row("terms").target).toBe("_blank");

      await open("terms");
      expect(edgeWord("terms")).toBe("開いた");
      expect(state("terms").dataset.opened).toBe("true");
      expect(state("terms").querySelector(".sr-only")?.textContent).toBe(
        "（新しいタブで開きます）",
      );
      expect(edgeWord("privacy")).toBe("開く");
      expect(box().disabled).toBe(true);

      // Enter on a link fires its click — the same door.
      await act(async () => {
        row("privacy").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      });
      expect(edgeWord("privacy")).toBe("開いた");
      expect(box().disabled).toBe(false);
      // The words are catalog words, not colors: no amber anywhere.
      expect(container.innerHTML).not.toMatch(/amber/);
    });
  });
}

describe("ways to open a document (AC2)", () => {
  it("counts a middle click (auxclick button 1) but not a right click (button 2)", async () => {
    await mount(FIRST);
    await act(async () => {
      row("terms").dispatchEvent(new MouseEvent("auxclick", { bubbles: true, button: 2 }));
    });
    expect(edgeWord("terms")).toBe("開く");
    await act(async () => {
      row("terms").dispatchEvent(new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    });
    expect(edgeWord("terms")).toBe("開いた");
    // Opening the same row twice changes nothing.
    await open("terms");
    expect(edgeWord("terms")).toBe("開いた");
    expect(box().disabled).toBe(true);
  });
});

describe("submitting before opening documents (AC4)", () => {
  it("blocks submission, shows the inline error below the checkbox and focuses the first unopened row", async () => {
    await mount(FIRST);
    expect(maybeByTestId("legal-notice-error")).toBeNull();
    await press();
    expect(received).toHaveLength(0);
    const error = byTestId("legal-notice-error");
    expect(error.getAttribute("role")).toBe("alert");
    expect(error.textContent).toBe(CONSENT_REQUIRED);
    expect(box().getAttribute("aria-invalid")).toBe("true");
    expect(box().getAttribute("aria-describedby")).toBe(error.id);
    expect(document.activeElement).toBe(row("terms"));
    // The hand itself is never disabled (D-085).
    expect(byTestId<HTMLButtonElement>("legal-notice-submit").disabled).toBe(false);
    // No new sentence anywhere: the only words added are the rows' "opened".
    expect(container.textContent).not.toContain("開いてから");

    // Terms opened, privacy not: focus lands on the privacy row.
    await open("terms");
    await press();
    expect(received).toHaveLength(0);
    expect(document.activeElement).toBe(row("privacy"));
    // The error stays until the next attempt, like the server's refusal.
    expect(maybeByTestId("legal-notice-error")).not.toBeNull();
  });
});

describe("submitting after opening every document (AC5)", () => {
  it("focuses the unchecked box and shows a localized inline error without native required, then clears it and posts after selection", async () => {
    await mount(FIRST);
    await open("terms");
    await open("privacy");
    expect(box().disabled).toBe(false);
    expect(box().required).toBe(false);
    expect(box().closest("form")?.hasAttribute("novalidate")).toBe(true);
    await press();
    expect(received).toHaveLength(0);
    // The browser has no sentence of its own: the client's refusal is the
    // one the box is described by.
    expect(box().validity.valueMissing).toBe(false);
    expect(box().validationMessage).toBe("");
    const error = byTestId("legal-notice-error");
    expect(error.getAttribute("role")).toBe("alert");
    expect(error.textContent).toBe(CONSENT_REQUIRED);
    expect(box().getAttribute("aria-invalid")).toBe("true");
    expect(box().getAttribute("aria-describedby")).toBe(error.id);
    expect(document.activeElement).toBe(box());

    await act(async () => {
      box().click();
    });
    expect(box().checked).toBe(true);
    expect(maybeByTestId("legal-notice-error")).toBeNull();
    expect(box().getAttribute("aria-invalid")).toBeNull();
    await press();
    expect(received).toHaveLength(1);
    expect(received[0]?.legalConsent).toBe("on");
    expect(received[0]?.presented).toBeDefined();
  });
});

describe("rendering again (AC3)", () => {
  it("resets opened documents on a changed revision (409) but preserves them on the same revision (400)", async () => {
    await mount(FIRST);
    await open("terms");
    await open("privacy");
    expect(box().disabled).toBe(false);

    // The same set redrawn: nothing is lost.
    await act(async () => {
      redraw({ ...FIRST });
    });
    expect(edgeWord("terms")).toBe("開いた");
    expect(box().disabled).toBe(false);

    // A fresh stale set (the loader's answer after a 409): start over.
    await act(async () => {
      redraw({
        ...FIRST,
        documents: [
          { kind: "terms", url: TERMS_URL, version: "2026-10-01" },
          { kind: "privacy", url: PRIVACY_URL, version: "2026-09-01" },
        ],
      });
    });
    expect(edgeWord("terms")).toBe("開く");
    expect(edgeWord("privacy")).toBe("開く");
    expect(box().disabled).toBe(true);
  });
});

describe("notification flow (AC6)", () => {
  it("keeps the Open label and allows confirmation without a checkbox after opening a row", async () => {
    await mount({ ...REVISION, mode: "notice", summary: null });
    expect(maybeByTestId("legal-notice-consent")).toBeNull();
    await open("terms");
    expect(edgeWord("terms")).toBe("開く");
    expect(state("terms").dataset.opened).toBeUndefined();
    await press();
    expect(received).toHaveLength(1);
    expect(maybeByTestId("legal-notice-error")).toBeNull();
  });
});

describe("single-document configuration (AC1)", () => {
  it("enables the checkbox after opening the only document", async () => {
    await mount({
      ...FIRST,
      documents: [{ kind: "privacy", url: PRIVACY_URL, version: "v1" }],
    });
    expect(box().disabled).toBe(true);
    await open("privacy");
    expect(box().disabled).toBe(false);
  });
});

describe("staff page at /org/legal-notice (AC8)", () => {
  it("behaves identically when only testIdPrefix changes on the shared component", async () => {
    await mount(FIRST, "org-legal-notice");
    expect(box("org-legal-notice").disabled).toBe(true);
    await open("terms", "org-legal-notice");
    expect(edgeWord("terms", "org-legal-notice")).toBe("開いた");
    expect(box("org-legal-notice").disabled).toBe(true);
    await open("privacy", "org-legal-notice");
    expect(box("org-legal-notice").disabled).toBe(false);
  });
});

describe("connection loss before a decision (D-248)", () => {
  it("shows a send-failed alert above the rows without a revision warning, preserves state and clears the alert on a decision", async () => {
    await mount(REVISION);
    await open("terms");
    await open("privacy");
    await act(async () => {
      box().click();
    });
    expect(box().checked).toBe(true);

    await act(async () => {
      setSendFailed({ transportFailed: true });
    });
    const banner = maybeByTestId("send-failed");
    if (banner === null) throw new Error("send-failed missing");
    expect(banner.getAttribute("role")).toBe("alert");
    expect(banner.textContent).toContain(jaCommon.error.sendFailed);
    // The revised seat is the cut-off send's seat — the two never share one
    // answer — and it sits above the rows.
    expect(maybeByTestId("legal-notice-revised")).toBeNull();
    expect(banner.compareDocumentPosition(row("terms")) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(edgeWord("terms")).toBe("開いた");
    expect(edgeWord("privacy")).toBe("開いた");
    expect(box().checked).toBe(true);
    expect(box().disabled).toBe(false);
    expect(maybeByTestId("legal-notice-error")).toBeNull();

    await act(async () => {
      setSendFailed(null);
    });
    expect(maybeByTestId("send-failed")).toBeNull();
    expect(box().checked).toBe(true);
  });
});
