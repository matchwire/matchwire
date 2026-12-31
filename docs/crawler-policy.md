# Crawler delivery policy

This is the shared operational inventory for the public site, app and docs.
The release/search maintainer owns this inventory; each repository owner owns
the implementation and tests linked below. Change the inventory alongside a
delivery change. Crawl permission, indexing, authentication, model training and
search-provider management settings are separate controls. No crawler-specific
access or new training decision is introduced here.

## Hosts and environments

| Host/service                                      | Production                                                                                                                                      | Development                                            | Owned PR preview                                                                | Robots / sitemap owner                                                                               |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `matchwire.ai` / site                             | Public HTML/assets, no environment noindex; `/content-manifest.json` and the IndexNow key file are noindex everywhere                           | Environment noindex on all responses                   | Environment noindex, including 401 when Basic auth is configured                | [Site robots](https://matchwire.ai/robots.txt) allows `/` for every crawler and lists `/sitemap.xml` |
| `matchwire.dev` / docs                            | Public HTML/assets/schema/sitemap, no environment noindex; `/api/health`, `/api/page-versions` and the IndexNow key file are noindex everywhere | Environment noindex on all responses                   | Public preview, no Basic-auth requirement; environment noindex on all responses | [docs robots](../apps/docs/app/robots.txt): Sitemap-only, docs `/sitemap.xml`                        |
| `app.matchwire.ai` / web, self-host/community web | Only eligible public job documents/list and jobs sitemap XML can be indexed; private responses and errors retain noindex/no-store               | Environment noindex; private responses retain no-store | Environment noindex plus existing Basic-auth gate                               | [app robots](../apps/web/app/routes/robots.tsx): Sitemap-only, app `/sitemap-jobs.xml`               |

Two app resources keep the cache lifetime their route declares, each for its
successful GET only: the rest catalog of a sign-up entrance
(`/api/i18n/<locale>/<version>`), public copy that is the same for every
visitor at an address naming its content, and a link row's icon
(`/api/favicon`), answered to a signed-in person as `private` with
`Vary: Cookie`, so only that person's browser keeps it and reuses it only
while it sends the same cookies. Both carry noindex like every private
response.

App static assets keep their existing static-server cache/indexing behavior;
the app environment middleware covers HTML/resource/data/error responses, not
that static server. The probe checks app asset reachability and MIME without
requiring environment noindex. Site/docs environment coverage includes assets.

All rows keep current robots defaults for public pages, assets and private
paths. Robots is not a security boundary: no Disallow is added for private
paths or previews, so a compliant crawler can still see a response's noindex
when it can access it. Robots itself is a private/no-store app resource, not
a fifth public indexing exception. It reads no session or database. GET/HEAD
return text; mutation methods reaching the handler return 405 with
`Allow: GET, HEAD`. Existing outer Basic/content-type gates still refuse with
401/415 first; framework OPTIONS handling is unchanged.

`MW_DEPLOYMENT_ENV=development` excludes indexing; `production` permits the
existing production policy. A nonempty `RAILWAY_ENVIRONMENT_NAME` other than
`production` overrides even an inherited production value. Unknown nonempty
deployment values exclude indexing. Missing/empty values exclude in development
mode and preserve existing production/self-host behavior; do not treat that
fallback as proof that a hosted environment is configured correctly. A Railway
project's default environment is also named `production`, so the name alone
does not distinguish development from production.

Aliases, Host/Forwarded headers and query parameters do not select the
deployment policy. Site/docs canonical, alternate and sitemap origins stay
canonical; app discovery uses the existing `MW_PUBLIC_WEB_URL` public-origin
contract, falling back to the request origin only when not configured. Each
host advertises its own deployed sitemap: no cross-host index or duplicate
jobs feed is added to the site. Registration/submission to search engines is
separate from HTTP discovery.

## Change notifications

Discovery waits for a crawler to come back; a notification asks it to. Two
hosts are notified from this repository, each with its own key, its own
receipts and no effect on the other: the app host when a public job URL
appears, changes or stops being public, and the docs host when a documentation
page does (below). Nothing else is notified from here; the site host is
notified by its own repository (the last part of this section).
The worker's `publication:deliver` task owns the sending
([packages/jobs](../packages/jobs/README.md)): it announces only
`<MW_PUBLIC_WEB_URL origin>/public/jobs/<id>`, only after one anonymous GET
showed the page in the state it announces (200 without `noindex` for an
update; 404, 410, or 200 with `noindex` for a removal), and only from a
deployment the rules above call production — a deployment that answers
`noindex` invites no crawler. A notification is a request to fetch a URL
again; it changes nothing about crawl permission, indexing or what a response
carries, and an accepted notification is not an indexed page.

There are two destinations, each with its own configuration, its own receipts
and no effect on the other. Google's Indexing API is told only about job
pages that carry JobPosting structured data (`URL_UPDATED`) and about any job
URL that stopped being public (`URL_DELETED`), within the day's allowance; it
needs a service account's key in the worker's `MW_GOOGLE_INDEXING_CREDENTIALS`
and an owner grant for that account in Search Console, and without the key
nothing is sent to it. IndexNow is told of every public job URL that
appeared, changed or went away. The app's key, `MW_INDEXNOW_KEY`, is a value
treated as a secret, and its key file is named after it: the production app
serves the key as plain text at `/<key>.txt`
([route](../apps/web/app/routes/indexnow-key.tsx)) and nowhere else, so
someone who does not hold the key can read neither the key nor where it is
served. The path is compared with the key byte for byte: another case, a
trailing slash or a percent-encoded spelling is not the file, and the
production server answers 404 itself, before the app, to a request target
that only resolves to a root `<name>.txt` (`/a/../<key>.txt`, a `\` for a
`/`), so the file has exactly one spelling — the one every record of a
request is known to replace. Everything else
that route takes — any other root `<name>.txt` no route or static file
answers, and `/indexnow-key.txt` whatever value is set — is a 404 with no
body, and so is the key's own file outside production (development, a PR
preview), with no key, or with a value no host may serve: one that is not 8
to 128 letters, digits and `-`, or the value `indexnow-key`, which is never
treated as a key. Like robots the file is a private/no-store resource that
reads no session or database and answers GET/HEAD; a mutation gets 405 where
the key file is and 404 anywhere else, behind the same outer gates that refuse
first — the form-content-type gate lets every method through to this route,
as it does to the catch-all, so no 415 hints at a file that is not there. The
worker names `<origin>/<key>.txt` as `keyLocation` in every
submission; with no key it sends nothing, and with a value no host may serve
it is misconfigured. The key appears in the submission's body and nowhere
else: the access log writes the route's shape (`/:indexNowKey.txt`), the URL
on an error-monitoring event has the file's name replaced the same way
(ADR-0020), and no receipt, log line or `publication-deliveries` output
carries it. A key that was once served at the fixed `/indexnow-key.txt` was
readable by anyone and is replaced. A key and its receipts belong to one
host: the site and the docs take their own, each a secret served the same
way, and the wire rules they share are
[packages/schema/src/boundary/indexnow.ts](../packages/schema/src/boundary/indexnow.ts).

The docs host serves its own key file and the version of each of its pages.
Its key, `MW_DOCS_INDEXNOW_KEY`, is a value treated as a secret, and its key
file is named after it: [`server.mts`](../apps/docs/server.mts) answers
`/<key>.txt` itself, before Next, from the value the process was started
with, and on a production deployment only — the one judgement that lets the
host's pages be indexed. The request target is compared with the path byte
for byte as it was sent, up to its query: another case, a trailing slash, a
percent-encoded or dot-segment spelling (`/a/../<key>.txt`) is not the file.
The file is the key
alone as plain text for GET/HEAD and 405 for another method, `noindex` and
`private, no-store`; neither the query nor a forwarded host changes it.
`/indexnow-key.txt` is a 404 with no body in every environment, whatever
value is set and whatever the method. Outside production, with no key, or
with a value no host may serve — one that is not 8 to 128 letters, digits and
`-`, or the value `indexnow-key` — there is no key file at all, and the
server says so once at start by the variable's name, never by the value. A
request that states a body is refused first, as everywhere on this host
(ADR-0254). The docs server keeps Next from rendering an unknown path into a
page of its own (ADR-0258) and from copying it to disk or logging a failed
copy (ADR-0256), by settings rather than by Next's nature, and the key does
not rest on them. So a process that
holds a key hands Next no request whose target carries the key, and answers
each one itself, 404 with no body, on every deployment. A target carries the
key when the key is in it — path or query — as it was sent, or after any of
up to eight rounds of percent-decoding it and then removing the tab, line
feed and carriage return that URL parsing removes. Only someone who already
holds the key can send one, and the key file's own name outside production
is one of them. That search is all the rule covers: a rewriting of another
kind, those two applied in another order or nested deeper, and the request's
headers are outside it. The docs host reports to no error monitor. A
key that was once served at the fixed `/indexnow-key.txt` was readable by
anyone and is replaced.
`GET /api/page-versions` returns
`{"origin":"https://matchwire.dev","pages":{"<canonical URL>":"<sha256>"}}`,
fixed at build: one entry per sitemap URL, built from the same page table, each
value a digest of what that page's body is written from. A manual page uses
its MDX file. The MCP index also uses group headings, tool names, titles,
descriptions and marks in its own language. Each tool page uses its own name,
title, description, mark, labels and schemas. Shared layout, components and the other
languages are not inputs, so a page's version moves only when its own source
does. The document is `noindex` in every environment and is not in the sitemap.

The notifier is the `docs-indexnow` job at the end of the production release
([deploy-prod.yml](../.github/workflows/deploy-prod.yml),
[scripts/docs-indexnow.ts](../scripts/docs-indexnow.ts), ADR-0252). The key
reaches it as the `MW_DOCS_INDEXNOW_KEY` secret of the `prod-deploy`
environment, handed to the one step that runs the script and to nothing else in
any workflow; with no key the run sends nothing. Before it sends, one GET of
`<origin>/<key>.txt` must return that same key: a 404 there — the host is not
serving the key it was given, as in the minutes between a new secret and the
docs' own redeploy — ends the run green with a warning and nothing sent, and any
other answer is a red run. The submission names that file as `keyLocation`. The
key appears in that one request's URL and in the submission's body, and in no
line, record or commit message. Everything else it reads from the deployed host,
never the release ref: the commit from
`/api/health`, and the page list, which it refuses whole if any entry is not a
docs page of `https://matchwire.dev` with a digest. What IndexNow last
accepted is `matchwire.dev.json` on this repository's `indexnow-receipts`
branch: each page's accepted version, the last accepted submission, and — only
while one stays unaccepted — since when and with which answer. With no record
the run writes the served versions as a baseline and sends nothing. Otherwise
it sends the URLs whose version differs and the recorded URLs no longer
served, each only after one anonymous GET showed that state (200 without
`noindex` for an update; 404, 410, 301 or 308 for a removal), and only if the
host still names the same commit afterwards. The record moves for what was
both seen and accepted (200, or 202 while the key is being verified); it says
nothing about fetching or indexing.

| Outcome                                                                                                                                                                                              | Run   | Next                                                              |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- | ----------------------------------------------------------------- |
| No key given, the host not serving the given key yet (a warning), nothing changed, baseline written, accepted                                                                                        | green | —                                                                 |
| IndexNow 5xx or no answer (three tries), or 429 (`Retry-After`, else ten minutes, a day at most)                                                                                                     | green | The next release or a re-run sends it; red after a day unaccepted |
| The given value is no key a host may serve, the key file answers anything but that key or a 404, page list refused, 400/403/422, a page not in the announced state, record unreadable or not written | red   | Fix the cause, then `gh run rerun <run> --failed`                 |

`GITHUB_REPOSITORY=matchwire/matchwire node scripts/docs-indexnow.ts plan --origin https://matchwire.dev`
prints what a run would send and posts and writes nothing. It needs no key:
without one it says the key file was not checked and reads on; given one, it
checks the key file as a run does. It reads the record
through GitHub's API, which is why it names the repository: without
`GITHUB_REPOSITORY` it stops with exit code 2 before any request, rather than
report a record it never looked for as missing. A private repository's record
also needs `GITHUB_TOKEN`.

A recorded URL that stops being a page without reaching one of the four
removal answers — it now answers a temporary redirect, say — stays unconfirmed,
and the run stays red on every release until the page answers one of them or
its entry is taken out of `matchwire.dev.json` by hand. Deleting the file
instead makes the next run a baseline, which drops whatever was not yet
announced. A write GitHub refuses (another writer first, or a rule on the
branch) is reported as not written either way.

The site repository runs `indexnow.yml` to notify IndexNow of changes to
`matchwire.ai`. The production configuration generates the key and sets
`MW_INDEXNOW_KEY` on the site service and in the site repository's Actions
secrets. Only production serves `/<key>.txt`. The fixed path
`/indexnow-key.txt` never serves the key. It returns 404 after any required
authentication. The site also serves `GET /content-manifest.json`,
`{"version":1,"origin":"https://matchwire.ai","pages":{"<canonical URL>":"<sha256>"}}`:
one entry per sitemap URL, each a digest of what that page's rendered HTML
says. The manifest and the key file are `noindex` in every environment and
are in neither the sitemap nor robots.

The workflow runs when the site's `main` moves — a push, or one dispatch after
an automerge — or by hand. It sends nothing until production serves the key
it was given and `/api/health` names the head of `main`; then it compares the
manifest with the record, confirms each changed URL with one anonymous GET
and sends them in one submission. What IndexNow last accepted is
`matchwire.ai.json` on the site repository's `indexnow-receipts` branch; with
no record the run writes a baseline and sends nothing. As everywhere in this
section, an accepted notification is not an indexed page.

## Deployed commit

Each host names the commit its running process was deployed from, in the JSON
body of one anonymous GET:

| Host               | Endpoint          | Body                                             |
| ------------------ | ----------------- | ------------------------------------------------ |
| `api.matchwire.ai` | `GET /health`     | `{"status":"ok","commit":…}`                     |
| `app.matchwire.ai` | `GET /api/health` | the same; `{"status":"error","commit":…}` on 503 |
| `matchwire.dev`    | `GET /api/health` | `{"status":"ok","commit":…}`                     |
| `matchwire.ai`     | `GET /api/health` | `{"status":"ok","commit":…}`                     |

`commit` is the full 40-character lowercase SHA or `null`. The process reads
`MW_DEPLOYED_COMMIT` when it is set — an empty value is set, and withholds the
commit — and otherwise Railway's `RAILWAY_GIT_COMMIT_SHA`; anything that is not
a full SHA is `null`, so a self-hosted install that sets neither answers `null`
and is otherwise unchanged. The value belongs to the process: Host, headers and
query do not change it. The site (`matchwire.ai`) answers `/api/health` before
language negotiation, so `Accept-Language` never redirects it.

These answers are `Cache-Control: private, no-store` and `X-Robots-Tag: noindex`
in every environment, production included, and none is listed in a sitemap. The
docs server answers its endpoint itself, ahead of the framework, for GET and
HEAD; other methods get 405 with `Allow: GET, HEAD`.

A release does not redeploy every service: a service whose watch paths the
release did not touch keeps serving its previous deployment, and correctly
names that older commit. Compare a commit with the release by ancestry
(`git merge-base --is-ancestor <commit> <release>`), not by equality, unless
the deployment record says that service was redeployed. The release smoke
applies exactly this rule to the api, app and docs endpoints on every
production deploy (`scripts/smoke-deployed-commit.mjs`, ADR-0035).

## Crawler roles

All tokens below retain the current defaults in the host table. A file with
no matching group allows crawling; this describes robots interpretation, not
a new consent decision, guaranteed fetch, index inclusion or ranking.

| Token                  | Provider-described role and control                                                                                                                                                                      |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Googlebot`, `bingbot` | Ordinary search crawling. Search inclusion still depends on indexing controls and provider processing.                                                                                                   |
| `OAI-SearchBot`        | OpenAI search discovery, separate from training.                                                                                                                                                         |
| `Claude-SearchBot`     | Anthropic search indexing and result quality, separate from its training bot.                                                                                                                            |
| `GPTBot`               | OpenAI model-development/training collection; its restriction is a separate decision from search access.                                                                                                 |
| `ClaudeBot`            | Anthropic model-training collection.                                                                                                                                                                     |
| `ChatGPT-User`         | User-triggered retrieval, not automatic crawling or the search inclusion control. OpenAI says robots rules may not apply to these user actions.                                                          |
| `Claude-User`          | User-triggered retrieval. Anthropic describes robots opt-out for this bot and says its bots honor robots signals; do not assume OpenAI's exception applies here.                                         |
| `Google-Extended`      | A robots control token with **no distinct HTTP User-Agent**. It couples future Gemini training with grounding in Gemini Apps/Vertex AI. It does not control ordinary Google Search inclusion or ranking. |

Sources checked 2026-09-27: [Google common crawlers](https://developers.google.com/crawling/docs/crawlers-fetchers/google-common-crawlers),
[Google robots interpretation](https://developers.google.com/crawling/docs/robots-txt/robots-txt-spec),
[OpenAI bots](https://developers.openai.com/api/docs/bots),
[Anthropic bots](https://support.claude.com/en/articles/8896518-does-anthropic-crawl-data-from-the-web-and-how-can-site-owners-block-the-crawler),
[Bing robots guidance](https://www.bing.com/webmasters/help/how-to-create-a-robots-txt-file-cb7c31ec).
Re-read these before changing provider-specific policy. User-agent strings can
be spoofed. Provider IP verification/server logs are required to attribute an
actual crawler visit; a UA simulation cannot prove that a real bot reached us.

## Management settings and edge delivery

GSC generative Search **Include** is a management setting separate from
Google-Extended and robots. Current values and child overrides remain
**unverified**, not absent. The search-registration owner reads each accessible
property's setting and child overrides in the provider's console and records
the timestamp/property/effective value without changing a setting. AI research
owns any proposed change to the coupled controls; registration operations own
provider submission and account access.

The three canonical site/app/docs hosts are delivered DNS-only: no proxy, WAF
or Crawler Hints layer sits in front of them. The DNS records and deployment
values, including what a fresh owned preview inherits, are owned by the
operator's private infrastructure repository and are not in this document. A
prior preview's redeploy is not proof of a new preview's inheritance. Legacy
redirect hosts have their own delivery owner and are not evidence about these
three canonical hosts.

## Verification owners and commands

| Boundary                                                         | Implementation / regression owner                                                                                                                                                                                                                                                       |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| App discovery and no session/DB work                             | `apps/web/app/routes/robots.tsx`, `robots.test.ts`; route realm and org-gate census tests                                                                                                                                                                                               |
| App public/private classification and outer response headers     | `apps/web/app/indexing{,.server}.ts` and tests, `root-indexing.test.tsx`; four public modules stay four                                                                                                                                                                                 |
| App environment and auth                                         | `deployment-indexing.test.ts`, `preview-gate.server.test.ts`                                                                                                                                                                                                                            |
| Docs sitemap and early redirects/errors/assets                   | `apps/docs/app/sitemap.ts`, `server.mts`; `pnpm --filter @matchwire/docs test`                                                                                                                                                                                                          |
| App IndexNow key file and the key's way out                      | `apps/web/app/routes/indexnow-key.tsx` and its test (production only, `/<key>.txt` only, 404 elsewhere); `packages/schema/src/boundary/indexnow.ts`; `packages/observability/src/scrub.ts` with the `sentry-path-secrets` walks; `publication-destination-indexnow.integration.test.ts` |
| Docs IndexNow key file and page versions                         | `apps/docs/lib/indexnow-key.ts` and `scripts/indexnow-key.test.mts` (production only, `/<key>.txt` as sent only, 404 at the fixed path), `lib/page-versions.ts`, `lib/indexnow.ts` (a byte-identical copy of the wire rules, pinned by test); `pnpm --filter @matchwire/docs test`      |
| Docs change notification                                         | `scripts/docs-indexnow{,-rules,-receipts}.ts` and their tests, and `scripts/docs-indexnow-workflow.test.ts` (the key secret reaches one step) (included in `pnpm test`); HTTP and the record store are injected, no live network in CI                                                  |
| Deployed commit endpoints                                        | `deployed-commit.ts` in `apps/backend/src`, `apps/web/app` and `apps/docs/lib`, one shared case table in their tests; `apps/web/app/production-boot.integration.test.ts`                                                                                                                |
| Site robots, Caddy environment/auth and all response types       | Site maintainers run `pnpm check` and `pnpm test:indexing-delivery -- <image>` in the site repository.                                                                                                                                                                                  |
| Site IndexNow key file, content manifest and change notification | Site maintainers run `pnpm check` in the site repository. The operator manages key generation and distribution in the production configuration.                                                                                                                                         |
| Shared parser and delivery regressions                           | `node --test scripts/verify-crawler-policy.test.ts` (included in `pnpm test`); pinned `robots-parser`, XML parser and parse5, no live network in CI                                                                                                                                     |

Run the bounded delivery probe from the core repository after deployment:

```sh
node scripts/verify-crawler-policy.ts site https://matchwire.ai production
node scripts/verify-crawler-policy.ts docs https://matchwire.dev production
node scripts/verify-crawler-policy.ts app https://app.matchwire.ai production
# Use only an owned origin discovered from the deployment, not a guessed preview.
node scripts/verify-crawler-policy.ts app https://OWNED-PREVIEW nonproduction
```

For self-hosting, the optional fourth argument sets the expected public origin.
For Basic-gated environments, supply `CRAWLER_CHECK_AUTHORIZATION` privately in
the process environment; it is sent only to the requested origin and never
printed. No cookies or real person session are needed. A 401-only observation
fails as **authenticated content unverified**, not successful content coverage.
The probe reads `<origin>/api/health` once before its first observation and
once after its last, and reports `revision` with its `revisionSource`:

| `revisionSource` | `revision`                       | Meaning                                                                                 |
| ---------------- | -------------------------------- | --------------------------------------------------------------------------------------- |
| `response`       | the commit                       | Both reads returned the same commit: every observation came from that deployment        |
| `operator`       | `CRAWLER_CHECK_REVISION`'s value | The endpoint could not be read; the value is the operator's own, not checked by the run |
| `none`           | `unverified`                     | The endpoint could not be read and no value was supplied                                |

An endpoint that cannot be read — absent, gated, redirected, not JSON, or
answering `null` — never fails the probe on the revision. Two failures are about it:
`revision:changed-during-probe:<before>..<after>` when the two reads disagree
(observations that straddle two deployments are evidence of neither; run it
again), and `revision:mismatch:<expected>:<observed>` when
`CRAWLER_CHECK_REVISION` is supplied and the host names another commit; supply
the full 40-character lowercase SHA, since the comparison is exact. A
`200` JSON answer from the endpoint is itself held to noindex and no-store and
is listed among the observations.

The report contains timestamp, origins, UA simulation, GET/HEAD status and
selected delivery headers, not page bodies, credentials or private payloads.
It checks the parsed robots file for all listed tokens, the advertised sitemap
identity/XML origin, a public page, a discovered same-origin asset and error;
app also checks signin and a private redirect. Redirect/status/MIME errors,
blocked paths, missing noindex/no-store, malformed XML/HTML and network errors
fail distinctly. Training and user-fetch agents are interpreted offline;
only search/AI-search tokens are used as request simulations. In particular,
Google-Extended is never sent as if it were a real bot. Controlled 500 and
early framework redirect matrices remain with the existing environment tests.

## Public job listing acceptance

The walk from an anonymous read to the end of a recruitment — read, register
through the magic link, the same job, explicit interest, the employer closes
the seat, 410 with the listing dropped and the search engines' `removed`
event, a passed deadline's 410, a withdrawal's 404, and the JobPosting markup
of an on-site, a fully remote and a multi-site job — is held on synthetic jobs
by `apps/web-e2e/tests/public-job-acceptance.spec.ts`. Production carries no
synthetic job: its listing count is whatever employers have granted, and the
markup exists exactly where a grant does.

Whoever runs a production deployment re-checks it in this order and keeps the
result with a UTC timestamp in their own deployment record. The commands show
the official market's hosts, so put your own in their place. Record a value
that you could not read as unavailable with its reason, and never fill it in
later. These checks do not show that a crawler visited or indexed a page.

```sh
# 1. How many job URLs production lists (an empty <sitemapindex> is zero).
curl -s https://app.matchwire.ai/sitemap-jobs.xml
# 2. The delivery probe.
node scripts/verify-crawler-policy.ts app https://app.matchwire.ai production
# 3. The acceptance walk, on the local production bundle (see apps/web-e2e/README.md).
pnpm build && cd apps/web-e2e && pnpm run db:prepare
TZ=UTC MW_E2E_WEB_SERVER=prod pnpm exec playwright test public-job-acceptance \
  --project=signin-magic-link --no-deps
```

Only when step 1 lists at least one URL: run the Rich Results Test and the
Search Console URL inspection on that URL, and read it again 60 minutes later.
That first listed URL is the re-examination trigger for the release evidence;
there is no date-based one. With zero URLs, the markup is checked through the
Rich Results Test's code input on the JSON-LD the product's own projector emits
for the three work-place shapes. That test needs a signed-in Google session; the
Search Console and Bing sitemap reports need an account that holds the property.
