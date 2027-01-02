import { defineConfig } from "i18next-cli";

/**
 * Shared ADR-0099 configuration for catalog extraction and the CI dry-run drift check. Catalogs own their copy,
 * so extraction creates empty values instead of duplicating defaults in code; fill all four locales before
 * merging. CI requires complete canonical catalogs and terminates fallback at English; see docs/i18n.md.
 * Generated interpolation types are disabled because their `{{var}}` syntax conflicts with ICU's `{var}`.
 */
export default defineConfig({
  locales: ["en", "ja", "zh-Hans", "zh-Hant"],
  extract: {
    input: ["app/**/*.{ts,tsx}"],
    ignore: ["app/**/*.test.*", "app/locales/**"],
    output: "app/locales/{{language}}/{{namespace}}.json",
    defaultNS: "common",
    defaultValue: "",
    // Preserve keys assembled from closed vocabularies at runtime because static extraction cannot see them.
    preservePatterns: [
      // Region display names are code-keyed off REGION_CATALOG.
      "regionName.*",
      // Generated standardized names are code-keyed closed vocabularies (ADR-0152).
      "countryName.*",
      "currencyName.*",
      // Shared `import` namespace errors are keyed by closed error-code vocabularies.
      "errorCode.*",
      "formError.*",
      // Unclassified review cards are keyed by the basics field name — a
      // closed set the exhaustive classification Record forces.
      "review.unclassifiedField.*",
      // Candidate-only import errors remain in the profile namespace.
      "import.formError.*",
      "import.review.fieldFallback",
      // Sections no longer offered as manual editor sections keep their labels
      // for the dynamic `editor.section.${section}` consumers (import review,
      // materials shelf). Individual keys, not a wildcard, so a retired static
      // reference elsewhere still surfaces as drift.
      "editor.section.publications",
      "editor.section.projects",
      "editor.section.volunteer",
      // The job settings rail keys its labels by the closed JOB_SETTINGS_PANELS registry.
      "settingsTab.panels.*",
      // The job-face review panel keys its labels by the closed field vocabularies.
      "review.briefField.*",
      "review.postingField.*",
      // The brief guide keys its rows by the closed point/status vocabularies.
      "tell.guide.point.*",
      "tell.guide.status.*",
      // The prohibited-criteria refusal names its field by the closed brief-field vocabulary.
      "tell.lint.field.*",
      // The brief-revision panel keys its labels by the closed kind / decline-kind vocabularies.
      "brief.revision.kind.*",
      "brief.revision.evidenceDecline.*",
      // The org-defaults editor keys its section labels and placeholders by the closed category vocabulary.
      "companyTell.category.*",
      "companyTell.placeholder.*",
      // The recheck panel keys its change headings by the closed pending-change kind vocabulary.
      "brief.orgDefaults.kind.*",
      "room.decisions.turn",
      // The shared candidate connect card selects its steps the same way (connections namespace).
      "connect.steps.*",
      // The rail's connector lane keys provider names and search failures by closed vocabularies (ADR-0148).
      "connector.provider.*",
      "connector.searchError.*",
      // The full line of a permission, which Settings › AI agents lists, is
      // keyed by the closed core candidate scope vocabulary (ADR-0105) plus
      // the plugin's fixed OIDC scopes. A scope a loaded EE module adds brings
      // its own line and has no key here.
      "oauthConsent.scope.*",
      // The staff side keys its full lines off the closed core employer scope
      // vocabulary the same way (ADR-0175), and the evaluator seat off its own.
      "orgOauthConsent.scope.*",
      "orgOauthConsent.evaluator.scope.*",
      // The line Settings shows for a stored permission whose module is gone.
      "oauthConsent.group.other.name",
      "orgOauthConsent.group.other.name",
      // The consent screen names what the app views by the area ids of the
      // consent groups, and what it does by the act lines of consent-summary.ts.
      "oauthConsent.view.*",
      "oauthConsent.act.*",
      "orgOauthConsent.view.*",
      "orgOauthConsent.act.*",
      "orgOauthConsent.evaluator.view",
      "orgOauthConsent.evaluator.act.*",
      // The materials shelf's delete refusals are keyed by the closed
      // RemoveImportSourceResult error vocabulary.
      "materials.deleteError.*",
      // The disclosure block's runtime-assembled keys: milestone
      // policy labels, per-company share states, and the choke's typed
      // refusal reasons.
      "materials.policy.*",
      "materials.shareState.*",
      "materials.disclosureError.*",
      // The employer room's material kind labels key off the
      // closed importSourceKindSchema vocabulary.
      "candidateDetail.materials.kind.*",
      // The avatar block's refusals are keyed by the closed
      // UploadAvatarResult / RemoveAvatarResult error vocabularies (ADR-0157).
      "avatar.error.*",
      "avatar.deleteError.*",
      // The phone row's refusals are keyed by the closed phone.server error
      // vocabularies — the avatar shape.
      "phone.error.*",
      // The roles page maps its completion toasts off the closed
      // eleven-verb intent vocabulary the action echoes.
      "roles.*Note",
    ],
    primaryLanguage: "en",
    sort: true,
    indentation: 2,
  },
});
