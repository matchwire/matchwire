// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, data as withStatus, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { flagOf, formatRemaining, PhoneSettings, type PhoneSettingsData } from "./phone-settings";
import { readBeforeOverlayOpenFocus } from "../ui/overlay-open-focus.test-helper";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;

const registered: PhoneSettingsData = {
  smsConfigured: true,
  allowedCountries: [{ alpha2: "JP", callingCode: "81" }],
  phone: "+819012345678",
  contactUse: true,
  twoFactorEnabled: false,
  deleteAsksPassword: false,
  pending: null,
};

function render(element: React.ReactElement, loader?: () => null): void {
  const router = createMemoryRouter(
    [{ path: "/host", element, loader, action: () => ({ ok: true }) }],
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

function mount(data: PhoneSettingsData): void {
  render(<PhoneSettings data={data} action="/host" />);
}

/** The row as the settings dialog holds it, over a read the row can re-pull. */
async function mountInDialog(data: PhoneSettingsData): Promise<void> {
  render(
    <div role="dialog" tabIndex={-1} data-testid="dialog-box">
      <PhoneSettings data={data} action="/host" />
    </div>,
    () => null,
  );
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const byTestId = (testId: string): HTMLElement => {
  const element = container.querySelector<HTMLElement>(`[data-testid='${testId}']`);
  if (element === null) throw new Error(`${testId} missing`);
  return element;
};

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("phone row delete confirm (D-015)", () => {
  it("keeps brief wording when 2FA is disabled", () => {
    mount(registered);
    act(() => {
      byTestId("phone-delete-start").click();
    });
    expect(container.textContent).toContain("次に認証した連絡先番号は同じ企業に表示されます。");
    expect(container.textContent).not.toContain("2要素認証も無効になります");
  });

  it("explains consequences in armed wording when 2FA is enabled", () => {
    mount({ ...registered, twoFactorEnabled: true });
    act(() => {
      byTestId("phone-delete-start").click();
    });
    expect(container.textContent).toContain(
      "電話番号を削除しますか？2要素認証も無効になります。企業には番号が表示されなくなります。共有の許可は残り、次に認証した連絡先番号は同じ企業に表示されます。保存済みの番号は企業に残る場合があります。",
    );
  });
});

describe("phone row helpers and the code stage", () => {
  it("flagOf converts alpha-2 into a pair of regional indicators", () => {
    expect(flagOf("JP")).toBe("\u{1F1EF}\u{1F1F5}");
    expect(flagOf("AZ")).toBe("\u{1F1E6}\u{1F1FF}");
  });

  it("formatRemaining rounds milliseconds up to seconds and formats minutes and seconds", () => {
    expect(formatRemaining(598_001)).toBe("9:59");
    expect(formatRemaining(1)).toBe("0:01");
    expect(formatRemaining(-5)).toBe("0:00");
  });

  it("explains contact sharing on code resumption and requires all six digits to confirm", () => {
    mount({
      ...registered,
      phone: null,
      contactUse: false,
      pending: {
        phone: "+819012345678",
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        resendsRemaining: 3,
      },
    });
    expect(container.innerHTML.split('data-testid="phone-code-input"')[0]).toContain(
      "認証専用の番号は共有されません",
    );
    const submit = byTestId("phone-code-submit") as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    const box = byTestId("phone-code-input").querySelector("input");
    if (box === null) throw new Error("otp box missing");
    const type = (value: string) => {
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setter?.call(box, value);
        box.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    type("12345");
    expect(submit.disabled).toBe(true);
    type("123456");
    expect(submit.disabled).toBe(false);
  });
});

describe("phone change focus on the country code and return to Change on cancellation", () => {
  /** One opening beat (`OVERLAY_OPEN_FOCUS_DELAY`) and the task after it. */
  async function beat(): Promise<void> {
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  /** Presses the hand; its focus then sits where the settings dialog's trap parks it. */
  async function press(hand: HTMLElement): Promise<void> {
    hand.focus();
    await act(async () => {
      hand.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    if (!hand.isConnected) byTestId("dialog-box").focus();
  }

  const cancel = (): HTMLElement => {
    const hands = byTestId("phone-input-stage").querySelectorAll<HTMLElement>("button");
    const hand = hands[hands.length - 1];
    if (hand === undefined) throw new Error("cancel missing");
    return hand;
  };

  it("focuses the country code after Change and restores Change after Cancel instead of the dialog or tab", async () => {
    await mountInDialog(registered);
    await readBeforeOverlayOpenFocus(
      () => press(byTestId("phone-change")),
      () => expect(document.activeElement).toBe(byTestId("dialog-box")),
    );
    await beat();
    expect(document.activeElement).toBe(byTestId("phone-country"));
    expect(container.innerHTML.split('data-testid="phone-number-input"')[0]).toContain(
      "認証が済むまで今の番号",
    );

    await readBeforeOverlayOpenFocus(
      () => press(cancel()),
      () => expect(document.activeElement).toBe(byTestId("dialog-box")),
    );
    await beat();
    expect(document.activeElement).toBe(byTestId("phone-change"));
  });

  it("does not take focus for an initially visible form without a registered number", async () => {
    await mountInDialog({ ...registered, phone: null });
    byTestId("dialog-box").focus();
    await beat();
    expect(document.activeElement).toBe(byTestId("dialog-box"));
  });

  it("continues to the next step without restoring the opener after sending a code", async () => {
    await mountInDialog(registered);
    await press(byTestId("phone-change"));
    await beat();
    const number = byTestId("phone-number-input") as HTMLInputElement;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
        number,
        "9012345678",
      );
      number.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await press(byTestId("phone-send-code"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // The answer closed the form; this probe's read keeps the registered row.
    // The pressed hand left with it, and the row takes the focus — not the door.
    expect(container.querySelector("[data-testid='phone-input-stage']")).toBeNull();
    await beat();
    expect(document.activeElement).toBe(byTestId("phone-settings"));
  });
});

describe("phone row progress and focus after actions disappear", () => {
  const sent = vi.fn();
  let answer: unknown;
  let release: () => void;
  let setData: (data: PhoneSettingsData) => void;

  const none: PhoneSettingsData = { ...registered, phone: null };
  const pendingFor = (phone: string | null): PhoneSettingsData => ({
    ...registered,
    phone,
    pending: {
      phone: "+819012345678",
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      resendsRemaining: 3,
    },
  });

  function Host({ initial }: { initial: PhoneSettingsData }) {
    const [data, set] = useState(initial);
    setData = set;
    return (
      <div role="dialog" tabIndex={-1} data-testid="dialog-box">
        <PhoneSettings data={data} action="/host" />
      </div>
    );
  }

  /** The row in the dialog, over an action that waits for `release()` and then answers `answer`. */
  async function mountHeld(initial: PhoneSettingsData): Promise<void> {
    sent.mockClear();
    const router = createMemoryRouter(
      [
        {
          path: "/host",
          element: <Host initial={initial} />,
          loader: () => null,
          action: async ({ request }) => {
            sent(Object.fromEntries(await request.formData()));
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
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

  const click = (hand: HTMLElement): Promise<void> =>
    act(async () => {
      hand.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

  /** A person on the hand presses it: focus first, then the press. */
  async function pressFocused(testId: string): Promise<HTMLElement> {
    const hand = byTestId(testId);
    hand.focus();
    await click(hand);
    return hand;
  }

  /**
   * The answer arrives with what the row's re-read brings, and the opening
   * beat passes. A hand that left drops the focus where the dialog parks it.
   */
  async function answerWith(data: unknown, next?: PhoneSettingsData): Promise<void> {
    const held = document.activeElement;
    answer = data;
    await act(async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (next !== undefined) setData(next);
    });
    if (held instanceof HTMLElement && !held.isConnected) byTestId("dialog-box").focus();
    await beat();
    await beat();
  }

  const typeInto = (input: HTMLInputElement, value: string): void => {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const typeNumber = (value: string): void =>
    typeInto(byTestId("phone-number-input") as HTMLInputElement, value);
  const typeCode = (value: string): void => {
    const box = byTestId("phone-code-input").querySelector("input");
    if (box === null) throw new Error("otp box missing");
    typeInto(box, value);
  };

  const spinning = (hand: HTMLElement): boolean =>
    hand.getAttribute("aria-busy") === "true" &&
    hand.getAttribute("aria-disabled") === "true" &&
    !hand.hasAttribute("disabled");
  const outOfReach = (testId: string): boolean => {
    const hand = byTestId(testId);
    return hand.hasAttribute("disabled") && hand.getAttribute("aria-busy") === null;
  };
  const row = (): HTMLElement => byTestId("phone-settings");

  it("gives the phone row a name and programmatic focus without a ring", async () => {
    await mountHeld(pendingFor(null));
    expect(row().getAttribute("role")).toBe("group");
    expect(row().getAttribute("aria-label")).toBe("電話番号");
    expect(row().tabIndex).toBe(-1);
    expect(row().hasAttribute("data-list-frame")).toBe(true);
    expect(row().className.split(/\s+/)).toContain("outline-none");
  });

  it.each([
    {
      name: "verification code sent",
      initial: none,
      arrange: () => typeNumber("9012345678"),
      hand: "phone-send-code",
      waiting: [],
      next: pendingFor(null),
    },
    {
      name: "code confirmed",
      initial: pendingFor(null),
      arrange: () => typeCode("123456"),
      hand: "phone-code-submit",
      waiting: ["phone-resend", "phone-code-cancel"],
      next: registered,
    },
    {
      name: "code step canceled",
      initial: pendingFor(null),
      arrange: () => typeCode("123456"),
      hand: "phone-code-cancel",
      waiting: ["phone-resend", "phone-code-submit"],
      next: none,
    },
    {
      name: "deletion confirmed",
      initial: registered,
      arrange: () => click(byTestId("phone-delete-start")),
      hand: "phone-delete-confirm",
      waiting: [],
      next: none,
    },
    {
      name: "contact registration completed",
      initial: { ...registered, contactUse: false },
      arrange: () => undefined,
      hand: "phone-register-contact",
      waiting: [],
      next: registered,
    },
  ])(
    "$name spins only the activated control, disables peers and focuses the row when the control disappears",
    async ({ initial, arrange, hand, waiting, next }) => {
      await mountHeld(initial);
      await arrange();
      if (hand === "phone-register-contact" || hand === "phone-send-code") {
        expect(container.innerHTML.split(`data-testid="${hand}"`)[0]).toContain(
          "登録だけで新たに共有することはありません",
        );
      }
      const pressed = await pressFocused(hand);
      expect(spinning(pressed)).toBe(true);
      expect(document.activeElement).toBe(pressed);
      for (const other of waiting) expect(outOfReach(other)).toBe(true);
      // The held hand throws a second press away.
      await click(pressed);
      expect(sent).toHaveBeenCalledTimes(1);

      await answerWith({ ok: true }, next);
      expect(pressed.isConnected).toBe(false);
      expect(document.activeElement).toBe(row());
    },
  );

  it("restores the focused control for incorrect codes and resends", async () => {
    await mountHeld(pendingFor(registered.phone));
    typeCode("000000");
    const submit = await pressFocused("phone-code-submit");
    await answerWith({ error: "The code does not match." });
    expect(container.innerHTML.split('data-testid="phone-code-submit"')[0]).toContain(
      "認証に失敗したり変更をやめたりすると、今の番号が残ります",
    );
    expect(byTestId("phone-code-submit")).toBe(submit);
    expect(submit.getAttribute("aria-busy")).toBeNull();
    expect(submit.hasAttribute("disabled")).toBe(false);
    expect(document.activeElement).toBe(submit);

    const resend = await pressFocused("phone-resend");
    expect(spinning(resend)).toBe(true);
    expect(outOfReach("phone-code-submit")).toBe(true);
    expect(outOfReach("phone-code-cancel")).toBe(true);
    await answerWith({ ok: true });
    expect(byTestId("phone-resend")).toBe(resend);
    expect(resend.getAttribute("aria-busy")).toBeNull();
    expect(document.activeElement).toBe(resend);
  });

  it("focuses Change rather than the row when canceling after a rejected number without moving focus", async () => {
    await mountHeld(registered);
    await click(byTestId("phone-change"));
    await beat();
    typeNumber("abc");
    const send = await pressFocused("phone-send-code");
    await answerWith({ error: "The phone number format is invalid." });
    expect(document.activeElement).toBe(send);

    const hands = byTestId("phone-input-stage").querySelectorAll<HTMLElement>("button");
    const cancel = hands[hands.length - 1];
    if (cancel === undefined) throw new Error("cancel missing");
    // A browser that leaves the focus where it was on a click.
    await click(cancel);
    expect(send.isConnected).toBe(false);
    byTestId("dialog-box").focus();
    await beat();
    await beat();
    expect(document.activeElement).toBe(byTestId("phone-change"));
  });

  it("focuses the country selector rather than the row when activating Change after rejected deletion", async () => {
    await mountHeld(registered);
    await click(byTestId("phone-delete-start"));
    const confirm = await pressFocused("phone-delete-confirm");
    await answerWith({ error: "Could not delete." });
    expect(document.activeElement).toBe(confirm);

    await click(byTestId("phone-change"));
    expect(confirm.isConnected).toBe(false);
    byTestId("dialog-box").focus();
    await beat();
    await beat();
    expect(document.activeElement).toBe(byTestId("phone-country"));
  });
});

/**
 * The delete confirm's password (D-015): with two-factor on, a
 * password holder types the current password between the question and the
 * hands. An empty send never leaves and is refused under the field; the
 * server's refusal of the password is said under the field too, never in the
 * band, and the focus goes to the field. A face drawn without the field that
 * is answered with such a refusal draws it and re-reads the tab.
 */
describe("requiring the current password to remove a phone number with 2FA enabled", () => {
  const sent = vi.fn();
  const reads = vi.fn();
  let answer: unknown;
  const asks: PhoneSettingsData = {
    ...registered,
    twoFactorEnabled: true,
    deleteAsksPassword: true,
  };

  async function mountAnswering(data: PhoneSettingsData): Promise<void> {
    sent.mockClear();
    reads.mockClear();
    const router = createMemoryRouter(
      [
        {
          path: "/host",
          element: (
            <div role="dialog" tabIndex={-1} data-testid="dialog-box">
              <PhoneSettings data={data} action="/host" />
            </div>
          ),
          loader: () => {
            reads();
            return null;
          },
          action: async ({ request }) => {
            sent(Object.fromEntries(await request.formData()));
            // A refusal comes with the wire's 400, which the router does not
            // follow with a re-read of its own.
            const refused = typeof answer === "object" && answer !== null && "error" in answer;
            return refused ? withStatus(answer, { status: 400 }) : answer;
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
    reads.mockClear();
  }

  const settle = (): Promise<void> =>
    act(async () => {
      for (let i = 0; i < 4; i += 1) {
        await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
      }
    });

  async function arm(): Promise<void> {
    await act(async () => {
      byTestId("phone-delete-start").click();
    });
    await settle();
  }

  const password = (): HTMLInputElement | null =>
    container.querySelector<HTMLInputElement>("[data-testid='phone-delete-password']");
  const refusalText = (): string | null =>
    container.querySelector("[data-testid='phone-delete-password-error']")?.textContent ?? null;

  function type(value: string): void {
    const input = password();
    if (input === null) throw new Error("password field missing");
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  async function send(): Promise<void> {
    await act(async () => {
      byTestId("phone-delete-confirm").click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await settle();
  }

  it("orders confirmation, password, Delete and Cancel and initially focuses Cancel", async () => {
    await mountAnswering(asks);
    await arm();
    const face = container.querySelector<HTMLElement>("[data-confirm-armed='true']");
    if (face === null) throw new Error("armed face missing");
    expect(face.getAttribute("role")).toBe("alertdialog");
    const order = [
      face.querySelector("p"),
      password(),
      byTestId("phone-delete-confirm"),
      face.querySelector("[data-confirm-cancel='true']"),
    ];
    for (const element of order) expect(element).not.toBeNull();
    for (let i = 1; i < order.length; i += 1) {
      const before = order[i - 1] as Node;
      const after = order[i] as Node;
      expect(before.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    expect(face.querySelector("p")?.textContent).toBe(
      "電話番号を削除しますか？2要素認証も無効になります。企業には番号が表示されなくなります。共有の許可は残り、次に認証した連絡先番号は同じ企業に表示されます。保存済みの番号は企業に残る場合があります。",
    );
    const input = password() as HTMLInputElement;
    expect(input.type).toBe("password");
    expect(input.autocomplete).toBe("current-password");
    expect(input.required).toBe(false);
    expect(input.closest("form")?.noValidate).toBe(true);
    expect(input.closest("label")?.textContent).toContain("パスワード");
    expect(document.activeElement).toBe(face.querySelector("[data-confirm-cancel='true']"));
  });

  it("submits confirmation alone without a password field when unnecessary", async () => {
    await mountAnswering({ ...registered, twoFactorEnabled: true, deleteAsksPassword: false });
    await arm();
    expect(password()).toBeNull();
    answer = { ok: true };
    await send();
    expect(sent).toHaveBeenCalledTimes(1);
    expect(sent.mock.calls[0]?.[0]).toEqual({ _action: "phone-delete" });
  });

  it("blocks empty submission with a focused inline error that clears on input", async () => {
    await mountAnswering(asks);
    await arm();
    await send();
    expect(sent).not.toHaveBeenCalled();
    expect(refusalText()).toBe("パスワードを入力してください。");
    const input = password() as HTMLInputElement;
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    const describedBy = input.getAttribute("aria-describedby") ?? "";
    const errorBox = container.querySelector("[data-testid='phone-delete-password-error']");
    expect(describedBy.split(" ")).toContain(errorBox?.id);
    type("a");
    expect(refusalText()).toBeNull();
  });

  it("focuses server field errors inline without a banner and clears both value and error on cancel", async () => {
    await mountAnswering(asks);
    await arm();
    type("wrong password");
    answer = { error: "The current password is incorrect.", field: "password" };
    await send();
    expect(sent.mock.calls[0]?.[0]).toEqual({
      _action: "phone-delete",
      password: "wrong password",
    });
    expect(refusalText()).toBe("The current password is incorrect.");
    expect(container.querySelector("[data-testid='phone-error']")).toBeNull();
    expect(document.activeElement).toBe(password());
    // The face already draws the field: the refusal re-reads nothing.
    expect(reads).not.toHaveBeenCalled();

    const cancel = container.querySelector<HTMLElement>("[data-confirm-cancel='true']");
    await act(async () => {
      cancel?.click();
    });
    await settle();
    expect(password()).toBeNull();
    await arm();
    expect(password()?.value).toBe("");
    expect(refusalText()).toBeNull();
  });

  it("shows unscoped refusals in a banner", async () => {
    await mountAnswering(asks);
    await arm();
    type("correct horse battery");
    answer = { error: "Could not disable two-factor authentication. Check your password." };
    await send();
    expect(byTestId("phone-error").textContent).toBe(
      "Could not disable two-factor authentication. Check your password.",
    );
    expect(refusalText()).toBeNull();
    expect(reads).not.toHaveBeenCalled();
  });

  it("reveals and focuses a missing field with its server error and reloads the tab", async () => {
    await mountAnswering(registered);
    await arm();
    expect(password()).toBeNull();
    answer = { error: "Enter your password.", field: "password" };
    await send();
    expect(password()).not.toBeNull();
    expect(refusalText()).toBe("Enter your password.");
    expect(container.querySelector("[data-testid='phone-error']")).toBeNull();
    expect(document.activeElement).toBe(password());
    expect(reads).toHaveBeenCalled();

    // A delete that goes through spends the field the answer drew.
    type("correct horse battery");
    answer = { ok: true };
    await send();
    expect(sent).toHaveBeenCalledTimes(2);
    expect(password()).toBeNull();
  });
});
