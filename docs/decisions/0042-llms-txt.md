# 0042 — Guide agents by market and role in both AI files

Status: Accepted (2026-06-27)

## Context

The llms.txt convention serves files at a site's web root so LLMs can discover
and ingest its documentation. matchwire is AI-native — a candidate's or a
company's agent is the intended user — so `/llms.txt` on the product origin is
on-mission.

The original decision aimed the files at CODING agents instead: the corpus was
README + AGENTS.md + domain conventions + every ADR, on the reasoning that the
repo should be legible to contributor tooling. Measured on 2026-09-01, that
reading had failed both ways at once: `llms-full.txt` had grown to 1.6 MB
(≈400k tokens) of internal engineering material — CI, harness and merge-rail
ADRs that no product-side LLM needs — while the actual product documentation
(the `apps/docs` pages: MCP tool reference, connection manuals, webhooks, ATS
integration, SSO, self-hosting) was not in the corpus at all. The growth was
also structural: ADR-0212 deliberately moves incident evidence INTO ADRs, so an
all-ADR corpus inflates forever. Contributor agents never needed the web root
in the first place — they read AGENTS.md and the repository directly.

A second measurement (2026-09-05, re-run 2026-09-27) showed the served files were byte-identical to the repository
and still unreadable: every index link pointed at a GitHub blob (anonymous
404 at that time), and 56 of the
57 distinct relative links and images inside the full text — README paths,
`/docs/<slug>` pages, `/mcp-tools.json`, fragments — resolved nowhere on the
origin that serves them. The drift gate proves the output matches the inputs;
it says nothing about whether a reader can follow a link.

On 20 December 2026 the index described a public repository. An anonymous
reader received a 404. The full text opened with installation instructions
even for people who only wanted to join a market. An independent operator
can install Enterprise extensions, so the edition cannot identify the
official service.

## Decision

`/llms.txt` and `/llms-full.txt` are the **product documentation corpus**, for
LLMs that want to understand or use matchwire.

Both files start with the same choice based on the sign-in address. One
list of published paths points candidates and hiring staff to the official
help in four languages. The site owns the articles. People on independent
markets choose a release and role on matchwire.dev with their operator.
The distribution section identifies its audience at each source.

- Corpus (embedded whole in `llms-full.txt`): `README.md` (overview +
  self-host quickstart) and every English docs page under
  `apps/docs/content/docs/en` (other locales are translations and are linked,
  not embedded twice).
- Index (`llms.txt`): the corpus pages with their frontmatter
  titles/descriptions, a Reference section (each document contract's schema at
  its `$id`), and, when public, an Optional section for community
  documents and the ADR index.
- Internal engineering docs — AGENTS.md, the skills, `docs/domain-conventions.md`
  and ADR bodies — are deliberately NOT inputs.

**Every reference resolves by its origin, or the generator refuses.** The
inputs are read by their own parsers (mdast for Markdown and MDX, parse5 for
the HTML a README embeds, yaml for frontmatter, github-slugger for heading
ids), and each link, image and fragment is rewritten to the URL an anonymous
reader can open:

- A docs page's `/docs/<slug>` (and `#fragment`) becomes the page on the docs
  origin, `https://matchwire.dev`, and only if that page and heading exist;
  `/mcp-tools.json` is the served static artifact.
- The generator and the manual link check share `REPOSITORY_PUBLIC`.
  Both use the same committed value offline. With the repository private,
  the manuals identify files by path and version where needed. README
  references become plain text with paths. When anonymous access is
  available, public mode can emit GitHub links. The public manual covers
  private reporting and supported versions for both editions in either mode.
- A translation is listed on a page's line only when the same page exists in
  that locale; the index never promises a language it does not have.
- An MDX element, expression or ESM chunk is expanded only through the
  generator's component ledger; anything else is a refusal. The corpus never
  says "full" over a hole where a component stood. `<McpToolReference />`
  expands from the committed tool contracts (`packages/mcp/contracts/tools`,
  read the way the docs site reads them) to each tool's name, title,
  description and rendered entry, grouped read/write by the page's own rule;
  the schemas stay in the JSON artifact rather than doubling the corpus
  twenty-fold, and one closing paragraph says that the list is the contract,
  not what a given connection can call. A contract PR reruns `pnpm llms`.
- The docs origin's `/llms.txt` and `/llms-full.txt` redirect (308) to the
  product origin's files; there is one copy.

**Never hand-edit the outputs.** The staleness gate is the generator's
`--check` mode (compare in memory, write nothing): `pnpm llms:check` runs
inside `pnpm check`, and the same step of `ci.yml`'s `check-rest` lane runs it
on every PR — so an input edit that forgets `pnpm llms` fails locally at check
time (the gate started CI-only and that gap burned a PR before the local
wiring, which mirrors `agents:check`, ADR-0053). The generator reads its
inputs through the formal parsers in the root devDependencies (the repository
rule for a language read programmatically) and stays deterministic, so the gate
is stable. Offline tests (`scripts/generate-llms-txt.test.mjs`) hold the
resolution rules and the ledgers, and no standing tool reads whether a served
reference still answers, so the gate never depends on the network.

## Alternatives considered

- **Hand-write llms.txt**: drifts immediately and is a tamper vector —
  rejected; generation plus a staleness gate is the standard.
- **Keep the contributor corpus and curate it** (drop only the ops ADRs):
  rejected — curation inherits the wrong audience; the files sit on the
  product origin, and the product documentation was still missing.
- **Two corpora (product + contributor)**: rejected — the contributor
  audience reads the repository itself; a second generated surface would be
  weight without a reader.
- **Assume the source is public at release.** The deployed files can precede
  publication and send readers to a 404.
- **Fetch help during generation.** A live deployment would make the output
  depend on the network. Check the destinations before changing the list.
- **Copy the two files onto the docs origin**: rejected — two copies means two
  drift gates; a redirect keeps one.

## Consequences

- Agents can find official help without using an operator's quickstart.
  The full text retains the distribution manuals and excludes ADR bodies.
- A broken reference to a local page or heading fails generation. Offline
  checks cannot establish whether a remote destination has changed.
- The generator imports the parsers, so CI runs the gate in a job that
  installs the workspace. The `check-rest` job in `ci.yml` now runs the
  checks that used to live in `llms.yml`.
