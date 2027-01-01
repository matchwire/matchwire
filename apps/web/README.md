# @matchwire/web

[Project](../../README.md) · [Apps](../README.md) · [Development setup](../../docs/development/README.md)

The React Router application for candidates and hiring teams. It contains
server-rendered pages, server loaders/actions, two authentication realms,
localized UI, and the OAuth authorization screens for connected AI clients.

## Help for users of your installation

If you run your own market, set these optional public links on the web server.
Use complete HTTP or HTTPS URLs without credentials. The app preserves the
path, query and fragment. Point all four languages to a page where readers
can choose their language. Keep private information out of these URLs.

- `MW_PUBLIC_HELP_URL` opens general help.
- `MW_PUBLIC_SUPPORT_URL` opens a way to contact you without signing in.
- `MW_PUBLIC_AI_HELP_URL` explains how to connect an AI and revoke access.

The app hides each missing or invalid link independently. It ignores links
to matchwire.ai and its subdomains. Only the official app uses the official
service's help, regardless of the edition or marketing site.

When the AI link is blank, set `MW_PUBLIC_DOCS_URL` to the directory of
the manuals for your release, such as `https://docs.example.org/community/v1/`.
Omit any query or fragment. The app appends the language prefix and
`/docs/connect/` with the client name for candidates or `org` for staff.
An invalid AI link disables this fallback.

Set `MW_PUBLIC_BACKEND_URL` to the HTTPS origin of the backend. Local
development also accepts HTTP on loopback. The app adds `/mcp` for
candidates and `/mcp/org` for staff. Without a valid address, users can
still open available guides, finish onboarding and revoke existing access.

## Run

Use `just dev` from the repository root for the whole application stack.
To run only this app, press Ctrl+C in this checkout's `just dev` terminal
first. After `just up`, run these commands from the repository root.

```bash
just migrate
pnpm turbo run build --filter=@matchwire/web^...
pnpm --filter @matchwire/web dev
```

