# 0099 — UI copy is catalog-only via the i18next stack: en-default resolution with one-shot URL hints and target→en fallback

Status: Accepted (2026-07-06, revised 2026-07-20; on 2026-07-25 the team added the
X-Facebook-Locale leg to the resolution chain; revised 2026-08-20 — the team
extended the CI guard to e2e assertion copy and recorded, as a maintainer
ruling, the deliberate NON-provision of the general e2e-freshness guarantee;
revised 2026-08-22 — the team added the canonical one-shot `locale` URL hint)

## Context

matchwire targets four locales (en, ja, zh-Hans, zh-Hant) but `apps/web` shipped
with zero i18n machinery: Japanese copy hardcoded across the app tree, shared
strings in `*-labels.ts` modules, `<html lang="en">` fixed. The four planned
waves of the design migration called for moving every route's copy into
catalogs by the same mechanical process. The team had to
choose the library, locale resolution, catalog structure and CI guard before
the first wave. Constraints: React Router 7
framework mode with `future.v8_middleware` (ADR-0063), two auth realms whose
cookies must stay disjoint (ADR-0098), integration fixtures that assert Japanese responses, and the maintainer's direction at the
spec gate: **the product default is English, not Japanese** — resolution is
cookie `mw_locale` > `Accept-Language` > `en`.

The e2e copy check names the files that it scans instead of trusting a count
floor. The old check required more than 500 files. It still passed when
1,049 of about 2,000 files dropped out of the scan.

## Decision

- **Stack**: `i18next` + `react-i18next` + `remix-i18next` (v7, the React
  Router 7 middleware integration — per-request `createInstance()` via
  `createI18nextMiddleware`) + `i18next-icu` (ICU MessageFormat values from day
  one) + `i18next-cli` (extraction and the key-completeness CI arm). Versions
  live in the pnpm catalog (ADR-0059). Non-UI packages reuse the same locale
  vocabulary and ICU convention while owning their catalogs; they never import
  the web app's resources.
- **Locales**: `SUPPORTED_LOCALES = ["en", "ja", "zh-Hans", "zh-Hant"]`
  (`@matchwire/schema`; web keeps a thin compatibility re-export). en is the base
  and default. Chinese uses BCP 47 script subtags: `zh-Hans` is Simplified Chinese
  for mainland China and `zh-Hant` is an independent Taiwan-oriented Traditional
  Chinese resource, never an alias of the Simplified catalog. fr/es are retired;
  migration 0068 converges their existing `persons.locale` values to en.
- **Resolution**: once per request in root middleware — `mw_locale` cookie
  (canonical values only) > canonical one-shot `locale` URL hint >
  `X-Facebook-Locale` (og:locale form, e.g. `ja_JP`,
  reverse-looked-up through `OG_LOCALE`) > Accept-Language (q-ordered,
  BCP 47 matching) > `en`. The header leg exists for the FB crawler, which
  re-scrapes each declared `og:locale:alternate` with `X-Facebook-Locale` and
  sends no cookies — so it never conflicts with a human's explicit cookie
  choice; unknown header values are skipped and detection continues.
  Negotiation maps explicit Hans/Hant scripts first, then CN/SG→Hans and
  TW/HK/MO→Hant; bare zh defaults to Hans. Invalid tags, wildcard, q=0, fr/es,
  and other unsupported candidates are skipped. The URL hint is accepted only
  when the query has exactly one `locale` whose value is one of the four
  canonical values; missing, empty, duplicate, alias, case-mismatched, and
  unknown values are skipped without normalization. Cookie/form/DB/stdio settings
  are explicit configuration and therefore reject aliases such as zh-TW instead
  of normalizing them. The cookie is written ONLY by an explicit switch
  (`POST /api/locale`, httpOnly/Lax/1y, shared by anonymous visitors and both
  auth realms — a browser attribute, not identity), never by detection
  (ePrivacy functional-cookie posture). The URL hint is request-local and
  writes neither the cookie nor recipient state; the candidate CTA's one
  internal redirect carries only a validated hint alongside the allowlisted
  register intent. `<html lang>` reflects the resolved locale. Switching is a document navigation (full SSR re-render), no
  client-side catalog swap.
