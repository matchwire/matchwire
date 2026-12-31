import { createHash } from "node:crypto";
import type { ResourceLanguage } from "i18next";
import type { SupportedLocale } from "./config";
import { localeChain } from "./config";
import { editionCatalogs, joinEditionCatalogs } from "./edition-catalogs.server";
import { ENTRANCE_NAMESPACES, REST_NAMESPACES } from "./entrance";
import type { ResourceBundle } from "./instance";
import enApplications from "../locales/en/applications.json";
import enAvailability from "../locales/en/availability.json";
import enAuth from "../locales/en/auth.json";
import enEvaluationRequests from "../locales/en/evaluationRequests.json";
import enMaterialRequests from "../locales/en/materialRequests.json";
import enCandidates from "../locales/en/candidates.json";
import enCommon from "../locales/en/common.json";
import enConsent from "../locales/en/consent.json";
import enHome from "../locales/en/home.json";
import enOccupations from "../locales/en/occupations.json";
import enIntent from "../locales/en/intent.json";
import enJobs from "../locales/en/jobs.json";
import enLanguages from "../locales/en/languages.json";
import enLocations from "../locales/en/locations.json";
import enMessages from "../locales/en/messages.json";
import enOrg from "../locales/en/org.json";
import enPipeline from "../locales/en/pipeline.json";
import enProfile from "../locales/en/profile.json";
import enSalary from "../locales/en/salary.json";
import enInterestRoom from "../locales/en/interestRoom.json";
import enSearch from "../locales/en/search.json";
import enShell from "../locales/en/shell.json";
import enStyleguide from "../locales/en/styleguide.json";
import enWorkstyle from "../locales/en/workstyle.json";
import enConditions from "../locales/en/conditions.json";
import enConnections from "../locales/en/connections.json";
import enDecisions from "../locales/en/decisions.json";
import enStaffDecisions from "../locales/en/staffDecisions.json";
import enEngagements from "../locales/en/engagements.json";
import enReports from "../locales/en/reports.json";
import enSettings from "../locales/en/settings.json";
import enStaffAvailability from "../locales/en/staffAvailability.json";
import enOnboarding from "../locales/en/onboarding.json";
import enCompany from "../locales/en/company.json";
import enImportNs from "../locales/en/import.json";
import enEmployerReport from "../locales/en/employerReport.json";
import enRewrite from "../locales/en/rewrite.json";
import enNotifications from "../locales/en/notifications.json";
import jaApplications from "../locales/ja/applications.json";
import jaAvailability from "../locales/ja/availability.json";
import jaAuth from "../locales/ja/auth.json";
import jaEvaluationRequests from "../locales/ja/evaluationRequests.json";
import jaMaterialRequests from "../locales/ja/materialRequests.json";
import jaCandidates from "../locales/ja/candidates.json";
import jaCommon from "../locales/ja/common.json";
import jaConsent from "../locales/ja/consent.json";
import jaHome from "../locales/ja/home.json";
import jaOccupations from "../locales/ja/occupations.json";
import jaIntent from "../locales/ja/intent.json";
import jaJobs from "../locales/ja/jobs.json";
import jaLanguages from "../locales/ja/languages.json";
import jaLocations from "../locales/ja/locations.json";
import jaMessages from "../locales/ja/messages.json";
import jaOrg from "../locales/ja/org.json";
import jaPipeline from "../locales/ja/pipeline.json";
import jaProfile from "../locales/ja/profile.json";
import jaSalary from "../locales/ja/salary.json";
import jaInterestRoom from "../locales/ja/interestRoom.json";
import jaSearch from "../locales/ja/search.json";
import jaShell from "../locales/ja/shell.json";
import jaStyleguide from "../locales/ja/styleguide.json";
import jaWorkstyle from "../locales/ja/workstyle.json";
import jaConditions from "../locales/ja/conditions.json";
import jaConnections from "../locales/ja/connections.json";
import jaDecisions from "../locales/ja/decisions.json";
import jaStaffDecisions from "../locales/ja/staffDecisions.json";
import jaEngagements from "../locales/ja/engagements.json";
import jaReports from "../locales/ja/reports.json";
import jaSettings from "../locales/ja/settings.json";
import jaStaffAvailability from "../locales/ja/staffAvailability.json";
import jaOnboarding from "../locales/ja/onboarding.json";
import jaCompany from "../locales/ja/company.json";
import jaImportNs from "../locales/ja/import.json";
import jaEmployerReport from "../locales/ja/employerReport.json";
import jaRewrite from "../locales/ja/rewrite.json";
import jaNotifications from "../locales/ja/notifications.json";
import zhHansApplications from "../locales/zh-Hans/applications.json";
import zhHansAvailability from "../locales/zh-Hans/availability.json";
import zhHansAuth from "../locales/zh-Hans/auth.json";
import zhHansEvaluationRequests from "../locales/zh-Hans/evaluationRequests.json";
import zhHansMaterialRequests from "../locales/zh-Hans/materialRequests.json";
import zhHansCandidates from "../locales/zh-Hans/candidates.json";
import zhHansCommon from "../locales/zh-Hans/common.json";
import zhHansConsent from "../locales/zh-Hans/consent.json";
import zhHansHome from "../locales/zh-Hans/home.json";
import zhHansOccupations from "../locales/zh-Hans/occupations.json";
import zhHansIntent from "../locales/zh-Hans/intent.json";
import zhHansJobs from "../locales/zh-Hans/jobs.json";
import zhHansLanguages from "../locales/zh-Hans/languages.json";
import zhHansLocations from "../locales/zh-Hans/locations.json";
import zhHansMessages from "../locales/zh-Hans/messages.json";
import zhHansOrg from "../locales/zh-Hans/org.json";
import zhHansPipeline from "../locales/zh-Hans/pipeline.json";
import zhHansProfile from "../locales/zh-Hans/profile.json";
import zhHansSalary from "../locales/zh-Hans/salary.json";
import zhHansInterestRoom from "../locales/zh-Hans/interestRoom.json";
import zhHansSearch from "../locales/zh-Hans/search.json";
import zhHansShell from "../locales/zh-Hans/shell.json";
import zhHansStyleguide from "../locales/zh-Hans/styleguide.json";
import zhHansWorkstyle from "../locales/zh-Hans/workstyle.json";
import zhHansConditions from "../locales/zh-Hans/conditions.json";
import zhHansConnections from "../locales/zh-Hans/connections.json";
import zhHansDecisions from "../locales/zh-Hans/decisions.json";
import zhHansStaffDecisions from "../locales/zh-Hans/staffDecisions.json";
import zhHansEngagements from "../locales/zh-Hans/engagements.json";
import zhHansReports from "../locales/zh-Hans/reports.json";
import zhHansSettings from "../locales/zh-Hans/settings.json";
import zhHansStaffAvailability from "../locales/zh-Hans/staffAvailability.json";
import zhHansOnboarding from "../locales/zh-Hans/onboarding.json";
import zhHansCompany from "../locales/zh-Hans/company.json";
import zhHansImportNs from "../locales/zh-Hans/import.json";
import zhHansEmployerReport from "../locales/zh-Hans/employerReport.json";
import zhHansRewrite from "../locales/zh-Hans/rewrite.json";
import zhHansNotifications from "../locales/zh-Hans/notifications.json";
import zhHantApplications from "../locales/zh-Hant/applications.json";
import zhHantAvailability from "../locales/zh-Hant/availability.json";
import zhHantAuth from "../locales/zh-Hant/auth.json";
import zhHantEvaluationRequests from "../locales/zh-Hant/evaluationRequests.json";
import zhHantMaterialRequests from "../locales/zh-Hant/materialRequests.json";
import zhHantCandidates from "../locales/zh-Hant/candidates.json";
import zhHantCommon from "../locales/zh-Hant/common.json";
import zhHantConsent from "../locales/zh-Hant/consent.json";
import zhHantHome from "../locales/zh-Hant/home.json";
import zhHantOccupations from "../locales/zh-Hant/occupations.json";
import zhHantIntent from "../locales/zh-Hant/intent.json";
import zhHantJobs from "../locales/zh-Hant/jobs.json";
import zhHantLanguages from "../locales/zh-Hant/languages.json";
import zhHantLocations from "../locales/zh-Hant/locations.json";
import zhHantMessages from "../locales/zh-Hant/messages.json";
import zhHantOrg from "../locales/zh-Hant/org.json";
import zhHantPipeline from "../locales/zh-Hant/pipeline.json";
import zhHantProfile from "../locales/zh-Hant/profile.json";
import zhHantSalary from "../locales/zh-Hant/salary.json";
import zhHantInterestRoom from "../locales/zh-Hant/interestRoom.json";
import zhHantSearch from "../locales/zh-Hant/search.json";
import zhHantShell from "../locales/zh-Hant/shell.json";
import zhHantStyleguide from "../locales/zh-Hant/styleguide.json";
import zhHantWorkstyle from "../locales/zh-Hant/workstyle.json";
import zhHantConditions from "../locales/zh-Hant/conditions.json";
import zhHantConnections from "../locales/zh-Hant/connections.json";
import zhHantDecisions from "../locales/zh-Hant/decisions.json";
import zhHantStaffDecisions from "../locales/zh-Hant/staffDecisions.json";
import zhHantEngagements from "../locales/zh-Hant/engagements.json";
import zhHantReports from "../locales/zh-Hant/reports.json";
import zhHantSettings from "../locales/zh-Hant/settings.json";
import zhHantStaffAvailability from "../locales/zh-Hant/staffAvailability.json";
import zhHantOnboarding from "../locales/zh-Hant/onboarding.json";
import zhHantCompany from "../locales/zh-Hant/company.json";
import zhHantImportNs from "../locales/zh-Hant/import.json";
import zhHantEmployerReport from "../locales/zh-Hant/employerReport.json";
import zhHantRewrite from "../locales/zh-Hant/rewrite.json";
import zhHantNotifications from "../locales/zh-Hant/notifications.json";

