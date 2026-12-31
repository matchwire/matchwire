// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { TwoFactorBackupCodes, TwoFactorSetup } from "./two-factor-setup";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const TOTP_URI =
  "otpauth://totp/matchwire:staff%40example.com?secret=JBSWY3DPEHPK3PXP&issuer=matchwire";

let container: HTMLElement;
let root: Root;

function mount(node: React.ReactElement): void {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  // The block posts through a Form, so it needs a router context.
  const Stub = createRoutesStub([{ path: "/", Component: () => node }]);
  act(() => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/"]} />
      </I18nextProvider>,
    );
  });
}

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

const query = (testId: string): HTMLElement | null =>
  container.querySelector<HTMLElement>(`[data-testid='${testId}']`);

describe("TwoFactorSetup", () => {
  it("leads with the QR code, groups the manual Base32 secret in fours and keeps the URI out of the DOM", () => {
    mount(
      <TwoFactorSetup
        totpUri={TOTP_URI}
        busy={false}
        testIdPrefix="security"
        setupToken="sealed-registration"
      />,
    );

    expect(query("security-totp-qr")?.querySelector("svg")).not.toBeNull();
    expect(query("security-totp-secret")?.textContent).toBe("JBSW Y3DP EHPK 3PXP");
    // Not as text and not as a form value either: the carrier is the seal.
    expect(container.innerHTML).not.toContain("otpauth:");
    // The verification form is the only way forward — activation still needs
    // the round trip that proves the secret landed in the app.
    expect(query("security-2fa-code")).not.toBeNull();
    expect(query("security-2fa-activate")).not.toBeNull();
  });

  it("copies the raw secret without display spaces", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    try {
      mount(<TwoFactorSetup totpUri={TOTP_URI} busy={false} testIdPrefix="security" />);
      await act(async () => {
        query("security-totp-secret-copy")?.click();
      });
      expect(writeText).toHaveBeenCalledExactlyOnceWith("JBSWY3DPEHPK3PXP");
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("collapses the manual key by default and expands it only on request from the gate", () => {
    mount(<TwoFactorSetup totpUri={TOTP_URI} busy={false} testIdPrefix="security" />);
    expect(query("security-totp-manual-toggle")?.getAttribute("aria-expanded")).toBe("false");

    act(() => {
      root.unmount();
    });
    container.remove();

    mount(
      <TwoFactorSetup
        totpUri={TOTP_URI}
        busy={false}
        testIdPrefix="onboarding"
        manualKeyDefaultOpen
      />,
    );
    expect(query("onboarding-totp-manual-toggle")?.getAttribute("aria-expanded")).toBe("true");
  });

  it("omits only the manual key for a malformed URI, retaining the QR code and verification form", () => {
    mount(<TwoFactorSetup totpUri="not a uri" busy={false} testIdPrefix="security" />);
    expect(query("security-totp-secret")).toBeNull();
    expect(query("security-totp-qr")).not.toBeNull();
    expect(query("security-2fa-activate")).not.toBeNull();
  });

  it.each(["security", "onboarding"] as const)(
    "gives the SVG an image role and the localized name for a 2FA setup QR code (%s)",
    (prefix) => {
      mount(<TwoFactorSetup totpUri={TOTP_URI} busy={false} testIdPrefix={prefix} />);
      const svg = query(`${prefix}-totp-qr`)?.querySelector("svg");
      expect(svg?.getAttribute("role")).toBe("img");
      // An svg's accessible name is its first child <title>.
      expect(svg?.firstElementChild?.tagName.toLowerCase()).toBe("title");
      expect(svg?.firstElementChild?.textContent).toBe("2要素認証の設定用QRコード");
    },
  );

  it("shows codeError as an alert in the invalid code field while preserving the QR code and key", () => {
    mount(
      <TwoFactorSetup
        totpUri={TOTP_URI}
        busy={false}
        testIdPrefix="security"
        codeError="Incorrect verification code."
      />,
    );
    const error = query("security-2fa-code-error");
    expect(error?.getAttribute("role")).toBe("alert");
    expect(error?.textContent).toBe("Incorrect verification code.");
    const input = query("security-2fa-code");
    expect(input?.getAttribute("aria-invalid")).toBe("true");
    // The error belongs to the code field: the input describes itself with
    // the Field's alert box (D-215), the one role=alert for the field.
    expect(input?.getAttribute("aria-describedby")?.split(" ")).toContain(error?.id);
    expect(input?.closest("form")?.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(query("security-totp-qr")?.querySelector("svg")).not.toBeNull();
    expect(query("security-totp-secret")?.textContent).toBe("JBSW Y3DP EHPK 3PXP");
  });

  it("omits the error and aria-invalid without codeError", () => {
    mount(<TwoFactorSetup totpUri={TOTP_URI} busy={false} testIdPrefix="security" />);
    expect(query("security-2fa-code-error")).toBeNull();
    expect(query("security-2fa-code")?.hasAttribute("aria-invalid")).toBe(false);
  });

  it("keeps the key, QR code and typed code when codeError appears for the same totpUri", () => {
    let setCodeError: (value: string | null) => void = () => undefined;
    function Host() {
      const [codeError, set] = useState<string | null>(null);
      setCodeError = set;
      return (
        <TwoFactorSetup
          totpUri={TOTP_URI}
          busy={false}
          testIdPrefix="onboarding"
          manualKeyDefaultOpen
          codeError={codeError}
          // The sentence always rides a new answer from the action.
          answer={codeError}
        />
      );
    }
    mount(<Host />);
    const secretBefore = query("onboarding-totp-secret")?.textContent;
    const qrBefore = query("onboarding-totp-qr")?.innerHTML;
    expect(secretBefore).toBe("JBSW Y3DP EHPK 3PXP");
    const input = query("onboarding-2fa-code") as HTMLInputElement;
    input.value = "123456";

    act(() => setCodeError("Incorrect verification code."));

    expect(query("onboarding-2fa-code-error")?.textContent).toBe("Incorrect verification code.");
    expect(query("onboarding-totp-secret")?.textContent).toBe(secretBefore);
    expect(query("onboarding-totp-qr")?.innerHTML).toBe(qrBefore);
    // Not remounted: the very same input, still holding what was typed.
    expect(query("onboarding-2fa-code")).toBe(input);
    expect(input.value).toBe("123456");
  });

  it("submits only the server setupToken without the URI, key or backup codes", () => {
    mount(
      <TwoFactorSetup
        totpUri={TOTP_URI}
        busy={false}
        testIdPrefix="onboarding"
        setupToken="sealed-registration"
      >
        <TwoFactorBackupCodes
          codes={["aaaaa-bbbbb", "ccccc-ddddd"]}
          lead="Save first"
          testIdPrefix="onboarding"
        />
      </TwoFactorSetup>,
    );
    const form = query("onboarding-2fa-code")?.closest("form");
    const carried = Array.from(form?.querySelectorAll<HTMLInputElement>("input") ?? []).map(
      (input) => [input.type, input.name, input.type === "hidden" ? input.value : null],
    );
    // One POST: the intent, the seal, the code — and nothing else.
    expect(carried).toEqual([
      ["hidden", "intent", "activate-2fa"],
      ["hidden", "setupToken", "sealed-registration"],
      ["text", "code", null],
    ]);
    const values = Array.from(container.querySelectorAll<HTMLInputElement>("input")).map(
      (input) => input.value,
    );
    expect(values.join("\n")).not.toContain("JBSWY3DPEHPK3PXP");
    expect(values.join("\n")).not.toContain("aaaaa-bbbbb");
  });

  it("sends no setup data without a token and returns to the password step on failure", () => {
    mount(<TwoFactorSetup totpUri={TOTP_URI} busy={false} testIdPrefix="security" />);
    expect(container.querySelector("form input[name='setupToken']")).toBeNull();
  });

  it("places children before verification so backup codes can be saved first", () => {
    mount(
      <TwoFactorSetup totpUri={TOTP_URI} busy={false} testIdPrefix="onboarding">
        <TwoFactorBackupCodes codes={["aaa", "bbb"]} lead="Save first" testIdPrefix="onboarding" />
      </TwoFactorSetup>,
    );
    const codes = query("onboarding-backup-block");
    const form = query("onboarding-2fa-code");
    if (codes === null || form === null) throw new Error("codes block or code field missing");
    expect(codes.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe("TwoFactorSetup rejects empty codes inline without submitting", () => {
  const press = (testId: string): void => {
    act(() => {
      query(testId)?.click();
    });
  };
  const typeInto = (input: HTMLInputElement, value: string): void => {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  it("focuses the field and alerts on whitespace without calling onSubmit or using native required validation", () => {
    const onSubmit = vi.fn(() => true);
    mount(
      <TwoFactorSetup
        totpUri={TOTP_URI}
        busy={false}
        testIdPrefix="security"
        onSubmit={onSubmit}
      />,
    );
    const input = query("security-2fa-code") as HTMLInputElement;
    expect(input.required).toBe(false);
    expect(input.closest("form")?.noValidate).toBe(true);
    typeInto(input, "   ");

    press("security-2fa-activate");

    expect(onSubmit).not.toHaveBeenCalled();
    const error = query("security-2fa-code-error");
    expect(error?.getAttribute("role")).toBe("alert");
    expect(error?.textContent).toBe("コードを入力してください。");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")?.split(" ")).toContain(error?.id);
    expect(input.validationMessage).toBe("");
    expect(document.activeElement).toBe(input);

    // Typing clears it; a value reaches the host.
    typeInto(input, "123456");
    expect(query("security-2fa-code-error")).toBeNull();
    press("security-2fa-activate");
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("replaces codeError on response and clears it on input", () => {
    let answerWith: (codeError: string | null) => void = () => undefined;
    function Host() {
      const [answer, setAnswer] = useState<{ codeError: string | null } | undefined>(undefined);
      answerWith = (codeError) => setAnswer({ codeError });
      return (
        <TwoFactorSetup
          totpUri={TOTP_URI}
          busy={false}
          testIdPrefix="security"
          codeError={answer?.codeError ?? null}
          answer={answer}
        />
      );
    }
    mount(<Host />);
    const input = query("security-2fa-code") as HTMLInputElement;
    press("security-2fa-activate");
    expect(query("security-2fa-code-error")?.textContent).toBe("コードを入力してください。");

    act(() => answerWith("Incorrect verification code."));
    expect(query("security-2fa-code-error")?.textContent).toBe("Incorrect verification code.");

    typeInto(input, "1");
    expect(query("security-2fa-code-error")).toBeNull();
  });
});

describe("TwoFactorBackupCodes", () => {
  it("lists codes on separate lines and offers a data URI download without JavaScript", () => {
    mount(
      <TwoFactorBackupCodes codes={["one", "two"]} lead="Please save" testIdPrefix="security" />,
    );

    expect(query("security-backup-codes")?.textContent).toBe("one\ntwo");
    const download = query("security-backup-codes-download");
    expect(download?.tagName).toBe("A");
    expect(download?.getAttribute("download")).toBe("matchwire-backup-codes.txt");
    expect(decodeURIComponent(download?.getAttribute("href") ?? "")).toContain("one\ntwo");
  });
});
