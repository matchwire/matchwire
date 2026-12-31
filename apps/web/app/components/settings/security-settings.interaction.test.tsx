// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider, useRouteError } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import jaAuth from "../../locales/ja/auth.json";
import jaCommon from "../../locales/ja/common.json";
import { clientAction } from "../../routes/api-settings-security";
import { RouteErrorContent } from "../shell/route-error";
import { SecuritySettings, type SecuritySettingsData } from "./security-settings";

const auth = vi.hoisted(() => ({ addPasskey: vi.fn() }));

vi.mock("../../auth/candidate-auth-client", () => ({
  candidateAuthClient: { passkey: { addPasskey: auth.addPasskey } },
}));

// The rows write the registration time in the zone of the device looking at
// them; the test owns that zone instead of inheriting the machine's.
vi.mock("../../lib/use-device-time-zone", () => ({ useDeviceTimeZone: () => "Asia/Tokyo" }));

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// Each box submits the same field name. The action joins the values in document order.
function sentFields(form: FormData): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const key of new Set(form.keys())) fields[key] = form.getAll(key).map(String).join("");
  return fields;
}

let container: HTMLElement;
let root: Root;
/** Every form the tab sent, as its fields. */
const sent = vi.fn<(fields: Record<string, FormDataEntryValue>) => void>();

const baseData: SecuritySettingsData = {
  hasCredential: true,
  twoFactorStartAsksPassword: true,
  passkeyRegistration: "ready",
  twoFactorEnabled: false,
  passkeys: [
    { id: "passkey-null", name: null, createdAt: null },
    { id: "passkey-blank", name: "  ", createdAt: null },
  ],
  sms: {
    configured: true,
    allowedCountries: [{ alpha2: "JP", callingCode: "81" }],
    phone: null,
    enrollment: null,
  },
};

function mount(
  overrides: Partial<SecuritySettingsData> = {},
  actionResponse: unknown = { ok: true },
): void {
  const router = createMemoryRouter(
    [
      {
        path: "/host",
        element: <SecuritySettings data={{ ...baseData, ...overrides }} action="/host" />,
        action: async ({ request }) => {
          sent(sentFields(await request.formData()));
          return actionResponse;
        },
      },
    ],
    { initialEntries: ["/host"] },
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <RouterProvider router={router} />
      </I18nextProvider>,
    );
  });
}

const byTestId = (testId: string): HTMLElement => {
  const element = container.querySelector<HTMLElement>(`[data-testid='${testId}']`);
  if (element === null) throw new Error(`${testId} missing`);
  return element;
};

const queryTestId = (testId: string): HTMLElement | null =>
  container.querySelector<HTMLElement>(`[data-testid='${testId}']`);