/** The core catalogs: every namespace this repository ships, in every language. */
const CORE_RESOURCES = {
  en: {
    common: enCommon,
    auth: enAuth,
    shell: enShell,
    styleguide: enStyleguide,
    candidates: enCandidates,
    interestRoom: enInterestRoom,
    messages: enMessages,
    pipeline: enPipeline,
    profile: enProfile,
    intent: enIntent,
    jobs: enJobs,
    languages: enLanguages,
    locations: enLocations,
    consent: enConsent,
    search: enSearch,
    applications: enApplications,
    org: enOrg,
    evaluationRequests: enEvaluationRequests,
    materialRequests: enMaterialRequests,
    home: enHome,
    occupations: enOccupations,
    workstyle: enWorkstyle,
    salary: enSalary,
    availability: enAvailability,
    conditions: enConditions,
    connections: enConnections,
    decisions: enDecisions,
    staffDecisions: enStaffDecisions,
    engagements: enEngagements,
    reports: enReports,
    settings: enSettings,
    staffAvailability: enStaffAvailability,
    onboarding: enOnboarding,
    company: enCompany,
    import: enImportNs,
    employerReport: enEmployerReport,
    rewrite: enRewrite,
    notifications: enNotifications,
  },
  ja: {
    common: jaCommon,
    auth: jaAuth,
    shell: jaShell,
    styleguide: jaStyleguide,
    candidates: jaCandidates,
    interestRoom: jaInterestRoom,
    messages: jaMessages,
    pipeline: jaPipeline,
    profile: jaProfile,
    intent: jaIntent,
    jobs: jaJobs,
    languages: jaLanguages,
    locations: jaLocations,
    consent: jaConsent,
    search: jaSearch,
    applications: jaApplications,
    org: jaOrg,
    evaluationRequests: jaEvaluationRequests,
    materialRequests: jaMaterialRequests,
    home: jaHome,
    occupations: jaOccupations,
    workstyle: jaWorkstyle,
    salary: jaSalary,
    availability: jaAvailability,
    conditions: jaConditions,
    connections: jaConnections,
    decisions: jaDecisions,
    staffDecisions: jaStaffDecisions,
    engagements: jaEngagements,
    reports: jaReports,
    settings: jaSettings,
    staffAvailability: jaStaffAvailability,
    onboarding: jaOnboarding,
    company: jaCompany,
    import: jaImportNs,
    employerReport: jaEmployerReport,
    rewrite: jaRewrite,
    notifications: jaNotifications,
  },
  "zh-Hans": {
    common: zhHansCommon,
    auth: zhHansAuth,
    shell: zhHansShell,
    styleguide: zhHansStyleguide,
    candidates: zhHansCandidates,
    interestRoom: zhHansInterestRoom,
    messages: zhHansMessages,
    pipeline: zhHansPipeline,
    profile: zhHansProfile,
    intent: zhHansIntent,
    jobs: zhHansJobs,
    languages: zhHansLanguages,
    locations: zhHansLocations,
    consent: zhHansConsent,
    search: zhHansSearch,
    applications: zhHansApplications,
    org: zhHansOrg,
    evaluationRequests: zhHansEvaluationRequests,
    materialRequests: zhHansMaterialRequests,
    home: zhHansHome,
    occupations: zhHansOccupations,
    workstyle: zhHansWorkstyle,
    salary: zhHansSalary,
    availability: zhHansAvailability,
    conditions: zhHansConditions,
    connections: zhHansConnections,
    decisions: zhHansDecisions,
    staffDecisions: zhHansStaffDecisions,
    engagements: zhHansEngagements,
    reports: zhHansReports,
    settings: zhHansSettings,
    staffAvailability: zhHansStaffAvailability,
    onboarding: zhHansOnboarding,
    company: zhHansCompany,
    import: zhHansImportNs,
    employerReport: zhHansEmployerReport,
    rewrite: zhHansRewrite,
    notifications: zhHansNotifications,
  },
  "zh-Hant": {
    common: zhHantCommon,
    auth: zhHantAuth,
    shell: zhHantShell,
    styleguide: zhHantStyleguide,
    candidates: zhHantCandidates,
    interestRoom: zhHantInterestRoom,
    messages: zhHantMessages,
    pipeline: zhHantPipeline,
    profile: zhHantProfile,
    intent: zhHantIntent,
    jobs: zhHantJobs,
    languages: zhHantLanguages,
    locations: zhHantLocations,
    consent: zhHantConsent,
    search: zhHantSearch,
    applications: zhHantApplications,
    org: zhHantOrg,
    evaluationRequests: zhHantEvaluationRequests,
    materialRequests: zhHantMaterialRequests,
    home: zhHantHome,
    occupations: zhHantOccupations,
    workstyle: zhHantWorkstyle,
    salary: zhHantSalary,
    availability: zhHantAvailability,
    conditions: zhHantConditions,
    connections: zhHantConnections,
    decisions: zhHantDecisions,
    staffDecisions: zhHantStaffDecisions,
    engagements: zhHantEngagements,
    reports: zhHantReports,
    settings: zhHantSettings,
    staffAvailability: zhHantStaffAvailability,
    onboarding: zhHantOnboarding,
    company: zhHantCompany,
    import: zhHantImportNs,
    employerReport: zhHantEmployerReport,
    rewrite: zhHantRewrite,
    notifications: zhHantNotifications,
  },
} satisfies Required<ResourceBundle>;

