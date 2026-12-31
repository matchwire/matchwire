# 0244 — The official entity's JSON-LD is emitted only on the official origins and its values are a transcription of the site ledger

Status: Accepted (2026-09-27)

## Context

The marketing site emits one JSON-LD `@graph` on every page that names the
operator once, under a stable `@id`, and hangs the site, the product
application and the documentation off it through `publisher` and `provider`.
The three identifiers are a contract: a search engine or an AI reader that
meets matchwire on the product origin or on the documentation origin can fold
what it reads there into the same entity only if those origins answer with
the same `@id`s. Until this decision the product origin answered with a
`JobPosting` on its public job documents and nothing else, and the
documentation origin answered with nothing.

Two facts constrain how the product can answer. The product is
self-hostable under the AGPL: the same `apps/web` serves the official
instance, a contributor's local instance, a pull-request environment and any
other organization's own deployment, and its head is already built to vary
per instance (brand tokens, the og:image origin derived from the instance's
public URL). A JSON-LD that names the operator by legal name is a claim about
who runs THIS instance; emitted unconditionally, every self-hosted instance
would declare the official operator as its own. And the public job documents
carry exactly one JSON-LD, their `JobPosting`, with the job list and the
job-not-found faces carrying none — a contract external publication tests
pin.

The operator's identity is also owned elsewhere. The site's ledger holds the
spelling of every official link, the operator's brand and legal name, the
published contact address, and — the only column that reaches the structured
data — the date a human verified that an external profile is ours. The
operator's real-world identifiers (registered address, telephone, corporate
and tax numbers) live on the site's legal pages and in the issues that hold
them, and were deliberately kept out of the site's own JSON-LD.

## Decision

**The official entity's JSON-LD is emitted only when the instance's public
origin IS the official origin.** The product application derives its public
origin once per request (the configured public URL, else the request's own
origin) and emits the graph only when that origin equals the official
application origin; a self-hosted, development, pull-request or local
instance emits nothing, and a render without loader data (the error
boundary) emits nothing. No new setting decides this: the `@id`s are the
official origins themselves, so the match is a fact about the deployment,
not a flag an operator could forget to set. The decision is taken on the
server and the finished text rides the loader's data, so the constants —
the operator's legal name among them — never enter the client bundle a
self-hosted instance serves. The documentation has one official origin and
emits the graph on every page of every build, preview deployments included:
a docs deployment is always this operator's.

**Every value is a transcription of the site ledger.** The product
repository holds one module of constants — the three origins, the three
`@id`s, the organization's brand name, site url, logo and contact address,
and the verified `sameAs` list — with the site named as the spelling canon.
The legal name is the one value the public repository does not hold: it
reaches the official deployments as `MW_OFFICIAL_LEGAL_NAME`, transcribed
from the same ledger, and is read when the graph is built; a build or
instance without it carries the organization node without `legalName`, and
the product application says so once per process on the official origin.
The variable carries a value only — whether the graph is emitted at all is
still the origin match above, never a setting. The organization node
carries exactly the site's key set and nothing of the operator's real-world
identifiers; a test walks the graph for those keys by spelling. `sameAs`
mirrors the ledger's verified rows and the key is omitted while that
transcription is empty, because an empty list would read as "we have no
official profiles". The `@id` spellings are pinned as string literals in
tests, so a drift in either repository is a red literal, never a silently
re-derived value.

**Each origin describes itself and the operator, nothing more.** The product
emits the organization and its `WebApplication`; the documentation emits the
organization and its `WebSite`. The site alone carries all four nodes. The
graph is locale-free and byte-identical across the four locales, and the
public job documents keep their single `JobPosting`.

**The documentation carries a byte-identical copy of the module**, pinned
by test, rather than a shared package: the documentation app takes no
workspace dependency by design, and its other contracts already arrive by
copy.

## Alternatives considered

- **Emit the graph unconditionally, as the site does.** The site has one
  origin; the product has many. Every self-hosted instance would name the
  official operator as its own, and the existing pin that a self-hosted
  instance's markup never carries the official origin would go red.
  Rejected.
- **An explicit "official instance" setting.** One flag would decide the
  branch, but it adds a production setting that, forgotten, silently drops
  the graph. The origin match needs no setting and cannot be forgotten.
- **Emit only on the anonymous landing page through its route `meta`.** It
  leaves the root layout untouched but misses every other anonymous
  entrance (sign-in, organization sign-in, the welcome page), which would
  have to be enumerated by hand. The root emits, and the path predicate
  that already scopes indexing excludes the public job documents.
- **A narrower organization node than the site's (name, legal name, contact
  only).** The same `@id` names the same entity; two transcriptions that
  disagree in key set give a reader a contradiction to resolve. The
  restriction that matters — no real-world identifiers — is kept by the
  forbidden-key walk, not by dropping public values the site already emits.
- **A shared package for the constants.** Cleaner in principle, but the
  documentation app's isolation (no workspace dependency, a Dockerfile that
  builds it alone) is a standing choice; a copy pinned by test keeps it.
- **Derive `sameAs` in the product repository.** The product cannot read
  the site's ledger, and the verification is the maintainer's work on the
  site. The product transcribes the result.
- **Keep the legal name in the tree as a data file.** The name is public on
  the site, but the public repository does not name its operator: the
  product is the same code for every deployment, and the official
  operator's identity belongs to the official deployments alone. The one
  value that names the operator therefore travels as deployment
  configuration, while everything the site publishes about the product
  itself stays in the module. Rejected.

## Consequences

- Development, pull-request and local instances never show the graph;
  verifying it locally means setting the public URL to the official origin.
- The official deployments — the product application and the documentation
  — carry the legal name as `MW_OFFICIAL_LEGAL_NAME`; the public repository
  does not. The documentation is generated statically, so it needs the
  variable at build; the product application reads it per request.
- Adding a verified profile to the site ledger, or changing any spelling
  there, is a two-repository change: the site's ledger and the product's
  constants module, whose identity tests fail on the docs copy until both
  copies move together.
- The product's job documents stay a `JobPosting`-only surface; a future
  page-level node (a `WebPage` per route) is a separate decision.
- Self-hosted operators who want their own organization in JSON-LD need a
  setting this decision does not provide.
