# 0123 — Instance brand color override is late-cascade value substitution over a frozen @theme — permanent core

Status: Accepted (2026-07-25, revised 2026-07-28 ruling — white-label
is not offered in any tier and the planned EE move of theming is retracted;
color override is permanent AGPL core)

## Context

Self-hosted operators need to change the instance's brand accent and
background without forking the stylesheet. The design-token enforcement
system (ADR-0097) deliberately closes every ad-hoc styling path: `@theme`
wipes the default palette namespaces so out-of-vocabulary utilities are never
generated, raw colors and arbitrary values are lint-gated, and VRT baselines
pin the default theme. A theming mechanism must therefore be an explicitly
sanctioned insertion point, or the guards will reject it.

Separately, the open-core boundary (ADR-0037) needs a recorded placement for
theming: white-label was named EE there at the time (dropped from the roadmap
entirely on 2026-07-28), and plain color override was not
placed at all.

## Decision

- **`@theme` is the frozen default-theme canon.** Brand override never edits
  `@theme`, the §3/§10 canon tables, or the token vocabulary. Override means
  substituting the VALUES of existing tokens, never adding tokens.
- **The insertion point is the late cascade**: a server-resolved inline
  custom-property bridge on the document element — the form the design guard
  permanently allows (rule 3). Because utilities read `var(--color-*)`, a
  value substituted after `@theme` propagates to every utility with no build
  step and no guard exemptions beyond the resolver's own constants.
- **Configuration is instance-level env** (`MW_BRAND_*`, `#rrggbb`), resolved
  server-side per request, degrade-never-break: unset means byte-identical
  default output; invalid values are ignored with a warning. Derivations that
  keep the theme coherent (tint alphas, dark-scheme fallback) are fixed in the
  resolver, not delegated to the operator.
- **The amber (human-decision) color is not configurable.** §9's meaning is a
  design-canon invariant; changing it goes through canon revision (ADR-0097),
  not configuration.
- **VRT never runs with overrides set.** Screenshot baselines are the default
  theme's contract; override behavior is verified at the non-snapshot layers
  (unit + computed-style e2e on a dedicated override server).
- **Core/EE placement — permanent AGPL core (maintainer ruling 2026-07-28).** The theming feature ships in the AGPL core, free for all tiers,
  with NO entitlement seam built. The original ruling (2026-07-25)
  recorded an intent to later move theming itself to `packages/ee`; that move
  is retracted — white-label (name/logo replacement) is not offered in any
  tier, and color override stays core with no planned
  migration.

## Alternatives considered

- **Rewrite `@theme` at build time** — breaks the canon-sync guard and the
  VRT premise that `@theme` IS the default theme, and cannot follow runtime
  env. Rejected.
- **A `[data-brand]` attribute plus a generated CSS layer** — equivalent to
  the inline bridge for a single instance, with more moving parts; kept as
  the natural shape for a future per-tenant variant.
- **Per-token env variables** — more expressive, but hands the coherence
  invariants (tint alphas, contrast pairing) to the operator. A small env set
  with a fixed derivation table wins.
- **EE placement** — rejected: instance color override is table stakes for a
  self-host-first product. The 2026-07-25 ruling deferred an EE move; the
  2026-07-28 ruling abandoned it outright along with white-label.

## Consequences

- Operators re-brand an instance with a handful of env vars; unset instances
  are provably unchanged, so the guard/VRT enforcement system keeps its teeth.
- Static brand derivatives (favicons, PWA icons) stay default-colored in the
  repo; `pnpm brand` reads the same env so operators re-generate them locally.
- Contrast (WCAG) responsibility for custom colors lies with the operator
  (docs/brand/README.md).
- Self-hosters can rely on color override as a stable core feature: the
  once-recorded EE migration intent was retracted via this ADR's 2026-07-28
  revision (the explicit-revision path the original ruling required), and no
  branding capability beyond color override is planned in any tier.
