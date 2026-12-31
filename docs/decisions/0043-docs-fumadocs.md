# 0043 — Documentation site: Fumadocs

Status: Accepted (2026-06-27; revised 2026-08-29), amended 2026-10-09 — the docs site no longer renders the REST surface's reference

## Context

matchwire needs a self-hostable, OSS documentation site that fits the
TypeScript/React stack, renders a multilingual manual, and generates
the MCP tool reference from the committed contracts. Docs should be
developer-owned — authored in the repo as MDX.

## Decision

Use **Fumadocs** (Next.js-native, MIT) for the docs site at `apps/docs`, content
authored as MDX under `content/docs` and built with `fumadocs-mdx`. It is
self-hostable (no SaaS), matches our stack, and its content source, locale
routing, page tree and search are what the manual below needs. Docs live in
the monorepo and ship via the same Turborepo build. The site documents what
both editions serve — the manuals and the MCP tool reference generated from
the committed contracts; this site never renders the REST surface's
reference, and where that reference lives is ADR-0052's decision.

The manual has four directory trees with the same page identities.
English keeps `/docs` and its unprefixed descendants. Japanese, Simplified
Chinese and Traditional Chinese use `/ja/docs`, `/zh-Hans/docs` and
`/zh-Hant/docs`. Each language has its own home and index. The homes
let readers choose a language before opening a guide. Their alternates
link to each other. Only documentation pages enter the sitemap.

Fumadocs uses the same native pages for navigation, switching languages,
search and metadata. A missing manual translation fails validation. Content
fallback is disabled so that a link to a translated page never serves English.
The language switcher keeps the manual slug and query string. Links in each
manual use the actual fragment of the translated heading, so readers arrive
at the right section. The MCP introduction is a manual in each language.
Each language also has the generated rows and a page per tool. The switcher
reuses the same tool name under the destination index and keeps the query.
This avoids sending the full set of tool URLs to every reader. Only the
index appears in search and the sidebar.

The contracts supply the English title and description. The docs app stores
the three translations by tool name with a digest of the English text.
Checking the digest during the build exposes stale translations while the
text is still under review. The raw schemas and machine discovery response
stay identical across languages.

## Alternatives considered

- Adding translations to the tool contracts would change what clients receive.
  Translating on demand would make reading the manual depend on a service.

- **Mintlify**: excellent DX and llms.txt generation, but a hosted SaaS — clashes
  with the self-host-first, OSS posture. Acceptable only if we drop that stance.
- **Nextra**: solid Next.js docs framework; Fumadocs' content source, locale
  routing and page-tree model fit the locale trees above as they are,
  and its component model is the more modern of the two.
- **Docusaurus**: React, but its own (non-Next) build — another toolchain to own.

## Consequences

- Docs are versioned with the code and built by Turborepo; one-command local dev.
- `apps/docs` carries no OpenAPI dependency and no API reference route; the
  REST surface's reference is placed by ADR-0052, not by this site.
- Fumadocs uses Tailwind for its UI preset; that styling is scoped to `apps/docs`.
- Adding a manual page requires all four versions together.
- Search indexes are isolated by locale. CJK locales use Fumadocs' FlexSearch
  `cjk` encoder rather than passing BCP 47 locale codes to Orama.
- Default-locale `/docs/faq` and `/docs/connect/*` URLs render native English;
  Japanese variants keep their `/ja/docs/*` canonicals.
