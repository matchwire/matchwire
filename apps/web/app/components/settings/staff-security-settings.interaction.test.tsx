// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import {
  type ActionFunction,
  createMemoryRouter,
  data as respond,
  RouterProvider,
} from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { StaffSecuritySettings, type StaffSecuritySettingsData } from "./staff-security-settings";

const auth = vi.hoisted(() => ({ addPasskey: vi.fn() }));

vi.mock("../../auth/org-auth-client", () => ({
  orgAuthClient: { passkey: { addPasskey: auth.addPasskey } },
}));

// The rows write the registration time in the zone of the device looking at
// them; the test owns that zone instead of inheriting the machine's.
vi.mock("../../lib/use-device-time-zone", () => ({ useDeviceTimeZone: () => "Asia/Tokyo" }));

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
const read = vi.fn(() => ({ ok: true }));

const data: StaffSecuritySettingsData = {
  twoFactorEnabled: false,
  twoFactorRequired: false,
  hasCredential: true,
  twoFactorStartAsksPassword: true,
  backupCodesRemaining: null,
  passkeys: [{ id: "passkey-1", name: null, createdAt: null }],
};

async function mount(
  action?: ActionFunction,
  overrides: Partial<StaffSecuritySettingsData> = {},
): Promise<void> {
  const router = createMemoryRouter(
    [
      {
        path: "/host",
        element: <StaffSecuritySettings data={{ ...data, ...overrides }} action="/host" />,
        loader: read,
        action,
      },
    ],
    { initialEntries: ["/host"] },
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <RouterProvider router={router} />
      </I18nextProvider>,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  // The route's own first load is not a re-read; count from here.
  read.mockClear();
}

const byTestId = (testId: string): HTMLElement => {
  const element = container.querySelector<HTMLElement>(`[data-testid='${testId}']`);
  if (element === null) throw new Error(`${testId} missing`);
  return element;
};

async function pressAdd(): Promise<void> {
  await act(async () => {
    byTestId("passkey-add").click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  auth.addPasskey.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("staff security settings: passkey registration", () => {
  it("rejects duplicate device registration with candidate wording without refreshing the list", async () => {
    auth.addPasskey.mockResolvedValue({
      error: { code: "ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED" },
    });
    await mount();
    await pressAdd();
    const message = byTestId("passkey-add-message").textContent ?? "";
    expect(message).toContain("この端末のパスキーはすでに登録されています。");
    expect(message).not.toContain("登録できませんでした");
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    [
      "error with another code",
      () => Promise.resolve({ error: { code: "ERROR_CEREMONY_ABORTED" } }),
    ],
    ["error without a code", () => Promise.resolve({ error: { message: "failed" } })],
    ["exception", () => Promise.reject(new Error("boom"))],
  ])("%s keeps the generic passkey registration failure message", async (_label, outcome) => {
    auth.addPasskey.mockImplementation(outcome);
    await mount();
    await pressAdd();
    const message = byTestId("passkey-add-message").textContent ?? "";
    expect(message).toContain("パスキーを登録できませんでした。");
    expect(message).not.toContain("すでに登録されています");
    expect(read).not.toHaveBeenCalled();
  });

  it("confirms registration and refreshes once without submitting a name", async () => {
    auth.addPasskey.mockResolvedValue({ data: { id: "passkey-2" }, error: null });
    await mount();
    await pressAdd();
    expect(byTestId("passkey-add-message").textContent).toContain("パスキーを登録しました。");
    expect(read).toHaveBeenCalledTimes(1);
    // A name would replace the account label in the device's passkey picker.
    expect(auth.addPasskey).toHaveBeenCalledWith();
  });
});

const TOTP_URI =
  "otpauth://totp/matchwire:staff%40example.com?secret=JBSWY3DPEHPK3PXP&issuer=matchwire";

const query = (testId: string): HTMLElement | null =>
  container.querySelector<HTMLElement>(`[data-testid='${testId}']`);

/** Fill one input and submit its form through the fetcher rail. */
async function submitWith(inputTestId: string, value: string, buttonTestId: string): Promise<void> {
  (byTestId(inputTestId) as HTMLInputElement).value = value;
  await act(async () => {
    byTestId(buttonTestId).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("staff security settings preserve 2FA enrollment on code errors", () => {
  it("keeps enrollment for totpUri, setupToken and codeError with inline feedback and reuses the token", async () => {
    const bodies: Record<string, string>[] = [];
    await mount(async ({ request }) => {
      const form = await request.formData();
      const body: Record<string, string> = {};
      for (const [name, value] of form.entries()) {
        if (typeof value === "string") body[name] = value;
      }
      bodies.push(body);
      if (body.intent === "enable-2fa") return { totpUri: TOTP_URI, setupToken: "sealed-abc" };
      return respond(
        {
          totpUri: TOTP_URI,
          setupToken: body.setupToken ?? null,
          codeError: "Invalid verification code. Use the latest one.",
        },
        { status: 401 },
      );
    });

    await submitWith("security-2fa-password", "pw", "security-2fa-start");
    expect(byTestId("security-totp-secret").textContent).toBe("JBSW Y3DP EHPK 3PXP");
    const qrBefore = byTestId("security-totp-qr").innerHTML;
    const input = byTestId("security-2fa-code") as HTMLInputElement;

    await submitWith("security-2fa-code", "000000", "security-2fa-activate");

    // The form carried the server's seal — not the URI, not the key.
    expect(bodies[1]).toEqual({ intent: "activate-2fa", setupToken: "sealed-abc", code: "000000" });
    expect(byTestId("security-2fa-setup")).not.toBeNull();
    expect(byTestId("security-totp-secret").textContent).toBe("JBSW Y3DP EHPK 3PXP");
    expect(byTestId("security-totp-qr").innerHTML).toBe(qrBefore);
    const error = byTestId("security-2fa-code-error");
    expect(error.getAttribute("role")).toBe("alert");
    expect(error.textContent).toBe("Invalid verification code. Use the latest one.");
    expect(query("security-error")).toBeNull();
    // Not remounted: the typed code is still in the same field.
    expect(byTestId("security-2fa-code")).toBe(input);
    expect(input.value).toBe("000000");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    // The password step is not what the person is looking at.
    expect(query("security-2fa-password")).toBeNull();

    // A second attempt still carries the same seal.
    await submitWith("security-2fa-code", "000001", "security-2fa-activate");
    expect(bodies[2]).toEqual({ intent: "activate-2fa", setupToken: "sealed-abc", code: "000001" });
  });

  it("shows a general error in the top banner without enrollment", async () => {
    await mount(async ({ request }) => {
      const form = await request.formData();
      if (form.get("intent") === "enable-2fa") return { totpUri: TOTP_URI, setupToken: null };
      return respond({ error: "The verification code is incorrect." }, { status: 400 });
    });

    await submitWith("security-2fa-password", "pw", "security-2fa-start");
    await submitWith("security-2fa-code", "000000", "security-2fa-activate");

    expect(byTestId("security-error").textContent).toBe("The verification code is incorrect.");
    expect(query("security-2fa-setup")).toBeNull();
    expect(query("security-2fa-code-error")).toBeNull();
    expect(query("security-2fa-password")).not.toBeNull();
  });
});

const typeInto = (input: HTMLInputElement, value: string): void => {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

async function press(buttonTestId: string): Promise<void> {
  await act(async () => {
    byTestId(buttonTestId).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("staff security settings block empty 2FA password submissions", () => {
  it.each([
    ["not enrolled", {}, "security-2fa-password", "security-2fa-start"],
    [
      "enrolled without mandatory 2FA",
      { twoFactorEnabled: true },
      "security-2fa-disable-password",
      "security-2fa-disable",
    ],
    [
      "enrolled with mandatory 2FA",
      { twoFactorEnabled: true, twoFactorRequired: true },
      "security-2fa-reenroll-password",
      "security-2fa-reenroll",
    ],
  ] as const)(
    "%s blocks an empty password and focuses inline feedback without a banner or native validation",
    async (_state, overrides, inputTestId, buttonTestId) => {
      const bodies: Record<string, string>[] = [];
      await mount(async ({ request }) => {
        const form = await request.formData();
        bodies.push(Object.fromEntries([...form.entries()].map(([k, v]) => [k, String(v)])));
        return respond({ error: "The current password is incorrect." }, { status: 400 });
      }, overrides);
      const input = byTestId(inputTestId) as HTMLInputElement;
      expect(input.required).toBe(false);
      expect(input.closest("form")?.noValidate).toBe(true);

      await press(buttonTestId);

      expect(bodies).toHaveLength(0);
      const error = byTestId(`${inputTestId}-error`);
      expect(error.getAttribute("role")).toBe("alert");
      expect(error.textContent).toBe("パスワードを入力してください。");
      expect(input.getAttribute("aria-invalid")).toBe("true");
      expect(input.getAttribute("aria-describedby")?.split(" ")).toContain(error.id);
      expect(input.validationMessage).toBe("");
      expect(document.activeElement).toBe(input);
      expect(query("security-error")).toBeNull();

      // Typing clears it; a value leaves for the action, whose plain
      // `{ error }` still lands in the band.
      typeInto(input, "pw");
      expect(query(`${inputTestId}-error`)).toBeNull();
      await press(buttonTestId);
      expect(bodies).toHaveLength(1);
      expect(bodies[0]?.password).toBe("pw");
      expect(byTestId("security-error").textContent).toBe("The current password is incorrect.");
      expect(query(`${inputTestId}-error`)).toBeNull();
    },
  );

  it("shows the password field error inline without a banner", async () => {
    await mount(async () =>
      respond({ error: "Enter your password.", field: "password" }, { status: 400 }),
    );
    const input = byTestId("security-2fa-password") as HTMLInputElement;
    typeInto(input, " ");
    await press("security-2fa-start");
    expect(byTestId("security-2fa-password-error").textContent).toBe("Enter your password.");
    expect(query("security-error")).toBeNull();
  });

  it("shows newPassword errors under the shared field without a banner", async () => {
    await mount(async () =>
      respond({ error: "Enter your password.", field: "newPassword" }, { status: 400 }),
    );
    typeInto(byTestId("security-password-current") as HTMLInputElement, "current");
    typeInto(byTestId("security-password-new") as HTMLInputElement, " ");
    await press("security-password-change");
    expect(byTestId("security-password-new-error").textContent).toBe("Enter your password.");
    expect(query("security-error")).toBeNull();
  });

  it("blocks empty TOTP activation with inline feedback and retains the QR code", async () => {
    const bodies: string[] = [];
    await mount(async ({ request }) => {
      const form = await request.formData();
      bodies.push(String(form.get("intent")));
      return { totpUri: TOTP_URI, setupToken: "sealed-abc" };
    });
    await submitWith("security-2fa-password", "pw", "security-2fa-start");
    const qrBefore = byTestId("security-totp-qr").innerHTML;
    const code = byTestId("security-2fa-code") as HTMLInputElement;
    expect(code.required).toBe(false);
    expect(code.closest("form")?.noValidate).toBe(true);

    await press("security-2fa-activate");

    expect(bodies).toEqual(["enable-2fa"]);
    expect(byTestId("security-2fa-code-error").textContent).toBe("コードを入力してください。");
    expect(document.activeElement).toBe(code);
    expect(byTestId("security-totp-qr").innerHTML).toBe(qrBefore);
    expect(query("security-error")).toBeNull();
  });
});

describe("staff security settings omit the start field for recently authenticated new enrollees", () => {
  const RECHECK = "Some time has passed. Enter your current password to continue.";

  it("starts enrollment without password or helper text and shows the QR code", async () => {
    const bodies: Record<string, string>[] = [];
    await mount(
      async ({ request }) => {
        const form = await request.formData();
        bodies.push(Object.fromEntries([...form.entries()].map(([k, v]) => [k, String(v)])));
        return { totpUri: TOTP_URI, setupToken: "sealed-abc" };
      },
      { twoFactorStartAsksPassword: false },
    );
    expect(query("security-2fa-password")).toBeNull();
    expect(byTestId("security-section-2fa").textContent).not.toContain(
      "現在のパスワードを入力して開始します。",
    );

    await press("security-2fa-start");

    expect(bodies).toEqual([{ intent: "enable-2fa", passwordField: "absent" }]);
    expect(query("security-2fa-setup")).not.toBeNull();
  });

  it("reveals and focuses a persistent password field with inline feedback instead of a banner after stale authentication", async () => {
    let next: unknown = respond({ error: RECHECK, field: "password" }, { status: 400 });
    await mount(async () => next, { twoFactorStartAsksPassword: false });
    byTestId("security-2fa-start").focus();
    await press("security-2fa-start");

    const input = byTestId("security-2fa-password") as HTMLInputElement;
    expect(byTestId("security-section-2fa").textContent).toContain(
      "現在のパスワードを入力して開始します。",
    );
    const error = byTestId("security-2fa-password-error");
    expect(error.textContent).toBe(RECHECK);
    expect(input.getAttribute("aria-describedby")?.split(" ")).toContain(error.id);
    expect(document.activeElement).toBe(input);
    expect(query("security-error")).toBeNull();

    next = respond({ error: "The current password is incorrect." }, { status: 400 });
    typeInto(input, "pw");
    await press("security-2fa-start");
    expect(byTestId("security-error").textContent).toBe("The current password is incorrect.");
    expect(query("security-2fa-password")).not.toBeNull();
  });

  it.each([
    ["deactivation with optional 2FA", { twoFactorEnabled: true }, "security-2fa-disable-password"],
    [
      "re-enrollment with mandatory 2FA",
      { twoFactorEnabled: true, twoFactorRequired: true },
      "security-2fa-reenroll-password",
    ],
  ] as const)(
    "shows the %s field even when initial setup skips it",
    async (_label, overrides, testId) => {
      await mount(undefined, { ...overrides, twoFactorStartAsksPassword: false });
      expect(query(testId)).not.toBeNull();
    },
  );
});

describe("staff security settings omit unusable fields for passwordless staff", () => {
  const NO_PASSWORD =
    "このアカウントはシングルサインオンでログインするため、パスワードは設定されていません。";
  const NO_START =
    "認証アプリの登録にはパスワードが必要です。このアカウントはシングルサインオンでログインするため、登録できません。";

  it("explains missing password and 2FA controls without password fields and retains passkey actions", async () => {
    // The start's rule still answers "asks" for a person with no password;
    // the face reads `hasCredential` and draws no start.
    await mount(undefined, { hasCredential: false, twoFactorStartAsksPassword: true });

    expect(container.querySelectorAll("input[type='password']")).toHaveLength(0);
    const passwordSection = byTestId("security-section-password");
    expect(byTestId("security-password-no-credential").textContent).toBe(NO_PASSWORD);
    expect(passwordSection.querySelector("form")).toBeNull();
    expect(passwordSection.textContent).not.toContain("パスワードを変更する");
    const twoFactor = byTestId("security-section-2fa");
    expect(byTestId("security-2fa-status").textContent).toBe("未登録");
    expect(byTestId("security-2fa-start-unavailable").textContent).toBe(NO_START);
    expect(query("security-2fa-start")).toBeNull();
    expect(twoFactor.querySelector("form")).toBeNull();
    expect(twoFactor.textContent).not.toContain("現在のパスワードを入力して開始します。");
    expect(byTestId("passkey-add").textContent).toContain("パスキーを登録する");
    expect(query("passkey-delete-passkey-1")).not.toBeNull();
  });

  it("keeps password change and enrollment forms without explanations for password holders", async () => {
    await mount();
    expect(query("security-password-no-credential")).toBeNull();
    expect(query("security-2fa-start-unavailable")).toBeNull();
    expect(query("security-2fa-password")).not.toBeNull();
    expect(byTestId("security-section-password").querySelector("form")).not.toBeNull();
  });
});

const TEN_CODES = Array.from({ length: 10 }, (_, i) => `code-${i}`);

describe("staff security settings remaining backup codes", () => {
  it.each([
    ["9 codes", 9, "バックアップコードは残り9本です。"],
    ["1 code", 1, "バックアップコードは残り1本です。"],
    ["0 codes", 0, "バックアップコードは残っていません。再発行してください。"],
  ])("shows a neutral count below active status for %s", async (_label, remaining, sentence) => {
    await mount(undefined, { twoFactorEnabled: true, backupCodesRemaining: remaining });
    const line = byTestId("security-2fa-backup-remaining");
    expect(line.textContent).toBe(sentence);
    expect(line.className).toContain("text-sub");
    expect(line.className).not.toMatch(/amber|error|success/);
    expect(byTestId("security-2fa-status").nextElementSibling).toBe(line);
    // The re-issue hand sits right under the count line.
    expect(line.nextElementSibling?.querySelector("[data-testid='security-2fa-reissue']")).not.toBe(
      null,
    );
  });

  it("omits an unreadable active count but keeps regeneration available", async () => {
    await mount(undefined, { twoFactorEnabled: true, backupCodesRemaining: null });
    expect(query("security-2fa-backup-remaining")).toBeNull();
    expect(query("security-2fa-reissue")).not.toBeNull();
  });

  it.each([null, 0, 10])(
    "omits count and regeneration before enrollment (backupCodesRemaining=%s)",
    async (remaining) => {
      await mount(undefined, { twoFactorEnabled: false, backupCodesRemaining: remaining });
      expect(query("security-2fa-backup-remaining")).toBeNull();
      expect(query("security-2fa-reissue")).toBeNull();
      expect(query("security-2fa-reissue-form")).toBeNull();
    },
  );

  it("keeps the count and regeneration above re-enrollment in organizations requiring 2FA", async () => {
    await mount(undefined, {
      twoFactorEnabled: true,
      twoFactorRequired: true,
      backupCodesRemaining: 4,
    });
    expect(byTestId("security-2fa-backup-remaining").textContent).toBe(
      "バックアップコードは残り4本です。",
    );
    const reissue = byTestId("security-2fa-reissue");
    const reenroll = byTestId("security-2fa-reenroll");
    expect(
      reissue.compareDocumentPosition(reenroll) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
});

describe("staff security settings count after activation", () => {
  it("waits for the loader count after activation instead of trusting a potentially empty response array", async () => {
    await mount(async () => ({ activated: true, backupCodes: TEN_CODES }), {
      twoFactorEnabled: false,
      backupCodesRemaining: null,
    });
    await submitWith("security-2fa-password", "pw", "security-2fa-start");
    expect(byTestId("security-2fa-status").textContent).toBe("有効");
    expect(query("security-2fa-backup-remaining")).toBeNull();
    expect(byTestId("security-backup-codes").textContent).toBe(TEN_CODES.join("\n"));
  });
});

describe("staff security settings regeneration controls", () => {
  it("opens a password form, blocks empty submission inline without a banner and restores the trigger on cancel", async () => {
    const bodies: Record<string, string>[] = [];
    await mount(
      async ({ request }) => {
        const form = await request.formData();
        bodies.push(Object.fromEntries([...form.entries()].map(([k, v]) => [k, String(v)])));
        return respond({ error: "The current password is incorrect." }, { status: 400 });
      },
      { twoFactorEnabled: true, backupCodesRemaining: 3 },
    );
    expect(query("security-2fa-reissue-password")).toBeNull();
    await press("security-2fa-reissue");
    expect(query("security-2fa-reissue")).toBeNull();
    const input = byTestId("security-2fa-reissue-password") as HTMLInputElement;
    expect(input.required).toBe(false);
    expect(input.closest("form")?.noValidate).toBe(true);
    expect(
      input.closest("form")?.querySelector("input[name='intent']")?.getAttribute("value"),
    ).toBe("reissue-backup-codes");
    // The disable form stays below, untouched.
    expect(query("security-2fa-disable-password")).not.toBeNull();

    await press("security-2fa-reissue-submit");
    expect(bodies).toHaveLength(0);
    const error = byTestId("security-2fa-reissue-password-error");
    expect(error.getAttribute("role")).toBe("alert");
    expect(error.textContent).toBe("パスワードを入力してください。");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(input);
    expect(query("security-error")).toBeNull();
    // The disable field carries no error of its own.
    expect(query("security-2fa-disable-password-error")).toBeNull();

    // Typing clears it; a value leaves for the action, whose plain
    // `{ error }` lands in the band.
    typeInto(input, "pw");
    expect(query("security-2fa-reissue-password-error")).toBeNull();
    await press("security-2fa-reissue-submit");
    expect(bodies).toEqual([{ intent: "reissue-backup-codes", password: "pw" }]);
    expect(byTestId("security-error").textContent).toBe("The current password is incorrect.");
    // The armed form is still on screen for another try.
    expect(query("security-2fa-reissue-password")).not.toBeNull();

    await press("security-2fa-reissue-cancel");
    expect(query("security-2fa-reissue-password")).toBeNull();
    expect(query("security-2fa-reissue")).not.toBeNull();
  });

  it("shows reissuePassword errors only below the regeneration field without a banner or deactivation error", async () => {
    await mount(
      async () =>
        respond({ error: "Enter your password.", field: "reissuePassword" }, { status: 400 }),
      { twoFactorEnabled: true, backupCodesRemaining: 3 },
    );
    await press("security-2fa-reissue");
    typeInto(byTestId("security-2fa-reissue-password") as HTMLInputElement, " ");
    await press("security-2fa-reissue-submit");
    expect(byTestId("security-2fa-reissue-password-error").textContent).toBe(
      "Enter your password.",
    );
    expect(query("security-error")).toBeNull();
    expect(query("security-2fa-disable-password-error")).toBeNull();
  });
});

describe("staff security settings completed regeneration", () => {
  it("shows success, ten new backup codes and no deactivation, regeneration or re-enrollment actions", async () => {
    await mount(async () => ({ reissued: true, backupCodes: TEN_CODES }), {
      twoFactorEnabled: true,
      backupCodesRemaining: 2,
    });
    await press("security-2fa-reissue");
    typeInto(byTestId("security-2fa-reissue-password") as HTMLInputElement, "pw");
    await press("security-2fa-reissue-submit");

    expect(byTestId("security-2fa-reissued").textContent).toBe(
      "新しいバックアップコードを発行しました。",
    );
    expect(byTestId("security-backup-codes").textContent).toBe(TEN_CODES.join("\n"));
    expect(query("security-backup-codes-copy")).not.toBeNull();
    expect(query("security-backup-codes-download")).not.toBeNull();
    // The answer's count outranks the loader's stale 2.
    expect(byTestId("security-2fa-backup-remaining").textContent).toBe(
      "バックアップコードは残り10本です。",
    );
    expect(byTestId("security-2fa-status").textContent).toBe("有効");
    expect(query("security-2fa-reissue")).toBeNull();
    expect(query("security-2fa-reissue-form")).toBeNull();
    expect(query("security-2fa-disable")).toBeNull();
    expect(query("security-2fa-reenroll")).toBeNull();
    expect(query("security-2fa-start")).toBeNull();
    expect(query("security-error")).toBeNull();
  });
});

describe("staff security settings focus and progress on the activated control (D-403)", () => {
  let answer: unknown;
  let release: () => void;
  let setData: (next: StaffSecuritySettingsData) => void;
  const sent: Record<string, string>[] = [];

  function Host({ initial }: { initial: StaffSecuritySettingsData }) {
    const [current, set] = useState(initial);
    setData = set;
    return <StaffSecuritySettings data={current} action="/host" />;
  }

  /** Mounts the tab over an action that waits for `release()` and then answers `answer`. */
  async function mountHeld(overrides: Partial<StaffSecuritySettingsData> = {}): Promise<void> {
    sent.length = 0;
    const router = createMemoryRouter(
      [
        {
          path: "/host",
          element: <Host initial={{ ...data, ...overrides }} />,
          loader: read,
          action: async ({ request }) => {
            const form = await request.formData();
            sent.push(Object.fromEntries([...form.entries()].map(([k, v]) => [k, String(v)])));
            await new Promise<void>((resolve) => {
              release = resolve;
            });
            return answer;
          },
        },
      ],
      { initialEntries: ["/host"] },
    );
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <I18nextProvider i18n={jaTestInstance()}>
          <RouterProvider router={router} />
        </I18nextProvider>,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  const beat = (): Promise<void> =>
    act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
    });

  /** A person types into the field, moves to the hand and presses it. */
  async function sendFrom(
    inputTestId: string | null,
    value: string,
    handTestId: string,
  ): Promise<HTMLElement> {
    if (inputTestId !== null) typeInto(byTestId(inputTestId) as HTMLInputElement, value);
    const hand = byTestId(handTestId);
    hand.focus();
    await press(handTestId);
    return hand;
  }

  /**
   * The answer arrives and is drawn, and the opening beat after it passes.
   * `then` is what the tab's re-read brings with the answer.
   */
  async function answerWith(next: unknown, then?: () => void): Promise<void> {
    answer = next;
    await act(async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 0));
      then?.();
    });
    await beat();
    await beat();
  }

  const spinning = (hand: HTMLElement): boolean =>
    hand.getAttribute("aria-busy") === "true" &&
    hand.getAttribute("aria-disabled") === "true" &&
    !hand.hasAttribute("disabled");
  const outOfReach = (testId: string): boolean => {
    const hand = byTestId(testId);
    return hand.hasAttribute("disabled") && hand.getAttribute("aria-busy") === null;
  };
  const section = (name: "password" | "2fa" | "passkeys"): HTMLElement =>
    byTestId(`security-section-${name}`);

  it("names all three sections by heading and allows only programmatic focus without rings", async () => {
    await mountHeld();
    for (const name of ["password", "2fa", "passkeys"] as const) {
      const heading = document.getElementById(section(name).getAttribute("aria-labelledby") ?? "");
      expect(heading?.tagName).toBe("H2");
      expect(section(name).contains(heading)).toBe(true);
      expect(section(name).tabIndex).toBe(-1);
      expect(section(name).hasAttribute("data-list-frame")).toBe(true);
      expect(section(name).className.split(/\s+/)).toContain("outline-none");
    }
  });

  it("opens QR setup, retains focus on invalid codes and focuses the 2FA section on backup code success", async () => {
    await mountHeld();
    const start = await sendFrom("security-2fa-password", "pw", "security-2fa-start");
    expect(spinning(start)).toBe(true);
    expect(document.activeElement).toBe(start);
    expect(outOfReach("security-password-change")).toBe(true);
    expect(outOfReach("passkey-add")).toBe(true);

    await answerWith({ totpUri: TOTP_URI, setupToken: "sealed-abc" });
    expect(start.isConnected).toBe(false);
    expect(query("security-2fa-setup")).not.toBeNull();
    expect(document.activeElement).toBe(section("2fa"));

    const activate = await sendFrom("security-2fa-code", "000000", "security-2fa-activate");
    expect(spinning(activate)).toBe(true);
    expect(outOfReach("security-password-change")).toBe(true);
    await answerWith({
      totpUri: TOTP_URI,
      setupToken: "sealed-abc",
      codeError: "The verification code is incorrect.",
    });
    expect(byTestId("security-2fa-activate")).toBe(activate);
    expect(activate.getAttribute("aria-busy")).toBeNull();
    expect(document.activeElement).toBe(activate);

    await press("security-2fa-activate");
    await answerWith({ activated: true, backupCodes: TEN_CODES });
    expect(activate.isConnected).toBe(false);
    expect(query("security-2fa-activated")).not.toBeNull();
    expect(document.activeElement).toBe(section("2fa"));
  });

  it("focuses 2FA on reaching QR setup with or without a password prompt", async () => {
    await mountHeld({ twoFactorStartAsksPassword: false });
    const start = await sendFrom(null, "", "security-2fa-start");
    expect(sent).toEqual([{ intent: "enable-2fa", passwordField: "absent" }]);
    expect(spinning(start)).toBe(true);
    expect(document.activeElement).toBe(start);

    await answerWith({ totpUri: TOTP_URI, setupToken: "sealed-abc" });
    expect(start.isConnected).toBe(false);
    expect(query("security-2fa-setup")).not.toBeNull();
    expect(document.activeElement).toBe(section("2fa"));
  });

  it("keeps regeneration focus on password error and focuses 2FA on success with Cancel disabled but not spinning", async () => {
    await mountHeld({ twoFactorEnabled: true, backupCodesRemaining: 3 });
    await press("security-2fa-reissue");
    await beat();
    const submit = await sendFrom(
      "security-2fa-reissue-password",
      "pw",
      "security-2fa-reissue-submit",
    );
    expect(sent).toEqual([{ intent: "reissue-backup-codes", password: "pw" }]);
    expect(spinning(submit)).toBe(true);
    expect(outOfReach("security-2fa-reissue-cancel")).toBe(true);
    expect(outOfReach("security-2fa-disable")).toBe(true);

    await answerWith({ error: "The current password is incorrect.", field: "reissuePassword" });
    expect(byTestId("security-2fa-reissue-submit")).toBe(submit);
    expect(document.activeElement).toBe(submit);

    await press("security-2fa-reissue-submit");
    await answerWith({ reissued: true, backupCodes: TEN_CODES });
    expect(submit.isConnected).toBe(false);
    expect(query("security-2fa-reissued")).not.toBeNull();
    expect(document.activeElement).toBe(section("2fa"));
  });

  it("focuses 2FA after successful re-enrollment opens QR setup", async () => {
    await mountHeld({ twoFactorEnabled: true, twoFactorRequired: true });
    const reenroll = await sendFrom(
      "security-2fa-reenroll-password",
      "pw",
      "security-2fa-reenroll",
    );
    expect(spinning(reenroll)).toBe(true);
    expect(outOfReach("security-2fa-reissue")).toBe(true);

    await answerWith({ totpUri: TOTP_URI, setupToken: "sealed-abc" });
    expect(reenroll.isConnected).toBe(false);
    expect(document.activeElement).toBe(section("2fa"));
  });

  it("focuses 2FA after deactivation and clears the start password", async () => {
    await mountHeld({ twoFactorEnabled: true });
    const disable = await sendFrom(
      "security-2fa-disable-password",
      "correct horse",
      "security-2fa-disable",
    );
    expect(spinning(disable)).toBe(true);

    await answerWith({ disabled: true });
    expect(disable.isConnected).toBe(false);
    expect((byTestId("security-2fa-password") as HTMLInputElement).value).toBe("");
    expect(document.activeElement).toBe(section("2fa"));
  });

  it("spins only the selected password change action and focuses the section on success", async () => {
    await mountHeld();
    typeInto(byTestId("security-password-current") as HTMLInputElement, "current-password");
    const change = await sendFrom(
      "security-password-new",
      "next-password-123",
      "security-password-change",
    );
    expect(spinning(change)).toBe(true);
    expect(outOfReach("security-2fa-start")).toBe(true);

    await answerWith({ passwordChanged: true });
    expect(change.isConnected).toBe(false);
    expect(document.activeElement).toBe(section("password"));
  });

  it("spins only the selected passkey deletion confirmation and focuses the section when the row leaves", async () => {
    const rows = [
      { id: "passkey-1", name: null, createdAt: null },
      { id: "passkey-2", name: null, createdAt: null },
    ];
    await mountHeld({ passkeys: rows });
    await press("passkey-delete-passkey-1");
    await press("passkey-delete-passkey-2");
    // Each armed question puts its cancel in focus a beat after it opens.
    await beat();
    const confirm = await sendFrom(null, "", "passkey-delete-confirm-passkey-2");
    expect(sent).toEqual([{ intent: "delete-passkey", id: "passkey-2" }]);
    expect(spinning(confirm)).toBe(true);
    expect(outOfReach("passkey-delete-confirm-passkey-1")).toBe(true);

    await answerWith({ passkeyDeleted: true }, () =>
      setData({ ...data, passkeys: rows.slice(0, 1) }),
    );
    expect(confirm.isConnected).toBe(false);
    expect(document.activeElement).toBe(section("passkeys"));
  });

  it("keeps registration spinning and focused during authentication and restores the focused action afterward", async () => {
    let finish!: (result: unknown) => void;
    auth.addPasskey.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    await mountHeld();
    const add = byTestId("passkey-add");
    add.focus();
    await pressAdd();
    expect(spinning(add)).toBe(true);
    expect(document.activeElement).toBe(add);

    await act(async () => {
      finish({ data: {} });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(byTestId("passkey-add")).toBe(add);
    expect(add.getAttribute("aria-busy")).toBeNull();
    expect(add.hasAttribute("disabled")).toBe(false);
    expect(document.activeElement).toBe(add);
  });

  it("focuses the password after opening regeneration, restores the trigger on cancel and ignores held Enter", async () => {
    await mountHeld({ twoFactorEnabled: true, backupCodesRemaining: 3 });
    byTestId("security-2fa-reissue").focus();
    await press("security-2fa-reissue");
    await beat();
    const field = byTestId("security-2fa-reissue-password");
    expect(document.activeElement).toBe(field);

    // The Enter that opened the form is still down: its repeats would send
    // the empty form and draw the red sentence under the field (the send
    // itself is the browser's, read in the real one).
    const repeat = new KeyboardEvent("keydown", {
      key: "Enter",
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    field.dispatchEvent(repeat);
    expect(repeat.defaultPrevented).toBe(true);

    byTestId("security-2fa-reissue-cancel").focus();
    await press("security-2fa-reissue-cancel");
    await beat();
    expect(document.activeElement).toBe(byTestId("security-2fa-reissue"));
  });

  it("restores only the trigger on Cancel without moving to the section after a refusal", async () => {
    await mountHeld({ twoFactorEnabled: true, backupCodesRemaining: 3 });
    await press("security-2fa-reissue");
    await beat();
    const submit = await sendFrom(
      "security-2fa-reissue-password",
      "pw",
      "security-2fa-reissue-submit",
    );
    await answerWith({ error: "The current password is incorrect.", field: "reissuePassword" });
    expect(document.activeElement).toBe(submit);

    // A click that moves no focus: the pressed hand leaves with the form
    // while its watch could still be running.
    await press("security-2fa-reissue-cancel");
    expect(submit.isConnected).toBe(false);
    const door = byTestId("security-2fa-reissue");
    let returned = 0;
    door.focus = () => {
      returned += 1;
    };
    await beat();
    await beat();
    expect(returned).toBe(1);
    expect(document.activeElement).not.toBe(section("2fa"));
  });

  it("focuses the completing action's section instead of a regeneration field restored by another response", async () => {
    await mountHeld({ twoFactorEnabled: true, backupCodesRemaining: 3 });
    await press("security-2fa-reissue");
    await beat();
    await sendFrom("security-2fa-reissue-password", "pw", "security-2fa-reissue-submit");
    await answerWith({ reissued: true, backupCodes: TEN_CODES });
    expect(document.activeElement).toBe(section("2fa"));

    typeInto(byTestId("security-password-current") as HTMLInputElement, "current-password");
    await sendFrom("security-password-new", "next-password-123", "security-password-change");
    await answerWith({ passwordChanged: true });
    expect(query("security-2fa-reissue-password")).not.toBeNull();
    expect(document.activeElement).toBe(section("password"));
  });
});
