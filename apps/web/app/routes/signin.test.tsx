import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub, RouterContextProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JobContinuation } from "../auth/job-continuation.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { jaTestInstance } from "../i18n/test-instance";
import { BOX_ONLY_CLASSES, classesByTestId, STANDALONE_LINK_BOX } from "../testing/tag-classes";
import type { Route as SigninRoute } from "./+types/signin";
import SignIn, { action } from "./signin";

/**
 * /signin's social-login surface, DB-free: the button matrix follows the
 * loader flags exactly, the `?error=` callback code renders only via the
 * catalog (never raw), and the action re-gates every unconfigured provider
 * intent at 400 before better-auth is ever touched.
 */

const PROVIDERS = ["google", "facebook", "linkedin"] as const;

const BASE_DATA = {
  metaTitle: "Log in — matchwire",
  magicLink: false,
  google: false,
  facebook: false,
  linkedin: false,
  challenge: null as null | {
    phoneLast4: string | null;
    expiresAt: string | null;
    smsAvailable: boolean;
    sendError: string | null;
  },
  jobContinuation: null as null | JobContinuation,
};

function renderSignin(
  flags: Partial<typeof BASE_DATA>,
  path = "/signin",
  actionData?: unknown,
): string {
  const loaderData = { ...BASE_DATA, ...flags };
  const Stub = createRoutesStub([
    {
      path: "/signin",
      Component: () => (
        <SignIn {...({ loaderData, actionData } as unknown as SigninRoute.ComponentProps)} />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={[path]} />
    </I18nextProvider>,
  );
}

describe("social buttons follow the loader flags", () => {
  it("renders no social button when nothing is configured", () => {
    const markup = renderSignin({});
    for (const provider of PROVIDERS) {
      expect(markup).not.toContain(`${provider}-signin`);
    }
  });

  it.each(PROVIDERS)("renders only the %s button when it alone is enabled", (provider) => {
    const markup = renderSignin({ [provider]: true });
    expect(markup).toContain(`data-testid="${provider}-signin"`);
    for (const other of PROVIDERS.filter((candidate) => candidate !== provider)) {
      expect(markup).not.toContain(`${other}-signin`);
    }
  });

  it("renders all three buttons with catalog labels when all are enabled", () => {
    const markup = renderSignin({ google: true, facebook: true, linkedin: true });
    expect(markup).toContain("Googleで続ける");
    expect(markup).toContain("Facebookで続ける");
    expect(markup).toContain("LinkedInで続ける");
  });
});

describe("register arm is email+password only", () => {
  it("renders no name input — sign-up asks for email and password alone", () => {
    const markup = renderSignin({}, "/signin?intent=register");
    expect(markup).toContain('data-testid="signup-email"');
    expect(markup).toContain('data-testid="signup-password"');
    expect(markup).not.toContain("signup-name");
  });
});

describe("mode-neutral magic link entry in both modes", () => {
  const HONEST_NOTE =
    "入力したメールアドレスに5分間有効のリンクを送ります。はじめての方はそのまま新規アカウントを作成します。";

  it.each([
    ["sign-in mode", "/signin"],
    ["signup mode", "/signin?intent=register"],
  ])(
    "with a configured mailer, %s shows a neutral trigger and explains first-time account creation",
    (_arm, path) => {
      const markup = renderSignin({ magicLink: true }, path);
      expect(markup).toContain('data-testid="magic-link-toggle"');
      expect(markup).toContain("メールリンクで続ける");
      expect(markup).toContain(HONEST_NOTE);
      // The retired login-only vocabulary is gone from the surface.
      expect(markup).not.toContain("メールリンクでログイン");
    },
  );

  it.each([
    ["sign-in mode", "/signin"],
    ["signup mode", "/signin?intent=register"],
  ])("without a configured mailer, %s hides the entry point", (_arm, path) => {
    const markup = renderSignin({}, path);
    expect(markup).not.toContain("magic-link-toggle");
    expect(markup).not.toContain("メールリンクで続ける");
  });
});

describe("signup Form carries returnTo", () => {
  // The locale switcher's hidden form also carries a returnTo input, so the
  // assertions scope to the signup form fragment specifically.
  const signupFormOf = (markup: string): string | undefined =>
    markup.split("<form").find((fragment) => fragment.includes('value="signup"'));

  it("signup with returnTo includes a hidden returnTo field", () => {
    const markup = renderSignin(
      {},
      `/signin?intent=register&returnTo=${encodeURIComponent("/decisions?tab=log")}`,
    );
    const signupForm = signupFormOf(markup);
    expect(signupForm).toContain('name="returnTo"');
    expect(signupForm).toContain('value="/decisions?tab=log"');
  });

  it("signup Form omits the hidden returnTo field when absent", () => {
    const signupForm = signupFormOf(renderSignin({}, "/signin?intent=register"));
    expect(signupForm).toBeDefined();
    expect(signupForm).not.toContain('name="returnTo"');
  });
});

describe("?error= callback codes map to catalog copy only", () => {
  it("account_not_linked renders the link-refusal explanation", () => {
    const markup = renderSignin({}, "/signin?error=account_not_linked");
    expect(markup).toContain("このメールアドレスは登録済みのため、自動でリンクできませんでした。");
  });

  it("state_mismatch renders the interrupted-flow recovery without the raw code", () => {
    const markup = renderSignin({}, "/signin?error=state_mismatch");
    const visibleText = markup.replace(/<[^>]*>/g, "");
    expect(visibleText).toContain("ログインが中断されました。もう一度ログインしてください。");
    expect(visibleText).not.toContain("state_mismatch");
  });

  it("email_not_found renders the missing-email explanation", () => {
    const markup = renderSignin({}, "/signin?error=email_not_found");
    expect(markup).toContain("プロバイダからメールアドレスを取得できませんでした。");
  });

  it("email_subaddress_banned renders the subaddress-ban explanation (ADR-0127)", () => {
    const markup = renderSignin({}, "/signin?error=email_subaddress_banned");
    expect(markup).toContain("「+」を含むメールアドレス（エイリアス）では登録できません。");
  });

  it("an unknown code renders the generic failure and NEVER the raw value", () => {
    const markup = renderSignin({}, "/signin?error=unexpected_code");
    // Visible copy only: React Router echoes the current URL into the form
    // `action` attribute, so strip markup before asserting no raw leak.
    const visibleText = markup.replace(/<[^>]*>/g, "");
    expect(visibleText).toContain("ログインに失敗しました。");
    expect(visibleText).not.toContain("unexpected_code");
  });

  it("no code, no banner", () => {
    expect(renderSignin({})).not.toContain("signin-error");
  });

  it("session_expired shows an expiry notice during legal review without the raw code", () => {
    const markup = renderSignin({}, "/signin?returnTo=%2Fsearch%2Fx&error=session_expired");
    expect(markup).toContain('data-testid="signin-error"');
    const visibleText = markup.replace(/<[^>]*>/g, "");
    expect(visibleText).toContain(
      "セッションの有効期限が切れました。もう一度ログインしてください。",
    );
    expect(visibleText).not.toContain("session_expired");
    // The unknown-code arm is untouched by the new word.
    expect(renderSignin({}, "/signin?error=session_expired_x").replace(/<[^>]*>/g, "")).toContain(
      "ログインに失敗しました。",
    );
  });
});

describe("job context at sign-in — approved mock context() and back link (D-082)", () => {
  const JOB_ID = "00000000-0000-4000-8000-0000000000ab";
  const continuation = (face: "public" | "closed" | "paused") => ({
    jobId: JOB_ID,
    face,
    title: "Platform Engineer",
    organizationName: "VRT Discovery Ltd.",
    publicHref: `/public/jobs/${JOB_ID}`,
  });

  it("public jobs show a lead, title and company between the lockup and card with a public page link below", () => {
    const markup = renderSignin(
      { jobContinuation: continuation("public"), magicLink: true, google: true },
      `/signin?returnTo=%2Fsearch%2F${JOB_ID}`,
    );
    expect(markup).toContain('data-testid="job-continuation-context"');
    const visibleText = markup.replace(/<[^>]*>/g, "");
    expect(visibleText).toContain("この求人の続きへ");
    expect(visibleText).toContain("Platform Engineer");
    expect(visibleText).toContain("VRT Discovery Ltd.");
    // Order: context before the card, the back link after it (the mock's
    // `${brand}${context()}<section class="card">…</section><p class="sub">`).
    const context = markup.indexOf('data-testid="job-continuation-context"');
    const card = markup.indexOf('data-testid="signin-email"');
    const back = markup.indexOf('data-testid="job-continuation-back"');
    expect(context).toBeGreaterThan(-1);
    expect(context).toBeLessThan(card);
    expect(card).toBeLessThan(back);
    const backTag = markup.match(/<a[^>]*data-testid="job-continuation-back"[^>]*>/);
    expect(backTag?.[0]).toContain(`href="/public/jobs/${JOB_ID}"`);
    expect(visibleText).toContain("求人のページへ戻る");
    // The card's own content is untouched: the entrance still carries its
    // returnTo in the sign-in form and the mode switch.
    expect(markup).toContain(`value="/search/${JOB_ID}"`);
    expect(markup).not.toMatch(/amber/);
  });

  it("closed jobs show only the back link without a context banner and null shows neither", () => {
    const closed = renderSignin({ jobContinuation: continuation("closed") });
    expect(closed).not.toContain("job-continuation-context");
    expect(closed).toContain('data-testid="job-continuation-back"');
    const none = renderSignin({});
    expect(none).not.toContain("job-continuation-context");
    expect(none).not.toContain("job-continuation-back");
  });

  it("challenge displays job context for a job returnTo without changing the card contents", () => {
    const markup = renderSignin({
      jobContinuation: continuation("public"),
      challenge: {
        phoneLast4: "5678",
        expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
        smsAvailable: true,
        sendError: null,
      },
    });
    expect(markup).toContain('data-testid="job-continuation-context"');
    expect(markup).toContain('data-testid="signin-sms-code"');
    expect(markup).toContain('data-testid="job-continuation-back"');
  });
});

describe("email verification landing state", () => {
  it("?verified=1 renders a success Banner (signin-verified) and sign-in form", () => {
    const markup = renderSignin({}, "/signin?verified=1");
    expect(markup).toContain('data-testid="signin-verified"');
    expect(markup).toContain("メールアドレスの確認が完了しました。ログインして続けてください。");
    expect(markup).toContain('data-testid="signin-email"');
    expect(markup).toContain('data-testid="signin-submit"');
    expect(markup).not.toContain("signin-error");
  });

  it.each(["TOKEN_EXPIRED", "INVALID_TOKEN", "USER_NOT_FOUND"] as const)(
    "?verified=1&error=%s prioritizes signin-error with the shared failure message and omits the success Banner",
    (code) => {
      const markup = renderSignin({}, `/signin?verified=1&error=${code}`);
      expect(markup).toContain('data-testid="signin-error"');
      expect(markup).toContain("確認リンクが無効か期限切れです。");
      expect(markup).not.toContain("signin-verified");
      // Visible copy only (the URL echoes into form action attributes):
      // the raw code must never render.
      const visibleText = markup.replace(/<[^>]*>/g, "");
      expect(visibleText).not.toContain(code);
    },
  );

  it("unknown codes retain generic copy and suppress the success Banner", () => {
    const markup = renderSignin({}, "/signin?verified=1&error=SOMETHING_ELSE");
    const visibleText = markup.replace(/<[^>]*>/g, "");
    expect(visibleText).toContain("ログインに失敗しました。");
    expect(visibleText).not.toContain("SOMETHING_ELSE");
    expect(markup).not.toContain("signin-verified");
  });
});

describe("magic link error mapping uses verified=1 to distinguish verification", () => {
  const MAGIC_LINK_INVALID =
    "メールのリンクが無効です。期限が切れたか、すでに使用されています。リンクは5分間有効で、1回だけ使えます。もう一度リンクを送信してください。";

  it("?error=INVALID_TOKEN without verified=1 shows magicLinkInvalid", () => {
    const markup = renderSignin({ magicLink: true }, "/signin?error=INVALID_TOKEN");
    expect(markup).toContain('data-testid="signin-error"');
    expect(markup).toContain(MAGIC_LINK_INVALID);
    const visibleText = markup.replace(/<[^>]*>/g, "");
    expect(visibleText).not.toContain("INVALID_TOKEN");
  });

  it("?verified=1&error=INVALID_TOKEN retains the email verification message (regression)", () => {
    const markup = renderSignin({ magicLink: true }, "/signin?verified=1&error=INVALID_TOKEN");
    expect(markup).toContain("確認リンクが無効か期限切れです。");
    expect(markup).not.toContain(MAGIC_LINK_INVALID);
  });

  it("?error=failed_to_create_user falls back to generic copy without displaying the raw code", () => {
    const markup = renderSignin({ magicLink: true }, "/signin?error=failed_to_create_user");
    const visibleText = markup.replace(/<[^>]*>/g, "");
    expect(visibleText).toContain("ログインに失敗しました。");
    expect(visibleText).not.toContain("failed_to_create_user");
  });
});

function expectAddressEcho(markup: string) {
  expect(markup).toContain('data-testid="send-completion"');
  expect(markup).toContain('data-testid="send-completion-address"');
  // The echo renders the TYPED address — the only admissible source.
  expect(markup).toContain("typed@example.com宛にメールを送信しました。");
}

describe("standalone SendCompletion shows signup completion without JavaScript", () => {
  const SENT = { verificationSent: true, sentTo: "typed@example.com", intent: "signup" };

  it("verificationSent actionData shows send-completion-* and hides the signup Form", () => {
    const markup = renderSignin({}, "/signin?intent=register", SENT);
    expectAddressEcho(markup);
    expect(markup).toContain(
      "メール内のリンクを開いて登録を完了してください。リンクは1時間有効です。",
    );
    expect(markup).toContain('data-testid="send-completion-resend"');
    expect(markup).toContain('data-testid="send-completion-guide"');
    expect(markup).toContain('data-testid="send-completion-change-address"');
    expect(markup).not.toContain("signup-email");
    expect(markup).not.toContain("signup-password");
    // The resend re-POST carries the same address under the resend intent.
    expect(markup).toContain('value="typed@example.com"');
    expect(markup).toContain('value="resend-verification"');
  });

  it("SSR leaves resend enabled for plain form submission without JavaScript", () => {
    const markup = renderSignin({}, "/signin?intent=register", SENT);
    const tag = markup.match(/<button[^>]*data-testid="send-completion-resend"[^>]*>/);
    expect(tag).not.toBeNull();
    expect(tag?.[0]).not.toContain('disabled=""');
  });
});

describe("standalone SSR sent view shows magic link completion without JavaScript", () => {
  const SENT = { magicLinkSent: true, sentTo: "typed@example.com", intent: "magic-link" };

  it("static markup with sent actionData includes the address, resend and delivery troubleshooting", () => {
    const markup = renderSignin({ magicLink: true }, "/signin", SENT);
    expectAddressEcho(markup);
    expect(markup).toContain('data-testid="send-completion-resend"');
    expect(markup).toContain('data-testid="send-completion-guide"');
    expect(markup).toContain('data-testid="send-completion-change-address"');
    // The resend re-POST carries the same address as a hidden field.
    expect(markup).toContain('value="typed@example.com"');
  });

  it("sent state sits outside Disclosure and excludes the magic link form and trigger", () => {
    const markup = renderSignin({ magicLink: true }, "/signin", SENT);
    expect(markup).not.toContain("magic-link-email");
    expect(markup).not.toContain("magic-link-toggle");
    expect(markup).not.toContain("メールリンクで続ける");
  });

  it("SSR leaves resend enabled for plain form submission without JavaScript", () => {
    const markup = renderSignin({ magicLink: true }, "/signin", SENT);
    const tag = markup.match(/<button[^>]*data-testid="send-completion-resend"[^>]*>/);
    expect(tag).not.toBeNull();
    // The class string carries `disabled:` variants; the ATTRIBUTE is the
    // no-JS contract (React SSR renders a set boolean attribute as `disabled=""`).
    expect(tag?.[0]).not.toContain('disabled=""');
  });

  it("without sent the form shows the Disclosure trigger and omits sent components", () => {
    const markup = renderSignin({ magicLink: true });
    expect(markup).toContain('data-testid="magic-link-toggle"');
    expect(markup).toContain('data-testid="magic-link-email"');
    expect(markup).not.toContain("send-completion");
  });
});

async function runAction(fields: Record<string, string>) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request("http://localhost/signin", {
    method: "POST",
    body: form,
    headers: { "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await action({ request, context, params: {} } as unknown as Parameters<
      typeof action
    >[0]);
    return new Response(null);
  });
  return result as { init?: { status?: number }; data?: { error?: string } };
}

describe("action re-gates unconfigured providers server-side", () => {
  beforeEach(() => {
    for (const provider of ["GOOGLE", "FACEBOOK", "LINKEDIN"]) {
      vi.stubEnv(`MW_OAUTH_${provider}_CLIENT_ID`, "");
      vi.stubEnv(`MW_OAUTH_${provider}_CLIENT_SECRET`, "");
    }
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(PROVIDERS)("a hand-crafted %s intent dies at 400", async (provider) => {
    const result = await runAction({ intent: provider });
    expect(result.init?.status).toBe(400);
    expect(result.data?.error).toBe("Log-in failed. Please try again later.");
  });

  it("a retired line intent is NOT a social intent: it falls to the email/password branch and dies at 400 invalidInput", async () => {
    // No OAuth start, no unreachable 500 — the removed provider's intent is
    // ordinary invalid input on the password branch.
    const result = await runAction({ intent: "line" });
    expect(result.init?.status).toBe(400);
    expect(result.data?.error).toBe("Enter your email address and password.");
  });
});

describe("TOTP step and passkey button rendering", () => {
  it("shows the passkey button only in sign-in mode", () => {
    expect(renderSignin({})).toContain('data-testid="signin-passkey"');
    expect(renderSignin({}, "/signin?intent=register")).not.toContain(
      'data-testid="signin-passkey"',
    );
  });

  it("challenge renders only the SMS step with the last four digits and omits the form, social sign-in, magic link and mode switch", () => {
    const markup = renderSignin({
      magicLink: true,
      google: true,
      challenge: {
        phoneLast4: "5678",
        expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
        smsAvailable: true,
        sendError: null,
      },
    });
    expect(markup).toContain('data-testid="signin-sms-code"');
    expect(markup).toContain('data-testid="signin-sms-submit"');
    expect(markup).toContain('data-testid="signin-sms-resend"');
    expect(markup).toContain('data-testid="signin-use-backup-code"');
    expect(markup).toContain('data-testid="signin-challenge-restart"');
    expect(markup).toContain("末尾5678");
    for (const gone of [
      "signin-email",
      "signin-password",
      "google-signin",
      "magic-link-toggle",
      "signin-passkey",
      "signin-mode-signup",
      "forgot-password",
    ]) {
      expect(markup).not.toContain(`data-testid="${gone}"`);
    }
  });

  it("step=challenge in actionData renders the same SMS step after the password POST succeeds", () => {
    const markup = renderSignin({}, "/signin", { step: "challenge" });
    expect(markup).toContain('data-testid="signin-sms-code"');
    expect(markup).not.toContain('data-testid="signin-email"');
  });

  it("sign-in uses no amber design tokens", () => {
    for (const markup of [
      renderSignin({ magicLink: true, google: true, facebook: true, linkedin: true }),
      renderSignin({
        challenge: {
          phoneLast4: "5678",
          expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
          smsAvailable: true,
          sendError: null,
        },
      }),
    ]) {
      expect(markup).not.toMatch(/amber/);
    }
  });
});

describe("server-rendered verification works without JavaScript", () => {
  const CHALLENGE = {
    phoneLast4: "5678",
    expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    smsAvailable: true,
    sendError: null,
  };
  const tagsOf = (markup: string): string[] => markup.match(/<[a-z][^>]*>/g) ?? [];
  const tagByTestId = (markup: string, testId: string): string | undefined =>
    tagsOf(markup).find((tag) => tag.includes(`data-testid="${testId}"`));
  /** The `<form …>…</form>` that holds the tag carrying `testId`. */
  const formAround = (markup: string, testId: string): string => {
    const at = markup.indexOf(`data-testid="${testId}"`);
    expect(at).toBeGreaterThan(-1);
    return markup.slice(markup.lastIndexOf("<form", at), markup.indexOf("</form>", at));
  };

  it("all six SMS inputs use name=code without a hidden code field or a disabled sign-in button", () => {
    const markup = renderSignin({ challenge: CHALLENGE });
    const smsForm = formAround(markup, "signin-sms-submit");
    const codeFields = tagsOf(smsForm).filter((tag) => tag.includes('name="code"'));
    expect(codeFields).toHaveLength(6);
    for (const field of codeFields) {
      expect(field).toContain('type="text"');
      expect(field).toMatch(/aria-label="確認コード\d桁目"/);
    }
    expect(markup).not.toMatch(/<input[^>]*type="hidden"[^>]*name="code"/);
    expect(tagByTestId(markup, "signin-sms-submit")).not.toMatch(/\sdisabled=""/);
  });

  it("switching to backup codes submits a GET form to /signin with method=backup-code and returnTo", () => {
    const markup = renderSignin({ challenge: CHALLENGE }, "/signin?returnTo=%2Fconditions");
    const switchForm = formAround(markup, "signin-use-backup-code");
    const formTag = tagsOf(switchForm)[0] ?? "";
    expect(formTag).toContain('method="get"');
    expect(formTag).toContain('action="/signin"');
    expect(switchForm).toMatch(/<input type="hidden" name="method" value="backup-code"\/>/);
    expect(switchForm).toMatch(/<input type="hidden" name="returnTo" value="\/conditions"\/>/);
    expect(tagByTestId(markup, "signin-use-backup-code")).toContain('type="submit"');
  });

  it("/signin?method=backup-code shows the backup field and a plain GET form to return without SMS inputs", () => {
    const markup = renderSignin(
      { challenge: CHALLENGE },
      "/signin?method=backup-code&returnTo=%2Fconditions",
    );
    expect(markup).toContain('data-testid="signin-backup-code"');
    expect(markup).not.toContain('data-testid="signin-sms-code"');
    const backForm = formAround(markup, "signin-use-sms");
    const formTag = tagsOf(backForm)[0] ?? "";
    expect(formTag).toContain('method="get"');
    expect(formTag).toContain('action="/signin"');
    expect(backForm).not.toContain('name="method"');
    expect(backForm).toMatch(/<input type="hidden" name="returnTo" value="\/conditions"\/>/);
    expect(tagByTestId(markup, "signin-use-sms")).toContain('type="submit"');
  });

  it("users without SMS see only the backup code field even without the query flag", () => {
    const markup = renderSignin({
      challenge: { phoneLast4: null, expiresAt: null, smsAvailable: false, sendError: null },
    });
    expect(markup).toContain('data-testid="signin-backup-code"');
    expect(markup).not.toContain('data-testid="signin-sms-code"');
    expect(markup).not.toContain('data-testid="signin-use-sms"');
  });
});

function expectRegisterArmFields() {
  const register = renderSignin({ google: true, magicLink: true }, "/signin?intent=register");
  expect(register).toContain('data-testid="signup-email"');
  expect(register).toContain('data-testid="google-signin"');
}

describe("signup form omits the consent checkbox (ADR-0201)", () => {
  // The registration form carries no consent box on ANY arm: the consent
  // face stands in the first session, after creation and before /profile.
  // The loader carries no document list at all, so a configured deployment
  // and an unconfigured one render the same registration DOM — this pin
  // reads the three retired test ids as tokens, not the box component.
  it("all three paths omit consent checkboxes in both signup and sign-in modes", () => {
    for (const path of ["/signin", "/signin?intent=register", "/signin?mode=signup"]) {
      const markup = renderSignin({ google: true, magicLink: true }, path);
      expect(markup).not.toContain("legal-consent");
      expect(markup).not.toContain('name="legalConsent"');
      expect(markup).not.toContain("に同意します");
    }
    // The register arm still stands with its own fields.
    expectRegisterArmFields();
  });
});

describe("standalone sign-in links get 44×44 coarse pointer targets while inline links retain normal sizing", () => {
  const JOB_ID = "00000000-0000-4000-8000-0000000000ab";
  const CHALLENGE = {
    phoneLast4: "5678",
    expiresAt: null,
    smsAvailable: true,
    sendError: null,
  };

  it.each([
    ["signin-mode-signup", () => renderSignin({})],
    ["signin-mode-signin", () => renderSignin({}, "/signin?intent=register")],
    ["forgot-password", () => renderSignin({ magicLink: true })],
    [
      "job-continuation-back",
      () =>
        renderSignin(
          {
            jobContinuation: {
              jobId: JOB_ID,
              face: "public",
              title: "Platform Engineer",
              organizationName: "VRT Discovery Ltd.",
              publicHref: `/public/jobs/${JOB_ID}`,
            },
          },
          `/signin?returnTo=%2Fsearch%2F${JOB_ID}`,
        ),
    ],
  ])("%s uses STANDALONE_LINK_CLASSES (AC1)", (testId, render) => {
    expect(classesByTestId(render(), testId)).toEqual(
      expect.arrayContaining([...STANDALONE_LINK_BOX]),
    );
  });

  it("signin-challenge-restart adds the target while keeping its muted appearance (AC2)", () => {
    const classes = classesByTestId(
      renderSignin({ challenge: CHALLENGE }),
      "signin-challenge-restart",
    );
    expect(classes).toEqual(
      expect.arrayContaining(["coarse-hit-target", "inline-flex", "text-fg-muted", "underline"]),
    );
    expect(classes).not.toContain("inline-link");
  });

  it.each([
    ["signin-to-org", () => renderSignin({})],
    [
      "send-completion-change-address",
      () =>
        renderSignin({}, "/signin?intent=register", {
          verificationSent: true,
          sentTo: "typed@example.com",
          intent: "signup",
        }),
    ],
  ])("%s following a sentence keeps its inline size (AC4)", (testId, render) => {
    const classes = classesByTestId(render(), testId);
    expect(classes).toBeDefined();
    for (const boxClass of BOX_ONLY_CLASSES) expect(classes).not.toContain(boxClass);
  });
});