- **Recipient persistence**: an explicit switch by a signed-in person
  also updates `persons.locale` through the `setPersonLocale` choke point — the
  one column notification mail, push and SMS read for every realm, so a
  staff member's switch reaches their notifications exactly as a candidate's
  does. The column is an erasable person setting, not CandidateProfile or
  capture, and is `NOT NULL DEFAULT 'en'`. Only an anonymous switch is
  cookie-only. The person written always comes from a server session, never
  from the form. The form's `realm` only names the face the switch was made
  on, which the sessions cannot say for someone signed in to both: a switch
  from the candidate face persists that candidate (and fails closed when the
  candidate session does not resolve), while a switch from the staff face or
  from a face that names none persists the staff person whenever a staff
  session exists, and the candidate person otherwise. The route writes the DB
  before emitting the cookie, so failures do not report a partially-successful
  switch. A staff invitation's acceptance seeds the column of the person it
  creates from the accepting request's persistent locale (ADR-0164) and never
  rewrites an existing person's setting. A switch whose return path is missing
  or unsafe lands on the home of the face it was made on. Automatic locale detection never
  writes the person setting.
- **React-external transactional copy**: org actions preserve typed
  machine reasons until a request-bound route renders them from the web catalog.
  Pre-auth candidate/staff mail resolves the initiating request's display locale
  (the web resolution chain above, via the same `resolveLocale`), falling back
  to en when Better Auth invokes a callback without a request. A staff invitation is rendered
  synchronously in the issuing request's composition locale because its recipient
  may not have a person or saved locale yet; it does not infer from either party's
  identity and stores no locale snapshot. The web-owned auth mail renderer remains
  text-only, preserves its URL literally, and rejects CR/LF in catalog subjects.
  Durable recipient seeds (`persons.locale` on candidate creation and
  `org_signup_requests.locale` on self-signup) deliberately use a separate
  resolver without the URL hint: `mw_locale` cookie > `X-Facebook-Locale` >
  Accept-Language > `en`. Thus an external navigation hint may localize the
  current page and request-local mail but never becomes stored preference.
- **MCP connection locale**: MCP does not use the browser cookie or
  recipient persistence. HTTP `/mcp` resolves the request's
  `Accept-Language` with the same pure matcher as web (q-ordering and the
  script-first Chinese map above); stdio strictly
  validates the process setting `MW_MCP_LOCALE`; a direct `createMcpServer`
  host may pass a `SupportedLocale`. Missing or unsupported HTTP signals and
  omitted direct/stdio settings fall back to en; an invalid explicit stdio
  value fails startup. This locale changes only product-authored human-facing
  tool error text and explicit display fields. Tool/prompt discovery,
  instructions and schemas remain locale-independent, and credentials,
  viewers, person settings and DB state gain no MCP connection locale.
- **Fallback chain is `target→en`.** `fallbackLng: ["en"]` makes the product
  default the sole terminal fallback and prevents one target locale from
  silently borrowing another. en, ja, zh-Hans and zh-Hant are the canonical
  locales (`CATALOG_LOCALES = ["en", "ja", "zh-Hans", "zh-Hant"]`), and every one
  of them is complete: a missing value in any of them is a CI failure, so no
  locale can degrade into mixed-language screens. A locale joins that list only
  with every value written.
- **Catalog conventions** (full text in `docs/i18n.md`, the waves' canon):
  `apps/web/app/locales/<locale>/<namespace>.json`, nested explicit keys
  (`auth:signin.title`), camelCase segments, ICU arguments in camelCase,
  attribute copy (`aria-label` etc.) through the same keys, new keys authored
  with en, ja, zh-Hans and zh-Hant values before merge (CI-enforced). Clients
  receive only the active locale's resolution chain (root loader slice — no
  full-catalog shipping).
- **Two tiers of that slice.** A document for a sign-up entrance — the exact
  paths listed in `apps/web/app/i18n/entrance.ts` — carries only the
  namespaces the entrance speaks, for the same chain; every other document
  carries every namespace. The entrance set is derived, not chosen: a test
  reads the entrance sources with the TypeScript parser and fails when the
  declared set differs. When a visitor leaves the entrance by a client
  transition, the root's client middleware fetches the rest once and adds it
  to the instance the page renders with before the destination commits; the
  locale never changes on the way and the root loader is not revalidated. The
  rest is served at an address that names its locale and its content, so it is
  cacheable for good and a name from another build is a 404. If the rest does
  not arrive, nothing is drawn with the short catalog: the browser goes to the
  destination as a document, which the server renders whole. A path missing
  from the registry is served whole, so an omission costs bytes, never copy.
  A build made with an EE web module (ADR-0037) joins that module's namespaces
  to the catalog under names of their own: each travels with the rest unless
  its entry declares it for the entrance, and the browser takes in whatever
  namespaces the rest carries, so it holds no list of them.
