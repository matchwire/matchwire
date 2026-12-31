import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { textsAboveForm } from "../testing/markup-tree";
import { classesByTestId, QUIET_EXIT_BOX } from "../testing/tag-classes";
import type { Route as OrgOnboardingRoute } from "./+types/org-onboarding";
import OrgOnboarding from "./org-onboarding";

/**
 * /org/onboarding password step, DB-free: the heading and its role-fact
 * sentence are followed by the password form alone — no note announcing
 * the two-factor step, which shows itself on the same screen once the
 * password changes (`docs/design/decisions.md` D-184).
 */

function render(props: {
  step: "password" | "2fa";
  isAdmin: boolean;
  actionData?: unknown;
  passwordChanged?: boolean;
  startAsksPassword?: boolean;
  hasCredential?: boolean;
}): string {
  const loaderData = {
    metaTitle: "Account setup",
    email: "staff@example.com",
    orgName: "Verification Ltd.",
    step: props.step,
    twoFactorStartAsksPassword: props.startAsksPassword ?? true,
    hasCredential: props.hasCredential ?? true,
    isAdmin: props.isAdmin,
    passwordChanged: props.passwordChanged ?? false,
  };
  const Stub = createRoutesStub([
    {
      path: "/org/onboarding",
      Component: () => (
        <OrgOnboarding
          {...({
            loaderData,
            actionData: props.actionData,
          } as unknown as OrgOnboardingRoute.ComponentProps)}
        />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/org/onboarding"]} />
    </I18nextProvider>,
  );
}

describe("onboarding password step with only heading, role description and form", () => {
  it("keeps the heading, description and password form without announcing a subsequent 2FA step", () => {
    const markup = render({ step: "password", isAdmin: false });
    expect(markup).toContain("パスワードの変更");
    expect(markup).toContain("初期パスワードのままでは利用を開始できません");
    expect(markup).toContain('data-testid="security-password-new"');
    expect(markup).toContain('data-testid="security-password-change"');
    // Nor in other words. Goes in the pull request that supersedes D-184.
    expect(
      textsAboveForm(markup),
      "a note beside the role sentence of an entrance page is retired (D-184)",
    ).toEqual([
      ...["アカウントの初期設定", "Verification Ltd. / staff@example.com", "パスワードの変更"],
      "初期パスワードのままでは利用を開始できません。新しいパスワードを設定してください。",
    ]);
  });
});

/**
 * The password change answers with a redirect back here, so the first
 * document of the 2FA step — the only one a browser without JavaScript ever
 * sees — says the password changed exactly when the loader read the notice.
 */
describe("password change confirmation on the onboarding 2FA step depends solely on the loader flag", () => {
  const CHANGED = "パスワードを変更しました。他の端末のセッションはサインアウトされました。";

  it("shows the full confirmation banner on the initial flagged 2FA render", () => {
    const markup = render({ step: "2fa", isAdmin: false, passwordChanged: true });
    expect(markup).toMatch(
      new RegExp(`data-testid="onboarding-password-changed"[^>]*>(<[^>]+>)*${CHANGED}<`),
    );
    expect(markup).toContain('data-testid="onboarding-2fa-password"');
  });

  it("omits the banner without the flag", () => {
    const markup = render({ step: "2fa", isAdmin: false });
    expect(markup).not.toContain("onboarding-password-changed");
    expect(markup).not.toContain(CHANGED);
  });
});

/**
 * A person with no password (created by single sign-on, stopped here on a
 * passkey sign-in) reads, without JavaScript too, why the start is not
 * drawn and how to get past the step.
 */
describe("explaining passwordless onboarding without a password field", () => {
  const NO_START =
    "認証アプリの登録にはパスワードが必要です。このアカウントはシングルサインオンでログインするため、登録できません。";
  const EXIT = "サインアウトしてシングルサインオンでログインし直すと、先へ進めます。";

  it.each([
    ["Administrator", true, "onboarding-2fa-waive"],
    ["Member", false, "onboarding-member-note"],
  ] as const)(
    "%s server-renders two messages and sign-out without a password field or enrollment action",
    (_who, isAdmin, kept) => {
      const markup = render({ step: "2fa", isAdmin, hasCredential: false });
      expect(markup).not.toContain('type="password"');
      expect(markup).not.toContain('data-testid="onboarding-2fa-start"');
      expect(markup).not.toContain('name="intent" value="enable-2fa"');
      expect(markup).toMatch(
        new RegExp(`data-testid="onboarding-2fa-start-unavailable"[^>]*>${NO_START}<`),
      );
      expect(markup).toMatch(new RegExp(`data-testid="onboarding-2fa-sso-exit"[^>]*>${EXIT}<`));
      expect(markup).toContain(`data-testid="${kept}"`);
      expect(markup).toContain('data-testid="onboarding-signout"');
      expect(markup).toMatch(/<h1[^>]*>アカウントの初期設定<\/h1>/);
    },
  );
});

/**
 * The no-JavaScript leg of a rejected code: the page is drawn from the POST
 * response alone, so everything the person needs to try again has to be in
 * that one document — the same QR and key, the same backup codes, the code
 * field with its error, and the seal that keeps the next attempt on the
 * same registration.
 */
const TOTP_URI =
  "otpauth://totp/matchwire:staff%40example.com?secret=JBSWY3DPEHPK3PXP&issuer=matchwire";
const BACKUP_CODES = ["aaaaa-bbbbb", "ccccc-ddddd"];
const CODE_ERROR =
  "The verification code is incorrect. Enter the latest 6-digit code shown in your authenticator app.";

describe("keeping 2FA enrollment visible after onboarding code errors", () => {
  it("shows QR, expanded key, unchanged backup codes and inline codeError without a banner or password step", () => {
    const markup = render({
      step: "2fa",
      isAdmin: false,
      actionData: {
        totpUri: TOTP_URI,
        backupCodes: BACKUP_CODES,
        setupToken: "sealed-abc",
        codeError: CODE_ERROR,
      },
    });
    expect(markup).toContain('data-testid="onboarding-totp-qr"');
    // Expanded without JavaScript: the key is in the static markup.
    expect(markup).toContain("JBSW Y3DP EHPK 3PXP");
    expect(markup).toMatch(/data-testid="onboarding-backup-codes"[^>]*>aaaaa-bbbbb\nccccc-ddddd</);
    expect(markup).toContain('data-testid="onboarding-2fa-code"');
    expect(markup).toMatch(
      new RegExp(`role="alert" data-testid="onboarding-2fa-code-error"[^>]*>${CODE_ERROR}<`),
    );
    expect(markup).toMatch(/<input[^>]*aria-invalid="true"[^>]*data-testid="onboarding-2fa-code"/);
    expect(markup).not.toContain('data-testid="onboarding-error"');
    expect(markup).not.toContain('data-testid="onboarding-2fa-password"');
    // The next attempt carries the same seal — and the form carries nothing
    // else of the registration: no URI, no backup code as a form value.
    expect(markup).toContain('<input type="hidden" name="setupToken" value="sealed-abc"/>');
    expect(markup).not.toContain('name="totpUri"');
    expect(markup).not.toContain('name="backupCode"');
    expect(markup).not.toContain("otpauth:");
  });

  it("omits inline errors on enrollment start without codeError", () => {
    const markup = render({
      step: "2fa",
      isAdmin: false,
      actionData: { totpUri: TOTP_URI, backupCodes: BACKUP_CODES, setupToken: "sealed-abc" },
    });
    expect(markup).toContain('data-testid="onboarding-totp-qr"');
    expect(markup).not.toContain("onboarding-2fa-code-error");
    expect(markup).not.toContain("aria-invalid");
  });

  it("keeps the banner and password step for general errors", () => {
    const markup = render({
      step: "2fa",
      isAdmin: false,
      actionData: { error: "The verification code is incorrect." },
    });
    expect(markup).toContain('data-testid="onboarding-error"');
    expect(markup).toContain('data-testid="onboarding-2fa-password"');
    expect(markup).not.toContain('data-testid="onboarding-totp-qr"');
  });
});

describe("hiding onboarding waiver confirmation before activation", () => {
  it("shows administrators only the introduction and trigger without the question or confirmation", () => {
    const markup = render({ step: "2fa", isAdmin: true });
    expect(markup).toContain('data-testid="onboarding-2fa-waive"');
    expect(markup).toContain("必須を解除して進む");
    expect(markup).not.toContain("onboarding-2fa-waive-question");
    expect(markup).not.toContain("onboarding-2fa-waive-confirm");
    // The trigger cannot submit anything by itself.
    expect(markup).toMatch(/<button[^>]*type="button"[^>]*data-testid="onboarding-2fa-waive"/);
  });

  it("shows members only a prompt to contact an administrator without waiver controls", () => {
    const markup = render({ step: "2fa", isAdmin: false });
    expect(markup).not.toContain("onboarding-2fa-waive");
    expect(markup).toContain('data-testid="onboarding-member-note"');
  });
});

describe("preserving onboarding sign-out styling while growing its target (D-273)", () => {
  for (const step of ["password", "2fa"] as const) {
    it(`${step} step retains a muted underlined submit control with a coarse pointer target`, () => {
      const markup = render({ step, isAdmin: true });
      const classes = classesByTestId(markup, "onboarding-signout");
      for (const token of QUIET_EXIT_BOX) expect(classes).toContain(token);
      expect(classes).not.toContain("inline-link");
      expect(markup).toMatch(/<button type="submit"[^>]*data-testid="onboarding-signout"/);
    });
  }
});

/**
 * The no-JavaScript leg of the start: the document is drawn from the
 * loader's read, and after a send from the POST response alone.
 */
describe("conditional onboarding 2FA password field", () => {
  const RECHECK = "Some time has passed. Enter your current password to continue.";

  it("shows only the enrollment button without a field or helper when skipped", () => {
    const markup = render({ step: "2fa", isAdmin: false, startAsksPassword: false });
    expect(markup).not.toContain('name="password"');
    expect(markup).not.toContain("現在のパスワードを入力して開始します。");
    expect(markup).toContain('<input type="hidden" name="intent" value="enable-2fa"/>');
    expect(markup).toContain('data-testid="onboarding-2fa-start"');
  });

  it("includes a field and helper when required", () => {
    const markup = render({ step: "2fa", isAdmin: false, startAsksPassword: true });
    expect(markup).toContain('data-testid="onboarding-2fa-password"');
    expect(markup).toContain("現在のパスワードを入力して開始します。");
  });

  it("reveals an inline field error instead of a banner on stale verification after skipping the prompt", () => {
    const markup = render({
      step: "2fa",
      isAdmin: false,
      startAsksPassword: false,
      actionData: { error: RECHECK, field: "password" },
    });
    expect(markup).toContain('data-testid="onboarding-2fa-password"');
    expect(markup).toMatch(
      new RegExp(`role="alert" data-testid="onboarding-2fa-password-error"[^>]*>${RECHECK}<`),
    );
    expect(markup).not.toContain('data-testid="onboarding-error"');
  });
});
