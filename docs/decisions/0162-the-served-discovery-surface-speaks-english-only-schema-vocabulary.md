# 0162 — The served discovery surface speaks English-only schema vocabulary

Status: Accepted (2026-08-09)

## Context

Everything the product serves to an external agent for discovery — MCP tool
`name`/`title`/`description`, input/output JSON Schema text (every `.describe()`
that reaches the wire), prompt surfaces and rendered prompt messages, the
initialize instructions, and the EE edition's REST/OpenAPI mirrors built from
the same schemas — is one locale-independent, model-facing surface (ADR-0073; the MCP
locale layer of ADR-0099 deliberately localizes only error text and explicit
display fields). That surface had grown a second, informal vocabulary: Japanese
product nouns riding titles and descriptions as parenthetical anchors
(roughly a third of tool titles, hundreds of schema description strings).

The anchors were never a documented rule, and they drift structurally: the
discovery surface is frozen byte-for-byte in committed contracts, while the
product's locale nouns live in catalogs that keep moving (ADR-0099). Anchors
outlived the UI vocabulary they pointed at — a tool title still carried the
name of a dashboard section that no longer existed anywhere in the product —
and they privileged one locale on a surface that serves callers in all of
them (the catalogs are equally canonical in en, ja, zh-Hans, zh-Hant). They
also duplicated work the schema already does: the wire's own field names and
enum values are the vocabulary an agent must bind to, and mapping a user's
utterance in any language onto that vocabulary is the calling model's normal
competence.

## Decision

The served discovery surface is written in **English only**, and its
vocabulary is **the schema itself**:

- Field names, enum values, and route paths are the canonical terms;
  descriptions explain semantics in the schema's own words instead of
  glossing them with any locale's product nouns.
- A Japanese legal or product concept is named by its English rendering
  (e.g. Japan's Employment Security Act Art. 5-3), never by CJK text; example
  values inside descriptions are English/ASCII.
- A description references a web surface only by a route path that exists,
  and claims read-model identity with a web view only when it is true.
- Human-locale rendering stays where it already lives: the UI catalogs
  (ADR-0099) and MCP's own localized error/display layer. No translation
  layer is added to discovery.

Out of scope, deliberately: functional Japanese **data** — lint lexicons that
match Japanese input, rendered message content posted on threads, product
content values (e.g. the watchlist pool's product name) — and internal prose
(docs, comments, commit messages), which keep the repo's bilingual house
style.

Enforcement is a wire-level unit test
(`packages/mcp/src/discovery-language.test.ts`): it enumerates the full
`tools/list` (schemas included, EE arm registered), `prompts/list` plus
rendered messages, and both instructions variants, and fails on any CJK
character — absolute, no baseline. First-party MCP servers across the
industry (GitHub, Linear, Sentry, Stripe) ship English-only discovery text;
this decision matches that norm rather than inventing a bilingual one.

## Alternatives considered

- **Keep bilingual anchors, re-anchored to the current ja catalog** — keeps a
  mapping aid for ja-serving agents, but the drift mechanism remains (frozen
  contracts vs moving catalogs), the aid is asymmetric (zh callers get
  nothing), and it duplicates the catalogs' job on a surface that cannot be
  localized per caller. Rejected.
- **Localize discovery per connection locale** — contradicts the committed
  byte-frozen contract discipline (ADR-0073's snapshot census) and multiplies
  the frozen surface by locale count for no agent benefit; models do not need
  localized tool text. Rejected.

## Consequences

- Agents bind to one vocabulary — the schema's — and descriptions can never
  disagree with a moved catalog noun; the enforcement sweep turns any
  reintroduction into a test failure at authoring time.
- Contract snapshots churn once (title/description/schema-text layer only —
  names, shapes, and types unchanged), reviewed as an intentional
  additive-compatible diff under the ADR-0073 discipline.
- Writers lose the shorthand of quoting a ja product noun; the English
  rendering must carry the meaning, which occasionally takes more words
  (e.g. statutory disclosure items).
- The localized error/display layer remains the single place connection
  locale shows, keeping ADR-0099's boundary intact.