The standalone command defaults to port `5173`; `MW_WEB_PORT` or an explicit
`--port` selects another port. A set `MW_WEB_PORT` that is not a plain decimal
port stops the dev server with an error instead of falling back to `5173`.
[vite.config.ts](vite.config.ts) loads the root
`.env` for development without replacing exported shell variables. It does
not start the backend or worker. Use the URL that Vite prints for the
[sign-in and web health checks](../../docs/development/README.md#check-that-the-app-is-ready).
If you need to restart, rerun the standalone dev command.

In production (`pnpm --filter @matchwire/web start`, the container image's
command) the built server bundle runs under the app's own server,
[server.ts](server.ts): compression, the client build and `public/` as static
files, then the framework's request handler. Its access log on stdout names
the route a request matched — `GET /org/invite 200 - - 4.500 ms` —
never the URL, so the sign-in, invitation and password-reset tokens a URL's
path or query carries do not reach the deployment log the platform keeps from
stdout and stderr ([server-access-log.ts](server-access-log.ts)); the
platform's own edge HTTP log is outside the app's reach
(`docs/decisions/0247`). When the SMTP server accepts an auth mail,
the app also writes one line —
`auth mail accepted: message_id=<…> response="250 …"` — with the Message-ID
and the server's reply and without the recipient, so a mail that did not
arrive can be found in the mail provider's own records
([app/auth/mailer.server.ts](app/auth/mailer.server.ts)). Before anything else
it finds the one address a request came from, as `MW_TRUST_PROXY` says
([the cache package](../../packages/cache/README.md#the-address-of-a-request)),
and leaves that address as the whole of `X-Forwarded-For`, or removes the
header when there is none ([server-client-address.ts](server-client-address.ts)):
the auth library's limits and org signup's count by that header, and code that
builds a request from the received one copies it. A value that cannot be read
stops the server as it starts (`docs/decisions/0280`). A path that carries a secret segment — a password
reset token — is answered only as the URL parser leaves it: a request target
that only resolves to such a path (`/api/auth/reset-password/x/../<token>`, a
`%2e`, a `\` for a `/`), or whose secret segment holds a `'`, is answered 404
with no body before the app
([server-secret-path.ts](server-secret-path.ts)), because the URL on an
error-monitoring event is the target as it was sent and the secret segment
is replaced there only in a path so spelled; which paths those are is read off
the scrubber's list (`docs/decisions/0020`). Directly in front of the request handler it holds
each request body to a ceiling its route names
([server-body-limit.ts](server-body-limit.ts)): 1 MiB by default, and a raise
for each of the routes that take files — an avatar, one document, an import
batch — open to a `multipart/form-data` body alone, every other body of those
routes staying at the default. A body that states a length over its ceiling is answered 413 with the
app not called, and a body that states none is counted and cut at the
ceiling; a route with a raised ceiling checks the session before it reads its
body, and a new route that takes a file is refused in production until it is
written into that table (`docs/decisions/0253`). The development server has
no such gate. The four import routes (`/profile`, `/company`, `/jobs/new`,
`/jobs/:jobId/brief`) do not hold a batch in memory: they read a multipart
body as it arrives ([app/import-body.server.ts](app/import-body.server.ts)),
writing each file to the system temp area as a file with no name — opened,
then unlinked before its first byte — and reading it back one file at a time
as the registration stores it; the file is gone when the request ends or the
process does. A file's name is taken from the `fileNames` text field — one
JSON list in the order of the `file` parts — never from a part's header, and
a body that does not state one name for each file is answered 400; the
decision card's one document (`/decisions`), read whole, states its name in
the same field and is refused the same way. A deployment needs `TMPDIR` (default `/tmp`) writable and on
disk, with room for 100 MiB per import in flight; a read-only root needs a
writable mount there, and a memory-backed one (tmpfs) puts the batch back in
memory (`docs/decisions/0255`). `PORT` and `HOST` select the listener, and the
startup line `[web] listening on http://<host>:<port>` carries the port the
kernel chose when `PORT=0` — the test lanes read it there
(`docs/decisions/0178`); `--experimental-strip-types` lets Node run the file
as written. On `SIGTERM` or `SIGINT` it closes the listener and, from then
on, closes each connection once its response is over
([`@matchwire/observability/server-drain`](../../packages/observability/src/server-drain.ts)):
a response not started yet carries `Connection: close`, and every connection
is ended after the last byte of the last response it owes. A response that ends after the signal is not cut short, and a
client that keeps its connection open does not hold the server. Nor is a
response cut that was handed over whole before the signal and whose tail the
client has not read yet: Node's `close()` takes such a connection for idle
and would end it, so the connections idle at the signal are left open until
that tail has gone out or its connection has broken, and closed then — or by
Node's keep-alive timeout, about six seconds, when that comes first. A client
that stops reading a response holds the server until it reads on or leaves;
no deadline is set here. Once every connection has ended it flushes the spans
still buffered for the trace backend (`shutdownObservability()`,
[packages/observability](../../packages/observability/README.md)), then closes
the database pool, and the process ends. The pool is the one inside the server
bundle, so the server entry exports `closeDb`
([app/entry.server.tsx](app/entry.server.tsx)) and `server.ts` refuses to boot
on a build without it.

## Rate limits when the store cannot count

The app's rate limits count in the shared store when
`UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` are set
([the cache package](../../packages/cache/README.md#configuration-and-use)).
What each does when that store fails — it throws, or it is not answered
within one second (`docs/decisions/0269`) — is `docs/decisions/0268`:

- The soft limits in front of a signed-in person's features (rewriting,
  search interpretation, the brief guide, import registration, connector
  search, favicons, avatar upload) and the two auth realms' counters
  ([app/auth/secondary-storage.server.ts](app/auth/secondary-storage.server.ts))
  let the request through. The process records that at most once per five
  minutes, for all of them together
  ([app/rate-limit-fail-open.server.ts](app/rate-limit-fail-open.server.ts)):
  on stderr as `rate limit fail-open: <cause> passed=<n>`, where the cause is
  `error` or `timeout` and `<n>` is how many requests passed uncounted since
  the previous record, followed by the error; and as one Sentry event tagged
  `rate_limit_fail_open` with the cause. The first counted answer after such
  a record writes one stderr line, `rate limit fail-open ended passed=<n>`,
  and no event. The record names no limit, route, URL or client IP, and the
  error holds only the kind of failure. These are the backend's headlines
  (`docs/decisions/0267`), so one search reads both logs.
- Org signup (`/org/signup`, `/org/signup/verify`) refuses: the action ends
  in a 500, nothing is written and no mail is sent, and the form keeps its
  input under the notice that the send did not go through. That error is
  reported like any other server error, once per request.

Without the store the soft limits count nothing, org signup counts in the
process, and the auth realms count as the auth library does on its own.

The auth realms' counters count a request by client address in the auth
library's router. The password forms of `/signin` and `/org/signin` hand
their request to that router, as the sign-in link does
(`authRouterRequest`, [app/auth/request-origin.server.ts](app/auth/request-origin.server.ts)),
so a page and the endpoint under `/api/auth` or `/api/org-auth` share one
count. The sign-up form of `/signin` hands its request over in the same way.
A password attempt or a sign-up that the router refuses is answered `429` on
the page, with the sentence the sign-in link uses.

Four more page actions call the library directly, because the library's
endpoints behind them stay closed over HTTP: the request for the verification
mail (`/signin`), the request for a password reset and the reset itself
(`/reset-password`), and the password change of both sides
(`/api/settings-security`, `/api/org-settings-security`, `/org/onboarding`).
As its first step, before it reads an account or writes anything, such an
action hands the router a request for an endpoint that only counts, `/page-action/<action>` under the realm's
base path ([app/auth/page-action-count.server.ts](app/auth/page-action-count.server.ts)),
through `countPageAction` in
[app/auth/request-origin.server.ts](app/auth/request-origin.server.ts). The endpoint answers with a fixed body, reads no
session and writes nothing. When the router refuses that request, the action
answers `429` with the same sentence, sends no mail and changes nothing. The
staff realm has the endpoint for the password change only, and its two pages
share that count.

| Page action                                           | One address may send |
| ----------------------------------------------------- | -------------------- |
| Sign-up, password reset, password change              | 3 in 10 seconds      |
| Request for the verification mail or a password reset | 3 in 60 seconds      |

Sign-up and the password sign-in keep the auth library's sizes, and the plugin
names the sizes of the endpoints that only count. Before a page calls the action it reads the caller's own session where the
action needs one, and it answers a form with an empty field, or a mail address
without `@`, with `400`. Such a form is not counted. A sign-up for an address
that mail cannot reach is answered `400` before the hand-over and is not
counted either.

The router refuses a `POST` that carries a cookie and names no origin the
realm trusts, in `Origin` or, in its place, `Referer`. Every page answers that
refusal `403` with its own sentence: sign-up and the password sign-in from the
endpoint's answer, and the four actions above from the answer of the endpoint
that only counts, before they read or write anything. Only a fault of that
endpoint is thrown and answered `500`: a server error, or an answer that is not
its fixed body.

The sign-ins that the product makes itself with a password a person has just
set behind a mailed link (after a password reset, an organization signup or
an accepted invitation) call the library directly and are not counted.

## Ids in the address

A request whose path holds a uuid written with a capital letter is answered
`308` to the same address with that id in lower case, before any route runs
([app/id-path-casing.server.ts](app/id-path-casing.server.ts), root
middleware, behind the deployment gate and the Content-Type gate). The rule
reads shape alone — a path segment that is a uuid from end to end — so it
holds for every route, an EE module's included, with nothing to register. The
query is left as written, and so is a uuid that is only part of a segment
(`<key>.txt`). `308` keeps the method and the body: a form posted to an
upper-case address is posted again to the lower-case one. The client router's
own data request is answered as its redirect: that request runs no loader and
no action, and the router moves to the lower-case address, submitting the form
again there when the request was a submission. A uuid written with a percent
escape is sent to its plain lower-case spelling the same way. An id a route
reads from the query or from a form reaches it as written.

## Search indexing and private responses

The outer root middleware applies `X-Robots-Tag: noindex` and
`Cache-Control: private, no-store` to application responses, including
authentication, callbacks, redirects, errors, downloads and framework data.
The root layout keeps the same robots meta through client navigation.
Authentication and authorization remain the privacy boundary.

Only `/public/jobs`, its single-job documents and the jobs sitemap XML delegate
indexing to their existing publication contract. They keep `no-store`; paused
jobs retain noindex and failed public responses also carry noindex. This does
not change eligibility, sitemap membership or static asset caching.

Two private-path answers keep their own caching, each the successful GET of
one route. `/api/i18n/<locale>/<version>` is the rest of a sign-up entrance
document's catalog: public copy, the same for every visitor, at an address
that names its content, so its route declares
`public, max-age=31536000, immutable`. `/api/favicon` is a link row's icon,
answered only to a signed-in person: its route declares
`private, max-age=604800` for a fetched icon and `private, max-age=3600` for
the default one, with `Vary: Cookie`, so the browser of the person who asked
keeps the answer and reuses it only under the cookies it was asked with — it
asks again after a sign-out and under another sign-in there. A session ended
on the server (revoked from another device, a changed password) leaves the cookie in
that browser, and with it the stored icon until its lifetime runs out. The
server keeps no icon; that browser's copy is what spares the linked site a
request per page load. Both answers still carry `X-Robots-Tag: noindex`. An error, a redirect,
another method, an answer with a cookie, a value the route does not declare,
or a `private` answer without `Vary: Cookie` at those paths is
`private, no-store` like any other, and a third route keeps nothing until
`indexingPolicy` names it.
`MW_DEPLOYMENT_ENV=development` adds noindex to these public exceptions too,
independently of Basic auth. A nonempty unknown value also excludes indexing.
A nonempty `RAILWAY_ENVIRONMENT_NAME` other than `production` takes precedence
over an explicit production value. Missing/empty deployment values exclude only
when `NODE_ENV=development`; production and self-hosted installs retain their
existing public exceptions. These are runtime settings; request authority and
forwarding headers do not participate in deployment classification.

The classification lives in [app/indexing.ts](app/indexing.ts); the response
boundary is [app/indexing.server.ts](app/indexing.server.ts). The independent
preview Basic-auth gate retains its stronger exclusion.

The official entity's JSON-LD — the operator and the product under the same
`@id`s the marketing site uses — is emitted in the root head only when the
instance's public origin (`MW_PUBLIC_WEB_URL`, else the request's own origin)
is `https://app.matchwire.ai`, and never on the public job documents, which keep
their single `JobPosting`. Self-hosted, development, pull-request and local
instances emit nothing. Every value is a transcription of the site's ledger held
in [app/official-entity.ts](app/official-entity.ts), except the operator's
legal name, which the official deployment supplies as `MW_OFFICIAL_LEGAL_NAME`
(unset ⇒ the organization node carries no `legalName`, with one warning per
process) (`docs/decisions/0244`).

## Routes an EE module adds

A build pointed at an EE web module carries that module's routes; every other
build carries the core routes only. The route table and the client JavaScript
are fixed when the app is built, so this is decided by the build, not when the
server starts.

- `MW_EE_WEB_MODULE` names the module. Its value is imported verbatim — an
  absolute path, a `file://` URL or a bare specifier — while
  [app/routes.ts](app/routes.ts) is evaluated, by
  [edition-web-routes.ts](edition-web-routes.ts). Unset or empty, nothing is
  imported and the table is the core table itself. `react-router build`,
  `dev` and `typegen` all evaluate it. A relative specifier is resolved
  from this directory, where the importing file is, not from where the build
  was started.
- The module is JavaScript — one named by a bare specifier is loaded by Node
  itself — and exports `routes`, an array of
  `WebRouteContribution` from `@matchwire/edition`: `{ id, path, file }`, an
  optional `shell` and an optional `formContentTypeGate`. `id` is required,
  `path` is spelt as in `app/routes.ts` (no leading slash), and `file` is
  the absolute path of the route module, which may be TypeScript. The module
  answers every read the same way: one build reads it several times. It
  exports `catalogs`
  ([Catalog namespaces an EE module adds](#catalog-namespaces-an-ee-module-adds)),
  `fragments`
  ([Fragments an EE module adds](#fragments-an-ee-module-adds)) and
  `navItems`
  ([Navigation items an EE module adds](#navigation-items-an-ee-module-adds))
  and `styleSources`
  ([Style sources an EE module adds](#style-sources-an-ee-module-adds)) as
  well: a module without any one of the five exports is refused.
- A route without `shell` is joined in front of the catch-all, in the order
  the module lists. A route with `shell: "staff"` or `shell: "candidate"`
  becomes the last child of that shell's layout.
- A bundle with anything wrong in it is refused whole: the error stops the
  build, the dev server and the type generation, and none of its routes is
  joined. That covers a module that cannot be imported; a `routes` export
  that is not an array; an entry that is not an object, that lacks a
  non-empty `id`, `path` or `file`, or that declares another `shell`; a
  `file` that is not the absolute path of an existing file; and an `id` that
  is `root`, a core route's id (stated, or its file without the extension),
  another entry's id, or a name every object has (`__proto__`,
  `hasOwnProperty`, …).
- A path has one owner. `path` is segments joined by `/`: a fixed segment
  (lower-case letters, digits, `.`, `_`, `-`), a parameter (`:name`) or, last
  only, `*`. A bundle route may take only URLs that no core route answers —
  the ones a community build sends to its catch-all. A path that shares even
  one URL with a core route is refused: the same path, a fixed path in a core
  parameter's place or under a core splat (`api/auth/*`), a parameter or a
  splat over a core path. So a bundle route never takes part of an
  authentication handler or a publicly indexed page. Two bundle paths that
  differ only in a parameter's name are refused as one path listed twice.
- A route with `shell` starts with one of the segments that shell's core
  pages start with (`org`, `jobs`, … for `staff`), the same set sign-in
  returns to; under any other segment the page would lose its place across a
  sign-in.
- A build made with the variable set states so in its server code, with the
  id and the path of each route it joined ([vite.config.ts](vite.config.ts)
  writes it, from a read of the module it has seen compose with the core
  table; [app/edition-web-build.server.ts](app/edition-web-build.server.ts)
  reads it). The fact is stated when the build or the dev server starts, so
  a dev server is restarted after the module's routes change. A server
  started from such a build without `MW_EE_MODULE` does
  not boot, even when the module added no route: the joined routes read what
  the EE module registers. An EE module on a build made without the variable
  boots as before.
- A route that reads the request body itself, and never as a form, declares
  `formContentTypeGate: "exempt"` in its entry. The
  [Content-Type gate](app/content-type-gate.server.ts) answers `415` to any
  body that is not a form before a route runs; a declared route is let
  through with any `Content-Type`, or none. The declaration travels in the
  build's fact and is matched against the route React Router matched, so it
  covers that one route: another route of the module beside or under it is
  still held to the rule. For the module's routes the declaration is the
  whole answer — the core's own list of exempt path prefixes is not consulted
  for them, so a route that declares nothing answers `415` even on a path
  that begins like a core exempt one. The fact is stated only for paths held
  against every core route, so a declaration never lifts the rule from a core
  route. Any value other than `"exempt"` refuses the bundle.
- The variable is declared on the `build` task in [turbo.json](turbo.json),
  so `turbo run build` passes it through and hashes its value. The module's
  content is not part of the hash: after changing a module under the same
  name, build with `--force`, or turbo replays the earlier build.
  `turbo run typecheck` and `turbo run test` do not receive the variable.

## Catalog namespaces an EE module adds

The module `MW_EE_WEB_MODULE` names also exports `catalogs`: the UI copy its
pages speak, one entry per namespace. The build that joins the module's routes
reads its copy in the same evaluation of the module, and the server it builds
serves that copy beside the core catalog. A build made without the variable
serves the core namespaces only, as before.

- `catalogs` is an array of `WebCatalogContribution` from
  `@matchwire/edition`: `{ namespace, locales }` and an optional
  `tier: "entrance"`. `namespace` is letters and digits, starting with a
  letter. `locales` holds the namespace's content in each language the app
  speaks (`en`, `ja`, `zh-Hans`, `zh-Hant`), keyed by locale. A module that
  adds no copy exports an empty array.
- A namespace has one owner. An entry cannot take the name of a core namespace
  ([app/i18n/config.ts](app/i18n/config.ts)), so a module can neither replace
  a core catalog nor add a key to one: copy an EE page needs lives in a
  namespace of the module's own.
- A bundle with anything wrong in it is refused whole, and the build stops
  before it writes anything. That covers a `catalogs` export that is missing
  or not an array; an entry that is not an object; a `namespace` that is not
  in the form, is a core namespace's, is another entry's, or is a name every
  object has (`constructor`, `toString`, …); a `tier` other than
  `"entrance"`; `locales` that lacks one of the app's languages, holds
  another, or holds something other than an object for one; and a bundle that
  cannot be written as JSON.
- The build takes the bundle as data: it writes `catalogs` to JSON once and
  checks and keeps that copy
  ([edition-web-catalogs.ts](edition-web-catalogs.ts)). A value JSON does not
  hold — a function, `undefined` — is not part of a catalog.
- The checked entries are written into the server's code, and only there
  ([vite.config.ts](vite.config.ts) puts them in the server environment's
  `define`, as `import.meta.env.MW_EDITION_WEB_CATALOGS`). No module the
  browser loads receives them, so the client JavaScript is the same with and
  without the module's copy. The copy is read when the build or the dev
  server starts: after changing it, build again, or restart the dev server.
- The server joins the written namespaces to the core catalog when it loads
  ([app/i18n/resources.server.ts](app/i18n/resources.server.ts)), so a
  loader's or an action's `t` reads them like any other. The join replaces
  nothing and drops nothing in silence: a written namespace whose name the
  catalog already holds, or that lacks a language's content, stops the server
  from starting.
- A namespace travels with the rest of the catalog: every document outside
  the sign-up entrance carries it, and `/api/i18n/<locale>/<version>` answers
  it to a visitor who leaves the entrance by a client transition — the
  browser takes in every namespace that answer carries, so it needs no list
  of the module's. The version names the joined content. An entry with
  `tier: "entrance"` is carried by the sign-up entrance documents instead,
  all of them, and is not in that answer; keep such a namespace small.
- The public checks do not read the module. `pnpm i18n:check` covers the core
  catalogs under [app/locales](app/locales) and the keys the sources under
  `app/` use; whether a module's four languages hold the same keys, valid ICU
  and no blank value is for the module's own repository to check.
- With the variable set, the build's configuration evaluates
  [app/edition-web-module.ts](app/edition-web-module.ts), which imports the
  language list from `@matchwire/schema`: build that package first
  (`turbo run build` does). Without the variable nothing is evaluated.

## Fragments an EE module adds

The module `MW_EE_WEB_MODULE` names also exports `fragments`: pieces of UI it
puts inside the app's own pages, each at a place the app declares by name — a
point. The build that joins the module's routes reads its fragments in the
same evaluation of the module. A build made without the variable has no
fragment at any point.

- `fragments` is an array of `WebFragmentContribution` from
  `@matchwire/edition`: `{ point, component }`, and `load` for a point that
  loads. `point` is the id of a point the app declares (`webFragmentPoints` in
  `@matchwire/edition`). `component` is the absolute path of a file whose
  default export is the component, and `load` the absolute path of a file
  whose default export is the function the page's loader calls; both may be
  TypeScript. A module that adds no fragment exports an empty array.
- A text point renders nothing: server code asks the module for a sentence
  there. Its entry is `{ point, text }`, where `text` is the absolute path of
  a file whose default export receives what the point declares and answers a
  string, or `null` for a case it has no words for.
- On the anonymous landing page and the public job list and detail pages,
  [public.entry](app/components/public-entry.tsx) lets a module subscribe to
  views and link activations. The page passes fixed classifications only.
  It adds no request, storage or link parameter. A build without that
  fragment installs no listeners.
- [public-job.return](app/components/public-job-return.tsx) lets a module
  compare the job behind a public sign-in link with the validated job on the
  sign-in page and the detail the candidate opened. The detail distinguishes
  a posting from a paused or closed notice. Panel reads produce no arrival.
  The module must confirm the same attempt and completed sign-in and setup
  before counting a return. Opening a job expresses no interest.
- During onboarding, [onboarding.steps](app/components/onboarding-steps.tsx)
  reports each rendered step in the person's flow. It reports a next or skip
  action only when the corresponding navigation shows the next step. The shell
  keeps the pending action in memory. The community build has no subscriber.
- At the end of every document, [app/root.tsx](app/root.tsx) renders
  `document.end` after the page and the layout's own resident components and
  before the toast outlet. A module puts one component there to appear on
  every page, including the not-found and forbidden pages. The layout passes
  no data. It skips the point when the document has no root loader data,
  because that document has no catalog. The community build renders nothing
  there, and the point adds no markup. The
  [edition package](../../packages/edition/README.md#web-fragments) says how
  long the component stays mounted and which catalog tier its words need.
- At the end of the row of policy links,
  [app/components/policy-links.tsx](app/components/policy-links.tsx) renders
  `policy-links.end` after the operator's documents. A module puts one link of
  its own there. The row is drawn for that link even when the operator
  configured no document. The pages that leave the row out are the same in
  every build.
- In the account menu,
  [app/components/shell/context-menu.tsx](app/components/shell/context-menu.tsx)
  renders `account-menu.links` after Help and Support and before the line above
  Sign out, for candidates and company staff. A module puts one link of its own
  there, drawn as a `DropdownMenuItem` so the menu's keys reach it. Neither
  this point nor `policy-links.end` loads or hands over anything, and the
  community build renders nothing at either. The
  [edition package](../../packages/edition/README.md#web-fragments) says what
  each component must draw.
- Other points include `styleguide.sections`, the end of the
  style guide's sections ([app/routes/styleguide.tsx](app/routes/styleguide.tsx));
  the text point `proposal.refusal`, which the candidate page's and the
  chat's proposal action asks for the sentence of a refusal reason the one
  question relayed, with the word and the request's `t`
  ([app/proposal-refusal.server.ts](app/proposal-refusal.server.ts)); a
  `null` leaves the generic sentence with the word in it; the text point
  `org-signin.refusal`, which the staff sign-in refusal mapping asks for the
  sentence of a code the session-issuance choke relayed from the staff
  session gate, with the code and the request's `t`
  ([app/auth/staff-actions.server.ts](app/auth/staff-actions.server.ts)); a
  `null` leaves the arm's generic sentence; and the five
  places the company's staff see folded at zero credit (ADR-0133), each
  handed `testId`, the place's name, and nothing else — `home.matched-paused`
  under the heading of the home's matched section
  ([app/routes/home.tsx](app/routes/home.tsx), `home-matched-paused`),
  `decisions.matched-paused` in the Decisions page's matched tab
  ([app/routes/decisions.tsx](app/routes/decisions.tsx),
  `decisions-matched-paused`), `candidate-detail.paused` under the header of
  the candidate room's folded face
  ([app/routes/candidate-detail.tsx](app/routes/candidate-detail.tsx),
  `candidate-room-paused`), `list-detail-panel.paused` as the list panel's
  folded body ([app/components/list-detail-panel.tsx](app/components/list-detail-panel.tsx),
  `panel-matched-paused`) and `job-room.matches-paused` under the heading of
  the job room's match band ([app/routes/job-room.tsx](app/routes/job-room.tsx),
  `room-matches-paused`); and `job-room.job-refused` in the same band when
  the organization accepts but the one question refuses this one job
  ([app/routes/job-room.tsx](app/routes/job-room.tsx),
  `room-matches-job-refused`), where the core keeps the rows already standing
  and stops asking the engine. The core folds each place on the one
  question's "no" and renders nothing there: the paused sentence and its link
  to the module's own tab are the module's words, so a build without the
  module folds the same and says nothing. The last three are the organization
  settings' authentication tab's ([app/routes/org-auth.tsx](app/routes/org-auth.tsx)):
  `org-auth.policies`, one of the two points that load, right after the single
  sign-on card, where a module puts the card of its own policies — the page
  hands the fragment its one submission path (`busy`, `submit`, `saved`),
  its loader hands the `load` the organization and spreads what comes back
  into its own data, and the intents the card posts are the ones the module
  registered in `orgAuthIntentSlot`, which the action asks before its own
  branches; and the text point `org-auth.refusal`, which the delete action
  asks for the sentence of a code a module's hook on
  `orgAuthBeforeProviderDeleteSlot` refused the IdP's deletion with, where a
  `null` is the module's fault and the action throws rather than say a wrong
  sentence; and `org-auth.provisioning`, the other point that loads, right
  after the policies card's point, where a module puts the card of its own
  joiner-and-leaver synchronisation — handed the same path (`busy`,
  `submit`, `saved`), where `saved` is the path's latest answer by either
  leg (the fetcher's, or the plain post's without JavaScript), and its
  `load` the organization and the page's origin. The thirteenth is the chat
  room's ([app/routes/message-thread.tsx](app/routes/message-thread.tsx)):
  `message-thread.slots-aside`, the third point that loads, right after the
  interview slot section and before the messages' heading, where a module puts
  what it has to say in the room — handed no props, its component receives
  `data` alone; its `load` gets the organization, the request's URL itself
  and whether a proposed slot stands in the room to be confirmed, and what
  it answers is the module's own JSON, spread into the room's data under the
  point's id. The room reads none of it, and a form the fragment draws posts
  to the module's own route, not to the room's action. The fourteenth is the
  employer report's ([app/routes/report.tsx](app/routes/report.tsx)):
  `report.market-aside`, the fourth point that loads, inside the market
  section right after the page's own market card, where a module puts what
  it has to say beside the market — handed the page's one submission path
  (`busy`, whether the path carries a send, the same value the page's own
  controls read; `submit`; and `saved`, the path's latest answer by either
  leg) and `timeZone`, the viewer's; its `load` gets the organization and the
  viewer, asked only once the organization has a published posting, and
  what it answers is the module's own JSON under the point's id. The intents
  a fragment here posts are the ones the module registered in
  `reportIntentSlot`, which the action asks before its own branch; community,
  with nothing registered, answers them as any unknown intent. The fifteenth
  is the candidate report's ([app/routes/reports.tsx](app/routes/reports.tsx)):
  `reports.market-aside`, the fifth point that loads, inside the market
  section right after the page's own market tiles, where a module puts what
  it has to say beside the market — handed `timeZone`, the viewer's, and
  nothing else (the candidate's page beside the market has nothing to
  write); its `load` gets the person's own lower bound of yearly pay per
  currency from the saved conditions, the value the market tiles already
  read, asked on every report, a paused one too, and what it answers is the
  module's own JSON under the point's id. With an answer the section stands
  even without the page's own tiles; without one it is the tiles alone, and
  without either it is not rendered. The sixteenth is the candidate settings
  modal's AI-agent tab ([app/components/settings/ai-settings.tsx](app/components/settings/ai-settings.tsx)):
  `settings-ai.keys`, the sixth point that loads, at the place of the table
  of the person's API keys (D-190), where a module that issues keys lists the
  person's and lets them revoke one — handed nothing; its `load`
  gets the signed-in person's id from the tab's wire
  ([app/routes/api-settings-ai.tsx](app/routes/api-settings-ai.tsx)), and
  what it answers is the module's own JSON under the point's id, carried to
  its component as `data` unread. The seventeenth is the organization
  settings' members tab's ([app/routes/org-members.tsx](app/routes/org-members.tsx)):
  `org-members.row-menu`, the seventh point that loads, in a member row's
  menu before the page's own “Remove from organization…”, where a module puts one item
  of its own about that person — handed the row's person (`personId`,
  `name`), the page's one submission path (`busy`, `submit`) and the menu's
  face (`confirming`, `askConfirm`): the menu shows one face at a time, and
  once the fragment asked for its confirmation the page draws none of its
  own items until the menu closes. Its `load` gets the organization and the
  people on the page of the members table being shown, asked only while
  that table is the one shown, and what it answers is the module's own JSON
  under the point's id, handed to every row's fragment alike. The intents a
  fragment here posts are the ones the module registered in
  `orgMembersIntentSlot`, which the action asks after its administrator
  gate and before its own branches; a completion carries its sentence
  (`note`), which the page says in its completion toast — the menu has
  closed by then — and the row's ⋯ wears the send's in-flight face.
  Community, with nothing registered, draws nothing there and answers such
  an intent as any unknown one. The last four are the staff sign-in
  screen's ([app/routes/org-signin.tsx](app/routes/org-signin.tsx)), none
  of which loads: `org-signin.identify-recovery`, inside the identify form
  right after the "continue" button, handed `busy`, where a module puts its
  way through for a locked-out administrator as a submit of that same form
  under its own intent — the intents a fragment there posts are the ones
  the module registered in `orgSigninIntentSlot`, which the action asks on
  every post and runs the identify step's Origin and address checks for
  before handing the entry the validated address; `org-signin.sso-error-hint`,
  right after the single sign-on failure band's generic sentence, handed
  nothing; `org-signin.passkey-refusal`, right after the passkey failure
  band's generic sentence, handed `code`, the failure's code as the browser
  received it, rendered only when the failure carried one; and the text
  point `org-signin.sso-start-refusal`, which the identify step asks for the
  sentence of a code the staff session gate refused the organization's
  non-SSO issuance with when the address routed to an identity provider
  that could not be started, with the code and the request's `t` — a `null`
  leaves the generic single sign-on failure sentence. Community draws
  nothing at the three places and says the generic sentence. The last is the
  staff home's ([app/routes/home.tsx](app/routes/home.tsx), read by
  [app/home-staff.server.ts](app/home-staff.server.ts)):
  `home.status-strip`, the eighth point that loads, after the status strip's
  own cells, on a row of its own across the strip in each of its three faces,
  where a module puts one line about the organization's present state —
  handed no props, its component receives `data` alone; its `load` gets the
  organization and the viewer, asked only for a member who is not an
  evaluator, and what it answers is the module's own JSON under the point's
  id. Without an answer the strip renders exactly as it does without the
  point.
- The component and the `load` are separate files. The component is bundled
  for the server and for the browser. The `load` file and the `text` file
  reach the server's code only: nothing the browser loads imports them, so
  they may read what a loader reads.
- A point has one owner. A fragment goes to a declared point, and a point
  takes one fragment; one component file may serve several points, one entry
  each. An entry names a `load` file exactly when its point loads, and a
  `text` file exactly when its point is a text point — where it names
  neither `component` nor `load`.
- A bundle with anything wrong in it is refused whole, and the build stops
  before it writes anything
  ([edition-web-fragments.ts](edition-web-fragments.ts)). That covers a
  `fragments` export that is missing or not an array; an entry that is not an
  object; a `point` that is not a non-empty string, is not a declared point's
  id, or is another entry's; a missing `component` at a point that renders;
  a `component`, `load` or `text` that is not the absolute path of an
  existing file; a `load` at a point that does not load, or none at a point
  that does; a `text` at a point that renders, or none at a text point; a
  `component` or `load` at a text point; and a field under any other name, so
  a misspelt `component` is not read as absent.
- The build puts the checked entries into two files the app keeps empty:
  [app/edition-web-fragment-table.ts](app/edition-web-fragment-table.ts), the
  components by point, and
  [app/edition-web-fragment-functions.server.ts](app/edition-web-fragment-functions.server.ts),
  the `load` functions and the text points' functions by point. A build that has fragments answers those two
  files with tables that import the entries' files (a Vite plugin
  [vite.config.ts](vite.config.ts) adds only then); any other build reads the
  files as they are. The fragments are read when the build or the dev server
  starts: after changing the module's `fragments`, build again, or restart
  the dev server.
- A page renders a point with `FragmentPoint`
  ([app/components/fragment-point.tsx](app/components/fragment-point.tsx)):
  `<FragmentPoint point={…} />` with the props the point declares. With a
  fragment at the point, its component is rendered with those props; without
  one, nothing is. The element adds no markup of its own, so a fragment
  inside a card is the card's own child.
- At a point that loads, the page's loader spreads
  `await loadWebFragment(point, args)`
  ([app/edition-web-fragment.server.ts](app/edition-web-fragment.server.ts))
  into its route data, handing over the values of its own the point declares.
  With a fragment whose `load` has data, the route data gains one key, the
  point's id; otherwise it gains none. The page reads the key back with
  `webFragmentData(point, loaderData)` and hands the answer to
  `FragmentPoint` as `data`: `undefined` means there is nothing to render,
  and that is how a page asks whether a fragment has content — a build
  without the module and a `load` that answered `null` read the same. A
  `load` that throws fails the page's loader.
- Server code asks a text point with `webFragmentText(point, args)`, from the
  same file as `loadWebFragment`: the sentence the module's function answers
  for `args`, or `null` — from a build without the module always, and from a
  function that has no words for the case. The caller then says what it
  would without the point. The function answers at once; an answer that is
  neither a string nor `null` throws. The reader is a `.server` module, so a
  module the browser also loads cannot ask: the sentence is resolved in a
  loader or an action and travels as data.
- A build made without the variable renders nothing at any point and adds no
  key to any route data. Its client JavaScript carries the point a page names
  and the empty table, and no fragment.
- A point is declared in `@matchwire/edition`, in the same change as the page
  that renders it. A component that is not a route renders a point with the
  values its parent hands it.
- What a fragment may rely on is its point's types: the props, the `load`
  arguments and the data. It may import this app's own components, but the
  app does not keep their shape for a fragment's sake: a change that breaks
  one shows in the module's own build. A fragment's form posts to a route the
  module adds or to an intent the page's action reads from the module
  (`findRouteIntent`); a point adds nothing to a core action. A fragment's
  error is the page's error: no boundary is put around a point. A fragment
  brings the styles it needs — a stylesheet its component imports is built
  into the page's CSS, while a utility class only the module's files use is
  generated only when the module names their directory in `styleSources`
  ([Style sources an EE module adds](#style-sources-an-ee-module-adds)).
- A fragment's components all travel in one table: once two pages render a
  point, a page with a point loads every fragment's component, the ones for
  other pages included.

## Navigation items an EE module adds

The module `MW_EE_WEB_MODULE` names also exports `navItems`: links it adds to
the app's own navigations, each at a navigation the app declares by name — a
seat. The build that joins the module's routes reads its items in the same
evaluation of the module, and holds them against the routes and the catalogs
that evaluation read. A build made without the variable has no item at any
seat, and renders every navigation as it does today.

- `navItems` is an array of `WebNavItemContribution` from
  `@matchwire/edition`: `{ seat, route, label, testId }`, and `visible` for an
  item a viewer may not see. `seat` is the id of a seat the app declares
  (`webNavSeats`). `route` is the id of one of the module's own `routes`.
  `label` is `<namespace>:<key>` — a namespace of the module's own `catalogs`
  and a key every language of it has, which the item renders through the
  catalog translator, so the words are the module's and no key is added to a
  core namespace. `testId` is the `data-testid` the item renders under. A
  module that adds no item exports an empty array.
- The app declares one seat today: `org-settings.nav`
  (`orgSettingsNavSeat`), the organization settings' rail of tabs
  ([app/components/org-labels.tsx](app/components/org-labels.tsx)), whose
  items lead to pages under `org/` — where the shell's own navigation already
  reads any page as one of the settings tabs. The shell's navigation has no
  seat: the first item that needs one declares it.
- An item carries no position. The items go after the core's own tabs, in the
  order the module lists them.
- `visible` is the absolute path of a file whose default export receives the
  viewer's role (`isAdmin`, `isEvaluator`) and answers whether this viewer is
  shown the item, at once or as a promise. Without it, every viewer who
  reaches the seat sees the item. The file reaches the server's code only:
  the shell's loader asks it once per page, and the browser receives only
  which items to show. Hiding an item is not authorization: the item's route
  keeps its own gate.
- A bundle with anything wrong in it is refused whole, and the build stops
  before it writes anything ([edition-web-nav.ts](edition-web-nav.ts)). That
  covers a `navItems` export that is missing or not an array; an entry that is
  not an object; a `seat`, `route`, `label` or `testId` that is not a
  non-empty string; a field under any other name; a seat the app does not
  declare; a route the module does not add, one outside the staff shell, one
  whose path takes a parameter or a splat, or one outside the seat's `under`;
  a label that is not `<namespace>:<key>`, names a namespace the module does
  not add, or names a key that is not a string in every language of it; a
  `testId` outside `^[a-z][a-z0-9-]*$` or shared with another item; two items
  for one route; and a `visible` that is not the absolute path of an existing
  file.
- The build puts the checked entries into two files the app keeps empty:
  [app/edition-web-nav-table.ts](app/edition-web-nav-table.ts), the items as
  data with the pathname each links to (`to`, derived from the route's path),
  which the server's code and the browser's read alike, and
  [app/edition-web-nav-functions.server.ts](app/edition-web-nav-functions.server.ts),
  the `visible` functions by route, which the server's code alone reads. A
  build that has items answers those two files with tables made from the
  entries (a Vite plugin [vite.config.ts](vite.config.ts) adds only then); any
  other build reads the files as they are. The items are read when the build
  or the dev server starts: after changing the module's `navItems`, build
  again, or restart the dev server.

## Settings tabs an EE module adds

The module `MW_EE_WEB_MODULE` names also exports `tabs`: tabs it adds to the
rails of the app's own staff screens — the settings modal's rail and the rail
of panels on a job's settings tab — each at a rail the app declares by name,
a seat. The build that joins the module's routes reads its
tabs in the same evaluation of the module, and holds them against the
catalogs that evaluation read and the app's own tab ids. A build made
without the variable has no tab at any seat, and renders every rail as it
does today.

- `tabs` is an array of `WebTabContribution` from `@matchwire/edition`:
  `{ seat, tab, label, testId, component }`. `seat` is the id of a seat the
  app declares (`webTabSeats`). `tab` is the value the seat's rail opens the
  tab under (`?settings=` in the modal, `?panel=` on the job settings rail):
  one lower-case word (`WEB_TAB_ID_FORM`), unique among the seat's tabs and
  never one of the ids the app answers itself at any seat
  (`CORE_WEB_TAB_IDS`, [app/edition-core-tab-ids.ts](app/edition-core-tab-ids.ts):
  the modals' tab ids with the retired ids that alias one, and the job
  settings rail's panel keys with the retired `eval`). `label` is
  `<namespace>:<key>` — a namespace of the module's own `catalogs` and a key
  every language of it has, rendered through the catalog translator. `testId`
  is the `data-testid` the trigger renders under. `component` is the absolute
  path of a file whose default export is the panel's component, rendered with
  no props: it reads what it shows through the module's own routes, exactly as
  the core's tabs read theirs through `/api/org-settings-*`. A module that
  adds no tab exports an empty array.
- The app declares two seats today: `staff-settings.tabs`
  (`staffSettingsTabSeat`), the staff settings modal's rail
  ([app/components/settings/settings-modal-shell.tsx](app/components/settings/settings-modal-shell.tsx)),
  and `job-settings.panels` (`jobSettingsPanelSeat`), the rail of panels on a
  job's settings tab ([app/routes/job-settings.tsx](app/routes/job-settings.tsx),
  `?panel=`, composed by `moduleJobSettingsPanels` in
  [app/components/job-settings-panels.ts](app/components/job-settings-panels.ts);
  a panel there reads the job's id from the route's params). The candidate
  modal has no seat. A tab carries no position: the tabs go after the core's
  own tabs — behind the modal rail's divider, after the job settings rail's
  last core panel — in the order the module lists them.
- A bundle with anything wrong in it is refused whole, and the build stops
  before it writes anything ([edition-web-tabs.ts](edition-web-tabs.ts)). That
  covers a `tabs` export that is missing or not an array; an entry that is
  not an object; a field that is not a non-empty string, or under any other
  name; a seat the app does not declare; a `tab` outside its form, equal to
  one of the app's own tab ids, or shared with another tab at the seat; a
  label that is not `<namespace>:<key>`, names a namespace the module does
  not add, or names a key that is not a string in every language of it; a
  `testId` outside `^[a-z][a-z0-9-]*$` or shared with another tab; and a
  `component` that is not the absolute path of an existing file.
- The build puts the checked entries into two files the app keeps empty:
  [app/edition-web-tab-table.ts](app/edition-web-tab-table.ts), the tabs as
  data, which the server's code and the browser's read alike to draw the
  rail, and
  [app/edition-web-tab-components.ts](app/edition-web-tab-components.ts),
  the panel components keyed by seat and tab
  ([app/edition-web-tab-key.ts](app/edition-web-tab-key.ts)). A build that
  has tabs answers those two files with tables made from the entries (a Vite
  plugin [vite.config.ts](vite.config.ts) adds only then); any other build
  reads the files as they are. The tabs are read when the build or the dev
  server starts: after changing the module's `tabs`, build again, or restart
  the dev server.

## Style sources an EE module adds

The module `MW_EE_WEB_MODULE` names also exports `styleSources`: the
directories it has this app's Tailwind build read. The app has one stylesheet,
[app/app.css](app/app.css), compiled from a walk of the app's own files, so a
utility class only the module's files spell is in that stylesheet only when the
build has walked them. The build that joins the module's routes reads its
directories in the same evaluation of the module. A build made without the
variable walks the app alone, as it does today.

- `styleSources` is an array of strings: the absolute path of a directory,
  each. Tailwind reads every file under it by automatic source detection, so
  `.gitignore`d files and binaries are skipped. Its walk of this directory
  also skips Markdown, test files and a `Dockerfile` at the app's root
  ([What the stylesheet's walk leaves out](#what-the-stylesheets-walk-leaves-out));
  those three lines name files of this app and say nothing about a module's
  directory, whose test files and prose are read. A module that adds none
  exports an empty array.
- A directory inside this app is refused: the walk already has it, and the
  entry would state a source the module does not add. So is a directory that
  contains this app: Tailwind would walk everything under it. A module's
  route module, fragment or `visible` file lives where the module does, and
  its directory is what the module names.
- A bundle with anything wrong in it is refused whole, and the build stops
  before it writes anything ([edition-web-styles.ts](edition-web-styles.ts)).
  That covers a `styleSources` export that is missing or not an array; an
  entry that is not a string, is empty, is not absolute, is not a directory
  that exists, or is this directory, one under it or one that contains it. An
  entry listed twice is read once.
- The build appends one `@source "<directory>";` line per directory to
  `app/app.css` as Tailwind reads it (a Vite plugin
  [vite.config.ts](vite.config.ts) adds only then, ahead of Tailwind's own);
  the file on disk is unchanged, and any other build reads it as it is. The
  directories are read when the build or the dev server starts: after
  changing the module's `styleSources`, build again, or restart the dev
  server. A file added under a named directory is picked up like one of the
  app's.

## What the stylesheet's walk leaves out

[app/app.css](app/app.css) is compiled from Tailwind's walk of this
directory, and the walk reads a file of any name for class names. Three
`@source not` lines under the stylesheet's `@import` keep it off Markdown
(`**/*.md`), test files (`**/*.test.*`) and a `Dockerfile` at the app's root,
so a class that only a test's assertion, a fixture's id or this README spells
writes no rule into the product's stylesheet. A directory named like one of
them (`notes.md/`, `fixtures.test.d/`) is skipped with everything under it,
so a product module does not live in one.

The same three kinds are the negations in the `build` inputs of
[turbo.json](turbo.json): an edit to one of those files does not move
`@matchwire/web#build`, and turbo replays the build from its cache. That is
sound only while the walk does not read them, so a line and its negation are
added or removed together
([ADR-0062](../../docs/decisions/0062-ci-caching-on-blacksmith-runners.md)).
[app-css-sources.test.ts](app-css-sources.test.ts) has Tailwind read the
stylesheet as it is on disk over a small app of its own and fails when a class
of a left-out file is written; `scripts/turbo-root-inputs.test.mjs` holds the
negations. A class the product needs is spelled in a product module, never
only in a test or in prose.

## Notices of third-party code

The client build writes `build/client/third-party-notices.txt`, and the server
answers it at `/third-party-notices.txt` as a static file, with no session. It
holds the licence and notice texts of the third-party code the browser
receives, unchanged
([ADR-0276](../../docs/decisions/0276-each-browser-build-carries-the-notices-of-the-third-party-code-it-ships.md)).

[third-party-notices.ts](third-party-notices.ts) is the build plugin. It takes
every module the bundler rendered code from, every asset that names its source,
the packages [app/app.css](app/app.css) imports by name and the packages the
build config names by hand.
[third-party-notices-text.ts](third-party-notices-text.ts) turns those files
into the text: a file under `node_modules` belongs to its installed package,
and every `LICENSE`, `LICENCE`, `COPYING`, `NOTICE` and `THIRD-PARTY-NOTICES`
file from the file's directory up to the package's own is copied in.
`@matchwire` packages and this repository's files add nothing.

The build stops when it cannot find a text. When a package ships no licence
file, add a supplement:

1. Find the package's source repository and the commit of the installed
   version. Copy its licence file unchanged into
   [third-party-notices/](third-party-notices/) as `<package>-<licence>.txt`.
   Never write the text from the licence's name.
2. Add an entry to
   [third-party-notices/supplements.json](third-party-notices/supplements.json)
   with `package`, `license` (as the installed `package.json` declares it),
   `file` and `source`, the address the text was copied from at that commit.
3. State the address and the file's SHA-256 in the pull request.

An entry is keyed by package and licence, so a version update keeps it. If the
package changes its licence, the build stops until the text is copied again.

One text comes from neither the package nor its repository. A package can
declare the Apache License 2.0 and ship only the short notice that names the
address of the licence. When a manifest names `Apache-2.0`, alone or inside an
expression, and no text of the package holds the terms of that licence, the
build adds [third-party-notices/Apache-2.0.txt](third-party-notices/Apache-2.0.txt)
after the package's own texts, under a line that names the address it was
copied from. The package's own files stay unchanged.

- The file is the text served at
  `https://www.apache.org/licenses/LICENSE-2.0.txt`, unchanged. The docs app
  keeps the same bytes in its own directory.
- The terms are that file's lines from
  `TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION` to
  `END OF TERMS AND CONDITIONS`. The build compares them with each run of
  whitespace read as one space, so a copy with other line breaks or
  indentation holds them.
- The build reads the file whenever a package declares the licence, because
  the terms come from it. It stops when the file is then missing or lacks one
  of those two lines, even if the package ships the terms. A build in which
  no package declares the licence does not read the file.

A build plugin can write code of its own into a chunk outside any module, and
the build cannot read that package from itself. Name it by hand: `sentryBuild`
in [vite.config.ts](vite.config.ts) returns the Sentry build plugin together
with `@sentry/bundler-plugin-core`. The plugin puts one script from that
package into each chunk that holds code, and the script states the release
name and the chunk's debug identifier. A build with a non-empty
`MW_SENTRY_SOURCEMAPS` therefore adds that package's licence file to the text,
and a build without it adds nothing. When you add such a plugin, or update one,
compare the client scripts of a build with it and a build without it and name
every package whose code the difference holds.

The image's upload stage writes no code into a script
([docker/Dockerfile](../../docker/Dockerfile)): it creates the release, sends
the maps and removes them. Sentry matches a script to its source map by the
debug identifier, and the upload reads it from two marks: the line
`//# debugId=<id>` at the end of the script and the field `debug_id` of the
map. [sentry-debug-id-marks.ts](sentry-debug-id-marks.ts) writes both in the
same build, from the identifier that the plugin's script states, and
`sentryBuild` returns it with the plugin. The two marks are a comment and a
JSON field, so they add no package to the notices.

- The Sentry plugin derives the identifier from a chunk's code alone. The
  stubs of the route modules are equal byte for byte and each has its own
  map, so the same module first ends every chunk with a comment that differs
  per chunk: a digest of the build (the client's or the server's), of the
  chunk's name and of its modules. Each script then states its own identifier.
  The build's esbuild step removes the comment.
- A build that wrote scripts and could mark none of them warns with a line
  that holds `[sentry] no script of this build could be marked`, once for the
  client build and once for the server build, and goes on.

The documentation app holds a copy of the text module and its own supplements
([apps/docs/README.md](../docs/README.md#notices-of-third-party-code)).

## Notification kinds an EE module adds

The server takes a loaded EE module's notification kinds in when it boots:
[app/edition.server.ts](app/edition.server.ts) hands the module's bundle to
`installNotificationKinds` right after the edition load, and a bundle the
vocabulary refuses stops the boot
([Notification kinds](../../packages/edition/README.md#notification-kinds)).
Unlike routes, catalogs and fragments, this is decided when the server starts,
not when the app is built.

The browser's copy of `@matchwire/schema` never has the added kinds, so a
component does not list kinds from the package. The one face that offers kinds
to pick, the job settings tab's Webhook panel, is the EE web bundle's panel at
the rail's seat `job-settings.panels`. Its wire answers the kinds
a new endpoint may subscribe to (`subscribableJobScopedNotificationKinds()` —
the job-scoped kinds minus the dormant ones; an endpoint saved with a dormant
kind still reads through `jobScopedNotificationKinds()`) and the added
kinds' display names in the request's language, and the panel renders that
list. Community has no such face, and nothing in this app lists kinds.

The staff notification settings show the lines that added kinds with
`send.control.settingsRow` brought, below the core rows (D-487). The loader of
`api-org-settings-notifications` sends each line's key, its name in the
request's language and the person's choices, and the save checks the key with
the same function. The candidate settings show core rows only.

## API scopes an EE module adds

The server takes a loaded EE module's API scopes in at the same boot, as the
statement after the notification kinds
([API scopes](../../packages/edition/README.md#api-scopes)). The two
authorization servers are configured on their first request, after the boot,
from `candidateOAuthScopes()` and `employerOAuthScopes()`: an added scope
that carries a side's consent line is one that side's server accepts, lists in
its discovery document
([app/routes/well-known-oauth-authorization-server.tsx](app/routes/well-known-oauth-authorization-server.tsx)
and its `-org` sibling) and includes in the default grant of a request
without a `scope` parameter. A request whose `scope` parameter names no scope
(`scope=`, or spaces only) is not such a request: both servers refuse it with
`invalid_scope` on the client's redirect URI, before any consent page
([app/auth/mcp-oauth.server.ts](app/auth/mcp-oauth.server.ts),
`refuseScopeThatNamesNothing`). With no module, or a module that adds none, both servers have
the core allowlists.

The browser's copy of `@matchwire/schema` never has the added scopes, so the
two consent screens ([app/routes/oauth-consent.tsx](app/routes/oauth-consent.tsx),
[app/routes/org-oauth-consent.tsx](app/routes/org-oauth-consent.tsx)) get an
added scope's line from their loader: the lines of the granted scopes a module
added, for that screen's side, in the request's language
([app/auth/added-scope-labels.server.ts](app/auth/added-scope-labels.server.ts)).
A core scope's line is the catalog's `auth:oauthConsent.scope.*` or
`auth:orgOauthConsent.scope.*`; a scope with neither shows as its own string.
An added scope belongs to no purpose group, so it is drawn in the existing
fallback group ("Other permissions") after the core groups. A person in the evaluator seat is the
exception on the staff screen: that seat is shown, and granted, only the scopes
its own tools bill and the keepalive ([app/auth/staff-consent-seat.server.ts](app/auth/staff-consent-seat.server.ts)),
so an added scope is neither drawn nor granted there.

When the eligible request includes both reads and writes, the person can
choose **View only** instead of **View and act**. The server checks the
signed request, account and displayed role again. It keeps requested read
scopes, including module reads, and eligible identity and renewal scopes.
The current staff role can narrow the grant further. A new approval
replaces the stored consent but leaves earlier tokens valid. Revoke the
connection in **Settings → AI agents** first to end that access. An attempt
to write without its scope returns `403 insufficient_scope`. The client
can request authorization again.

## Entrances an EE module imports

The EE web module, installed as a package rather than checked out beside this
app, installs the release version of `@matchwire/web` that every release tag
publishes to the org-private GitHub Packages npm registry
(`.github/workflows/publish.yml`), and imports this app by its name — `@matchwire/web/components/ui/button`,
`@matchwire/web/i18n/i18next.server`, `@matchwire/web/edition-web-routes`,
`@matchwire/web/locales/ja/intent.json`. `package.json#exports` is the one
canon of what it may import: one module entry per source the module imports,
keyed by the source's path
under `app/` (or the ledger's name at this root) without its extension, one
pattern `./locales/*` for the catalog files, and `./package.json`. A path
`exports` does not name is not an entrance: the module's `tsc` reports the
import, and a build or dev server that meets it fails on Node's
`ERR_PACKAGE_PATH_NOT_EXPORTED`.

- Each module entry has two targets. `default` is the source itself (`.ts` or
  `.tsx`): this app's Vite compiles the module's route files by path, so the
  module's imports resolve to the one copy of each component in this build.
  `types` is the declaration `build:types` writes under `dist-types/`
  (`tsc -p tsconfig.types.json`, which `pnpm build` runs after
  `react-router build`), so the module's type check reads declarations and
  never re-checks this app's sources under its own `tsconfig`.
- `dist-types/` holds the graph under the entrances and nothing of the route
  table: [tsconfig.types.json](tsconfig.types.json) emits from the module
  entries and the ambient declarations alone — React Router's typegen output
  imports every route module, so it is not included — and
  [package-exports.test.ts](package-exports.test.ts) walks the static imports
  under the entries and refuses a path into `app/routes/`, `app/layouts/`,
  `app/root.tsx` or `.react-router/`, whose `+types` references the module could
  not resolve. A component that reads a layout's loader data types it from the
  server module that loads it ([app/shell.server.ts](app/shell.server.ts)),
  never from the layout's `loader`.
- Vite does not resolve a package name to the project itself, so
  [self-exports.ts](self-exports.ts) answers every `@matchwire/web/…` id from
  `exports` through Node's self-reference (`import.meta.resolve`): no alias
  table, so `exports` stays the only canon. It runs ahead of React Router's
  plugins; a community build imports no such id and never reaches it.
- Two guards hold the entrances and the names the module reads from them
  together: [scripts/ee-consumed-api.json](../../scripts/ee-consumed-api.json)
  carries `@matchwire/web` with every key of `exports` but `./package.json`,
  and [its guard](../../scripts/ee-consumed-api.mjs) is red when an entry is
  in one and not the other, when an entry's `default` is a test, a route module
  or a file outside `app/` and the `edition-web-*.ts` ledgers, or when a listed
  name is not exported. Opening an entrance is one PR that touches both.
- A route the module adds that takes a write answers a send cut off before
  the server's verdict the way this app's routes do, through three entrances:
  `lib/transport-failure` (`guardTransport` for the route's `clientAction`,
  and the one place that chooses the sentence), `lib/use-send-failed` (which
  cut-off send of the page a face speaks for) and
  `components/ui/send-failed-banner` (the Banner that says it). The page's
  last cut-off send is one module-level record inside them, so the module
  imports these rather than keeping copies: a copy would hold a second record
  the app's own faces never read. The record does not outlive the face it was
  cut off in — the app forgets it on the first landing on another path and
  when a route's error screen takes the page's place — so a face that lets a
  person dismiss a failure keeps that in its own state, never outside the
  page.
- When a part of a page the module adds starts its own read and that read
  fails to reach the server, it answers the way this app's parts do: the page
  and what was typed into it stay, and the part says so where its content
  would have been, with one hand that reads again. The route that is read passes its
  `clientLoader` through `guardRead` of `lib/transport-failure`, which turns
  the failure into the `ReadFailed` answer instead of the error screen. A
  settings-modal tab says it through `SettingsTabRead` of
  `components/settings/settings-modal-shell`. A part outside the modal holds
  its read with `useKeptRead` of `lib/use-kept-read`, which keeps the content
  that last arrived and decides which failure is spoken, and says it with
  `ReadFailedBanner` of `components/ui/read-failed-banner`. The module imports
  these rather than keeping copies, so how a failed read is told and when it
  is read again are decided in one place.
- `files` packs `app`, `dist-types` and the `edition-web-*.ts` ledgers without
  the tests and `app/testing`; publishing the package is a separate step.

## Account changes

The candidate auth store announces new accounts through
`accountAfterCommitSlot`. The server prepares one operation for each
registration or staff onboarding submission. Starting the operation
does not prove that an account exists. Only the candidate signup form,
organization application and invitation acceptance announce a start.
Mail confirmation, resends and shared sign-in methods announce none. See the [hook contract](../../packages/edition/README.md#after-commit-hooks).

A module can prepare for a direct visit to any of these forms through
`authEntryPoint`. The page passes no data and never waits for preparation.

The last authentication plugin reports an interactive login only after
the library issues the final session. Registration, recovery, setup and
session rotation announce no login. A second factor needs a matching
challenge on the same worker, so an unrecognized continuation produces
no observation. This has no effect on authentication.

The login and candidate registration notices carry a digest of the
session cookie that the completing answer set. A candidate registration
through the signup form, a magic link or a social provider is therefore
announced by the same plugin after that endpoint answers, not when the
account row is inserted.

## MCP code exchange

Consent summarizes the requested operations after role filtering. Settings
use the same descriptions for the union of each client's live access and
refresh grants. The loader returns translated descriptions and distinguishes
the permissions still usable in the current role. Disconnecting the client
revokes the entire connection for this account, including all its sessions.

Both OAuth issuers can report an issued grant to a registered extension.
The issuer checks the committed credential against its own store and
passes only the account, operation, privacy signal and time. Consent,
refresh and refused exchanges produce no grant event.

## Anonymous profiles

The candidate room and an evaluation request's individual profile can
notify `anonymousProfileReturnSlot` when the response includes anonymous
work history or skills. The notification waits for the response body
to finish. Self views, summaries and requests with `Sec-GPC` are excluded.

## Proposals and interview decisions

Candidate details, the matched picker and chat use the same writer for
proposals of terms independent of a job. Decisions uses the candidate's
session for the choice to continue after an interview. Each action passes
the presence of `Sec-GPC` to the writer, which suppresses the optional
`selectionAfterCommitSlot` notification for that request.

## Job publication

The web action begins optional preparation alongside the organization
lookup. A valid save, grant or seat change can make a job visible for
the first time. The data layer confirms the change. A preparation alone
does not establish a creation or publication.

## Find a user journey

The complete route map is [app/routes.ts](app/routes.ts). The table below is an
entry guide, not a duplicate route registry. Paths are relative to the web origin.

| Audience    | Start                                  | What is there                                                                                    |
| ----------- | -------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Anonymous   | `/`                                    | Candidate and hiring-team entrances                                                              |
| Candidate   | `/signin`                              | Registration and sign-in                                                                         |
| Candidate   | `/profile`, `/conditions`, `/privacy`  | Experience, import drafts, preferences, disclosure                                               |
| Candidate   | `/search`                              | Published jobs, private saved list, job details                                                  |
| Candidate   | `/`, `/decisions`                      | Pending decisions and ongoing activity                                                           |
| Candidate   | `/calendar`, `/reports`                | Availability and activity/market reports                                                         |
| Staff       | `/org/signin`                          | Separate staff authentication                                                                    |
| Staff       | `/org`, `/org/decisions`               | Hiring-team home and its pending decisions                                                       |
| Staff       | `/jobs`, `/jobs/:jobId`                | Job overview, pipeline, posting, private notes, settings                                         |
| Staff       | `/candidates/:personId`                | Candidate detail within the caller's permitted context                                           |
| Staff       | `/messages`                            | Conversations and internal team ownership                                                        |
| Staff       | `/company`, `/report`, `/org/calendar` | Company profile, reports, scheduling                                                             |
| Either role | Avatar → Settings                      | Account, notifications, connections, AI agents, AI coordinator (candidates only), security, data |

Candidates see a draft note in the note box on the job page. In a candidate’s
chat (`/conversations/:conversationId`), the reply box opens with a draft
while the company’s latest message is unanswered. matchwire prepares that
reply only after the candidate agrees to what matchwire sends to the AI
provider. Candidates can give consent on screen or through their connected
AI (ADR-0281). They can edit, replace or send a draft. Opening either page
never generates or sends a draft for the candidate.

The staff member who first confirms an interview can open a draft from
`/report`. When their chat (`/messages/:threadId`) loads, matchwire fills
a template with the confirmed date, time and time zone. The draft appears
above the reply box. Staff choose whether to insert it into the empty box,
edit it and send it. Switching chats clears both the reply and any option
to retry it.

`/` is the candidate home whenever a candidate session exists, even beside a
staff session; the hiring-team home is `/org`, and a staff-only session opening
`/` is forwarded there (ADR-0240). The hiring team's decisions live at
`/org/decisions`; `/decisions` is the candidate's alone, and a staff-only
session opening it is forwarded to `/org/decisions`. Separate browser profiles
still make walking both roles easier. Additional integrations and settings tabs are configuration-
and permission-dependent.

The [product canon](../../docs/product-canon.md) defines the actors, flow,
and vocabulary used by these journeys.

## Code map

| Location                                                                                                                                                                                                                                                                                                                 | Responsibility                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [app/routes.ts](app/routes.ts), [app/routes/](app/routes/)                                                                                                                                                                                                                                                               | Routing and page/resource loaders/actions                                                                                                                                                                                                                                                                                                                                                                                  |
| [app/layouts/](app/layouts/)                                                                                                                                                                                                                                                                                             | Realm-specific shells and navigation                                                                                                                                                                                                                                                                                                                                                                                       |
| [app/routes/public-jobs.tsx](app/routes/public-jobs.tsx)                                                                                                                                                                                                                                                                 | Anonymous job index `/public/jobs` (no session, no JSON-LD, `no-store`): the `public` jobs newest listing first, twenty a page by `?page=N`, the range line above the list and the numbered pager of plain links below it; the path and the card projection live in [app/public-jobs.ts](app/public-jobs.ts), the page size, the canonical and the loader's body in [app/public-jobs.server.ts](app/public-jobs.server.ts) |
| [app/routes/public-job.tsx](app/routes/public-job.tsx)                                                                                                                                                                                                                                                                   | Anonymous public job page (no session; 200 + JSON-LD, 410 closed, 200 noindex paused, one 404; the three non-model faces hand to the index)                                                                                                                                                                                                                                                                                |
| [app/routes/sitemap-jobs.tsx](app/routes/sitemap-jobs.tsx), [app/routes/sitemap-jobs-page.tsx](app/routes/sitemap-jobs-page.tsx)                                                                                                                                                                                         | Anonymous jobs sitemap: `/sitemap-jobs.xml` (index of keyset pages) and `/sitemap-jobs/<key>.xml` (one page of `public` jobs with truthful `lastmod`); the XML writers and page size live in [app/sitemap-jobs.server.ts](app/sitemap-jobs.server.ts)                                                                                                                                                                      |
| [app/auth/](app/auth/)                                                                                                                                                                                                                                                                                                   | Candidate/staff authentication and MCP OAuth                                                                                                                                                                                                                                                                                                                                                                               |
| [app/components/](app/components/)                                                                                                                                                                                                                                                                                       | Shared UI and page components                                                                                                                                                                                                                                                                                                                                                                                              |
| [app/locales/](app/locales/), [app/i18n/](app/i18n/)                                                                                                                                                                                                                                                                     | Four UI locales, request locale resolution, and the two catalog tiers ([entrance.ts](app/i18n/entrance.ts): a sign-up entrance document carries the entrance namespaces, the rest follows once before the first page outside)                                                                                                                                                                                              |
| [app/testing/](app/testing/)                                                                                                                                                                                                                                                                                             | App test helpers                                                                                                                                                                                                                                                                                                                                                                                                           |
| [edition-web-routes.ts](edition-web-routes.ts)                                                                                                                                                                                                                                                                           | Joins the routes of the module named by `MW_EE_WEB_MODULE` to the core route table at build time ([Routes an EE module adds](#routes-an-ee-module-adds))                                                                                                                                                                                                                                                                   |
| [edition-web-catalogs.ts](edition-web-catalogs.ts)                                                                                                                                                                                                                                                                       | Reads the catalog namespaces the module named by `MW_EE_WEB_MODULE` exports, as a checked copy, and writes them into the server build ([Catalog namespaces an EE module adds](#catalog-namespaces-an-ee-module-adds))                                                                                                                                                                                                      |
| [edition-web-fragments.ts](edition-web-fragments.ts)                                                                                                                                                                                                                                                                     | Reads the fragments the module named by `MW_EE_WEB_MODULE` exports, holds them against the points the app declares, and puts them into the app's two fragment tables at build time ([Fragments an EE module adds](#fragments-an-ee-module-adds))                                                                                                                                                                           |
| [app/components/fragment-point.tsx](app/components/fragment-point.tsx), [app/edition-web-fragment.server.ts](app/edition-web-fragment.server.ts)                                                                                                                                                                         | The page's side of a fragment point: `FragmentPoint` renders the fragment at a point or nothing, `loadWebFragment` gets a loading point's data in a loader, `webFragmentData` reads it back and `webFragmentText` asks a text point for its sentence ([Fragments an EE module adds](#fragments-an-ee-module-adds))                                                                                                         |
| [edition-web-nav.ts](edition-web-nav.ts)                                                                                                                                                                                                                                                                                 | Reads the navigation items the module named by `MW_EE_WEB_MODULE` exports, holds them against the seats the app declares and the module's own routes and catalogs, and puts them into the app's two navigation tables at build time ([Navigation items an EE module adds](#navigation-items-an-ee-module-adds))                                                                                                            |
| [edition-web-tabs.ts](edition-web-tabs.ts)                                                                                                                                                                                                                                                                               | Reads the settings tabs the module named by `MW_EE_WEB_MODULE` exports, holds them against the seats the app declares, its own tab ids and the module's catalogs, and puts them into the app's two tab tables at build time ([Settings tabs an EE module adds](#settings-tabs-an-ee-module-adds))                                                                                                                          |
| [edition-web-styles.ts](edition-web-styles.ts)                                                                                                                                                                                                                                                                           | Reads the directories the module named by `MW_EE_WEB_MODULE` exports as `styleSources`, refuses one inside this app, and appends them to `app/app.css` as `@source` lines for Tailwind's walk at build time ([Style sources an EE module adds](#style-sources-an-ee-module-adds))                                                                                                                                          |
| [self-exports.ts](self-exports.ts)                                                                                                                                                                                                                                                                                       | Answers `@matchwire/web/…` ids from `package.json#exports` through Node's self-reference, ahead of React Router's plugins ([Entrances an EE module imports](#entrances-an-ee-module-imports))                                                                                                                                                                                                                              |
| [tsconfig.types.json](tsconfig.types.json)                                                                                                                                                                                                                                                                               | The declaration emit `build:types` runs for the entrances' `types` under `dist-types/`, from the module entries alone ([Entrances an EE module imports](#entrances-an-ee-module-imports))                                                                                                                                                                                                                                  |
| [server.ts](server.ts), [server-access-log.ts](server-access-log.ts), [server-body-limit.ts](server-body-limit.ts), [server-client-address.ts](server-client-address.ts), [server-close-db.ts](server-close-db.ts), [server-root-text-file.ts](server-root-text-file.ts), [server-secret-path.ts](server-secret-path.ts) | The production server, its route-shaped access log, the per-route ceiling on request bodies, the one address of a request, and how it finds the database pool it closes as it stops, and the 404 for a request target that only resolves to a root `<name>.txt` or to a path with a secret segment                                                                                                                         |
| [third-party-notices.ts](third-party-notices.ts), [third-party-notices-text.ts](third-party-notices-text.ts), [third-party-notices/](third-party-notices/)                                                                                                                                                               | Writes the licence and notice texts of the third-party code in the client build to `build/client/third-party-notices.txt` ([Notices of third-party code](#notices-of-third-party-code))                                                                                                                                                                                                                                    |
| [sentry-debug-id-marks.ts](sentry-debug-id-marks.ts)                                                                                                                                                                                                                                                                     | Marks each script and its source map with the debug identifier that the Sentry build plugin wrote, in a build with `MW_SENTRY_SOURCEMAPS` ([Notices of third-party code](#notices-of-third-party-code))                                                                                                                                                                                                                    |
| [vite.config.ts](vite.config.ts)                                                                                                                                                                                                                                                                                         | Development environment, bundling, dependency optimization                                                                                                                                                                                                                                                                                                                                                                 |

Keep domain writes in the shared `@matchwire/db` operations. Server-only
modules use `*.server.ts` so database and credential code cannot enter a browser
bundle. Web cookies and backend bearer credentials are separate authentication
paths. Read [domain conventions](../../docs/domain-conventions.md) before
changing either boundary.

## Validate

```bash
pnpm --filter @matchwire/web test
pnpm --filter @matchwire/web test:release
pnpm --filter @matchwire/web typecheck
pnpm --filter @matchwire/web build
pnpm --filter @matchwire/web build:types
pnpm payload:check
```

`pnpm payload:check` reads the production build. The build records which source
modules went into which chunk ([payload-graph.ts](payload-graph.ts) writes
`build/payload-graph.json`), and
[the check](../../scripts/check-web-initial-payload.mjs) fails when the scripts
every page loads first (`entry.client` and `root`, static imports followed)
contain zod, the main entry of `@matchwire/schema` or a decision card.
It also fails when either sign-up entrance (`/signin`, `/org/signup`) loads the
hands that move focus around an overlay or after an answer
(`overlay-close-focus`, `overlay-open-focus`, `overlay-open-focus-delay`,
`answer-leave-focus`); the `Banner` they draw reads its state from
`overlay-closing`.
A module mounted at the root imports constants from the schema package's
import-free entries (`@matchwire/schema/locale`,
`@matchwire/schema/string-limits`) and refusal wording from
[decision-refusal-text.ts](app/components/decision-refusal-text.ts).

`test:release` runs the `*.release.test.ts` files, which hold the release the
app names to Sentry and Langfuse to the root version; the root `pnpm test` runs
both lanes.

`test:int` needs a real database and freshly built dependencies; use
`just test-int web` or follow the [DB prerequisites](../../packages/db/README.md#integration-test-preconditions).
User journeys belong in [web-e2e](../web-e2e/README.md).
For copy changes, follow [i18n](../../docs/i18n.md), update all four catalogs,
and search the browser specs for the retired wording.

Crawl permissions, crawler roles, host/environment ownership and the delivery
probe live in the shared [crawler policy](../../docs/crawler-policy.md).
`/robots.txt` advertises the deployed jobs sitemap with the configured public
origin; it remains under the private/no-store and deployment/auth boundaries.
`/<key>.txt` ([app/routes/indexnow-key.tsx](app/routes/indexnow-key.tsx))
answers the host's IndexNow key — `MW_INDEXNOW_KEY`, a value treated as a
secret, as plain text, for search engines to verify the worker's notifications
against — in production only and under the same boundaries, reading no session
or database. The route takes every root `<name>.txt` nothing else answers and
answers a bodiless 404 for all but the key's own file, the path compared byte
for byte — the server ([server-root-text-file.ts](server-root-text-file.ts))
answers 404 itself to a target that only resolves to a root `<name>.txt`
(`/a/../<key>.txt`), so the key file has one spelling — and to a mutation as well, whatever body it
states (405 at the key's own file): `/indexnow-key.txt` whatever value is set, any path outside
production, and every path when there is no key or the value is one no host
may serve (not the protocol's shape, or `indexnow-key`).
`/api/health` answers `status` (the web-to-database probe), `commit`, the
full SHA the process was deployed from or `null`
([rule](../../docs/crawler-policy.md#deployed-commit)), and `edition`, the
edition the process booted as (`community` or `ee`); the 503 answer names both
too.
