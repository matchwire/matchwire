import type { NotificationKindContribution } from "../slots/notification-kinds";

/**
 * One notification kind to put in a bundle: `[oneNotificationKind(locales)]`.
 * Its name is always `test_ee_kind` — a kind's name takes no hyphen — an
 * announcement about a job, so a job's webhook endpoint may subscribe to it.
 * Its display name in each language names the language: `test-ee kind (ja)`.
 * `locales` is the caller's: the languages the product speaks are the
 * vocabulary package's to list, and an entry has to carry every one of them.
 * Each call returns new plain objects. It holds nothing to call, so it has no
 * `calls`.
 */
export function oneNotificationKind(locales: readonly string[]): NotificationKindContribution {
  return {
    kind: "test_ee_kind",
    workClass: "announcement",
    subjectKind: "job",
    description: "a kind the test EE module added, about one job.",
    displayName: Object.fromEntries(locales.map((locale) => [locale, `test-ee kind (${locale})`])),
  };
}
