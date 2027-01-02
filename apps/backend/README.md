# @matchwire/backend

[Project](../../README.md) · [Apps](../README.md) · [MCP](../../packages/mcp/README.md)

The HTTP host for matchwire's agent and integration surfaces. The same package
also supplies the background-worker executable. These are two separate
processes, built into one deployable backend image.

## Run

Use the [root development setup](../../docs/development/README.md) to prepare
the database and run the whole stack. To work on this package alone:

```bash
pnpm turbo run build --filter=@matchwire/backend^...
pnpm --filter @matchwire/backend dev
# In another terminal, with the same database/configuration:
pnpm --filter @matchwire/backend dev:worker
```

Both development scripts load the root `.env`. The server uses
`MW_BACKEND_PORT`, then `PORT`, then `8080`. `just dev` injects the checkout's
backend port; a standalone package command does not. It listens on every
address unless `HOST` names one. The startup line
`[backend] listening on http://<host>:<port>` (`localhost` without `HOST`)
carries the port the kernel chose when the configured one is `0`.

### How the server stops

On `SIGTERM` the server answers what it has taken, then ends with code 0
([src/server-stop.ts](src/server-stop.ts)):

- A request in flight at the signal is answered in full, an MCP call
  included, and so is a request that arrives after it on a connection still
  owed a response. Each connection is ended after the last response it owes
  ([`@matchwire/observability/server-drain`](../../packages/observability/README.md)).
- The listener closes: no new connection is taken, and a kept connection with
  nothing in flight is closed at once.
- Once every connection has ended, the buffered spans are flushed (two seconds
  at most) and the process exits.

With nothing in flight the process ends as fast as it did without the wait,
in some tens of milliseconds. No deadline is set here. A response that does
not end keeps the process until the platform kills it or a second `SIGTERM`
arrives, which ends it where it stands: a client that stopped reading does
that, and so does a route of the EE module that streams without end. A client
that keeps its own side of a connection open after the server has ended its
side holds the process for about six seconds, until Node's keep-alive
timeout. So how much of this a deployment sees is the window its platform
leaves between `SIGTERM` and the kill; with no window the requests in flight
are cut as before.

## HTTP surface

Routes are defined in [src/app.ts](src/app.ts).

