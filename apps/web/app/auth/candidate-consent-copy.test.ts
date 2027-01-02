import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CORE_CANDIDATE_OAUTH_SCOPES } from "@matchwire/schema";
import { describe, expect, it } from "vitest";

const LOCALES = ["en", "ja", "zh-Hans", "zh-Hant"] as const;
type Locale = (typeof LOCALES)[number];

interface AuthNamespace {
  oauthConsent: { scope: Record<string, string> };
}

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
});