/**
 * The core catalogs and, in a build made with an EE web module, the namespaces that module added
 * (`edition-catalogs.server.ts`). The join runs while this module is evaluated: a written value that does
 * not join stops the server before it answers anything.
 */
const JOINED = joinEditionCatalogs(CORE_RESOURCES, editionCatalogs());

/**
 * All locale catalogs, server-only because this is `*.server.ts`; none enter the client bundle. The root loader
 * sends clients only the active locale's resolution chain through `clientChainResources`, and a sign-up
 * entrance only that chain's entrance namespaces (`entranceChainResources`). In a build made without an EE
 * web module this is the core catalog itself.
 */
export const RESOURCES: Required<ResourceBundle> = JOINED.resources;

/** Catalog slice for the active locale + fallbacks, excluding locales outside the chain. */
export function clientChainResources(locale: SupportedLocale): ResourceBundle {
  const sliced: ResourceBundle = Object.fromEntries(
    localeChain(locale).map((chainLocale) => [chainLocale, RESOURCES[chainLocale]]),
  );
  return sliced;
}

function chainSlice(locale: SupportedLocale, namespaces: readonly string[]): ResourceBundle {
  const sliced: ResourceBundle = {};
  for (const chainLocale of localeChain(locale)) {
    const catalog: ResourceLanguage = RESOURCES[chainLocale];
    sliced[chainLocale] = Object.fromEntries(
      namespaces.map((namespace) => [namespace, catalog[namespace]]),
    ) as ResourceLanguage;
  }
  return sliced;
}

/**
 * What a sign-up entrance document carries: the same chain, the entrance namespaces only — the core's,
 * and the ones an EE web module declared for the entrance.
 */
export function entranceChainResources(locale: SupportedLocale): ResourceBundle {
  return chainSlice(locale, [...ENTRANCE_NAMESPACES, ...JOINED.entranceNamespaces]);
}

/**
 * The namespaces the entrance tier left out, an EE web module's among them unless declared for the
 * entrance. Entrance and rest together are `clientChainResources`.
 */
export function restChainResources(locale: SupportedLocale): ResourceBundle {
  return chainSlice(locale, [...REST_NAMESPACES, ...JOINED.restNamespaces]);
}

const restVersions = new Map<SupportedLocale, string>();

/**
 * Names the rest catalog's content for one locale. A deploy that changes any value in the chain changes
 * the name, so a page from before the deploy asks for a name this server no longer answers.
 */
export function restCatalogVersion(locale: SupportedLocale): string {
  const known = restVersions.get(locale);
  if (known !== undefined) return known;
  const version = createHash("sha256")
    .update(JSON.stringify(restChainResources(locale)))
    .digest("hex")
    .slice(0, 16);
  restVersions.set(locale, version);
  return version;
}