| Endpoint                                        | Contract                                                                                                                                                                                                                                                        |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health`                                   | Unauthenticated process liveness plus the deployed `commit` (full SHA or `null`; [rule](../../docs/crawler-policy.md#deployed-commit)) and the booted `edition` (`community` or `ee`), `private, no-store` and noindex; not a database or worker readiness test |
| `/mcp`                                          | Candidate MCP entrance over Streamable HTTP                                                                                                                                                                                                                     |
| `/mcp/org`                                      | Hiring-team MCP entrance over Streamable HTTP                                                                                                                                                                                                                   |
| `/.well-known/oauth-protected-resource`         | Candidate resource metadata, when discovery is configured                                                                                                                                                                                                       |
| `/.well-known/oauth-protected-resource/mcp/org` | Staff resource metadata, when discovery is configured                                                                                                                                                                                                           |
| `POST /webhooks/resend`                         | Signed mail-provider events, configuration dependent                                                                                                                                                                                                            |
| `POST /webhooks/twilio/sms-status`              | Basic-authenticated SMS delivery-status callbacks, configuration dependent                                                                                                                                                                                      |

The REST surface — the search and matching mirrors and their OpenAPI document
— is the EE module's, served from the HTTP route bundle;
the community backend mounts no REST route, and answers those paths as paths
that never existed. There is no `/a2a` endpoint.

The two MCP entrances take `POST` only. They open no stream for messages of
the server's own and keep no session: a `GET`, a `DELETE` or any other method
is answered `405` with `Allow: POST` once the guard admits the request.

Both entrances serve MCP revision 2026-07-28 and the older revisions
2024-10-07 to 2025-11-25 (`docs/decisions/0014`). A request of revision
2026-07-28 names its revision and its client, and needs no `initialize`. A
client that starts with `initialize` is served in the older revision that it
asks for. Both kinds of client are shown the same tools, prompts and
instructions. On revision 2026-07-28 the answers to `server/discover`,
`tools/list` and `prompts/list` allow a client to keep them for five minutes,
for that caller only.

To download a smaller tool list, send `Accept-Encoding: gzip`. Both entrances
use gzip for a successful single `tools/list` request when the client accepts
it and does not prefer `identity`. They add `Accept-Encoding` to `Vary` even
when the client takes the uncompressed list. Decoding restores the exact
event stream for older clients or JSON for the current revision. The backend
leaves errors, notifications, batches and already encoded responses alone.

### How an entrance admits a request

One guard ([src/bearer-guard.ts](src/bearer-guard.ts)) stands in front of
`/mcp`, `/mcp/org` and every bearer route of an EE module, and takes a request
through these steps in order (`docs/decisions/0277`).

1. The guard reads the client address's budget. If no slots remain, it
   returns `429` immediately.
2. On an entrance, the guard checks [the origin](src/mcp-origin.ts).
   A missing `Origin` passes. The guard counts a refused origin and an
   allowed preflight against the address before returning `403` and `204`
   respectively. Neither reaches the credential check.
3. For a bearer secret, the guard reads the credential's budget. If no
   slots remain, it returns `429` without consulting the database. Otherwise
   it checks the credential for this route. A missing or malformed header
   skips both the credential read and the lookup.
4. The guard counts the request against the credential if it resolved,
   or against the address otherwise. A count over the limit takes precedence
   over any pending response and returns `429`, including in step 2.
   A missing, malformed, unknown, expired or revoked credential gets `401`.
   If the lookup failed, the guard returns `503`.
5. On an entrance, a method other than `POST` is answered `405`.
6. On an entrance, the usual JSON body limit is 384 KiB. Malformed
   JSON is `400`, a larger body `413`, an unsupported charset or encoding
   `415`. For one larger `register_material` file call to `/mcp`, the host
   requires a person-bound candidate with `material:write` and an uncompressed
   JSON body with a declared length. See [file limits](../../packages/mcp/README.md#add-a-file-to-a-candidates-materials).
   Each process accepts one such request at a time. A concurrent one gets
   `429` with `Retry-After`. The read times out after 30 seconds.
7. The host checks the scope of `tools/call` and, on revision
   `2026-07-28`, of `events/list` and `events/poll` (`403`).
   The MCP server answers the requests that pass.

A request attempts at most one count. A refusal at either budget read
skips the count. Only an admitted request reaches the body parser.

All bearer routes share each credential's budget. A spent credential can
therefore get `429` even after revocation or on a route for another audience.
The next request that passes both reads must authenticate afresh. Reads
reserve no slots, so concurrent requests can reach authentication together.
The count decides which requests pass.

With both Upstash settings present, instances share Redis counters under
`mw:rl:api`. Otherwise each process keeps its own sliding log. A normal
bearer request makes three serial limiter calls, including a credential
read even for an unknown secret. Reading a key creates no counter. Redis
may show a slot before the reported reset time, so the guard checks again
on each request.

There are two budgets, and both take their size from `MW_API_RATE_LIMIT`
(default 100) and `MW_API_RATE_WINDOW_S` (default 60): 100 requests a minute
for each credential, and 100 a minute for each address's requests without a
valid credential. A credential is counted under a digest of its secret that
names no person and is never logged. `RateLimit-Limit`, `RateLimit-Remaining`
and `RateLimit-Reset` describe the budget that decided the response, and
a `429` carries `Retry-After`. An MCP SDK client that starts with
`initialize` sends four requests to start a session and one for each tool
call, and Claude Code sent the same four to start. On revision 2026-07-28 the
SDK client sends two requests to start and one for each call. So one
credential's budget holds a start and at least 96 calls a minute. These numbers rest on clients run against a
local backend; a hosted client's session has not been measured.

A request's address is found as `MW_TRUST_PROXY` says
([the cache package](../../packages/cache/README.md#the-address-of-a-request),
`docs/decisions/0280`), and requests without a known address share one budget.
A value that cannot be read stops the process as it starts.

An address that has used up its budget is refused before the lookup, a
request with a valid credential included, until the window frees a slot.
The guard charges the address for a missing or unknown secret, a refused `Origin`, a preflight, and
a request answered `503` while the credential store could not be read.

The allowed origins are the origin of `MW_PUBLIC_WEB_URL`, the origin of
`MW_PUBLIC_BACKEND_URL` and each origin listed in `MW_MCP_ALLOWED_ORIGINS`
(comma-separated). They are read per request and compared as exact strings,
and with none configured every present `Origin` is refused, `null` included.
An MCP client that runs outside a browser sends no `Origin` and is not
affected. An answer to an allowed origin carries
`Access-Control-Allow-Origin`, `Vary: Origin` and
`Access-Control-Expose-Headers`; a preflight is answered with
`Access-Control-Allow-Methods: POST`, the headers the page asked to
send and `Access-Control-Max-Age: 600`. No answer carries
`Access-Control-Allow-Credentials`. A bearer route of an EE module judges no
`Origin`.

Every refusal the host writes itself has one body
([src/host-refusal.ts](src/host-refusal.ts)): the envelope a tool's refusal
carries, `{ "error": { "code", "reason"?, "details"? } }`, and on the two
entrances `message` beside it, one sentence in the language of the request's
`Accept-Language`, else English. A caller branches on `error.code` and
`error.reason`; the sentence is prose with no stability promise. The table of
statuses, codes and reasons is in
[the MCP package's README](../../packages/mcp/README.md#what-a-caller-reads-when-a-request-fails).
A bearer route of an EE module gets the same envelope without `message`.

The [MCP guide](../../packages/mcp/README.md) explains the two OAuth realms,
connection URLs, and bearer-key alternatives. When the guard reaches authentication and the count allows it,
missing or invalid credentials yield 401. Both `/mcp` and `/mcp/org` require the tool's scope for `tools/call`
and `notification:read` for both event methods. A missing scope on either
entrance or a bundle route yields 403 with the MCP step-up challenge
`WWW-Authenticate: Bearer error="insufficient_scope",
scope="<the grant plus the missing scope>"`, plus the entrance's
`resource_metadata` pointer when discovery is configured, so a client
re-authorizes for the wider scope; the body is the `forbidden` /
`insufficient_scope` envelope, and on an entrance its sentence names the
missing scope. A call naming a tool the entrance does not serve
is left to the MCP server's own answer. Errors use a typed envelope rather than
database messages or stack traces.

What the caller hears only as `internal`, or as a bare `503` or `500`, is
recorded for the operator: once on stderr and once as a Sentry event
(`docs/decisions/0266`). The stderr record's first line is
`mcp internal failure: <stage>` followed by `tool=<name>` or
`route=<route>` — the route as mounted, `/mcp`, `/mcp/org`, or
`POST /v1/search` for a bundle route, never the request's URL — and the rest
is the error with its stack and causes, a failed statement without its
parameters. The event carries the same as the tags `mcp_stage` and
`mcp_tool` or `mcp_route`. The stages the app records itself are `auth` (the
credential could not be resolved: the `503` of both MCP entrances and of a
bundle's bearer route) and `server` (the MCP server could not be built or
handed the request: the `500`, and the same failure after the response has
begun); a tool call's own stages, and `seat` on a bundle's bearer route, are
recorded by [the MCP package](../../packages/mcp/README.md#tools-and-contracts).
What a bundle route's handler catches itself is not recorded here.

If a limiter operation throws or times out, the guard skips further
limiter calls for that request. It still enforces authentication and
authorization and sends no rate headers. Each operation can wait up to
one second (`docs/decisions/0269`). A timed-out count may still complete.
The guard records one outcome per request (`docs/decisions/0267`). At
most once per five minutes per process it reports failures on stderr as
`rate limit fail-open: <cause> passed=<n>`, where the cause is `error` or
`timeout` and `<n>` is how many requests passed the limiter without a confirmed count since the previous
record, followed by the error; and as one Sentry event tagged
`rate_limit_fail_open` with the cause. The first request that receives all its limiter answers after such a
record, even an early refusal, writes one stderr line, `rate limit fail-open ended passed=<n>`, and
no event. The stderr record names no route, URL, client IP or credential key, and the error
handed to Sentry holds none: the shared limiter's error says only the kind of
failure, as
[the cache package](../../packages/cache/README.md#configuration-and-use)
describes. What Sentry itself attaches to an event about the request it was
captured in is reduced as for every other event (`docs/decisions/0020`).

### Routes an EE module adds

A loaded EE module can add routes of its own by registering one bundle on
`httpRouteBundleSlot` from `@matchwire/edition`. Each item is
`{ method, path, access, handler }`, with an optional `rawBody`, and
[src/edition-routes.ts](src/edition-routes.ts) reads the bundle when the app is
assembled.

- The routes are mounted in registration order, after every core route. The
  app mounts no body parser outside a route: each route reads its body with
  a parser of its own, and a request to a path or a method that no route
  serves is answered `404` with nothing of its body read (an `OPTIONS` on a
  mounted path gets Express's automatic `200` with `Allow`, also unread).
- A route without `rawBody` gets a JSON parser as the last of its own
  handlers before `handler`, so `req.body` is the parsed JSON. A body over
  100 KiB (`REST_JSON_BODY_LIMIT_BYTES`) is answered `413`, malformed JSON
  `400` `malformed_json`, a body that does not decompress `400`
  `malformed_body`, and an unsupported charset or encoding `415`, each before
  the handler. That parser reads a body only under
  `Content-Type: application/json`, whatever the case or the parameters of
  the header. A request that declares a body under any other type, or under
  none, is answered `415` `refused` `unsupported_media_type` before the
  parser, on every method. On a `bearer` route the guard runs before both, so
  a caller whom the guard stops gets the guard's answer (`429`, `401`, `403`
  or `503`) whatever the body, nothing of that body is read, and the answers
  about the body carry the `RateLimit-*` headers of the credential's budget.
  A `public` route has no guard, so its body is read for any caller. A
  request declares a body with a `Transfer-Encoding` header or a
  `Content-Length` above zero. One that declares none reaches the handler
  with `req.body` as `{}`, whatever its `Content-Type`.
- A route that declares `rawBody: { limit }` gets a raw parser of its own in
  place of the JSON parser. Its `req.body` is a `Buffer` of the body, unparsed,
  whatever the `Content-Type` — what a signature check needs — and a body
  over `limit` bytes is answered `413` before the handler. As on the core's
  own raw routes, a `gzip` or `deflate` body is inflated first and `limit`
  counts the inflated bytes; one that does not decompress is answered `400`
  `malformed_body` before the handler. An empty body is an empty `Buffer`; a
  request that declares no body at all (no `Content-Length`, no
  `Transfer-Encoding`) leaves `req.body` as `{}`.
- `handler` is `(req, res, caller)`, typed `EditionRouteHandler`. It has no
  `next`. A handler that throws, or whose promise rejects, is reported to
  Sentry and answered with the `500` `internal` envelope, whatever status or
  `type` the thrown value carries: the app reports a new error naming the
  route, with the thrown value as its `cause`.
- `access` is required. `{ kind: "public" }` runs the handler with no
  credential check and no rate limit, and `caller` is `undefined`.
- `{ kind: "bearer", scope, oauthStores }` puts the core's own guard in front
  of the handler, in the order the core's bearer routes take it
  ([above](#how-an-entrance-admits-a-request)): the read of the address's
  budget (429), then the credential budget (429) and authentication (401 with the
  challenge; 503 when resolution itself fails), then the count against the
  credential's budget or the address's (429), then `scope` (403
  `insufficient_scope`, with the `WWW-Authenticate: Bearer
