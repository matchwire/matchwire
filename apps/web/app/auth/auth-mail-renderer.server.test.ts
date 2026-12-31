import { SUPPORTED_LOCALES } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import { AUTH_MAIL_KINDS, renderAuthMail } from "./auth-mail-renderer.server";

const URL_FIXTURE = `https://example.test/reset?<>&"'`;
const ORG_FIXTURE = "Aoba Precision";
const COMPANY_FIXTURE = "Aoba Precision Ltd.";
/** Every per-kind variable at once: a kind ignores the ones it does not use. */
const VARS = { url: URL_FIXTURE, orgName: ORG_FIXTURE, companyName: COMPANY_FIXTURE };

describe("auth mail renderer", () => {
  it.each(SUPPORTED_LOCALES)("renders every %s mail kind as safe plain text", (locale) => {
    for (const kind of AUTH_MAIL_KINDS) {
      const mail = renderAuthMail(kind, { locale, ...VARS });
      expect(mail.subject).not.toBe("");
      expect(mail.subject).not.toMatch(/[\r\n]/);
      expect(mail.text).toContain(URL_FIXTURE);
      expect(Object.keys(mail).sort()).toEqual(["html", "subject", "text"]);
    }
  });

  it.each(SUPPORTED_LOCALES)("derives the %s HTML part from the text part", (locale) => {
    for (const kind of AUTH_MAIL_KINDS) {
      const mail = renderAuthMail(kind, { locale, ...VARS });
      // One button to the mail's own URL; the adversarial fixture characters
      // are entity-encoded in HTML while the text part keeps them literal.
      expect(mail.html.match(/<a /g)).toHaveLength(1);
      const escapedUrl = URL_FIXTURE.replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&#39;");
      expect(mail.html).toContain(`href="${escapedUrl}"`);
      expect(mail.html).not.toContain(URL_FIXTURE);
      expect(mail.html).not.toContain("<img");
    }
  });

  it.each(["zh-Hans", "zh-Hant"] as const)(
    "%s has real translations, not en fallback",
    (locale) => {
      for (const kind of AUTH_MAIL_KINDS) {
        expect(renderAuthMail(kind, { locale, ...VARS })).not.toEqual(
          renderAuthMail(kind, { locale: "en", ...VARS }),
        );
      }
    },
  );

  it("keeps the established Japanese subjects and bodies byte-identical", () => {
    const expected = {
      candidate_email_verification: [
        "メールアドレスの確認",
        `matchwireの登録の確認です。次のリンクを開くと、メールアドレスの確認が完了します。\n${URL_FIXTURE}\n\nリンクの有効期限は1時間です。期限が切れたときは、ログインを試みると新しい確認メールが届きます。\n\n心当たりがない場合は、このメールの破棄をお願いします。\n\n--\nmatchwire`,
      ],
      candidate_existing_account: [
        "既にアカウントが作成されています",
        `このメールアドレスにはmatchwireのアカウントが既にあります。\n\nログインはこちらから。\n${URL_FIXTURE}\n\nパスワードが分からないときは、ログイン画面の「パスワードを再設定」から再設定できます。\n\nこの操作に心当たりがない場合は、このメールの破棄をお願いします。\n\n--\nmatchwire`,
      ],
      candidate_magic_link: [
        "メールリンクでログインする",
        `次のリンクを開くと、matchwireにログインできます。\n${URL_FIXTURE}\n\nリンクは5分間有効で1回だけ使えます。期限が切れたときは、ログイン画面からもう一度送信できます。\n\nはじめての方は、リンクを開いたときに新規アカウントを作成します。心当たりがない場合は、このメールの破棄をお願いします。\n\n--\nmatchwire`,
      ],
      candidate_password_reset: [
        "パスワードの再設定",
        `パスワード再設定の依頼を受け付けました。次のリンクから再設定できます。\n${URL_FIXTURE}\n\nリンクの有効期限は1時間です。期限が切れたときは、ログイン画面の「パスワードを再設定」からやり直せます。\n\n心当たりがない場合は、このメールの破棄をお願いします。パスワードは変更されていません。\n\n--\nmatchwire`,
      ],
      org_signup_verification: [
        "登録の完了 — パスワードの設定",
        `${COMPANY_FIXTURE}の登録を受け付けました。\n\n残る手続きはパスワードの設定だけです。次のリンクを開いてパスワードを設定すると、組織と管理者アカウントが作成されます。\n${URL_FIXTURE}\n\nリンクの有効期限は24時間です。期限が切れたときは、組織の新規登録からやり直せます。\n\n心当たりがない場合は、このメールの破棄をお願いします。リンクを開かない限り、組織は作成されません。\n\n--\nmatchwire`,
      ],
      staff_invitation: [
        `${ORG_FIXTURE}の採用チームへの招待`,
        `${ORG_FIXTURE}の採用チームから、matchwireのスタッフアカウント作成に招待されています。\n\n次のリンクを開いて、アカウントを作成してください。\n${URL_FIXTURE}\n\nリンクの有効期限は7日です。期限が切れたときは、招待した管理者に再送を依頼してください。\n\nmatchwireは${ORG_FIXTURE}が採用選考に使っているサービスです。心当たりがない場合は、このメールの破棄をお願いします。開かない限り、アカウントは作成されません。\n\n--\nmatchwire`,
      ],
    } satisfies Record<(typeof AUTH_MAIL_KINDS)[number], readonly [string, string]>;
    for (const kind of AUTH_MAIL_KINDS) {
      const mail = renderAuthMail(kind, { locale: "ja", ...VARS });
      expect([mail.subject, mail.text]).toEqual(expected[kind]);
    }
  });

  it("collapses line breaks in user-supplied names — a forged bare-URL line cannot crash or steer the mail", () => {
    const hostileName = "Acme\nhttps://attacker.example/phish\nCo";
    for (const kind of ["staff_invitation", "org_signup_verification"] as const) {
      for (const locale of SUPPORTED_LOCALES) {
        const mail = renderAuthMail(kind, {
          locale,
          url: URL_FIXTURE,
          orgName: hostileName,
          companyName: hostileName,
        });
        // The name is one line again; no new paragraph or bare-URL line exists.
        expect(mail.text).toContain("Acme https://attacker.example/phish Co");
        expect(mail.text).not.toContain(hostileName);
        expect(mail.subject).not.toMatch(/[\r\n]/);
        // Exactly one button, and it points at the mail's own URL.
        expect(mail.html.match(/<a /g)).toHaveLength(1);
        expect(mail.html).not.toContain('href="https://attacker.example/phish"');
      }
    }
  });

  it("keeps Taiwan Traditional mail independent from Simplified Chinese", () => {
    const traditional = renderAuthMail("staff_invitation", {
      locale: "zh-Hant",
      url: URL_FIXTURE,
      orgName: ORG_FIXTURE,
    });
    expect(traditional).not.toEqual(
      renderAuthMail("staff_invitation", {
        locale: "zh-Hans",
        url: URL_FIXTURE,
        orgName: ORG_FIXTURE,
      }),
    );
    expect(`${traditional.subject}${traditional.text}`).toMatch(/[請驗證連結帳號]/);
  });
});
