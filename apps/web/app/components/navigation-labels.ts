import type { TFunction } from "i18next";

/**
 * Central app-shell vocabulary for navigation, menus, and accessible names.
 * Components must not hard-code it. Values live in the `shell` namespace and
 * this builder receives `t`, following `docs/i18n.md`. Existing product label
 * modules remain canonical for domain vocabulary such as candidacy states.
 */
export function navigationLabels(t: TFunction) {
  return {
    brandHome: t("shell:chrome.brandHome"),
    skipToContent: t("shell:chrome.skipToContent"),
    primaryNav: t("shell:chrome.primaryNav"),
    sectionNav: t("shell:chrome.sectionNav"),
    drawerTitle: t("shell:chrome.drawerTitle"),
    openMenu: t("shell:chrome.openMenu"),
    /** Fallback menu name when the candidate name is unavailable. */
    accountFallback: t("shell:account.fallback"),
    switchToCandidate: t("shell:account.switchToCandidate"),
    switchToStaff: t("shell:account.switchToStaff"),
    /** The staff menu row leading to the organization-settings page (`/org/profile`). */
    orgSettings: t("shell:account.orgSettings"),
    /** The menu row that opens the realm's settings modal (both realms). */
    settings: t("shell:account.settings"),
    signOut: t("shell:account.signOut"),
    onboardingSteps: {
      label: t("shell:onboardingSteps.label"),
      profile: t("shell:onboardingSteps.profile"),
      conditions: t("shell:onboardingSteps.conditions"),
      ready: t("shell:onboardingSteps.ready"),
    },
    /** Staff onboarding display: two admin steps; non-admins walk connect only. */
    staffOnboardingSteps: {
      label: t("shell:staffOnboardingSteps.label"),
      company: t("shell:staffOnboardingSteps.company"),
      connect: t("shell:staffOnboardingSteps.connect"),
    },
    theme: {
      sectionLabel: t("shell:theme.sectionLabel"),
      auto: t("shell:theme.auto"),
      light: t("shell:theme.light"),
      dark: t("shell:theme.dark"),
    },
    /** Language section; options reuse shared `common:locale.name.*` values. */
    language: {
      sectionLabel: t("shell:language.sectionLabel"),
    },
    staff: {
      home: t("shell:staffNav.home"),
      calendar: t("shell:staffNav.calendar"),
      pools: t("shell:staffNav.pools"),
      jobs: t("shell:staffNav.jobs"),
      jobList: t("shell:staffNav.jobList"),
      jobNew: t("shell:staffNav.jobNew"),
      company: t("shell:staffNav.company"),
      messages: t("shell:staffNav.messages"),
      evaluationRequests: t("shell:staffNav.evaluationRequests"),
      reports: t("shell:staffNav.reports"),
      // Evaluator-only primary item.
      evaluations: t("shell:staffNav.evaluations"),
      // The org section left primary navigation for the user menu; the org
      // settings page's own rail carries the tab labels (`org:nav.*`).
    },
    candidate: {
      home: t("shell:candidateNav.home"),
      search: t("shell:candidateNav.search"),
      reports: t("shell:candidateNav.reports"),
      profile: t("shell:candidateNav.profile"),
      privacy: t("shell:candidateNav.privacy"),
      conditions: t("shell:candidateNav.conditions"),
      availability: t("shell:candidateNav.availability"),
    },
  } as const;
}

export type NavigationLabels = ReturnType<typeof navigationLabels>;

/**
 * The badge's sr-only count sentence (`shell:navBadge.label`), appended to the item's own
 * label inside the link so the link's name is the label followed by the count,
 * once. Visible counts may cap at 99+, but the sentence receives the exact
 * value. Pass it as a string to preserve literal rendering instead of ICU
 * number formatting. Do not name the interpolation argument `count`; i18next
 * reserves that option for pluralization.
 */
export function navBadgeLabel(t: TFunction, count: number): string {
  return t("shell:navBadge.label", { badgeCount: String(count) });
}