error="insufficient_scope", scope="…"` step-up challenge the MCP entrances
  send, pointing at the same metadata document the 401 does), then the seat of
  the person an employer credential is bound to, read as an MCP tool call
  reads it (403 `subject_not_member` when that person has no membership in
  the credential's organization, 403 `seat_restricted` for the evaluator
  seat; 503 when the read itself fails). The handler runs only for a
  credential that holds the scope and passes the seat check, and `caller` is
  the `ResolvedViewer` it resolved to. No bundle route opens to the evaluator
  seat.
  `oauthStores` is `"candidate"`, `"employer"` or `"both"`: which realm's
  OAuth tokens the route accepts beside API keys. The handler never calls the
  guard itself and cannot skip it. With `rawBody` as well, the guard runs
  before the body is read. `scope` is one of the process's scopes — the core
  ones and the ones the module's api-scopes bundle added at boot — and the
  wildcard `*` itself cannot be declared as a scope: a misspelt scope, or one
  the module forgot to add, stops the boot instead of mounting a route that
  only a wildcard key could reach.
- When the bundle is not empty, the app logs one line when it is assembled,
  listing every mounted route with its access:
  `edition routes: POST /example [public], POST /example-bearer [bearer]`. Read it
  at each deployment to see which routes the module opened without a
  credential.

The bundle is checked whole before any route is mounted. Assembling the app
throws, naming the slot and the item, so the process stops before it listens
and no route of the bundle is mounted, when an entry:

- is not an object;
- has a `method` other than `get`, `post`, `put`, `patch` or `delete`, in
  lower case;
- has a `path` that is not `/` followed by segments of lower-case letters,
  digits, `.`, `_` and `-` joined by `/` — no parameter, no wildcard, no
  trailing slash, so two routes answer the same request only when their
  paths are the same string;
- has a `handler` that is not a function;
- does not declare its `access` as one of the two kinds, or declares
  `bearer` without a non-empty string `scope` other than `*` and an
  `oauthStores` of the three values, or with a `scope` the process does not
  have;
- takes a path a core route answers, or a path under one, whatever the
  method — a path has one owner, and the core's list is `CORE_ROUTE_PATHS` in
  [src/app.ts](src/app.ts);
- repeats a method and path already in the bundle. The same path under
  another method is a second route;
- declares a `rawBody` that is not `{ limit }`, or a `limit` that is not a
  whole number of bytes from 1 to `EDITION_RAW_BODY_MAX_BYTES`
  ([src/body-limits.ts](src/body-limits.ts): 1 MiB, the largest raw body the
  core itself accepts from an unauthenticated caller).

In community, or when the module registers no bundle or an empty one, nothing
is mounted and nothing is logged: a path the bundle would have carried answers
like any path that never existed.

### MCP activity

An optional extension is told when a person's AI connects over HTTP. It is
told after a successful answer to `initialize`, and on revision 2026-07-28
after a successful answer to `server/discover` or `tools/list`, because a
client of that revision may send either first. For a client of that
revision that sends both, the extension is told twice, and again for each
later `tools/list`. An
answer that failed or did not leave tells nothing.
A read is confirmed separately by the tool after validation. The server
forwards no message bodies or credentials to this extension.

The HTTP host checks Global Privacy Control separately on each request.
A `Sec-GPC` header suppresses the optional notification that a tool returned
an anonymous profile. This also applies to requests that use an employer key.

## Code map

- [src/server.ts](src/server.ts): observability, worker-schema initialization,
  edition boot, HTTP listen, and the stop
  ([src/server-stop.ts](src/server-stop.ts), [How the server stops](#how-the-server-stops)).
- [src/app.ts](src/app.ts): HTTP routing, body limits, authentication, transport.
  Assembling the app also checks the loaded edition's MCP tool bundle, so one
  the MCP server would refuse stops the process before it listens
  ([Tools an EE module adds](../../packages/mcp/README.md#tools-an-ee-module-adds)).
- [src/edition-routes.ts](src/edition-routes.ts): reads and checks the HTTP
  routes the loaded EE module adds ([Routes an EE module adds](#routes-an-ee-module-adds)).
- [src/edition-boot.ts](src/edition-boot.ts): the edition boot the server and
  the worker share. Right after the load it takes the loaded EE module's
  notification kinds and API scopes in, so a bundle its vocabulary refuses
  stops the process before it listens or runs a task
  ([Notification kinds](../../packages/edition/README.md#notification-kinds),
  [API scopes](../../packages/edition/README.md#api-scopes)).
- [src/oauth-discovery.ts](src/oauth-discovery.ts): resource metadata and challenges.
- [src/worker.ts](src/worker.ts): edition boot, the wait for the core
  migrations and then for the loaded edition's own (this service has no
  pre-deploy command of its own), job runner, operational signals, graceful
  shutdown ([src/worker-stop.ts](src/worker-stop.ts)): the process takes its own
  stop signals (SIGTERM, SIGINT and the others Graphile Worker took), stops the
  runner after its running jobs finish, then flushes its spans and closes its
  database pool, and ends with code 0. Jobs still running five seconds after
  the first signal are failed and their locks released, so the next worker
  runs them again seconds later, and the process then ends with code 1 after
  the flush; every signal after the first does nothing. Railway waits 20 seconds
  (`drainingSeconds` in [railway/worker.json](../../railway/worker.json)) before
  it kills the process. Right after the edition boot it reads the recurring tasks'
  check-in monitors, the core ones and those of the loaded edition's worker
  task bundle, so a bundle `@matchwire/jobs` refuses stops the process before
  it waits for migrations or starts a runner
  ([Tasks an EE module adds](../../packages/jobs/README.md#tasks-an-ee-module-adds)).
  The runner's silent failures, a worker that fails every job fetch for a minute and
  a recurring minute whose jobs never reached the queue, become a log line and
  a Sentry event ([src/worker-runner-failures.ts](src/worker-runner-failures.ts)).
  So do the queue jobs that used up their attempts: every morning the count
  `queue:exhausted_jobs` hands each task's count to the same file, one Sentry
  issue per task whose message names the task and the count, recurring until
  the jobs are removed.
  Every job runs on a Sentry scope of its own and its failure is reported on
  that scope, so a failed job's event carries that job's tags and log lines
  and no other job's ([src/worker-job-scope.ts](src/worker-job-scope.ts)).
  A model call the provider refused for good is one Sentry event per status
  word an hour in each process, from the listener `instrument.mjs` seats
  ([provider failures](../../packages/observability/README.md),
  ADR-0168).
  The record of a `fetch` call a request or job makes is on that request's or
  job's event too, whichever of them opened the connection
  ([instrument.mjs](instrument.mjs),
  [ADR-0020](../../docs/decisions/0020-observability.md#error-and-trace-correlation)).
- [src/edition-migrations.ts](src/edition-migrations.ts): the second half of
  that wait — the journal the loaded EE module registers, which the core
  cannot read for itself.
- [Dockerfile](Dockerfile): shared server/worker image.

Business rules remain in [db](../../packages/db/README.md), tool contracts in
[mcp](../../packages/mcp/README.md), and task bodies in [jobs](../../packages/jobs/README.md).

## Validate and regenerate

```bash
pnpm --filter @matchwire/backend test
pnpm --filter @matchwire/backend test:release
pnpm --filter @matchwire/backend typecheck
pnpm --filter @matchwire/backend build
```

`test:release` runs the `*.release.test.ts` files, which hold the release the
service names to Sentry and Langfuse to the root version; the root `pnpm test`
runs both lanes.

Database integration
tests have the [shared prerequisites](../../packages/db/README.md#integration-test-preconditions).
The [synthetic quality world](src/testing/README.md) replays bounded, logical
candidate/employer traces through real HTTP MCP against an isolated database.
Its CI `quality:ai` command uses independent, persistent Claude Code
actor sessions with their own real MCP tools, then admits safe v2 evidence and
replays every operation in a fresh world. The testing guide documents isolation,
shared budgets, measured coverage and cleanup.
The 19:17JST schedule and explicit `quality-daily` mode share a daily start before the
independent MCP and UI actors, then collects verified receipts and complete inventories. Strict UI and mixed records retain their original surface and order through the existing diagnosis and writer.
The start command shares one 200-request/120-second boundary across current-run
binding, all available run metadata, authenticated checkpoint restoration and
attempt-1 job classification, including downloads and redirects. Each request uses
at most 30 seconds or the remaining time. Incomplete history exits nonzero and can
publish partial classification progress in the existing start artifact, without a
start selection. An incomplete start prints one line saying how far it got and
what stopped it, with no response text, URL or message (the testing guide explains how to read it). A separate admission receipt authenticates that progress; fresh
metadata permits reuse of unchanged terminal jobs. Only a complete current start
and verified artifact permit the actor. Saving and restoration share the existing
8MiB document and 64MiB store limits; storage failure preserves prior evidence and
does not grant a start.
Recovery dispatches do not start another actor or diagnosis. The `Quality diagnosis`
job reads the daily history once, as the testing guide's
[daily chain](src/testing/README.md#the-daily-chain-after-the-explorations)
describes, and the producer performs bounded source/main replay plus isolated
OAuth cause confirmation. An independent writer job consumes the verified
diagnosis of its own run in reuse-only mode and keeps unresolved trials pending.
A writer an exception ended prints one line saying which stage it was in and
what kind of failure stopped it, with no response text, URL, path or message
(the testing guide explains how to read it).
The consumer fetches main again before reuse: a diagnosis its own run published
(same run number, any attempt) is settled at the revision it read while fetched
main still holds that revision, whatever landed after it, and another run's — or
any diagnosis read outside Actions — only while fetched main equals that revision
in the two contract documents and in every path outside documentation.
It first reconciles saved native effects using immutable
intent and read-only calls, even when current diagnosis is missing or stale.
Only a current complete same-cause bug permits remaining writes; a nonbug outcome
requires settled historical obligations. The job uploads checkpoints and a
complete manifest only after every required diagnosis and native readback is confirmed. The next
daily read takes a writer document that says `complete` as the end of its record.
`quality:intake --replay` reads the strict accepted-v1 corpus and checks each
preserved original trace in the DB regression lane. New exploration artifacts
use the separate v2 record boundary described in the testing guide. After merge,
the quality sweep replays the immutable original at the fixing SHA and validates
all actions/checks with `summarizeReplay`; merge and verified repair remain separate.
The [fixed browser journey](../web-e2e/README.md#fixed-mcpui-quality-journey)
uses an opt-in seam on this world to check real MCP/UI parity without widening
the AI exploration vocabulary.
For deployment and migration ordering, see [docker](../../docker/README.md).
