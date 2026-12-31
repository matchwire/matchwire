# @matchwire/docs

[Project](../../README.md) · [Apps](../README.md) · [Engineering documentation](../../docs/README.md)

[matchwire.dev](https://matchwire.dev) helps operators decide whether to
self-host Community for internal job postings or community hiring. Developers can explore the architecture,
MCP examples and versioned JSON Schemas. Candidates and hiring teams can
read the manuals for an existing market or join the
[official market](https://matchwire.ai/). The site uses Fumadocs on Next.js.
The repository's engineering guides and ADRs live separately under `docs/`.

## Preview

After installing repository dependencies:

```bash
pnpm --filter @matchwire/docs dev
```

Open `http://localhost:3000/docs`. To avoid another local service's port:

```bash
pnpm --filter @matchwire/docs dev --port 3002
```

`just dev` starts this server with the rest of the app, on a port derived per
checkout: `3000` in the main checkout, another in a linked worktree. `just urls`
prints it.

The docs do not need the product database or model keys. Lifecycle scripts
prepare references before development, building, type-checking, and testing.

## Edit content

Product manuals live in [content/docs/](content/docs/) under `en`, `ja`,
`zh-Hans`, and `zh-Hant`. Each language has the same manual pages. Add a new
page to all four trees and their navigation. Write manual links as
`/docs/<slug>` with the destination heading's actual fragment in that
language. The link component supplies the locale prefix. Mark links to
English material on GitHub in the translations. Useful starts:

- [Plan a market for employees or a community](content/docs/en/index.mdx)
- [Getting started](content/docs/en/getting-started.mdx) — the first-use guide, in all four locales
- [Connection manuals](content/docs/en/connect/index.mdx)
- [Self-hosting](content/docs/en/self-hosting.mdx)
- [Person webhooks](content/docs/en/person-webhooks.mdx)
- [MCP reference page](content/docs/en/mcp.mdx)

The [product canon](../../docs/product-canon.md) governs product claims,
actor permissions, and terminology in the manuals.

The pages follow CommonMark's emphasis rules, which print `**` as text when
the marker has a bracket or a parenthesis on its inner side and a letter on its
outer side — the usual shape in Japanese and Chinese prose. Write such an
emphasis as `<strong>…</strong>`;
[scripts/emphasis.test.mts](scripts/emphasis.test.mts) fails on a page whose
prose prints `**`.

Public search identities use `https://matchwire.dev`: English pages live under
`/docs`, and translations retain their locale prefix. Canonical URLs, reciprocal
language alternates, and [`/sitemap.xml`](https://matchwire.dev/sitemap.xml) come
from the same native MDX inventory, plus a page for each MCP tool in each language. The four homes
at `/`, `/ja`, `/zh-Hans` and `/zh-Hant` link to their native manual indexes.
Each home has its own canonical and links to all four languages. The sitemap
and page versions exclude those homes, aliases, search/API routes, and
schema snapshots. It omits `lastmod` because reliable per-page modification
timestamps are not available. The root [`/robots.txt`](https://matchwire.dev/robots.txt)
advertises this sitemap without adding crawler restrictions. Search-property
submission remains a separate operational step; generating the sitemap does not
register the site.

### Link to current manual sections

The site builds only current pages. Removed paths return 404. A missing
heading leaves the reader on the requested page. Readers can open
[Previous versions](content/docs/en/previous-versions.mdx) from the manual
to learn why a procedure moved or ended.

The switcher loads the [heading table](lib/translated-headings.json)
only on a language change. Pair the rendered IDs for the same
task in English, Japanese, Simplified Chinese and Traditional Chinese order.
Do not infer equivalence from position. The switcher carries search and source parameters and
leaves out invitation and credential fields.

## Generated references

| Input                                          | Sync script                  | Output                                                                    |
| ---------------------------------------------- | ---------------------------- | ------------------------------------------------------------------------- |
| `packages/mcp/contracts/tools/*.v<major>.json` | `scripts/sync-mcp-tools.mjs` | Tool index, tool pages, `/mcp-tools.json`                                 |
| `packages/schema/contracts/*.schema.json`      | `scripts/sync-contracts.mjs` | Document list on the MCP page and JSON under `/schema/<contract>/<major>` |

If a schema URI returns 404, see [Read an old document](../../packages/schema/README.md#read-an-old-document)
to identify the contract and learn how to get its schema.

Edit the source contracts and regenerate them in their owning packages.
Do not patch the copies in this app. The scripts run automatically through
the `predev`, `prebuild`, `pretypecheck`, and `pretest` hooks.
The tests read the copies and never remake them: to run one test file in a
checkout that has none, first run `pnpm --filter @matchwire/docs sync:contracts`
and `pnpm --filter @matchwire/docs sync:mcp-tools`.

Each MCP index and its tool pages use the same titles and descriptions.
English comes from the contracts. For Japanese and both Chinese variants,
edit `lib/translations/mcp-<locale>.json` by tool name. Edit group headings,
marks and navigation in [mcp-labels.json](lib/translations/mcp-labels.json).

When a contract changes, run `pnpm --filter @matchwire/docs sync:mcp-tools`
and compare the changed entries in `mcp-tools.json` with all three translations.
Add or remove the corresponding keys. Translate every condition, limit,
example and consequence. Keep identifiers, argument names and literal values
intact. After review, set each entry's `source` to the SHA-256 of the UTF-8
bytes of `JSON.stringify([title, description])` from the English contract.
From `apps/docs`, print those hashes with

```sh
node --input-type=module -e 'import { sourceDigest } from "./lib/mcp-translations.ts"; import data from "./mcp-tools.json" with { type: "json" }; for (const tool of data.tools) console.log(tool.name, sourceDigest(tool))'
```

Run `pnpm --filter @matchwire/docs test` to verify the catalogs and all
generated pages. Schema blocks and `/mcp-tools.json` retain the wire format.

A new source directory outside `apps/docs` also needs a watch pattern in
`railway/docs.json` and `railway/prod/docs.json`, or a change to it alone does
not deploy the site. `scripts/railway-watch-patterns.test.mjs` at the
repository root finds the read from the `../` path the script spells and is
red until the pattern is there. A `workspace:` dependency in `package.json`
makes the test red too, until the package's directory is watched and the
test's pins of what the docs site is built from are updated.

`.source` is generated too, by `fumadocs-mdx`, and git ignores it;
`lib/source.ts` reads it as `@/.source/server`. The `build` and `typecheck`
scripts run `fumadocs-mdx` to its end before `next build` or `tsc` starts.
`createMDX()` in `next.config.mjs` also writes `.source` but does not wait for
it, so a `next build` started without the files can fail with
`Can't resolve '@/.source/server'`. `scripts/build-script.test.mts` holds the
order.

Both AI files start with the [official help directory](lib/official-help.json)
for matchwire.ai and a guide to choosing a release and role on independent
markets. The full
text includes the distribution README, English manuals, each tool's name,
title and description and links to every document major. The short index
links to translations and the highest major of each document. Source
paths require access. The public manual explains how to report problems
privately for Community and Enterprise.

[Regenerate both files](../../docs/rules/readmes-and-llms.md) after an edit.

## Validate

```bash
pnpm --filter @matchwire/docs typecheck
pnpm --filter @matchwire/docs build
pnpm --filter @matchwire/docs test
pnpm llms:check
```

`test` builds first, then runs unit and browser checks. Each route/browser
check owns its server process group and reaps it on completion, failure,
SIGINT or SIGTERM, including descendants after the server exits. This cannot
cover SIGKILL, machine loss, or descendants that leave the owned group. A unit
check that waits on a server it started ends that wait itself — thirty seconds
of silence on one request, two minutes for the listening line — failing with
what it waited for and ending the server
([scripts/test-server.mts](scripts/test-server.mts)); a test that waits
anywhere else is ended by the unit lane's ten-minute `--test-timeout`, which
names the test only. A unit check that holds that no request wrote a line
compares the server's stdout without the one line the start writes late —
the MDX plugin's `[MDX] generated files in …`, which can land after the
listening line or after the first answer — and one check holds that the real
start still writes that line. Its browser scripts
validate the site's locale behavior and what a page load delivers; they are separate from the product app's
[web-e2e suite](../web-e2e/README.md). Every page also carries one JSON-LD
script naming this documentation and the operator under the same `@id`s the
marketing site uses; its constants in
[lib/official-entity.ts](lib/official-entity.ts) are a byte-identical copy of
the product app's module, pinned by test (`docs/decisions/0244`). The operator's
legal name is not among the constants: the official build supplies it as
`MW_OFFICIAL_LEGAL_NAME` at `next build` (the pages are generated statically),
and a build without it carries the organization node without `legalName`.
The route lane compares every source identity against parsed HTML and sitemap
XML, follows each advertised URL to a native 200 response, and checks sitemap
URL/byte limits. It checks that localized homes and indexes serve 200 on both
the first and repeat requests. A query or preview host cannot change the
page identity.

`build` and `pnpm dev` end the same way in a coding agent's shell as in a
person's (`docs/decisions/0236`). [next.config.mjs](next.config.mjs) switches
off the settings by which Next writes instruction files for a coding agent,
stops a command to instruct one, or opens an endpoint for one to connect to:
the files `next dev` would write into this directory; the stop `next build`
and the development server would make, to print an upgrade instruction, while
the installed Next has an advisory; and the development server's MCP endpoint
(`/_next/mcp`), with the log file under `.next/dev/logs` that Next keeps
beside it.
[scripts/agent-surfaces.test.mts](scripts/agent-surfaces.test.mts) counts
the settings that name an agent or MCP out of the schema Next checks a config
against and holds where each one stands, so a release that adds one fails
until it is placed; it reads the config and does not start the server. An
advisory against Next arrives as Renovate's pull request instead.

### What a page load delivers

A page load delivers the script that page uses and nothing for pages the reader
has not asked for. Three rules hold that, and
[scripts/delivery-browser.mts](scripts/delivery-browser.mts) checks them against
the production build in a real browser. It counts prefetches and script bytes at
desktop and mobile widths:

- **Prefetch starts on intent.** Links between docs pages use
  [components/intent-link.tsx](components/intent-link.tsx), handed to Fumadocs as
  the provider's link component. A link that is merely on screen fetches
  nothing; the first hover, keyboard focus or touch starts that link's prefetch.
  The document list links directly to the JSON files with plain anchors.
- **Each MCP tool has its own page.** `/docs/mcp` is an index of every tool's
  name, Read/Write mark, title and description; each row keeps the tool's name
  as its `id` and links to `/docs/mcp/<name>` in the same language
  ([components/mcp-tool-page.tsx](components/mcp-tool-page.tsx)),
  which prints that tool's input and output schemas. A server component's
  output arrives twice, as HTML and as the payload React hydrates from, so
  the one page with every tool's schemas weighed 656,636 compressed bytes. The
  tool pages are in the sitemap but not in the sidebar or site search, which
  every page carries.
- **Search loads on first open.** The provider sets `search.preload` to `false`,
  so the dialog's script arrives when the reader presses the search button or
  the shortcut.

The script budget is `SCRIPT_BUDGET_BYTES` in that browser script: 250,000
compressed bytes per page load, against a measured 225,962. When the measured
load changes, set the budget to 1.1 times the measurement rounded up to the
next 5,000, and never above 300,000.

The following budgets bound the compressed HTML documents of the MCP reference.
`INDEX_DOCUMENT_BUDGET_BYTES` allows 125,000 for `/docs/mcp` against a measured
113,333. `TRANSLATED_INDEX_DOCUMENT_BUDGET_BYTES` allows 130,000 for each
translated index against a measured peak of 115,805 in Japanese.
`TOOL_PAGE_DOCUMENT_BUDGET_BYTES` allows 75,000 for the largest tool
page against a measured 67,810 in Japanese. The script finds the largest tool page by
compressing every one in every language. Apply the same rounding rule.
The maximum is 150,000 for an index and 100,000 for a detail page.

At a width that shows the table of contents, the article does not move while
the page loads. Fumadocs sizes that column from an element rendered after the
article, so a page that arrives in several chunks used to be painted without
the column and shift sideways once it arrived.
[components/toc-column-mark.tsx](components/toc-column-mark.tsx) sets the
column ahead of the article on every page that has one, and the browser script
loads the MCP pages on a slow line and requires a layout shift of 0. The search
button's shortcut hint is the provider's own
([components/docs-root-provider.tsx](components/docs-root-provider.tsx)):
Fumadocs's default swaps "⌘" for the wider "Ctrl" after hydration on Windows
and Linux, which moved the hint on every page there, so the hint reserves the
wider label's width from the first paint.

A page with that mark is not painted until the mark has been parsed, in a
browser that knows `rel="expect"`; others paint as before. A browser
paints whatever has arrived when its turn comes, and on a slow device that
turn comes with the sidebar half delivered: its logo, the search button's
parts and the language switch were each drawn short and moved a few pixels
when the rest arrived, which the slow-line check read as a shift of
0.00001 to 0.0005. The mark renders
`<link rel="expect" blocking="render">` naming itself, so the header and the
sidebar are drawn whole or not at all; the article below it still arrives and
paints in pieces. The browser script reads the order from the served HTML on
every run: one such link in the head, the element it names after the sidebar
and ahead of the article, and no such link on a page without the mark, where
it would hold the paint until the whole document is in. When the slow-line
check goes red it prints each shift with the element that moved and its
rectangle before and after.

### Deployment indexing

`MW_DEPLOYMENT_ENV=development` adds `X-Robots-Tag: noindex` to every response,
including assets, XML, redirects and errors. `production` keeps public indexing.
A nonempty `RAILWAY_ENVIRONMENT_NAME` other than `production` always excludes
indexing, even when a PR inherits the production value. Unknown nonempty explicit
values exclude indexing; missing/empty values exclude only in development mode
and otherwise preserve existing production and self-hosted behavior.

The Node server in `server.mts` applies this rule before Next handles the
request, including its early URL-normalization redirects. `pnpm dev` and
`pnpm start` both use that entry point; `--port`/`--hostname` are supported,
the port falling back to `MW_DOCS_PORT`, then `PORT`, then `3000`, and the
server prints `[docs] listening on http://<host>:<port>`
once it is ready. `--port 0` lets the kernel choose the port: that listener
opens before Next is prepared, answers `503` until it is, and the printed
line is where the test lanes read the number (`docs/decisions/0178`). `pnpm dev`
opens its listener that early on every port, so a taken port ends it at once,
before Next and its file watches start. When the
server cannot listen (the port is taken, the address is not usable), it writes
`[docs] cannot listen on http://<host>:<port>: <reason>` to stderr and exits
with code 1. Deployment identity is read at runtime, so the same production
build can be served under either policy without rebuilding. The Docker image
copies the full app and dependencies; it does not use Next standalone output,
which cannot trace a custom server. Authentication is unchanged and canonical,
language alternates and sitemap entries keep their production origins.

`server.mts` also answers `GET /api/health` itself, before Next:
`{"status":"ok","commit":…}`, where `commit` is the full SHA the process was
deployed from (`MW_DEPLOYED_COMMIT`, else Railway's `RAILWAY_GIT_COMMIT_SHA`) or
`null`. It is read at startup, never at build time, and the answer is
`private, no-store` and noindex in production too; it is not in the sitemap.
The rule is in the [crawler policy](../../docs/crawler-policy.md#deployed-commit).

### Request bodies

Nothing this host serves reads a request body, so the production server
refuses one before anything else it would answer, Next included
([lib/request-body-gate.ts](lib/request-body-gate.ts), `docs/decisions/0254`).
A request that carries a `Transfer-Encoding` header, or a `Content-Length`
that is not zero, is answered `413` with no body on its head alone, whatever
its method and path; the answer carries `X-Robots-Tag: noindex` where the
deployment's other answers do, and nothing is logged. The connection is not
closed at once: what the client is still sending is read and dropped for five
seconds from the refusal and at most 8 MiB, then the connection is closed. A
client that sent `Expect: 100-continue` is refused without being told to
continue. A head that states both a length and a `Transfer-Encoding` is
refused earlier, with `400`, by Node's own parser. The gate changes no answer
to a request without a body; which of those Next is handed is the next
section's. `pnpm dev` has no such gate: Next's
development endpoints read bodies.

### What Next is handed

The production server hands Next a request only when its target is a path
and its method is `GET` or `HEAD`, and hands it without `Range`, `If-Match`,
`If-Unmodified-Since` and `x-middleware-prefetch` ([lib/next-handoff.ts](lib/next-handoff.ts),
`docs/decisions/0259`). A target that does not begin with `/` — an absolute
URL, `*` — is answered `400`. So is a path whose percent escapes do not read
— a `%` without two hex digits after it, or bytes that are not UTF-8, such as
`/docs/%ZZ` — which Next answered `500`; the path is what stands before the
first `?` or `#`, and what follows it is not read. So is a path that is not
one of the build's output names as it is spelled and is one once decoded —
`/%5Blang%5D` for the page shape `/[lang]`, `/%72obots.txt` for
`/robots.txt` — which Next tried again and again, answered `500` and wrote
to stderr. So is a path that asks, as it is spelled, for an output Next
added itself — its "not found" and failure pages, which the build names
`/_not-found`, `/_global-error`, `/404` and `/500`: Next served each as a
page, `/_global-error` with a `500` and all four with
`s-maxage=31536000`. The page Next shows when the server does fail is the
build's, as before. The path compared is the path with its dot segments
taken out as the URL standard reads them (`/./%5Blang%5D`) — the one
reading here that is not taken from Next, which reads them with the
runtime's parser — and then as Next's readings leave it: out of the data
route's wrapper (`/_next/data/<build id>/%5Blang%5D.json`) and the `/index` Next
takes off a path inside it (`/_next/data/<build id>/index/404.json`). For
Next's own names one flight suffix is then taken off (`/404.rsc`), and no
more. For a name spelled through an escape, the suffixes Next takes off
late are taken off one at a time until none is left — the suffix of a
segment prefetch (`.segments/<segment>.segment.rsc`) or else one `.rsc` —
and the path is refused if any form on the way spells a name:
`/%5Blang%5D/docs/%5B%5B...slug%5D%5D.segments/_tree.segment.rsc` and
`/%5Blang%5D/docs/%5B%5B...slug%5D%5D.rsc.rsc.rsc` are `400`; Next
answered the first `500` with a line. A name as it is
spelled is still Next's under them (`/docs.segments/_tree.segment.rsc`).
The server reads the names once at startup
([lib/build-names.ts](lib/build-names.ts)): the values of
`.next/app-path-routes-manifest.json` and the keys of
`.next/server/pages-manifest.json`, names only. Next's own are told from
the rest by the name, with no list: every key of the pages manifest (the
app has no `pages/`), and each value of the app route manifest with a
segment that begins with `_` (an app folder named so is private). A
`pages/` directory or an app folder named `%5F…` starts by changing that
decision. A production server whose
build does not give the names writes one line and does not start. A method other than `GET`
or `HEAD` is answered `405` with `Allow: GET, HEAD`; so a
body-less `POST` to a page gets no page, and `OPTIONS` is `405` on every
path — a page, a route handler, a file. These answers have no body, carry
`X-Robots-Tag: noindex` where the deployment's other answers do, and log
nothing. They stand immediately before Next: `/api/health`, the key file and
the other targets the server answers itself keep their own answer for each
method, and a stated body is still `413` first. Next wrote a line to stderr
for each of these requests except the unreadable path, Next's own names and `OPTIONS` — with the target or a
header's value in it for some, printed by Next's own request handler — and
the server has no other log a caller can reach. When an error leaves Next's handler, the server writes `[docs] Next threw <name> [<code>]` and the frames of the
stack: never the error's message, its other properties or its cause, which
Next words from the request.
[scripts/next-handoff.test.mts](scripts/next-handoff.test.mts) walks every
method Node parses against the real server, spells every name the build has
through escapes — as it is, behind a dot segment and inside the data route's
wrapper — asks for every name Next added, as it is spelled and behind each
of those readings, the wrapper's `/index` and the flight suffix, asks some
four thousand requests put together around those names without the
server's reading of a path, following each to where it ends — none is a
`500` or a 404 with a shared lifetime — does the same around every
spelling of the names the app made, before the late suffixes and under the
headers Next's router sends, and asks for a thousand targets
made from escapes that read, escapes that do not, spellings of names, Next's
own names, dot segments, the wrapper and the suffix: none
is `500`, and `400`
falls exactly on the unreadable paths, the names spelled through an
escape and Next's own names. The server takes a path's dot segments out as
the URL standard reads them; Next reads the path with the runtime's own
parser, and the one in Node 22 (22.23.1 was the one asked) leaves a dot
segment in place behind a segment that begins with a dot (`/a/.b/..`). The
same file asks some two thousand requests on the production deployment around the
names, pages and files — half of that shape, half a control without the
leading dot — each beside the path the standard reads: a request whose dot segment the runtime's parser took out ends as
that path does, one whose dot segment it left ends that way or in the
build's 404, and a walk of the same shape towards files on disk that are
no page arrives at none. [scripts/build-names.test.mts](scripts/build-names.test.mts) starts
the server over builds whose names do not read, and holds the names taken
for Next's own against the ones no file under `app/` answers. `pnpm dev` refuses nothing, takes no header out
and reads no names: Next's development endpoints are asked with `POST`. A route that needs
another method — `OPTIONS` for a browser's preflight included — or one of those headers starts by changing that decision.

Those headers are taken out of a request immediately before Next, however
they are cased, and the request is not refused. The first three are the
ones a file's sender refuses over. The files Next sends from disk — the build's
under `/_next/static`, and what `public/` holds, `/mcp-tools.json` — were
answered `500` for a `Range` the file does not hold, an `If-Match` that
names another version or an `If-Unmodified-Since` earlier than the file,
and for `OPTIONS`: Next settles on `416`, `412` or `405`, has no page to
draw it with, and answers `500` without a line. Without the headers the
answer is `200` and the whole file — also for a range the file holds, which
was `206` — and the answer still says `Accept-Ranges: bytes`. `If-None-Match`
and `If-Modified-Since` are handed on, so a file that has not changed is
still `304`; so is `If-Range`. Pages, route handlers and metadata files read
none of those three and answer as before. What Next answers under those two
conditions stands, for a path with no page too (Unknown paths, below).
[scripts/disk-files.test.mts](scripts/disk-files.test.mts) walks
`.next/static` and `public/`, asks for every file with `GET`, `HEAD` and
`OPTIONS` under some thirty forms of those headers — as it is named, with a
character of its name escaped, behind a dot segment, inside the data
route's wrapper and before the flight suffix — and holds that none is a
`500`, that every `OPTIONS` is `405` and every other answer `200` or `304`,
and that nothing was logged.

`x-middleware-prefetch` is the header the pages router's client sends to
fetch a page's data ahead. Next answered it early, with `200` and the two
bytes `{}`, on every path that has the form of a route with a parameter: a
path with no page, a page, a language's home, a route handler's unknown
value. No page of this site sends it, so it is taken out, and a request
that carries it gets what the path gets without it. The headers a browser's
router does send — `rsc`, `next-router-prefetch`,
`next-router-segment-prefetch`, `next-router-state-tree`, `next-url` — are
handed on, and so is every other header Next reads: a name goes on the list
when an answer was measured to change over it.
[scripts/unknown-path-answers.test.mts](scripts/unknown-path-answers.test.mts)
holds the answers under that header (below), and
[scripts/delivery-browser.mts](scripts/delivery-browser.mts) reads every
request the pages make in a browser and holds that none carries it — and
that a browser made to add it to every request still loads a page,
prefetches a touched link and moves on a press.

### Notices of third-party code

The build writes `public/third-party-notices.txt`, and the server answers it
at `/third-party-notices.txt`. It holds the licence and notice texts of the
third-party code in the scripts and the stylesheet a page load delivers,
unchanged
([ADR-0276](../../docs/decisions/0276-each-browser-build-carries-the-notices-of-the-third-party-code-it-ships.md)).
Git ignores the file.

Next writes no list of the modules it bundles, so `build` sets
`MW_DOCS_NOTICES_SOURCE_MAPS=1` for `next build`, which makes
[next.config.mjs](next.config.mjs) turn browser source maps on, and the last
step of `build`, [scripts/third-party-notices.mts](scripts/third-party-notices.mts),
reads the sources they name. A `next build` started any other way writes no
browser map. The step adds the packages [app/global.css](app/global.css)
imports by name and those their stylesheets import in turn. A package that
reaches the stylesheet only through a script a stylesheet plugs in is named in
the step's `STYLESHEET_PLUGIN_PACKAGES`; add one there when a preset gains
such a plugin.

Having read the sources, the step deletes every map under `.next/static` and
cuts the comment that names one from the end of each file there. It then walks
`.next/static` again and fails the build if a map or such a comment is left,
so the site never publishes a source map. Only then does it write the file, so
a build that stops for a missing text has already lost its maps. Keep the step
last in `build`.

[lib/third-party-notices-text.ts](lib/third-party-notices-text.ts) is a
byte-identical copy of the product app's module, pinned by
[scripts/third-party-notices.test.mts](scripts/third-party-notices.test.mts).
Edit the original in `apps/web` and copy it here. The same test asks the real
server for the file and walks `.next/static` and `public/` for maps. It also
reads the served file into its sections and fails when one that declares the
Apache License 2.0 lacks the terms of that licence.

The build stops when a bundled package ships no licence file and
[third-party-notices/supplements.json](third-party-notices/supplements.json)
names no text for it. Add one as
[the product app's README](../web/README.md#notices-of-third-party-code)
describes, in this app's [third-party-notices/](third-party-notices/).

A bundled package that declares the Apache License 2.0 and ships only the
short notice of it gets the licence text after its own file. `zbsearch`, the
search library, is such a package. The text is
[third-party-notices/Apache-2.0.txt](third-party-notices/Apache-2.0.txt), the
same bytes as the product app's file, and
[the product app's README](../web/README.md#notices-of-third-party-code)
describes the rule.

### Disk and log

The production server writes nothing to disk to answer a request, and Next's
cache and image endpoint write no line about the path they were asked for
(`docs/decisions/0256`). Two settings in [next.config.mjs](next.config.mjs) do it. Next keeps its
cache of rendered and served pages in memory only
(`experimental.isrFlushToDisk: false`): left on, a built page is copied
under `.next/server/route-cache` the first time it is served, a page rendered
for a request leaves several files there named after its path, and a name
that cannot be a file is written to stderr instead. Image optimisation is declared unused
(`images.unoptimized: true`), so `/_next/image` fetches nothing and logs
nothing whatever its `url`; an image added to a page is served as the file it
is. Neither setting changes another answer.
[scripts/request-writes-nothing.test.mts](scripts/request-writes-nothing.test.mts)
asks a real server for unknown paths under every page shape of the build's
route manifest, built pages, names that cannot be a file and the image
endpoint, and holds that the files under `.next` and both streams are
unchanged over those requests, and over the requests Next is not handed
(above). `pnpm dev` writes under `.next/dev` as before. A page that needs
its rendered output on disk, or optimised images, starts by changing that
decision.

### Unknown paths

A path the build has no page for is not rendered: whatever its shape, the
answer is the one 404 the build made — the same bytes for every name, the
path nowhere in them, and a `Cache-Control` that refuses storage, so no
shared cache keeps "not found" for a path that may get a page later
(`docs/decisions/0258`). The language layout
([app/[lang]/layout.tsx](app/[lang]/layout.tsx)) closes its parameter with
`dynamicParams = false`, which closes every page under it; the pages that
list their own values say the same. A page shape added outside that layout
closes its parameters itself.
[scripts/unknown-path-answers.test.mts](scripts/unknown-path-answers.test.mts)
walks `app/` for every route shape with a parameter, checks the walk against
the build's route manifest, and asks a real server for an unknown value in
each parameter of each page shape, the default language's spellings, the
root, a `.rsc` spelling and `HEAD`: every answer is the build's 404 with no
shared lifetime, and the pages that exist are still pages. A path whose
percent escapes do not read is not among them, nor is one that names an
output of the build only once decoded, nor one that asks for Next's own
"not found" or failure page by its name (`/404`, `/_not-found`): all three
are refused with `400` before Next (above), and the test follows the paths
near those names to where they end — none is a failure, and none is a 404
with a shared lifetime. With `x-middleware-prefetch`, in several casings and values, every
unknown path of every shape — and every page, redirect, metadata file,
handler and file asked — has the status, `Cache-Control`, `Location` and
bytes it has without it. And a sweep of request headers Next reads,
some eighty sets of them over unknown paths of every shape and of none,
follows each request to where it ends under the same headers: a `404` with
no shared lifetime and without the path in it, and for a set that does not
ask for a page's data (`rsc`) the same bytes as with no header. The sweep
uses nothing of the server's own reading. A request for a page's data is
sent on by Next once, to the same path under a query it computes, and
answered `404` there — an unknown tool's path included, which the sweep
names with and without a language's prefix, since no route shape of its
own leads the walk to it. One way of asking makes an unknown
path something other than `404`: `If-None-Match` with `*` or with the
`ETag` of the build's 404 — and no `If-Modified-Since` or
`Cache-Control: no-cache` beside it — is answered `304` by Next, with no
body, the 404's `Cache-Control` and nothing of the path. Next compares the
validator without looking at the status it settled on; the server leaves
that answer as it is (`docs/decisions/0259`), since only a caller that
states the condition itself gets it — the 404 refuses storage, so a browser
that honours that holds no `ETag` for it. The root of a language other than the default
(`/ja`) is `304` the same way, in place of its `200`. The test holds both as
they are: `304` exactly where the answer has an `ETag` and the condition
matches it, the answer without the condition everywhere else, and the
count of `304`s, so a Next release that stops turns it red. The shared [404 page](app/global-not-found.tsx) offers a link home in each language even without JavaScript. `pnpm dev` renders on demand as before.

### IndexNow key and page versions

`MW_DOCS_INDEXNOW_KEY` is this host's IndexNow key: a value treated as a
secret, 8 to 128 characters of `a-z`, `A-Z`, `0-9` and `-` and never the
value `indexnow-key`, read at startup and trimmed. Generate it
(`openssl rand -hex 16`). On a production deployment `server.mts` answers
`/<key>.txt` itself, before Next, with the key alone as
`text/plain; charset=utf-8` for GET and HEAD and `405` for any other method,
`noindex` and `private, no-store`. The request target is compared byte for
byte as it was sent, up to its query, so no other spelling is the file.
`/indexnow-key.txt` is `404` with no body on every deployment, whatever the
value and the method. Outside production, without the variable, or with a
value no host may serve, there is no key file; such a value is reported once
at startup by the variable's name, never by the value. A server that holds a
key also answers `404` with no body, itself, to every other request whose
target carries the key (path or query; as sent, percent-encoded, or split by
a tab or newline a URL parser removes — the exact search and its limits are in
the [crawler policy](../../docs/crawler-policy.md#change-notifications)): Next
is handed no target that carries the key, whatever it would do with the path. Hand the job that notifies IndexNow the
same value (the release workflow's `MW_DOCS_INDEXNOW_KEY` secret), and replace
a key that was ever served at `/indexnow-key.txt`: anyone could read it
there. The app's `MW_INDEXNOW_KEY` is another host's key and is not read
here. The wire rules in
[lib/indexnow.ts](lib/indexnow.ts) are a byte-identical copy of
`packages/schema/src/boundary/indexnow.ts`, pinned by test.

`GET /api/page-versions` lists every sitemap URL with the version of its page,
as `{"origin":…,"pages":{"<canonical URL>":"<64 hex characters>"}}`. It is
generated at build from the same page table as the sitemap and is `noindex` in
every environment. A version is a SHA-256 over what the page's body is written
from and nothing else ([lib/page-versions.ts](lib/page-versions.ts)): the MDX
file's bytes and, for the MCP index, the group headings, tool names, translated
titles, descriptions, marks and proposal note, plus the names, majors and
IDs of the listed document schemas. A tool page uses its own name, title,
description, mark, schemas and labels. A change to shared
layout or components, or a translation appearing beside a page, leaves the
page's version alone. An MDX component that draws generated content into a
body must be declared in `GENERATED_BODY_INPUTS` with what it draws from; the
test lane fails when `mdx-components.tsx` adds one that is not.

The production release checks the key file and reads the page versions to
tell IndexNow which pages changed; the
[crawler policy](../../docs/crawler-policy.md#change-notifications) describes
that run. A docs host without `MW_DOCS_INDEXNOW_KEY` is never announced.

The shared [crawler policy](../../docs/crawler-policy.md) owns the host/crawler
inventory and delivery verification; this app owns its robots, sitemap and
runtime environment boundary.