- **CI guard** (`pnpm i18n:check`): `i18next-cli extract --ci` (key drift =
  fail) plus `scripts/check-i18n-catalogs.mjs` — four-locale hard completeness
  (empty/missing value in any canonical locale or namespace = fail), the exact four locale
  directories plus identical namespace/key sets, ICU syntax validation of every
  value, and a hardcoded-Japanese check over `apps/web/app` that
  fails on a single line of Japanese copy (comments excluded — the detector
  targets copy, not the repo's Japanese comment convention). The same script
  also fails on ICU arguments that differ from the English value's, on a tab
  title left as a copy of the English one and on a half-width space between
  Japanese and alphanumerics in a Japanese value (both in `docs/i18n.md`), on
  the retired scout vocabulary (ADR-0172), on an `Intl` formatter called
  outside the formatting boundary (ADR-0152).
- **Browser assertions need a catalog per assertion.** The browser suite
  has no dependency on the app and names copy directly. A locale switch
  can change the language within a single test. Pooling translations
  would let a different language hide stale text. The TypeScript syntax
  tree distinguishes visible text arguments from role tokens, selectors
  and input data even on the same line. The Japanese scan retains generic
  matchers because existing tests use them for Japanese copy.
  `checkE2eCopyAgreement` accepts a literal if any value in the selected
  catalog contains it. The reverse direction would let a single short
  value explain almost any longer string. Expanding ICU arguments as
  wildcards would cause the same problem.
- **The browser suite still runs on every PR except the release PR**
  (ADR-0041, ADR-0057). The static check gives earlier feedback when
  text disappears altogether, as happened with `Delegated`. It cannot
  prove which key a test intended. Three other keys still contained
  `you` when that assertion went stale. It cannot check selectors,
  navigation or timing either. It skips helper files, variable references
  and regexes with metacharacters. The four-locale table in
  `i18n-final.spec.ts` supplies variables at the call sites. The Japanese
  baseline exempts existing pairs of files and literals, including some
  composed values. An English assertion cannot inherit those exemptions.

## Alternatives considered

- **Lingui 6** — ICU-native and lean, but no official RR7 framework-mode
  integration (DIY Babel wiring) and a global `t` macro singleton footgun under
  SSR; a discipline cost across a 51-route migration. Next best.
- **Paraglide JS 2** — typed and tiny, but its message format is not ICU
  (conflicts with the wave contract) and its translation lint was being
  removed.
- **FormatJS/react-intl** — the ICU reference, but zero RR integration and a
  DIY completeness gate.
- **Intlayer** — non-ICU content model; poor fit for byte-identical ja
  verification.
- **Plain i18next (`{{var}}` interpolation)** — contradicts the committed ICU
  argument convention.
- **URL locale prefixes (`/en/…`)** — changes every route URL, breaking the
  wave premise (URLs and existing e2e stay untouched); revisit if public SEO
  surfaces need hreflang.
- **Persist every detected locale to a person row** — anonymous visitors have no
  person and automatic detection is not an explicit preference. Only an explicit
  switch by a signed-in person (candidate or staff) updates `persons.locale`;
  anonymous switches remain browser-local.
- **A `target→ja→en` fallback chain or en=ja placeholder copies** — mixes a
  different language into incomplete target screens or hides translation debt.
  A single en terminal fallback plus complete catalogs in every canonical locale makes gaps
  explicit.
- **A tier for a locale whose translation is still in progress** — a second
  list beside the complete one, where empty values are counted and reported
  instead of failing CI, so a new locale can land over several PRs. zh-Hans and
  zh-Hant used that tier in July 2026 while they were translated, and it was
  removed once both were complete, because it then reported nothing on every
  run. A fifth locale whose translation cannot land in one PR restores the tier
  from history in its first PR.

## Consequences

- en, ja, zh-Hans and zh-Hant are complete, hard-gated product languages.
  The two Chinese catalogs remain independent resources and never borrow from
  each other; target→en fallback remains a runtime safety net.
- Browser journeys, VRT and axe start in `en-US` to exercise the product's
  default language. The copy check starts with the same English default.
  A static `test.use` locale or local `copy-locale` declaration selects
  another catalog. Integration fixtures that assert Japanese responses
  send `Accept-Language: ja` independently of the browser.
- ICU argument type generation is forgone: `i18next-cli` types parse `{{var}}`
  interpolation, which conflicts with ICU single braces — CI's ICU syntax
  validation and review carry that weight instead.
- The English-hardcopy blind spot widens under en-base authoring: the
  hardcoded-Japanese check detects Japanese characters only. `extract --ci` (reference side) and review
  compensate; a JSX-text-literal ban via Biome GritQL is a follow-up candidate
  .
- Offline external-channel workers can resolve the candidate's latest explicit
  locale without request/cookie state; their send-time rendering contract is
  recorded in ADR-0068.
- Unsupported fr/es cookies are ignored and explicit API/stdio values are refused.
  Package-owned closed catalogs (jobs, MCP, auth mail) and web catalogs are
  complete for all four locales; CI rejects incomplete values in either
  independent Chinese web catalog.
