# 0152 — Country and currency display names use generated pinned catalogs

Status: Accepted (2026-08-05)

## Context

Server rendering assumes that the server and browser produce the same initial
tree. `Intl.DisplayNames` does not provide that guarantee: it reads the ICU/CLDR
snapshot bundled into the executing engine. Node, Chromium, WebKit and
SpiderMonkey can therefore return different country or currency names for the
same locale and code. Rendering a closed option list through that API can make
hydration fail even when the application code and locale are identical.

Country and currency names are also product copy. Letting an engine version
choose them makes wording changes invisible to review and allows sensitive
geographic terminology to vary by browser. The application already has a
catalog-only UI-copy boundary and ships only the active locale's resource
chain, so standardized names should use that boundary too.

## Decision

Country and currency display names are generated catalog copy:

- A development-time generator reads the schema's closed country and currency
  code sets and a development dependency containing standardized locale data.
  That data dependency is exact-pinned. The generator writes every supported
  locale's names into the checked-in UI catalogs and fails if any code has no
  name.
- Generation is deterministic and drift-gated. A dependency update produces a
  reviewable catalog diff; it cannot silently alter runtime wording.
- Deliberate product terminology remains a separate hand-authored override
  layer above generated names. Regeneration never overwrites an override.
- Runtime `Intl.DisplayNames` is prohibited in product UI code. Server and
  client render the same checked-in strings, which makes this part of the
  hydration tree independent of their ICU/CLDR versions.
- Unknown values retain a raw-code fallback at the display helper boundary.
  Stored contracts continue to contain codes only; generated names never enter
  domain data.

Runtime number formatting and localized collation remain outside this
decision. Their behavior stays behind the existing formatting boundaries, and
browser hydration coverage remains the tripwire for a future observed
cross-engine divergence.

## Alternatives considered

- **Resolve names on the server and pass them as loader data** — avoids the
  immediate text mismatch but spreads hundreds of labels through every route
  and keeps wording dependent on the server engine's data.
- **Render the pickers only after client mount** — removes them from useful
  server HTML and adds a two-pass render to every consumer.
- **Suppress hydration warnings** — hides evidence without establishing one
  source of truth or repairing the mismatched subtree.
- **Force the same display-name polyfill in server and browser** — can provide
  shared data, but ships a runtime and broad locale payload for a small closed
  pair of code sets. Generated catalog entries reuse the existing locale
  slicing and completeness checks.
- **Generate from the build host's native ICU** — moves nondeterminism from
  rendering into code generation. Contributor and CI engine versions could
  disagree, so generation must depend on exact-pinned package data.

## Consequences

- Country and currency wording is identical across development, CI,
  production and supported browsers, and hydration no longer depends on an
  engine's display-name data.
- Standardized-name updates become explicit dependency-plus-generated-data
  changes that reviewers can inspect.
- The catalogs become larger and dependency updates require regeneration.
- Product-specific geographic wording has a visible, locale-scoped override
  home instead of an engine-specific outcome.
- Localized collation and number formatting remain a consciously accepted
  runtime-Intl risk. If browser coverage finds a divergence, this decision's
  generated-data boundary can be extended in place.
