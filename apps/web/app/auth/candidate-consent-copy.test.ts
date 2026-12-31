import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CORE_CANDIDATE_OAUTH_SCOPES } from "@matchwire/schema";
import { describe, expect, it } from "vitest";

const LOCALES = ["en", "ja", "zh-Hans", "zh-Hant"] as const;
type Locale = (typeof LOCALES)[number];

interface AuthNamespace {
  legalConsent: { termsName: string };
  oauthConsent: { scope: Record<string, string>; trust: { cannot: string } };
}

const ACCEPT_TERMS_WORDS: Record<Locale, string> = {
  en: "accept the Terms of Service",
  ja: "利用規約への同意",
  "zh-Hans": "同意服务条款",
  "zh-Hant": "同意服務條款",
};

const DELETE_ACCOUNT_WORDS: Record<Locale, string> = {
  en: "delete your account",
  ja: "アカウントの削除",
  "zh-Hans": "删除账户",
  "zh-Hant": "刪除帳戶",
};

function readAuth(locale: Locale): AuthNamespace {
  return JSON.parse(
    readFileSync(fileURLToPath(new URL(`../locales/${locale}/auth.json`, import.meta.url)), "utf8"),
  ) as AuthNamespace;
}

describe("candidate consent copy census", () => {
  it.each(LOCALES)(
    "%s: every grantable scope has a label that is not the raw scope string",
    (locale) => {
      const { scope } = readAuth(locale).oauthConsent;
      for (const grant of CORE_CANDIDATE_OAUTH_SCOPES) {
        const key = grant.replaceAll(":", "_");
        const label = scope[key] ?? "";
        expect(typeof scope[key], `${locale} oauthConsent.scope.${key} must exist`).toBe("string");
        expect(label.trim(), `${locale} oauthConsent.scope.${key} must not be empty`).not.toBe("");
        expect(label, `${locale} oauthConsent.scope.${key} must not be the raw scope`).not.toBe(
          grant,
        );
      }
    },
  );

  it.each(LOCALES)(
    "%s: the cannot line names accepting the Terms and deleting the account",
    (locale) => {
      const auth = readAuth(locale);
      const cannot = auth.oauthConsent.trust.cannot;
      expect(auth.legalConsent.termsName).not.toBe("");
      // The acceptance phrase embeds the locale's own Terms name, so the two
      // pins cannot drift apart: a renamed Terms fails here, not silently.
      expect(ACCEPT_TERMS_WORDS[locale]).toContain(auth.legalConsent.termsName);
      expect(cannot).toContain(ACCEPT_TERMS_WORDS[locale]);
      expect(cannot).toContain(DELETE_ACCOUNT_WORDS[locale]);
    },
  );
});