async function press(testId: string): Promise<void> {
  await act(async () => {
    byTestId(testId).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  auth.addPasskey.mockReset();
  sent.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("candidate security settings", () => {
  it("uses solid primary actions, omits password confirmation, and gives unnamed passkeys a useful fallback", () => {
    mount();
    expect(container.querySelector("[data-testid='security-password-confirm']")).toBeNull();
    for (const testId of ["security-password-change", "security-2fa-start", "passkey-add"]) {
      expect(byTestId(testId).className).toContain("bg-wire-solid");
    }
    expect(byTestId("passkey-delete-passkey-null").className).toContain("border-border");
    expect(byTestId("passkey-list").textContent?.match(/matchwireのパスキー/g)).toHaveLength(2);
  });

  it("wraps long passkey names inside their column with Delete after the name and date (D-313, D-315)", () => {
    mount({
      passkeys: [
        { id: "passkey-1", name: "yubikey5cnfcbackupofficedeskdrawerspare1", createdAt: null },
        { id: "passkey-2", name: null, createdAt: "2026-02-03T01:00:00.000Z" },
      ],
    });
    for (const id of ["passkey-1", "passkey-2"]) {
      const name = byTestId(`passkey-name-${id}`);
      expect(name.className.split(/\s+/)).toContain("wrap-anywhere");
      const column = name.parentElement;
      const columnClasses = column?.className.split(/\s+/) ?? [];
      expect(columnClasses).toContain("min-w-0");
      expect(columnClasses).toContain("flex-1");
      expect(column?.firstElementChild).toBe(name);
      // The delete verb follows the column in the same row — the staff row's
      // two-step trigger, not a form that sends on the press.
      expect(column?.nextElementSibling).toBe(byTestId(`passkey-delete-${id}`));
      expect(byTestId(`passkey-delete-${id}`).closest("form")).toBeNull();
      expect(column?.parentElement?.className.split(/\s+/)).toContain("flex-wrap");
    }
    expect(byTestId("passkey-name-passkey-1").textContent).toBe(
      "yubikey5cnfcbackupofficedeskdrawerspare1",
    );
    expect(byTestId("passkey-name-passkey-2").textContent).toBe("matchwireのパスキー");
  });

  it("shows the registration time and year below the name in muted small text using the device zone (D-315)", () => {
    mount({
      passkeys: [
        { id: "passkey-1", name: null, createdAt: "2026-02-03T01:00:00.000Z" },
        // The same calendar day in UTC, the next one where the device is.
        { id: "passkey-2", name: null, createdAt: "2026-02-03T15:30:00.000Z" },
      ],
    });
    const registered = byTestId("passkey-registered-passkey-1");
    expect(registered.textContent).toBe("2026/02/03 10:00に登録");
    expect(registered.previousElementSibling).toBe(byTestId("passkey-name-passkey-1"));
    const classes = registered.className.split(/\s+/);
    expect(classes).toContain("text-sub");
    expect(classes).toContain("text-fg-faint");
    expect(byTestId("passkey-registered-passkey-2").textContent).toBe("2026/02/04 0:30に登録");
  });

  it("preserves the name without a date row when registration time is missing", () => {
    mount({
      passkeys: [
        { id: "passkey-1", name: "MacBook Pro", createdAt: null },
        // A stored value that is not an instant is treated the same way.
        { id: "passkey-2", name: null, createdAt: "not a time" },
      ],
    });
    expect(queryTestId("passkey-registered-passkey-1")).toBeNull();
    expect(queryTestId("passkey-registered-passkey-2")).toBeNull();
    expect(byTestId("passkey-name-passkey-1").textContent).toBe("MacBook Pro");
    expect(byTestId("passkey-name-passkey-1").parentElement?.childElementCount).toBe(1);
    expect(byTestId("passkey-name-passkey-2").textContent).toBe("matchwireのパスキー");
  });

  it("registers without a name and explains a duplicate passkey specifically", async () => {
    auth.addPasskey.mockResolvedValue({
      error: { code: "ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED" },
    });
    mount();
    await act(async () => {
      byTestId("passkey-add").click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(auth.addPasskey.mock.calls).toEqual([[]]);
    expect(byTestId("passkey-add-message").textContent).toContain(
      "この端末のパスキーはすでに登録されています。",
    );
  });

  it("starts SMS setup with only a password and no TOTP QR or manual key (D-017/D-026)", () => {
    mount();
    expect(byTestId("security-section-2fa").textContent).toContain("2要素認証（SMS）");
    // The authenticator-app enrollment surface is the employer realm's.
    expect(queryTestId("security-totp-qr")).toBeNull();
    expect(queryTestId("security-totp-manual-toggle")).toBeNull();
    expect(queryTestId("security-totp-secret")).toBeNull();
    // Start face: password + one verb (D-026), no phone input yet.
    expect(queryTestId("security-2fa-password")).not.toBeNull();
    expect(queryTestId("security-2fa-number-input")).toBeNull();
  });

  it("resumes the code step with recipient, resend, six slots, countdown and activation (D-024/D-025)", () => {
    vi.useFakeTimers();
    try {
      mount({
        sms: {
          ...baseData.sms,
          phone: "+819012345678",
          enrollment: {
            stage: "code",
            sentTo: "+819012345678",
            expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
          },
        },
      });
      expect(byTestId("security-2fa-sent-to").textContent).toBe(
        "+81 9012345678へ6桁のコードを送りました。",
      );
      expect(byTestId("security-2fa-resend").textContent).toContain("再送する");
      expect(byTestId("security-2fa-code").querySelectorAll("input")).toHaveLength(6);
      expect(byTestId("security-2fa-code-remaining").textContent).toMatch(/残り(10:00|9:5\d)/);
      expect(byTestId("security-2fa-activate").textContent).toContain("コードを確認して有効化");
      // The code stage carries no cancel verb (the mock's 2FA lane).
      expect(queryTestId("phone-code-cancel")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows only the SMS completion view with backup codes and two actions without deactivation (D-021)", async () => {
    mount({}, { activated: true, backupCodes: ["4F7K-92MD", "8Q2T-XA61"] });
    const password = byTestId("security-2fa-password") as HTMLInputElement;
    await act(async () => {
      password.value = "correct horse battery";
      byTestId("security-2fa-start").click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(byTestId("security-2fa-activated").textContent).toContain("2要素認証を有効化しました。");
    expect(byTestId("security-backup-codes").textContent).toContain("4F7K-92MD");
    expect(byTestId("security-backup-block").textContent).toContain(
      "SMSを受け取れないときのサインインに使います",
    );
    expect(queryTestId("security-backup-codes-copy")).not.toBeNull();
    expect(queryTestId("security-backup-codes-download")).not.toBeNull();
    // The completion surface owns the section — no disable verb beneath it.
    expect(queryTestId("security-2fa-disable")).toBeNull();
  });

  it("hides unconfigured SMS for unenrolled users and offers only deactivation to active users (R11)", () => {
    mount({ sms: { configured: false, allowedCountries: [], phone: null, enrollment: null } });
    expect(queryTestId("security-section-2fa")).toBeNull();
    act(() => root.unmount());
    container.remove();
    mount({
      twoFactorEnabled: true,
      sms: { configured: false, allowedCountries: [], phone: null, enrollment: null },
    });
    expect(queryTestId("security-section-2fa")).not.toBeNull();
    expect(queryTestId("security-2fa-disable")).not.toBeNull();
    expect(queryTestId("security-2fa-start")).toBeNull();
  });
});

describe("candidate security settings require passkey deletion confirmation before sending (D-315)", () => {
  const ROWS = {
    passkeys: [
      { id: "passkey-1", name: null, createdAt: "2026-02-03T01:00:00.000Z" },
      { id: "passkey-2", name: null, createdAt: "2026-02-04T01:00:00.000Z" },
    ],
  };
  const armed = (): HTMLElement | null =>
    container.querySelector<HTMLElement>("[data-confirm-armed]");

  it("keeps the row and shows a confirmation with Delete and Cancel below it without submitting", async () => {
    mount(ROWS, { passkeyDeleted: true });
    await press("passkey-delete-passkey-2");
    expect(sent).not.toHaveBeenCalled();
    expect(byTestId("passkey-list").querySelectorAll("li")).toHaveLength(2);
    const band = armed();
    expect(band?.closest("li")).toBe(byTestId("passkey-name-passkey-2").closest("li"));
    expect(band?.getAttribute("role")).toBe("alertdialog");
    expect(band?.className.split(/\s+/)).toContain("w-full");
    expect(band?.querySelector("p")?.textContent).toBe("このパスキーを削除しますか?");
    expect(byTestId("passkey-delete-confirm-passkey-2").textContent).toBe("削除する");
    expect(band?.querySelector("[data-confirm-cancel]")?.textContent).toBe("キャンセル");
    // The other row keeps its own idle verb.
    expect(byTestId("passkey-delete-passkey-1").textContent).toBe("削除");
    expect(queryTestId("security-passkey-deleted")).toBeNull();
  });

  it("removes the prompt on Cancel without submitting or removing the row", async () => {
    mount(ROWS, { passkeyDeleted: true });
    await press("passkey-delete-passkey-2");
    await act(async () => {
      armed()?.querySelector<HTMLElement>("[data-confirm-cancel]")?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(armed()).toBeNull();
    expect(sent).not.toHaveBeenCalled();
    expect(byTestId("passkey-list").querySelectorAll("li")).toHaveLength(2);
    expect(byTestId("passkey-delete-passkey-2").textContent).toBe("削除");
  });

  it("sends only the selected row ID once and confirms passkey deletion", async () => {
    mount(ROWS, { passkeyDeleted: true });
    await press("passkey-delete-passkey-2");
    await press("passkey-delete-confirm-passkey-2");
    expect(sent).toHaveBeenCalledTimes(1);
    expect(sent).toHaveBeenCalledWith({ intent: "delete-passkey", id: "passkey-2" });
    expect(byTestId("security-passkey-deleted").textContent).toBe("パスキーを削除しました。");
  });

  it("shows an error banner and keeps the row on refused confirmation", async () => {
    mount(ROWS, { error: "Could not delete the passkey." });
    await press("passkey-delete-passkey-2");
    await press("passkey-delete-confirm-passkey-2");
    expect(sent).toHaveBeenCalledTimes(1);
    expect(byTestId("security-error").textContent).toBe("Could not delete the passkey.");
    expect(queryTestId("security-passkey-deleted")).toBeNull();
    expect(byTestId("passkey-list").querySelectorAll("li")).toHaveLength(2);
    expect(byTestId("passkey-name-passkey-2").textContent).toBe("matchwireのパスキー");
  });
});

describe("candidate security settings display password change refusals through the shared field component", () => {
  const typeInto = (input: HTMLInputElement, value: string): void => {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  it("shows a newPassword field error below the field instead of in security-error", async () => {
    mount({}, { error: "Enter your password.", field: "newPassword" });
    typeInto(byTestId("security-password-current") as HTMLInputElement, "current");
    typeInto(byTestId("security-password-new") as HTMLInputElement, " ");
    await act(async () => {
      byTestId("security-password-change").click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(byTestId("security-password-new-error").textContent).toBe("Enter your password.");
    expect(queryTestId("security-error")).toBeNull();
  });

  it("blocks empty submission with a summary and two field errors without native validation", async () => {
    mount({}, { error: "should not be reached" });
    const current = byTestId("security-password-current") as HTMLInputElement;
    expect(current.required).toBe(false);
    expect(current.closest("form")?.noValidate).toBe(true);
    await act(async () => {
      byTestId("security-password-change").click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(byTestId("security-password-error-summary").querySelectorAll("li")).toHaveLength(2);
    expect(byTestId("security-password-current-error").textContent).toBe(
      "パスワードを入力してください。",
    );
    expect(byTestId("security-password-new-error").textContent).toBe(
      "パスワードを入力してください。",
    );
    expect(queryTestId("security-error")).toBeNull();
  });
});

describe("candidate security settings SMS code submission interrupted before response", () => {
  const typeInto = (input: HTMLInputElement, value: string): void => {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const flush = async (): Promise<void> => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };

  it("shows a send-failed alert without Home, keeps the code and digits and clears the banner on activation", async () => {
    let failing = true;
    const received: Record<string, unknown>[] = [];
    function Boundary() {
      return <RouteErrorContent error={useRouteError()} homeHref="/" />;
    }
    const data: SecuritySettingsData = {
      ...baseData,
      sms: {
        ...baseData.sms,
        phone: "+819012345678",
        enrollment: {
          stage: "code",
          sentTo: "+819012345678",
          expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
        },
      },
    };
    const router = createMemoryRouter(
      [
        {
          path: "/host",
          loader: () => ({}),
          HydrateFallback: () => null,
          ErrorBoundary: Boundary,
          element: <SecuritySettings data={data} action="/api/settings-security" />,
        },
        {
          path: "/api/settings-security",
          // The framework's seat: the wire's real `clientAction` over a
          // `serverAction` the dropped line cuts off.
          action: ({ request, params, context }) =>
            clientAction({
              request,
              params,
              context,
              serverAction: async () => {
                received.push(sentFields(await request.formData()));
                if (failing) throw new TypeError("Failed to fetch");
                return { activated: true as const, backupCodes: [] };
              },
            } as unknown as Parameters<typeof clientAction>[0]),
        },
      ],
      { initialEntries: ["/host"] },
    );
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        <I18nextProvider i18n={jaTestInstance()}>
          <RouterProvider router={router} />
        </I18nextProvider>,
      );
    });
    await flush();

    const firstBox = byTestId("security-2fa-code").querySelector("input");
    if (firstBox === null) throw new Error("code box missing");
    typeInto(firstBox, "123456");
    const digits = () =>
      Array.from(byTestId("security-2fa-code").querySelectorAll("input"))
        .map((box) => box.value)
        .join("");
    expect(digits()).toBe("123456");
    const activate = async () => {
      await act(async () => byTestId("security-2fa-activate").click());
      await flush();
    };
    await activate();

    expect(received).toEqual([{ intent: "activate-2fa", code: "123456" }]);
    expect(container.textContent).not.toContain(jaCommon.error.backHome);
    const banner = queryTestId("send-failed");
    expect(banner?.getAttribute("role")).toBe("alert");
    expect(banner?.textContent).toContain(jaCommon.error.sendFailed);
    // The step and what was typed in it stay (D-248): no error Banner of the
    // server's, the code stage still open, the six digits still there.
    expect(queryTestId("security-error")).toBeNull();
    expect(queryTestId("security-2fa-code-stage")).not.toBeNull();
    expect(digits()).toBe("123456");

    failing = false;
    await activate();
    expect(received).toHaveLength(2);
    expect(queryTestId("send-failed")).toBeNull();
    expect(byTestId("security-2fa-activated").textContent).toContain(
      jaAuth.security.twoFactorActivated,
    );
  });
});

describe("candidate security settings progress and focus after action removal (D-403)", () => {
  let answer: unknown;
  let release: () => void;
  let setData: (data: SecuritySettingsData) => void;

  function Host({ initial }: { initial: SecuritySettingsData }) {
    const [data, set] = useState(initial);
    setData = set;
    return <SecuritySettings data={data} action="/host" />;
  }

  /** Mounts the tab over an action that waits for `release()` and then answers `answer`. */
  async function mountHeld(overrides: Partial<SecuritySettingsData> = {}): Promise<void> {
    const router = createMemoryRouter(
      [
        {
          path: "/host",
          element: <Host initial={{ ...baseData, ...overrides }} />,
          // The passkey add re-reads the tab.
          loader: () => ({ ok: true }),
          action: async ({ request }) => {
            sent(sentFields(await request.formData()));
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

  const typeInto = (testId: string, value: string): void => {
    const input = byTestId(testId) as HTMLInputElement;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  /** A person on the hand presses it: focus first, then the press. */
  async function pressFocused(testId: string): Promise<HTMLElement> {
    const hand = byTestId(testId);
    hand.focus();
    await press(testId);
    return hand;
  }

  const beat = (): Promise<void> =>
    act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
    });

  /**
   * The answer arrives and is drawn, and the opening beat after it passes.
   * `then` is what the tab's re-read brings with the answer.
   */
  async function answerWith(data: unknown, then?: () => void): Promise<void> {
    answer = data;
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

  it("names all three sections by heading and allows only programmatic focus without rings", async () => {
    await mountHeld();
    for (const [testId, name] of [
      ["security-section-password", jaAuth.security.passwordSection],
      ["security-section-2fa", jaAuth.security.twoFactorSmsSection],
      ["security-section-passkeys", jaAuth.security.passkeySection],
    ] as const) {
      const section = byTestId(testId);
      const heading = document.getElementById(section.getAttribute("aria-labelledby") ?? "");
      expect(heading?.textContent).toBe(name);
      expect(section.tabIndex).toBe(-1);
      expect(section.hasAttribute("data-list-frame")).toBe(true);
      expect(section.className.split(/\s+/)).toContain("outline-none");
    }
  });

  it("spins only the 2FA start action and keeps focus on refusal or focuses the section on success", async () => {
    await mountHeld();
    typeInto("security-2fa-password", "wrong");
    const start = await pressFocused("security-2fa-start");
    expect(spinning(start)).toBe(true);
    expect(document.activeElement).toBe(start);
    expect(outOfReach("security-password-change")).toBe(true);
    expect(outOfReach("passkey-add")).toBe(true);
    // The held hand throws a second press away.
    await press("security-2fa-start");
    expect(sent).toHaveBeenCalledTimes(1);

    await answerWith({ error: "Could not start two-factor setup." });
    expect(byTestId("security-2fa-start")).toBe(start);
    expect(start.getAttribute("aria-busy")).toBeNull();
    expect(document.activeElement).toBe(start);

    await press("security-2fa-start");
    await answerWith({ twoFactorStage: "input" });
    expect(queryTestId("security-2fa-input-stage")).not.toBeNull();
    expect(document.activeElement).toBe(byTestId("security-section-2fa"));
  });

  it("skips password fields and hints for recent sign-ins and focuses 2FA at the phone step", async () => {
    await mountHeld({ twoFactorStartAsksPassword: false });
    expect(queryTestId("security-2fa-password")).toBeNull();
    expect(queryTestId("security-2fa-passwordless-note")).toBeNull();
    expect(byTestId("security-section-2fa").textContent).not.toContain(
      jaAuth.security.twoFactorStartHint,
    );
    const start = await pressFocused("security-2fa-start");
    expect(sent.mock.calls).toEqual([[{ intent: "start-2fa" }]]);
    expect(spinning(start)).toBe(true);

    await answerWith({ twoFactorStage: "input" });
    expect(queryTestId("security-2fa-input-stage")).not.toBeNull();
    // The seat a person with no password lands on (D-403): no new rule.
    expect(document.activeElement).toBe(byTestId("security-section-2fa"));
  });

  it("reveals and focuses the inline password field on refusal without a banner or password change error", async () => {
    await mountHeld({ twoFactorStartAsksPassword: false });
    await pressFocused("security-2fa-start");
    await answerWith({ error: jaAuth.errors.passwordRecheckNeeded, field: "password" });
    const field = byTestId("security-2fa-password") as HTMLInputElement;
    expect(byTestId("security-2fa-password-error").textContent).toBe(
      jaAuth.errors.passwordRecheckNeeded,
    );
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(field);
    expect(queryTestId("security-error")).toBeNull();
    expect(queryTestId("security-password-current-error")).toBeNull();
    expect(queryTestId("security-password-new-error")).toBeNull();
    expect(queryTestId("security-2fa-input-stage")).toBeNull();
    typeInto("security-2fa-password", "x");
    expect(queryTestId("security-2fa-password-error")).toBeNull();
  });

  it("retains the revealed field and shows a banner for incorrect passwords despite stale loader data", async () => {
    await mountHeld({ twoFactorStartAsksPassword: false });
    await pressFocused("security-2fa-start");
    await answerWith({ error: jaAuth.errors.passwordRecheckNeeded, field: "password" });
    typeInto("security-2fa-password", "wrong-password-1");
    await pressFocused("security-2fa-start");
    await answerWith({ error: "Incorrect password." });
    expect(sent.mock.calls[1]).toEqual([{ intent: "start-2fa", password: "wrong-password-1" }]);
    expect(queryTestId("security-2fa-password")).not.toBeNull();
    expect(byTestId("security-error").textContent).toContain("Incorrect password.");
    expect(queryTestId("security-2fa-password-error")).toBeNull();
  });

  it("blocks an empty password with focused inline feedback", async () => {
    await mountHeld();
    await pressFocused("security-2fa-start");
    await beat();
    expect(sent).not.toHaveBeenCalled();
    expect(byTestId("security-2fa-password-error").textContent).toBe(
      jaAuth.errors.passwordRequired,
    );
    expect(document.activeElement).toBe(byTestId("security-2fa-password"));
    expect(queryTestId("security-error")).toBeNull();
  });

  it("focuses the 2FA section after deactivation and clears the start password", async () => {
    await mountHeld({ twoFactorEnabled: true });
    typeInto("security-2fa-disable-password", "correct horse");
    const disable = await pressFocused("security-2fa-disable");
    expect(spinning(disable)).toBe(true);
    expect(outOfReach("security-password-change")).toBe(true);

    await answerWith({ disabled: true });
    expect(disable.isConnected).toBe(false);
    expect((byTestId("security-2fa-password") as HTMLInputElement).value).toBe("");
    expect(document.activeElement).toBe(byTestId("security-section-2fa"));
  });

  it("spins only the selected password change action and focuses the section on success", async () => {
    await mountHeld();
    typeInto("security-password-current", "current-password");
    typeInto("security-password-new", "next-password-123");
    const change = await pressFocused("security-password-change");
    expect(spinning(change)).toBe(true);
    expect(outOfReach("security-2fa-start")).toBe(true);

    await answerWith({ passwordChanged: true });
    expect(change.isConnected).toBe(false);
    expect(document.activeElement).toBe(byTestId("security-section-password"));
  });

  it("preserves focus moved by the user while awaiting the response", async () => {
    await mountHeld();
    typeInto("security-password-current", "current-password");
    typeInto("security-password-new", "next-password-123");
    await pressFocused("security-password-change");
    const elsewhere = document.createElement("button");
    document.body.appendChild(elsewhere);
    elsewhere.focus();

    await answerWith({ passwordChanged: true });
    expect(document.activeElement).toBe(elsewhere);
    elsewhere.remove();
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
    const confirm = await pressFocused("passkey-delete-confirm-passkey-2");
    expect(sent).toHaveBeenCalledWith({ intent: "delete-passkey", id: "passkey-2" });
    expect(spinning(confirm)).toBe(true);
    expect(outOfReach("passkey-delete-confirm-passkey-1")).toBe(true);

    await answerWith({ passkeyDeleted: true }, () =>
      setData({ ...baseData, passkeys: rows.slice(0, 1) }),
    );
    expect(confirm.isConnected).toBe(false);
    expect(document.activeElement).toBe(byTestId("security-section-passkeys"));
  });

  it("keeps registration spinning and focused during authentication and restores the focused action afterward", async () => {
    let finish!: (result: unknown) => void;
    auth.addPasskey.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    await mountHeld();
    const add = await pressFocused("passkey-add");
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

  it("focuses 2FA when SMS activation opens the backup code view", async () => {
    await mountHeld({
      sms: {
        ...baseData.sms,
        phone: "+819012345678",
        enrollment: {
          stage: "code",
          sentTo: "+819012345678",
          expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
        },
      },
    });
    const firstBox = byTestId("security-2fa-code").querySelector("input");
    if (firstBox === null) throw new Error("code box missing");
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
        firstBox,
        "123456",
      );
      firstBox.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const description = byTestId("security-2fa-activate").getAttribute("aria-describedby");
    expect(document.getElementById(description ?? "")?.textContent).toContain(
      "認証専用の番号は共有されません。",
    );
    const activate = await pressFocused("security-2fa-activate");
    expect(sent).toHaveBeenCalledWith({ intent: "activate-2fa", code: "123456" });

    await answerWith({ activated: true, backupCodes: ["aaaa-bbbb"] });
    expect(activate.isConnected).toBe(false);
    expect(queryTestId("security-2fa-activated")).not.toBeNull();
    expect(document.activeElement).toBe(byTestId("security-section-2fa"));
  });

  const codeWindow = {
    sms: {
      ...baseData.sms,
      enrollment: {
        stage: "code" as const,
        sentTo: "+819012345678",
        expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      },
    },
  };
  const typeCode = (value: string): void => {
    const firstBox = byTestId("security-2fa-code").querySelector("input");
    if (firstBox === null) throw new Error("code box missing");
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
        firstBox,
        value,
      );
      firstBox.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  it("spins only the submitted SMS action for resend and activation", async () => {
    await mountHeld(codeWindow);
    typeCode("123456");
    const resend = await pressFocused("security-2fa-resend");
    expect(spinning(resend)).toBe(true);
    expect(document.activeElement).toBe(resend);
    expect(outOfReach("security-2fa-activate")).toBe(true);
    await answerWith({ error: "Try again later." });
    expect(resend.getAttribute("aria-busy")).toBeNull();
    expect(document.activeElement).toBe(resend);

    const activate = await pressFocused("security-2fa-activate");
    expect(spinning(activate)).toBe(true);
    expect(document.activeElement).toBe(activate);
    expect(outOfReach("security-2fa-resend")).toBe(true);
  });

  it("focuses the spinning send-code action, ignores repeats and disables it without spinning for other sections", async () => {
    await mountHeld();
    typeInto("security-2fa-password", "current-password");
    await press("security-2fa-start");
    await answerWith({ twoFactorStage: "input" });
    typeInto("security-2fa-number-input", "9012345678");
    sent.mockClear();
    const send = await pressFocused("security-2fa-send-code");
    expect(sent).toHaveBeenCalledWith(expect.objectContaining({ intent: "start-2fa-phone" }));
    expect(spinning(send)).toBe(true);
    expect(document.activeElement).toBe(send);
    await press("security-2fa-send-code");
    expect(sent).toHaveBeenCalledTimes(1);
    await answerWith({ error: "The phone number format is invalid." });
    expect(byTestId("security-2fa-send-code")).toBe(send);
    expect(document.activeElement).toBe(send);

    typeInto("security-password-current", "current-password");
    typeInto("security-password-new", "new-password-123");
    await press("security-password-change");
    expect(outOfReach("security-2fa-send-code")).toBe(true);
  });

  it("replaces the number step with a banner and start view if submission bypassed setup", async () => {
    await mountHeld();
    typeInto("security-2fa-password", "current-password");
    await press("security-2fa-start");
    await answerWith({ twoFactorStage: "input" });
    typeInto("security-2fa-number-input", "9012345678");
    await press("security-2fa-send-code");
    await answerWith({ error: jaCommon.error.invalidSubmission, twoFactorStage: "start" });
    expect(byTestId("security-error").textContent).toBe(jaCommon.error.invalidSubmission);
    expect(queryTestId("security-2fa-input-stage")).toBeNull();
    expect(queryTestId("security-2fa-code-stage")).toBeNull();
    expect(queryTestId("security-2fa-start")).not.toBeNull();
    expect((byTestId("security-2fa-password") as HTMLInputElement).value).toBe("");
  });

  it("returns to start on code refusal even when the loader still reports the code step", async () => {
    await mountHeld(codeWindow);
    typeCode("123456");
    await press("security-2fa-activate");
    await answerWith({ error: jaCommon.error.invalidSubmission, twoFactorStage: "start" });
    expect(byTestId("security-error").textContent).toBe(jaCommon.error.invalidSubmission);
    expect(queryTestId("security-2fa-code-stage")).toBeNull();
    expect(queryTestId("security-2fa-start")).not.toBeNull();
  });

  describe("requiring password or renewed sign-in for passkeys outside the recent window (D-462)", () => {
    it("shows a password field below the list and blocks empty submission with focused inline feedback", async () => {
      await mountHeld({ passkeyRegistration: "password" });
      const field = byTestId("security-passkey-password") as HTMLInputElement;
      expect(field.type).toBe("password");
      expect(field.autocomplete).toBe("current-password");
      expect(field.required).toBe(false);
      expect(field.closest("form")?.noValidate).toBe(true);
      expect(field.closest("label")?.textContent).toContain(jaAuth.field.password);
      expect(byTestId("security-section-passkeys").textContent).toContain(
        jaAuth.errors.passwordRecheckNeeded,
      );
      expect(byTestId("passkey-add").textContent).toBe(jaAuth.security.passkeyAdd);

      await pressFocused("passkey-add");
      await beat();
      expect(sent).not.toHaveBeenCalled();
      expect(auth.addPasskey).not.toHaveBeenCalled();
      expect(byTestId("security-passkey-password-error").textContent).toBe(
        jaAuth.errors.passwordRequired,
      );
      expect(document.activeElement).toBe(field);
      expect(queryTestId("security-error")).toBeNull();
    });

    it("focuses the incorrect password error inline without a banner and clears it on input", async () => {
      await mountHeld({ passkeyRegistration: "password" });
      typeInto("security-passkey-password", "wrong-password-1");
      await pressFocused("passkey-add");
      expect(sent.mock.calls).toEqual([
        [{ intent: "confirm-passkey-password", password: "wrong-password-1" }],
      ]);
      await answerWith({ error: jaAuth.errors.currentPasswordInvalid, field: "passkeyPassword" });
      const field = byTestId("security-passkey-password");
      expect(byTestId("security-passkey-password-error").textContent).toBe(
        jaAuth.errors.currentPasswordInvalid,
      );
      expect(field.getAttribute("aria-invalid")).toBe("true");
      expect(document.activeElement).toBe(field);
      expect(queryTestId("security-error")).toBeNull();
      expect(queryTestId("security-2fa-password-error")).toBeNull();
      expect(auth.addPasskey).not.toHaveBeenCalled();
      typeInto("security-passkey-password", "x");
      expect(queryTestId("security-passkey-password-error")).toBeNull();
    });

    it("starts registration immediately after password verification and shows success", async () => {
      auth.addPasskey.mockResolvedValue({ data: {} });
      await mountHeld({ passkeyRegistration: "password" });
      typeInto("security-passkey-password", "current-password");
      await pressFocused("passkey-add");
      await answerWith({ passkeyPasswordAccepted: true });
      expect(auth.addPasskey.mock.calls).toEqual([[]]);
      expect(byTestId("passkey-add-message").textContent).toBe(jaAuth.security.passkeyAdded);
    });

    it("shows only the sign-in prompt without registration in signInAgain", async () => {
      await mountHeld({ passkeyRegistration: "signInAgain", hasCredential: false });
      const sentence = byTestId("security-passkey-sign-in-again");
      expect(sentence.textContent).toBe(jaAuth.security.passkeySignInAgain);
      expect(sentence.className.split(/\s+/)).toEqual(
        expect.arrayContaining(["text-sub", "text-fg-faint"]),
      );
      expect(queryTestId("passkey-add")).toBeNull();
      expect(queryTestId("security-passkey-password")).toBeNull();
    });

    it("reveals and focuses an inline password prompt when a ready session proves stale", async () => {
      auth.addPasskey.mockResolvedValue({
        data: null,
        error: { code: "SESSION_NOT_RECENTLY_VERIFIED", status: 403 },
      });
      await mountHeld();
      expect(queryTestId("security-passkey-password")).toBeNull();
      await pressFocused("passkey-add");
      await beat();
      const field = byTestId("security-passkey-password");
      expect(byTestId("security-passkey-password-error").textContent).toBe(
        jaAuth.errors.passwordRecheckNeeded,
      );
      // One sentence, not two: the refusal stands in for the hint that says the same.
      expect(
        byTestId("security-section-passkeys").textContent?.split(
          jaAuth.errors.passwordRecheckNeeded,
        ),
      ).toHaveLength(2);
      expect(document.activeElement).toBe(field);
      expect(queryTestId("passkey-add-message")).toBeNull();
    });

    it("hides the field after successful reauthentication and starts the next registration directly when ready", async () => {
      auth.addPasskey.mockResolvedValueOnce({
        data: null,
        error: { code: "SESSION_NOT_RECENTLY_VERIFIED", status: 403 },
      });
      await mountHeld();
      await pressFocused("passkey-add");
      await beat();
      // The re-read the refusal pulls says what the refusal said.
      act(() => setData({ ...baseData, passkeyRegistration: "password" }));
      auth.addPasskey.mockResolvedValue({ data: {} });
      typeInto("security-passkey-password", "current-password");
      await pressFocused("passkey-add");
      await answerWith({ passkeyPasswordAccepted: true }, () =>
        setData({ ...baseData, passkeyRegistration: "ready" }),
      );
      expect(auth.addPasskey).toHaveBeenCalledTimes(2);
      expect(queryTestId("security-passkey-password")).toBeNull();

      sent.mockClear();
      await press("passkey-add");
      expect(sent).not.toHaveBeenCalled();
      expect(auth.addPasskey).toHaveBeenCalledTimes(3);
    });

    it("allows direct registration after password verification even when refresh fails", async () => {
      auth.addPasskey.mockResolvedValueOnce({
        data: null,
        error: { code: "SESSION_NOT_RECENTLY_VERIFIED", status: 403 },
      });
      await mountHeld();
      await pressFocused("passkey-add");
      await beat();
      auth.addPasskey.mockResolvedValue({ data: {} });
      typeInto("security-passkey-password", "current-password");
      await pressFocused("passkey-add");
      await answerWith({ passkeyPasswordAccepted: true });
      expect(auth.addPasskey).toHaveBeenCalledTimes(2);
      expect(queryTestId("security-passkey-password")).toBeNull();
      sent.mockClear();
      await press("passkey-add");
      expect(sent).not.toHaveBeenCalled();
      expect(auth.addPasskey).toHaveBeenCalledTimes(3);
    });

    it("focuses the passkey section with a renewed sign-in prompt for stale passwordless sessions", async () => {
      auth.addPasskey.mockResolvedValue({
        data: null,
        error: { code: "SESSION_NOT_RECENTLY_VERIFIED", status: 403 },
      });
      await mountHeld({ hasCredential: false, twoFactorStartAsksPassword: false });
      const add = await pressFocused("passkey-add");
      await beat();
      await beat();
      expect(add.isConnected).toBe(false);
      expect(byTestId("security-passkey-sign-in-again").textContent).toBe(
        jaAuth.security.passkeySignInAgain,
      );
      expect(queryTestId("passkey-add-message")).toBeNull();
      expect(document.activeElement).toBe(byTestId("security-section-passkeys"));
    });
  });
});
