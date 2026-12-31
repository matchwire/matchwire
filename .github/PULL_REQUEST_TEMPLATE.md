## Summary

<!-- What changes and why? Keep private links, personal data and internal
evidence out. Link the public issue as `Refs #<number>`. For a trivial change
(e.g. a typo), omit Behavior and Verification. See .github/CONTRIBUTING.md. -->

## Behavior

<!-- Who does what, and when? Describe before and after, exceptions and limits.
Explain your choices with public reasons. Which actors and scenes does
the product canon cover? Which design rules apply? Give each new route's
page type (docs/design/README.md §2). Explain each N/A. -->

## Verification

<!-- Repeat for every condition, including failures. Give public inputs.
If intent changes, update this body, tests and the affected ADR together. -->

| Condition | Test or steps | Expected | Observed | Remaining gap |
| --------- | ------------- | -------- | -------- | ------------- |
|           |               |          |          |               |

## Translation review (locale-catalog changes only)

<!-- Repeat for each locale/namespace. Write N/A if no translations change. -->

- Target locale / namespace:
- Translation owner:
- Language reviewer:
- [ ] Checked `docs/i18n-glossary.md` and the locale-specific standards
- [ ] Checked plain English for en, established product vocabulary for ja, mainland Simplified Chinese for zh-Hans, and Taiwan Traditional Chinese for zh-Hant
- [ ] Checked ICU argument-name parity with en
- Glossary exceptions and reasons (or None):
- Evidence: `pnpm i18n:check`
