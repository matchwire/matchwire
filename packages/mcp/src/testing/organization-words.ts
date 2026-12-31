import type { SupportedLocale } from "@matchwire/schema";

/**
 * The words, per locale, that speak as if the reader had an organization of
 * their own. A candidate belongs to no organization (ADR-0070), so no text
 * the candidate's connection receives carries them.
 */
export const PRESUMES_AN_ORGANIZATION: Record<SupportedLocale, readonly string[]> = {
  en: ["this organization", "your organization"],
  ja: ["この組織"],
  "zh-Hans": ["当前组织"],
  "zh-Hant": ["目前組織"],
};
