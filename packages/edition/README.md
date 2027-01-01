# @matchwire/edition

[Package map](../README.md)

The AGPL-side interface for optional commercial extensions. Core applications
depend on these types and slots; they never import `@matchwire/ee`.

## Boot and lookup

Application entrypoints call `await loadEdition()` before looking up extensions,
and take the module's notification kinds and API scopes in as the next two
statements ([Notification kinds](#notification-kinds), [API scopes](#api-scopes)).

- Without `MW_EE_MODULE`, boot selects `community` and imports no extension.
- With it, the loader imports the specified module and calls its exported
  `register(registry, host)`. Valid edition metadata is required. A module
  that declares only `register(registry)` boots the same way.
- A configured module that cannot load or register fails boot. Correct the
  configuration; the loader does not silently fall back to community mode.

Boot is idempotent within a process. Registry state is shared across bundled
and preloaded copies through global symbols. Callers use `getEdition`,
`hasExtension`, `getExtension`, and `getExtensionBundle` to choose available
capabilities.

Locally, `just ee-dev <private matchwire-ee checkout>` sets both variables for
one checkout: it installs the private tree's packed `@matchwire/ee` into
`apps/web` and `apps/backend` and writes `MW_EE_MODULE` and `MW_EE_WEB_MODULE`
as a marked block in that checkout's `.env`, pointing at the installed copies;
`just ee-off` removes all of it (ADR-0248). `/api/health` and the backend's
`/health` answer `edition` so the running edition is readable without a boot
log.

### Host services

`host` is how an EE module reports without depending on an observability SDK.
The module keeps it in its own closure and calls it from whatever it
registered.

- `host.captureException(error, context?)` and
  `host.captureMessage(message, context?)` report an error or a message.
- `host.logger.warn(message, ...details)` and
  `host.logger.error(message, ...details)` write to the console. There is no
  `info`: on the stdio transport standard output is the protocol wire.
- `context` carries three keys and no others: `tags` (a flat record of
  strings, numbers and booleans), `contexts` (named plain objects) and `level`
  (`"info"`, `"warning"` or `"error"`). Any other key is dropped before the
  report leaves. `tags` and `contexts` hold opaque identifiers and counts
  only, never a person's data — the hosts' event scrubbers do not pattern-scrub
  them.
- Every method returns nothing, never throws and never waits for delivery. A
  tracker that throws or rejects costs one `console.error` line.

A boot site whose process initialized an error-tracking SDK connects it with
`loadEdition({ host: createHostServices(sdk) })`, where `sdk` is anything with
`captureException` and `captureMessage`; this package depends on no SDK. A
boot site that passes no `host` gets services that write to standard error
only: `console.error` for an exception and for a message at level `"error"`,
`console.warn` for any other message.

The first `loadEdition` call decides the host, as it decides everything else:
a later call's `host` reaches no one. The host is not kept in the registry
state and the core never reads it back — core code calls its own SDK directly.
On a community boot no `host` is handed to anyone.

## Bundle slots

A bundle slot holds one readonly array of contributions of a single kind
(`ExtensionBundleSlot<T>`). The EE module registers the whole array once,
inside `register(registry, host)`. A second array for the same slot fails like any
other double registration — the second call throws and the first array stays —
because when a module is evaluated twice the registry cannot tell a repeated
bundle from a different one.

Composition points read a bundle with `getExtensionBundle(slot)`:

- An unregistered slot reads as an empty, frozen array. Community code has no
  branch and adds nothing.
- A registered bundle is returned as the same array the module registered, from
  every copy of this package in the process.
- A registered value that is not an array throws at the read and names the slot.
  That is the only shape the registry checks; each kind validates its own items
  where it composes them.

Bundle items carry functions and plain values. Readers never use `instanceof`
on them, because two copies of a module do not share classes.

## Generic bundle kinds

The kinds in this section are generic: this package ships the item type and
the one function that reads the bundle, and the route or write path that uses a
kind declares its own slot with its own argument and result types. With nothing
registered, each reader behaves as if the kind did not exist.

### Route intents

`RouteIntent<TArgs, TResult>` is `{ intent, handle(args) }`: one form intent an
EE module adds to a route's action. `findRouteIntent(slot, intent, coreIntents)`
returns the entry registered for `intent`, or `undefined` when the value is not
a string or no entry has that name; the route then gives its usual
unknown-intent answer. `coreIntents` lists the names the route handles itself.

The function throws when the bundle registers a name twice, registers a name in
`coreIntents`, or holds an entry that is not `{ intent: non-empty string,
handle: function }`. It checks the whole bundle on every call, so an entry the
core would shadow is refused even when another name is requested. Handlers
return plain objects or a standard `Response`.

What an entry answers is declared per slot, by the route that reads it.
`orgAuthIntentSlot` and `reportIntentSlot` answer `RouteIntentResult` by
alias, the two shapes those routes' own actions answer with: `{ error }`,
which the route answers as its 400, or `{ ok: true, intent }`, which may
carry further fields under the module's own names. `orgMembersIntentSlot`
answers `OrgMembersIntentResult`, the same refusal or a completion `{ ok:
true, intent, note }`, below. `orgSigninIntentSlot`
answers the sign-in screen's own step values, `OrgSigninIntentResult`, below.
Four slots are declared today. `orgAuthIntentSlot` (id
`org-auth-intents`) is the intents a module adds to the organization settings'
authentication tab beyond the tab's own branches; an entry receives
`OrgAuthIntentArgs` — `request`, `formData`, `organizationId` and the request's
translator `t` — and answers `OrgAuthIntentResult`, the shared shape by alias.
`reportIntentSlot` (id `report-intents`) is the intents a module adds to the
employer report's action beyond the report's own branch, which the action asks
before that branch; an entry receives `ReportIntentArgs` — the tab's four and
`personId`, the viewer, since a setting a module keeps per person is written
to the person's own row — and answers `ReportIntentResult`, the same shape by
alias. The report's form names its intent field `_action`; an entry's `intent`
is matched against that field's value. `orgMembersIntentSlot` (id
`org-members-intents`) is the intents a module adds to the organization
settings' members tab beyond the tab's own branches, which the action asks
before those branches and after its administrator gate; an entry receives
`OrgMembersIntentArgs` — the authentication tab's four, `request`,
`formData`, `organizationId` and `t` — and answers `OrgMembersIntentResult`:
the shared refusal `{ error }`, or `{ ok: true, intent, note }`, where
`note` is the completion sentence in the reader's language. The entries are
sent from a member row's menu, which has closed by the time the answer
lands, so the page says `note` in its own completion toast and passes on no
other field. Whom an intent is about is the module's own form field, and
the module's to check against the organization. `orgSigninIntentSlot` (id
`org-signin-intents`) is the intents a module adds to the staff sign-in
screen's identify step beyond the step's own branch — every entry is a submit
of the identify form, and the action runs the identify step's Origin and
address checks for it first; an entry receives `OrgSigninIntentArgs` —
`request`, `formData`, `email`, the validated address, and `t`, with no
organization since nobody is signed in yet — and answers
`OrgSigninIntentResult`, one of the screen's step values: `{ step:
"identify", error }`, which the action answers as its 400, or `{ step:
"password", email }`. Community registers nothing, and an intent no entry
names falls through to the password arm's input validation as it always did.

### Before-write hooks

`BeforeWriteHook<TInput, TCode>` is `{ id, check(input) }` and answers with a
`WriteVerdict`: `{ ok: true }` or `{ ok: false, code }`.
`runBeforeWriteHooks(slot, input)` asks the hooks in registration order, one at
a time. It returns the first refusal as the hook gave it and does not ask the
rest; if every hook allows, or none is registered, it returns `{ ok: true }`.

The check fails closed. A hook that throws, a malformed entry, or an answer in
neither verdict shape rejects the returned promise, and the caller must not
perform the write. Entries are validated before the first hook is asked.

`orgAuthBeforeProviderDeleteSlot`
(id `org-auth-before-provider-delete`) is asked by the authentication tab
before it deletes one of the organization's identity providers. A hook
receives `StaffSsoProviderDeleteInput` — `organizationId` and `id`, the
provider row's id — and the sentence for a refusing code is asked of the text
point `orgAuthRefusalTextPoint` below.

When a candidate closes their account and keeps a staff login or an
organization membership, `deleteCandidateAccount` runs
`candidateAccountCloseBeforeSweepSlot` (id `candidate-account-close-before-sweep`)
once, before deleting stored objects or candidate rows. Each hook receives
`CandidateAccountClose` with just `personId` and the open transaction in `db`.
Use that transaction for candidate-only changes. Do not take another connection
or send anything externally. A refusal, exception, or malformed answer stops
the close. If a later step fails, the hook's database changes roll back with
the close. With no registration the close proceeds as usual. If neither a
staff login nor a membership remains, only the full erasure hook runs.

`personErasureBeforeSweepSlot` (id
`person-erasure-before-sweep`) is run by `@matchwire/db`'s person erasure
inside its transaction, after its own refusals and before the non-DB edges
and the sweep. A hook receives `PersonErasure` — `personId`, the opaque
`subjectToken` the person's credentials were minted under, and `db`, the
erasure's open transaction — and a module that holds credentials under that
token revokes them there, so an erased person's agent cannot keep
authenticating. A refusal or a throw here is no erasure refusal: the core
rolls the transaction back and the erasure is retried. A hook reads and
writes through `db` and takes no other connection
([ADR-0265](../../docs/decisions/0265-the-shared-database-pool-bounds-the-wait-for-a-connection-at-ten-seconds.md)):
its write commits with the erasure, and if a later edge or the sweep fails,
the person stands and the module's revocation rolls back with everything
else. `db` is `@matchwire/db`'s transaction handle, typed `unknown` because
this package cannot name it.

### After-commit hooks

`AfterCommitHook<TInput>` is `{ id, run(input) }`.
`runAfterCommitHooks(slot, input, onFailure)` runs the hooks in registration
order, one at a time, after the caller's write has committed.

The run fails soft, and this function is the only place that rule is written;
callers add no `try`/`catch`. A hook that throws, a malformed entry, or a
registered value that is not an array is passed to `onFailure` as
`{ slotId, hookId, error }` (`hookId` is `null` when the entry cannot be
identified), and the remaining hooks still run. Only an array that cannot
itself be read ends the run early, after one report. The returned promise does
not reject for any of these, nor when `onFailure` itself throws or rejects. An
asynchronous `onFailure` is not awaited: the next hook runs without waiting
for the report. `onFailure` is required: the calling host connects it to its
own error reporting.

A call before `loadEdition()` completes still throws. That is a boot-order
mistake, not a hook failure.

The following slots are run by `@matchwire/db` once
the transaction it announces has committed; `@matchwire/db` depends on this
package for those reads, not the other way round: this package depends on no
workspace package, so the seam stays acyclic. Every test lane that drives the
announcing writers boots a decided edition first (community, pinned with an
empty env), the way the product servers do.

`accountAfterCommitSlot` (id `account-after-commit`) receives an
`AccountCommit` when the candidate auth store creates an account, a
staff invitation creates a login, a self-service application issues an
organization or a staff membership
completes onboarding for the first time. The candidate time comes from
the inserted account. Staff times use the database clock at the write.
A new application can reuse a pending row. Match both its request ID and
the precise revision time, and discard an ambiguous match. The web host
starts optional preparation for one request. Read headers only. Keep
the result under the opaque operation key without retaining the request.
Only a completed submission to a registration form sets `prepare.signupStart`.
It identifies the realm, entry and submission time even if registration
subsequently fails. Retain the operation for a possible creation after
observing the start. Once the pending row commits,
`applied` carries the operation and revision before mail delivery begins.
Delivery can fail after confirmation. If a failed replacement restores
the previous link, that link keeps its original revision.
A confirmation has a different request and operation. A subscriber can
receive these calls out of order. Neither preparation nor notification
delays the action. Community registers nothing.

The same bundle receives `login` for an existing account's final session.
A candidate who returns from a social provider or opens a magic link
may use the operation prepared for a potential new candidate. Neither
method announces a signup start. For two factors, `challenge` can call
`allow` only after confirming permission for this request. The host then
recognizes that pending challenge for at most ten minutes on the same
worker. A full cache, a slow decision or a different worker can drop
the observation. Prepare again and recheck permission at completion.

`login` and `candidate_created` carry `session` when the completing answer
set the realm's session cookie. It is the lowercase hex SHA-256 of that
cookie's `name=value` pair as the browser will send it, so a later request
that holds the same session yields the same value. It is absent when the
answer set no session, such as a registration that waits for email
verification, and on a creation without a request. A first registration
through the sign-up form, a magic link or a social provider is announced
once, after the answer of that endpoint has set its session. For two
factors, `session` comes from the answer that completed the second factor.

`candidateProfileAfterCommitSlot` (id `candidate-profile-after-commit`)
receives one `CandidateProfileCommit` when a candidate adds the first work
or education entry to an empty history, completes onboarding or becomes
eligible for matching. Several flags can be true together. They describe
one change and make no claim about earlier transitions. The write time is
the database clock at the write in UTC with six fractional digits. The
optional web `prepare` receives the authenticated request before the action
reads it. Observe headers only, discard the request and use `operation` as
a WeakMap key for that action's commits. MCP supplies a key only for a bound operation. Neither
phase is awaited or retried. Community registers no hook.

`jobPostingAfterCommitSlot` (id `job-posting-after-commit`) receives a
`JobPostingCommit` for each new draft and each transition onto the market.
The web server calls the optional `prepare` before saving. Check the request
there without reading its body or retaining it. Keep the result in a WeakMap
keyed by `operation`. Creating and publishing in one action shares that key.
Use only evidence available at the time of the write. A late answer cannot
authorize an earlier event. MCP uses its own operation. Neither phase delays
the write or its response.

Every publication carries `jobPublication` and `organizationPublication`.
Each is `first`, `later` or `unknown`. `unknown` means that the job or the
organization is older than the record of first publications. Treat a missing
field as `unknown`, because an older core sends none. A creation carries
neither field.

`jobListingAfterCommitSlot` (id `job-listing-after-commit`) uses the same
preparation contract. It receives the first public version when an action
by a staff member makes the listing visible. An external grant can leave
the listing hidden. Check the committed version and timestamp against
the publication outbox and the permission's first publication time.

`mcpActivitySlot` (id `mcp-activity`) distinguishes a successful code
exchange, an initialized connection and a validated profile or posting
read. Preparation sees the OAuth principal, a fresh operation key and the
request's Global Privacy Control signal. Check permission independently
for this operation. A credential cannot establish that permission or
identify a browser visit. Use the same key for a candidate or job commit
from this request. Reconnects can repeat a success. No event contains a
credential or tool content.

`anonymousProfileReturnSlot` (id `anonymous-profile-return`) reports an
anonymous profile in a successful company response. Each notification
identifies the organization, the candidate by person ID or subject token,
the channel, the surface and the time. It establishes neither a human
view nor permission to collect data. The subscriber must verify permission
before recording anything, resolve both references to the same person
and count the first response once per person and organization.
The host never waits for the subscriber.

`pairMilestoneAfterCommitSlot` (id `pair-milestone-after-commit`) runs once a
pair milestone has committed — the pair's mutual opening over a job or on the
agreed terms, or a candidacy's first interview confirmation on a job. A hook
receives `PairMilestone` — `organizationId`, `jobId` (`null` on the agreed
terms) and `event`, one of `mutual_opening` and `interview_confirmed` — and
reacts in a transaction of its own; the transaction that committed is over.
The data layer runs this slot from its five outermost writers, after each
one's own transaction has resolved.

`selectionAfterCommitSlot` (id `selection-after-commit`) receives one
`SelectionCommit` per eligible write. Both events identify the candidate,
organization, time on the written row and a unique occurrence.
`terms_proposed` identifies the agreement and whether the writer reused
its row. `interview_continued` identifies the candidacy and slot and
whether the candidate had already decided to continue on that slot.
The subscriber must check the candidate's permission independently.
A staff request conveys no permission on the candidate's behalf.
Delivery can be late, out of order or absent. The first event observed
cannot by itself establish the first action.

`orgSignupAfterIssuanceSlot` (id `org-signup-after-issuance`) runs once the
self-serve signup's completion, `completeOrgSignup`, has committed the
organization, its founder's membership and the staff account. A hook receives
`OrgSignupIssuance` — the issued `organizationId` and nothing else, so nothing
about the founder travels to a module — and reacts in a transaction of its
own. A refused completion issues nothing and announces nothing. Community
registers nothing here: the signup is complete as the data layer left it.

## MCP tools

`mcpToolBundleSlot` (id `mcp-tools`) is the bundle of MCP tools an EE module
adds to the product server. This package declares the slot and nothing else
about it: the item type, `McpToolContribution`, is `unknown`, and no function
here reads the bundle. A tool definition is made of `@matchwire/mcp`'s types
and of zod schemas, and `@matchwire/mcp` depends on this package, not the
other way round. The module writes each item with `defineTool` from
`@matchwire/mcp` and registers the array once; `editionTools()` in
`@matchwire/mcp` reads it back each time it composes a server
([Tools an EE module adds](../mcp/README.md#tools-an-ee-module-adds)).

With the slot unregistered or empty, the server registers the core tools only.

## Worker tasks

`workerTaskBundleSlot` (id `worker-tasks`) is the bundle of tasks an EE module
adds to the worker. An item, `WorkerTaskContribution`, is `{ name, task }`:
the task identifier jobs are enqueued under, and the Graphile Worker task
function. A task the worker also fires on a schedule declares `cron` (one
whole crontab line) and `monitor` (`{ checkinMargin, maxRuntime }`, in
minutes) as well, both or neither. This package declares the slot and the item type and nothing else:
`task` is typed `unknown`, and no function here reads the bundle, because a
task function's type comes from `graphile-worker` and this package does not
depend on it. The module writes `task` as a `Task` from `graphile-worker` and
registers the array once; `@matchwire/jobs` reads it back when the worker
starts its runner
([Tasks an EE module adds](../jobs/README.md#tasks-an-ee-module-adds)).

With the slot unregistered or empty, the worker runs the core tasks on the
core schedule only.
`@matchwire/jobs` refuses a bundle whose entries are not named task functions,
whose names collide with each other or with a core task, or whose `cron` or
`monitor` fails one of its checks
([the full list](../jobs/README.md#tasks-an-ee-module-adds)).

## HTTP routes

`httpRouteBundleSlot` (id `http-routes`) is the bundle of HTTP routes an EE
module adds to the backend's HTTP app. An item, `HttpRouteContribution`, is
`{ method, path, access, handler }`: a lower-case method (`get`, `post`, `put`,
`patch` or `delete`), a fixed path, how the host treats the request before the
handler runs, and the handler. `access` has no default. `{ kind: "public" }`
means no credential check and no rate limit: the handler authenticates the
request itself, or serves something anyone may read.
`{ kind: "bearer", scope, oauthStores }` has the backend apply its rate limit,
resolve the bearer credential, require `scope` and — for an employer credential
bound to a person — require that person to hold a full seat in the
organization today (a member or an admin, not an evaluator) before the handler
runs, and hand the handler the caller it resolved. The backend reads the body
of a request to such a route only after those checks, so a caller whom they
stop gets their answer whatever the body. A route that reads the body unparsed
also declares `rawBody: { limit }`, a byte count, and is handed the body as a
`Buffer`; any other route is handed the parsed JSON. On such a route the
backend answers `415` before the handler when a request declares a body under a
`Content-Type` other than `application/json`, or under none, and hands the
handler `{}` when a request declares no body.

This package declares the slot and the item type and nothing else: `handler`
is typed `unknown`, and no function here reads the bundle, because a handler's
arguments are Express's request and response and this package does not depend
on Express. The module writes the handler against the backend's handler type
and registers the array once; `editionRoutes()` in the backend reads it back
when it assembles the app
([Routes an EE module adds](../../apps/backend/README.md#routes-an-ee-module-adds)).

With the slot unregistered or empty, the app serves the core routes only.
The backend refuses a bundle with an entry that is not a route object, whose
method, path, handler, access or raw-body limit fails its check, whose bearer
scope the process does not have, or whose path collides with a core route or
with another entry
([the full list](../../apps/backend/README.md#routes-an-ee-module-adds)).

## Notification kinds

`notificationKindBundleSlot` (id `notification-kinds`) is the bundle of
notification kinds an EE module adds beside the core ones. An item,
`NotificationKindContribution`, is plain data:
`{ kind, workClass, subjectKind, description, displayName }`, and
`subjectDescription` when `subjectKind` is a subject kind of the module's own.
An entry may also have `send`, which says how the kind goes out by email and
push.

```ts
send: {
  // One plain line each, in every language the product speaks.
  copy: { en: { subject: "…", body: "…" } /* , ja, zh-Hans, zh-Hant */ },
  path: "/org/reports",
  control: { settingsRow: { key: "report_notices", label: { en: "…" /* , … */ } } },
}
```

`control` says how the recipient stops the notice, in one of two ways:

- `settingsRow` adds a line to the staff notification settings, on by default
  for email and push. Kinds with the same key share one line. An evaluator
  does not see the line, so do not address such a kind to one.
- `askedFor` is for a notice that the recipient asked for on another screen.
  It holds one sentence that says so and how to stop it, which ends the email.
  The module publishes only to people who still ask for it. A `workClass` of
  `announcement` goes out this way only.

An event that is already recorded under its `dedupeKey` is never sent by email
or push later, so a periodic publish may repeat the key. Without `send` the
kind stays in the log and a job's webhook
([ADR-0068](../../docs/decisions/0068-notification-delivery-log-as-capture-render-at-read-channel-abstraction-mutable-subscriptions.md)).
This package declares the slot and the item type, spelled with strings, and
nothing else: the vocabulary and its checks live in `@matchwire/schema`, which
this package does not depend on
([Notification kinds](../schema/README.md#notification-kinds)).

The reader is the boot. Each entrypoint that calls `loadEdition()` — the
backend's `bootEdition()` (server and worker), the web app's
`edition.server.ts`, the MCP stdio start and the `@matchwire/jobs` operator
scripts' `scheduleRows()` (`run-task`, `queue-status`) — calls
`installNotificationKinds(getExtensionBundle(notificationKindBundleSlot))` as
its next statement, and the API scopes' install after it
([API scopes](#api-scopes)). Three seeds boot the same way before they drive
the data layer's writers: `@matchwire/db`'s acceptance seed and its dev
dataset seed (`src/scripts/seed-acceptance.ts` and
`src/scripts/seed-dev-dataset.ts`, from the process env, so a configured EE
module reacts to the seeded milestones as it does in production) and the e2e
suite's database helper (`apps/web-e2e/helpers/db.ts`, community pinned with
an empty env). `scripts/edition-boot-points.test.mjs` pins both
halves: the JavaScript and TypeScript source files under `apps/`, `packages/`
and `scripts/` that name `loadEdition` — or `loadInlineEdition`, the test
entry's wrapper around it — at all are those seven, and in each the load
statement and the installs after it are the exact statements the script lists,
in the script's order. Tests,
anything under a `testing/` or `__fixtures__/` directory and this package are
outside that census. Another boot, or a changed load statement, is a change
to that script. It does not see a loader reached through a computed spelling
of its name, through a wrapper declared outside that census, from outside
those three roots or from a file git ignores, nor what a boot does around
the pinned statements — a `try` that swallows an install's refusal, a wrapper
nobody awaits; those are read in review. The vocabulary is fixed from its first read on, so that
statement is the one moment a kind can be added: an install that came later
would throw, or leave validators that already resolved the core list refusing
the module's own events.

With the slot unregistered or empty, the process has the core kinds only. A
bundle with an entry the vocabulary refuses — a core kind's name, a name used
twice, an unknown work class, a `person` subject, a missing or extra language
in `displayName`, a field an entry does not have, a `send` with a missing
language, a path outside the app or no single way to stop it — stops the boot, and the
error names the entry.

An added kind is always addressed to the organization's staff, is never about
a person and passes no disclosure gate; an entry has no field that says
otherwise. It rides the in-app delivery log and the MCP delivery feed, and a
channel a module adds ([Notification channels](#notification-channels)) when
that channel takes it. Nothing a module adds reaches a candidate or a person's
own webhook endpoint. It reaches email, push and the staff notification
settings only through `send`.

A row of an added kind outlives the process that wrote it. Every process that
reads the delivery log or a module's own rows about the kind has to load the
same module: one that did not — the stdio server started without `MW_EE_MODULE`, a
deployment that dropped the module — refuses the kind like any unknown one,
so a read tool whose result holds such a row fails its output check. Remove a
module's kind only together with its rows.

A module that adds a kind also declares it to TypeScript, by merging into
`NotificationKindExtensions` of `@matchwire/schema`; without the merge,
`publishNotification` does not take the kind.

## Notification channels

`notificationChannelBundleSlot` (id `notification-channels`) is the bundle of
notification channels an EE module adds after the core channels of every
notification fire point. An item, `NotificationChannelContribution`,
is `{ name, participates?, deliver }`: the channel's name, the optional
predicate a fire point consults before it writes the channel's delivery row,
and the dispatch of one committed row. This package declares the slot and the
item type and nothing else: the two methods take `unknown`, because the event
and the delivery row are `@matchwire/schema`'s types and this package does not
depend on it. The module writes the entry as that package's
`NotificationChannel` and registers the array once; `@matchwire/db` reads it
back in `defaultChannels()`, the default of every fire point's `channels`
argument, which composes the bundle after the core channels on each call
([Notification channels](../db/README.md#notification-channels)).

A channel's name is not registered: it is one of the values the vocabulary
already lists (`notificationChannelSchema` — the column
`notification_deliveries.channel` and the delivery feed's contract carry it)
that no core channel takes. With the slot unregistered or empty, every fire
point delivers to the core channels only. `@matchwire/db` refuses a bundle
whole whose entry is not an object with a name the vocabulary lists, whose
name a core channel or another entry of the bundle takes, whose `deliver` is
not a function, or whose `participates` is neither a function nor left out;
the backend's `bootEdition()` reads the composed list once after the installs,
so such a bundle stops the server and the worker before any fire point meets
it.

## API scopes

`apiScopeBundleSlot` (id `api-scopes`) is the bundle of API scopes an EE
module adds beside the core ones. An item, `ApiScopeContribution`, is plain
data: `{ scope, consent }`. `scope` is a new `<category>:<verb>` string with
the verb `read` or `write`, in a category of the module's own. `consent` says whose OAuth consent can grant it
by which lines it carries: `candidate`, `employer`, both, or `{}` for a scope
only an API key can hold; each line is that side's consent-screen text keyed
by locale. This package declares the slot and the item type, spelled with
strings, and nothing else: the vocabulary and its checks live in
`@matchwire/schema` ([API scopes](../schema/README.md#api-scopes)).

The reader is the boot, as for the notification kinds: each entrypoint that
calls `loadEdition()` calls
`installApiScopes(getExtensionBundle(apiScopeBundleSlot))` as the statement
after the notification kinds' install, and
`scripts/edition-boot-points.test.mjs` pins that statement and its place in
every boot. The vocabulary is fixed from its first read on, so that
statement is the one moment a scope can be added.

With the slot unregistered or empty, the process has the core scopes only. A
bundle with an entry the vocabulary refuses — a core scope, a scope in a core
category, a scope used twice, a scope that is not `<category>:read` or `<category>:write`, no
`consent`, a side that is neither `candidate` nor `employer`, a missing or
extra language in a side's lines, a field an entry does not have — stops the
boot, and the error names the entry.

In a process that loaded the module, an added scope is one more scope: an API
key and a personal token can be minted with it, a bundle route or a bundle
tool that requires it opens to a credential that holds it, and the discovery
documents and the authorization server of each side whose line it carries
list it. An entry cannot change which consent grants a core scope, nor give
a core category a verb it lacks. A bundle route or a bundle tool that
requires a scope the process does not have — a misspelt one, or one the
module forgot to add — stops the boot of the backend and of stdio, naming
the entry. A scope
string stays on a stored credential after its module is gone; it opens
nothing there, and reading the credential does not fail.

A module that adds a scope also declares it to TypeScript, by merging into
`ApiScopeExtensions` of `@matchwire/schema`.

## Organization relationship gate

The one question the core asks before a NEW relationship forms: does this
organization accept one now? The core asks and reads the answer; why an
organization would not is the loaded module's to know
([ADR-0133](../../docs/decisions/0133-billing-never-affects-ranking-paid-state-cannot-buy-placement-and-the-matching-quota-constrains-volume-not-placement.md)).

- `organizationRelationshipGateSlot` holds one `OrganizationRelationshipGate`.
  A `RelationshipQuestion` names the organization and the act that would form
  the relationship: `"start"` when it begins from the core's side (a
  candidate's discovery, the match round, a candidate's interest, the REST
  mirror), `"propose"` when the organization proposes jobs or independent terms.
  Pass `jobId` to check one job. When a candidate expresses interest, the
  writer supplies the posting's owner, its ID and zero held places.
  `heldPlaces` rides beside `jobId`: the places the core already holds on that
  job (its match cards standing unanswered), which a module that counts places
  counts as used — absent means none.
  `db` is the transaction the core holds open while it asks, present when a
  writer or a read asks from inside one (the interest verb, the proposal, the
  match draw, the job frame's count and page): a module that reads to answer
  reads through it and takes no other connection
  ([ADR-0265](../../docs/decisions/0265-the-shared-database-pool-bounds-the-wait-for-a-connection-at-ten-seconds.md)).
  It is `@matchwire/db`'s transaction handle, typed `unknown` because this
  package cannot name it. Absent, the question was asked outside any
  transaction and the module reads on a connection of its own.
  `RelationshipQuestionForJobs` carries a list of `jobIds` instead, and the
  answer is a map keyed by id; it is asked outside any transaction and carries
  no `db`.
- A `RelationshipAnswer` is `{ accepts: true }` or `{ accepts: false, refusal }`,
  where a `RelationshipRefusal` is the module's `reason` (a stable word it
  chooses) and `message` (its sentence). The core carries both through
  verbatim to staff and interprets neither. Candidates see only that a job
  is paused. Set `includeJobRefusals: true` to request a `jobRefusals` map
  keyed by job ID on either answer. A module can omit it. Before mutual
  interest, a job the person chose meets a marked organization refusal
  (`appliesToChosenJobs`) first and then the job's own refusal in this map.
  Once the pair is mutual, neither refusal prevents answering that choice.
- The two readers are `acceptsNewRelationship(question)` and
  `acceptsNewRelationshipForJobs(question)`. Unregistered (community), the first
  answers accept and the second answers accept for every id handed in,
  consulting nothing. Registered, each hands the module's answer back as given,
  and a module that throws rejects the reader: the core catches nothing here.
  The rule that an answer the module cannot produce means "accept" belongs to
  the module's implementation, which is the only side that knows what failed
  — and a module that keeps that rule while reading through `db` fences its
  read with a savepoint, because a statement that fails on the core's
  transaction otherwise fails the transaction with it.

## Bearer key

The one question the core asks of a presented `Authorization: Bearer` secret
before it consults its own OAuth access-token stores: is this one of the
module's keys, and whom does it speak for? The core asks and reads the answer;
the key store — its table, its hashing, its issuance and revocation — is the
loaded module's to hold.

- `bearerKeyExtensionSlot` holds one `BearerKeyExtension`, whose `resolve`
  takes a `BearerKeyQuestion` — the `secret` as presented — and answers a
  `BearerKeyResolution` or `null`. A resolution is the caller's
  `organizationId`, the `subjectToken` they act under, the granted `scopes`
  verbatim (`["*"]` is everything, `[]` nothing), the bound `personId` or
  `null` for an unbound service key, and the key row's `credentialId`. A key
  is always an employer-face credential, so the realm and the identity kind
  are the reader's constants, not the module's answer. `null` is "not one of
  my keys, or no longer live" — unknown, revoked and expired deliberately
  indistinguishable.
- The reader is `resolveBearerKey(secret)`. Unregistered (community), it
  answers `null` without consulting anything, and the OAuth stores are the
  only way in. Registered, it hands the module's answer back after a shape
  check: an answer that is neither `null` nor a resolution — `undefined`, a
  missing or extra member, `scopes` that is not an array of strings — throws a
  `BearerKeyAnswerError`, which every entrance answers as "authentication
  unavailable" (503), never as a resolved caller and never as silence. A
  module that throws rejects the reader with what it threw.
- The extension's second function, `confirmPublicationAuthority`, is the
  external-publication choke point's question when the trusted reference it
  holds names a key: may this key, as it stands now, publish for this person
  in this organization? A `BearerKeyPublicationQuestion` carries
  `credentialId`, `organizationId`, `personId`, the person's `subjectToken`
  and `db`, the choke point's open transaction, through which the module
  reads the key's row; the answer is a `BearerKeyPublicationAuthority` —
  `viewerPersonId`, the bound person the writes are viewed as, or `null` for
  an unbound service key — or `null` for the refusal, whatever the reason. The
  reader is `confirmBearerKeyPublicationAuthority(question)`: community
  answers `null` (no key may publish where there is no key); a registered
  module's answer is handed back after the same kind of shape check, and a
  wrong shape throws a `BearerKeyAnswerError` the choke point refuses on. The
  choke point takes no lock on the key's row, which is the one residue of
  asking: a revocation that commits between the answer and the
  core's write goes unseen, milliseconds wide.

## Web routes

`WebRouteContribution` is one route an EE module adds to the web app's route
table: `{ id, path, file }`, and `shell` (`"candidate"` or `"staff"`) for a
page that renders inside a signed-in shell. `id` is required and unique in the
whole table, `path` is spelt as in the core route table (segments joined by
`/`, no leading slash), and `file` is the absolute path of the route module.
A route that reads the request body itself, never as a form, also declares
`formContentTypeGate: "exempt"`: the web app answers `415` to a body that is
not a form before a route runs, and lets that one route through. An added
route's request body is held to the web server's default ceiling of 1 MiB
(`docs/decisions/0253`); an entry has no field that raises it.

This kind has no slot. A slot is filled when a process boots, and the web app's
route table and client JavaScript are fixed when the app is built: a route
added at boot could be rendered on the server and never hydrated in the
browser. So nothing registers these entries and `getExtensionBundle` never
returns them. This package holds the entry type and nothing else: the web
app's build reads the entries from the module it is pointed at and joins them
to its route table
([Routes an EE module adds](../../apps/web/README.md#routes-an-ee-module-adds)).

## Web catalogs

`WebCatalogContribution` is one namespace of UI copy an EE module adds to the
web app's catalog: `{ namespace, locales }`, and `tier: "entrance"` for a
namespace the sign-up entrance pages speak. `namespace` is letters and digits,
starting with a letter, and has to be the module's own: a name a core
namespace already has is not one an entry may take. `locales` holds the
namespace's content in every language the web app speaks, keyed by locale —
each of them, and no other. Without `tier`, the namespace belongs with the
rest of the catalog.

This kind has no slot either, for the reason the web routes have none: the
pages that speak this copy are fixed when the app is built, so the copy
belongs to the build as well, and to the same module. Nothing registers these
entries and `getExtensionBundle` never returns them. This package holds the
entry type and nothing else.

## Web fragments

A fragment is a piece of UI an EE module puts inside one of the web app's own
pages. The core names each place a fragment may go — a point — and a module
fills a declared point; it cannot add one. A text point is the kind that
renders nothing: server code asks the module for a sentence there.

- A point is declared in [slots/web-fragments.ts](src/slots/web-fragments.ts)
  with `declareWebFragmentPoint`, in the same change as the page that renders
  it, and listed in `webFragmentPoints`. The function is not part of this
  package's public API: points are declared here, like slots. It builds the
  value and does nothing else, so that a page can import its point into code
  the browser loads without carrying the others.
- The app declares these points, starting with `styleguideSectionsPoint`
  (`styleguide.sections`), the end of the web app's style guide, with no
  props and no `load`; the text points `proposalRefusalTextPoint`
  (`proposal.refusal`) and `orgSigninRefusalTextPoint`
  (`org-signin.refusal`) and `orgAuthRefusalTextPoint` (`org-auth.refusal`)
  and `orgSigninSsoStartRefusalTextPoint` (`org-signin.sso-start-refusal`),
  below; the staff sign-in screen's three places —
  `orgSigninIdentifyRecoveryPoint` (`org-signin.identify-recovery`), inside
  the identify form right after the "continue" button, handed `busy`
  (`OrgSigninIdentifyRecoveryProps`), where a module puts its way through
  for a locked-out administrator as a submit of that form under its own
  intent in `orgSigninIntentSlot`; `orgSigninSsoErrorHintPoint`
  (`org-signin.sso-error-hint`), right after the single sign-on failure
  band's generic sentence, handed nothing; and `orgSigninPasskeyRefusalPoint`
  (`org-signin.passkey-refusal`), right after the passkey failure band's
  generic sentence, handed `code` (`OrgSigninPasskeyRefusalProps`), the
  failure's code verbatim, for which the fragment draws its sentence or
  nothing — none of them loads, and community draws nothing at any of them;
  the five places the company's staff see folded where the one
  question answers no ([ADR-0133](../../docs/decisions/0133-billing-never-affects-ranking-paid-state-cannot-buy-placement-and-the-matching-quota-constrains-volume-not-placement.md)),
  `homeMatchedPausedPoint` (`home.matched-paused`),
  `decisionsMatchedPausedPoint` (`decisions.matched-paused`),
  `candidateDetailPausedPoint` (`candidate-detail.paused`),
  `listDetailPanelPausedPoint` (`list-detail-panel.paused`) and
  `jobRoomMatchesPausedPoint` (`job-room.matches-paused`), each with the
  props `PausedNoteProps` (`testId`, the place's name for the fragment's
  `data-testid`) and no `load`; and `jobRoomJobRefusedPoint`
  (`job-room.job-refused`), the job room's match band when the organization
  accepts but the one question refuses this one job, with the same props and
  no `load`. The core folds those places on the one question's "no" and
  renders nothing in them; the module's fragment there is the paused sentence
  and its link to the module's own tab. `orgAuthPoliciesPoint`
  (`org-auth.policies`) is one of the two points that load: the organization
  settings' authentication tab, right after the single sign-on card, where a
  module puts the card of its own policies. Its props (`OrgAuthPoliciesProps`)
  are the page's one submission path — `busy`, whether a submission is in
  flight; `submit`, which puts a `FormData` on that path and answers whether
  it was accepted; and `saved`, the path's latest answer, from which the
  fragment reads the completion of its own intents. Its `load` receives the
  organization (`OrgAuthPoliciesLoadArgs`, `organizationId`) and answers
  `OrgAuthPoliciesData`, the saved value of each switch the fragment draws
  under a name the module owns. The intents the card posts are the ones the
  module registered in `orgAuthIntentSlot` ([slots/web.ts](src/slots/web.ts)).
  `orgAuthProvisioningPoint` (`org-auth.provisioning`) is the other point
  that loads: the same tab, right after the policies card's point, where a
  module puts the card of its own joiner-and-leaver synchronisation. Its
  props (`OrgAuthProvisioningProps`) are the policies card's, by alias: the
  same page hands both cards the one submission path, and `saved` is that
  path's latest answer whichever leg it came by — the fetcher's, or the
  plain post's without JavaScript. Its `load` receives the organization and
  the page's origin (`OrgAuthProvisioningLoadArgs`, `organizationId` and
  `origin`) and answers `OrgAuthProvisioningData`, JSON the module owns —
  its `load` writes it and its component reads it, and the page knows
  neither its keys nor their meaning. A completion an added intent answers
  may carry further fields under the module's own names (`OrgAuthIntentResult`),
  which is how a value shown once reaches the card that asked for it.
  `messageThreadSlotsAsidePoint` (`message-thread.slots-aside`) is the third
  point that loads: the chat room, right after the interview slot section and
  before the messages' heading, where a module puts what it has to say in the
  room. It declares no props — one place, so no `testId` either — and its
  component receives `data` alone. Its `load` receives the organization, the
  request's URL itself and whether a proposed interview slot stands in the
  room to be confirmed (`MessageThreadSlotsAsideLoadArgs`, `organizationId`,
  `url` and `hasConfirmableProposedSlot`) and answers
  `MessageThreadSlotsAsideData`, JSON the module owns the same way. The URL is
  handed whole so the `load` reads its own marks from the query and takes the
  room's path as the place a form it draws returns to; whether anything is
  said beside the slots is the module's rule, so it lives in the `load`, and a
  form the fragment draws posts to the module's own route, never to the room's
  action. `reportMarketAsidePoint` (`report.market-aside`) is the fourth point
  that loads: the employer report's market section, right after the page's
  own market card, where a module puts what it has to say beside the market.
  Its props (`ReportMarketAsideProps`) are the page's one submission path —
  `busy`, `submit` and `saved`, as the authentication tab hands them; `busy`
  is there so a control the fragment draws can hold still while the path
  carries a send, as the page's own do — and `timeZone`, the viewer's, in
  which the page writes its dates. Its `load`
  receives the organization and the viewer (`ReportMarketAsideLoadArgs`,
  `organizationId` and `personId`) and answers `ReportMarketAsideData`, JSON
  the module owns the same way; the loader asks only once the organization
  has a published posting. The intents a fragment here posts are the ones the
  module registered in `reportIntentSlot` ([slots/web.ts](src/slots/web.ts)).
  `reportsMarketAsidePoint` (`reports.market-aside`) is the fifth point that
  loads: the candidate report's market section, right after the page's own
  market tiles, where a module puts what it has to say beside the market. Its
  props (`ReportsMarketAsideProps`) are `timeZone` alone, the viewer's, in
  which the page writes its dates — the candidate's page beside the market
  has nothing to write, so no submission path is handed over. Its `load`
  receives the person's own lower bound of yearly pay per currency from the
  saved conditions (`ReportsMarketAsideLoadArgs`, `salaryMinByCurrency`, the
  value the loader already builds for its own market tiles) and nothing else,
  and answers `ReportsMarketAsideData`, JSON the module owns the same way; the
  loader asks on every report, paused ones included, and with no answer the
  section is the page's own tiles alone. `settingsAiKeysPoint` (`settings-ai.keys`) is the sixth point that loads: the candidate settings modal's AI-agent tab, at the place of the table of the person's API keys (D-190), where a module that issues keys lists the person's and lets them revoke one. It declares no props; its `load` receives the signed-in person (`SettingsAiKeysLoadArgs`, `personId`) and answers the module's own JSON, carried to its component as `data` unread, or `null` when there is no key to show, and then the place stays empty.
  `orgMembersRowMenuPoint` (`org-members.row-menu`) is the seventh point
  that loads: a member row's menu on the organization settings' members
  tab, before the page's own items, where a module puts one item of its own
  about that person. Its props (`OrgMembersRowMenuProps`) are the row's
  person — `personId` and `name`, as the row shows it; the page's one
  submission path — `busy` and `submit`, as the authentication tab hands
  them, with no `saved`; and the menu's face — `askConfirm`, which turns the
  open menu to the fragment's own confirmation, and `confirming`, which says
  the menu is on it. A row's menu shows one face at a time: on its items the
  fragment draws its item, and on its confirmation the page draws none of
  its own items and the fragment draws its note, its confirm and its way
  back in their place; closing the menu returns it to its items. Its `load`
  receives the organization and the people on the page of the members table
  being shown (`OrgMembersRowMenuLoadArgs`, `organizationId` and
  `personIds`) and answers `OrgMembersRowMenuData`, JSON the module owns the
  same way, which every row's fragment is handed alike; the loader asks only
  while the members table is the one shown. The only administrator's row has
  no menu and so no place. The intents a fragment here posts are the ones
  the module registered in `orgMembersIntentSlot`
  ([slots/web.ts](src/slots/web.ts)), and the page says their completion.
  `homeStatusStripPoint` (`home.status-strip`) is the eighth point that
  loads: the staff home's status strip, after the strip's own cells, on a row
  of its own across the strip, where a module puts one line about the
  organization's present state. It declares no props, and its component
  receives `data` alone. Its `load` receives the organization and the viewer
  (`HomeStatusStripLoadArgs`, `organizationId` and `personId`) and answers
  `HomeStatusStripData`, JSON the module owns the same way; the loader asks
  only for a member who is not an evaluator, and with no answer the strip is
  its own cells alone.
- `onboardingStepsPoint` (`onboarding.steps`) has no loader. Its component
  subscribes to `OnboardingStepEvent` in a mount effect and returns the
  cleanup from `subscribe`. The shell reports views and confirmed moves.
  Use the arrival and document version only for same-origin checks.
  A null version means the page could not confirm a saved document when
  the person pressed the link. Check the actor, flow, permission and saved
  version on the server before classifying the document.
- `authEntryPoint` (`auth.entry`) has no loader or props. On the candidate
  sign-in and signup page, staff sign-in, organization application and
  valid invitation pages, a module may start same-origin preparation in
  a mount effect. Render nothing, keep the form usable and check permission
  independently. Opening the page starts no registration.
- `documentEndPoint` (`document.end`) has no loader or props. The root layout
  renders it at the end of every document, after the page and the layout's
  own resident components and before the toast outlet. That includes the
  not-found and forbidden pages. Its component is inside the router and the
  i18n provider, so it reads the route and the language from them. It mounts
  when the document loads and stays mounted while the visitor moves
  between pages. The framework renders the layout separately around the root
  error boundary, so a client move onto or off that boundary's page can mount
  the component again: keep what must outlive that outside the component. A
  document that has no root loader data has no catalog and renders nothing
  here. One example is a document whose root loader failed.
  A sign-up entrance document carries the entrance namespaces only: a
  component that speaks here declares its namespace with `tier: "entrance"`.
- `policyLinksEndPoint` (`policy-links.end`) has no loader or props. It is the
  end of the row of policy links on the pages that open without a session,
  where a module puts one link of its own. The component is a child of the
  same row as the operator's documents and comes after them. The row is drawn
  for it even when the operator configured no document, so always draw the
  link: a component that draws nothing there leaves an empty row. A page that
  leaves the row out leaves the link out too, and so does a document that has
  no root loader data. Open the link in a new tab, as the documents do, so a
  form on the page keeps what was typed. The addresses of the invitation and
  reset pages carry a token, so give a link that leaves the app
  `rel="noopener noreferrer"`. The row also stands on sign-up entrance
  documents, `/signin` and `/org/signin` among them: declare the namespace of
  the link's words with `tier: "entrance"`.
- `accountMenuLinksPoint` (`account-menu.links`) has no loader or props. It is
  the account menu of candidates and company staff, evaluators included, after
  Help and Support and before the line above Sign out, where a module puts one
  link of its own. Draw a `DropdownMenuItem` from
  `@matchwire/web/components/ui/dropdown-menu` with `asChild` around the link.
  The item gives the link the menu's keys: the arrow keys, Home, End and
  typing reach it, and Enter or Space follows it, closes the menu and returns
  focus to the button that opened the menu. The arrow keys reach no other
  element.
- `publicEntryPoint` (`public.entry`) has no loader. Its component receives
  `subscribe` alone. Call it in a mount effect with a synchronous receiver
  for `PublicEntryEvent` and return its cleanup. The page reports a committed
  view and each entrance the visitor chooses. A choice does not establish a
  sign-in, a registration or interest in a job. The module must check permission
  independently before recording anything.
- `publicJobReturnPoint` (`public-job.return`) has no loader. Subscribe to
  `PublicJobReturnEvent` in a mount effect and return its cleanup. Render
  nothing. A selection, a sign-in page with a validated continuation and
  a candidate detail each supply a job ID for same-origin comparison only.
  The detail includes the face shown. Keep both values out of external
  reports. Check permission, expiry, account and attempt independently.
  A single notification establishes neither a return nor interest.
- A point's id is `<screen>.<place>`: two or more parts joined by `.`, each
  lower-case letters, digits and `-`, starting with a letter
  (`WEB_FRAGMENT_POINT_ID_FORM`).
- A point declares the props the page hands a fragment — any names except
  `point` and `data`. A point that loads (`{ load: true }`) also declares what
  the page's loader hands the fragment's `load`, and what `load` answers.
- A text point is declared with `declareWebTextPoint`, beside the others and
  in the same list, with the arguments server code hands the module's
  function. The function answers the sentence, or `null` for a case it has no
  words for — a refusal reason only the module knows, say. Four are declared.
  `proposalRefusalTextPoint` (`proposal.refusal`) is what the web app's
  proposal action asks when the one question refuses with a reason the module
  relayed. Its arguments (`ProposalRefusalTextArgs`) are `reason`, the
  module's own word carried through verbatim, and `t`, the request's
  translator — named by shape, `(key, values?) => string`, so this package
  names no i18n library — which reads the keys of the module's own namespaces
  (its `catalogs`). `orgSigninRefusalTextPoint` (`org-signin.refusal`) is
  what the web app's staff sign-in refusal mapping asks when the staff
  session gate ([slots/staff-session-gate.ts](src/slots/staff-session-gate.ts))
  refused the issuance with a code the core relayed; its arguments
  (`OrgSigninRefusalTextArgs`) are `code`, the module's word verbatim, and
  the same `t`. A `null` leaves the page's generic sentence; the core's own
  refusal reasons and codes never reach either point.
  `orgAuthRefusalTextPoint` (`org-auth.refusal`) is what the authentication
  tab's delete action asks when a hook of `orgAuthBeforeProviderDeleteSlot`
  ([slots/hooks.ts](src/slots/hooks.ts)) refused the deletion of an identity
  provider; its arguments (`OrgAuthRefusalTextArgs`) are the same `code` and
  `t`. Here a `null` is a fault of the module — every code its hooks answer
  with has a sentence — and the page stops rather than say a wrong one.
  `orgSigninSsoStartRefusalTextPoint` (`org-signin.sso-start-refusal`) is
  what the sign-in screen's identify step asks when the address routed to an
  identity provider that could not be started and the staff session gate
  answered that a password prompt is not one the organization's member may
  use; its arguments (`OrgSigninSsoStartRefusalTextArgs`) are the same
  `code` and `t`. A different point from `org-signin.refusal` because a
  different sentence: that one sends the reader to the identity provider,
  which here cannot be reached. A `null` leaves the screen's generic single
  sign-on failure sentence.
- At run time a point holds its `id`, its `kind` (`"fragment"` or `"text"`)
  and `load` (a boolean, `false` at a text point), and nothing of its types.
- `WebFragmentContribution` is one fragment a module puts at a point. At a
  point that renders it is `{ point, component }`, and `load` for a point that
  loads; at a text point it is `{ point, text }`. `point` is a declared
  point's id; `component`, `load` and `text` are absolute paths of files
  whose default exports are the component and the functions. They are
  separate files because the component is bundled for the browser and the
  functions must not be.
- A module writes a fragment against the point's types:
  `WebFragmentProps<typeof point>` is what the component receives — the
  point's props and, at a point that loads, `data` — and
  `WebFragmentLoad<typeof point>` is the `load`, which receives what the
  point declared and nothing else, and answers the data or `null` when there
  is nothing to render. `WebFragmentText<typeof point>` is a text point's
  function: it receives what the point declared and answers a string or
  `null`, at once.

This kind has no slot, for the reason the web routes have none: a fragment is
hydrated in the browser, so its component belongs to the client JavaScript,
which is fixed when the app is built. Nothing registers these entries and
`getExtensionBundle` never returns them.

The [vocabulary rule](#vocabulary-rule) covers a point's id and the types it
declares: a point is named for its place on the screen, and its props, its
`load` arguments and its data are spelt in words the community edition has.

## Web navigation items

A navigation item is a link an EE module adds to one of the web app's own
navigations. The core names each navigation a module may add to — a seat — in
the same change as the component that renders it; a module adds items to a
declared seat and cannot add one.

- A seat is declared in [slots/web-nav.ts](src/slots/web-nav.ts) with
  `declareWebNavSeat` and listed in `webNavSeats`. The function is not part of
  this package's public API: seats are declared here, like slots and fragment
  points. It builds the value and does nothing else.
- One seat is declared today: `orgSettingsNavSeat` (`org-settings.nav`), the
  organization settings' rail of tabs, whose items go to pages under `org/`.
  The shell's own navigation has no seat yet: the first item that needs one
  declares it, in the same list.
- A seat's id is `<screen>.<place>`, in the form of a fragment point's id. At
  run time a seat holds its `id` and its `under` — the fixed segments every
  item's route starts with, ending in `/` — and nothing else.
- `WebNavItemContribution` is one item a module adds to a seat:
  `{ seat, route, label, testId }`, and `visible` for an item a viewer may
  not see. `seat` is a declared seat's id. `route` is the id of a route of
  the same module's `routes`: a staff-shell page on a fixed path that starts
  with the seat's `under`. `label` is `<namespace>:<key>`, a namespace of the
  same module's `catalogs` and a key every language of it has. `testId` is the
  `data-testid` the item renders under. An item carries no position: the
  items go after the core's own, in the order the module lists them.
- `visible` is the absolute path of a file whose default export is a
  `WebNavItemVisible`: it receives the viewer's role (`WebNavItemViewer`:
  `isAdmin`, `isEvaluator`) and answers whether this viewer is shown the
  item, at once or as a promise. It is a separate file because it reaches the
  server's code only, where the module may also ask what it alone knows.
  Hiding an item is not authorization: the item's route keeps its own gate.

This kind has no slot, for the reason the web routes have none: an item's
destination and label are in the client JavaScript, which is fixed when the
app is built. Nothing registers these entries and `getExtensionBundle` never
returns them. The web app's build reads the items from the module it is
pointed at, holds them against the seats, the module's routes and its
catalogs, and writes them into its navigation table
([Navigation items an EE module adds](../../apps/web/README.md#navigation-items-an-ee-module-adds)).

The [vocabulary rule](#vocabulary-rule) covers a seat's id and the viewer's
fields: a seat is named for its place on the screen, and the role names are
the community edition's.

## Web tabs

An EE module can add a tab to the rail of a staff screen in the web app. Like a navigation item, a tab belongs to the build: its
id, its label and its panel's component are in the client JavaScript, so the
entry is read by the web app's build, never registered at boot.

- The core declares each rail by name, a seat: `WebTabSeatDeclaration` is
  `{ id, realm }`, the id in the fragment point's form and the realm whose
  screen renders the rail. `webTabSeats` lists every seat the app declares,
  two today: `staffSettingsTabSeat` (`staff-settings.tabs`), the staff
  settings modal's rail, and `jobSettingsPanelSeat` (`job-settings.panels`),
  the rail of panels on a job's settings tab. The candidate modal has no
  seat.
- `WebTabContribution` is one tab: `{ seat, tab, label, testId, component }`.
  `tab` is the value the seat's rail opens the tab under — `?settings=` in
  the modal, `?panel=` on the job settings rail — in `WEB_TAB_ID_FORM` (one
  lower-case word), unique among the seat's tabs and never one of the core's
  own tab ids; `label` is `<namespace>:<key>` of the module's own catalogs;
  `testId` is the trigger's `data-testid`; `component` is the absolute path
  of the panel component's file. A tab carries no `load`: the component is
  rendered with no props and reads what it shows through the module's own
  routes, exactly as the core's tabs read theirs (a panel on the job
  settings rail reads the job's id from the route's params). The tabs go
  after the core tabs — behind the modal rail's divider, after the job
  settings rail's last core panel — in the module's order.

## Testing

`@matchwire/edition/testing` is the test-only entry
([testing.ts](src/testing.ts), one file per kind under
[testing/](src/testing/)). Production code never imports it.

- `loadInlineEdition(register, options?)` boots a fake EE module. A test calls it
  instead of passing `importModule` to `loadEdition` itself; the loader's own
  contract test (`loader.test.ts`) still passes it directly, because the import
  seam is what that test covers. The function drops the edition state, then
  runs `register` through the real loader, so a setup file's community boot or
  an earlier fake leaves nothing behind.
  `register` is what a real module exports: it may be asynchronous, and it
  registers edition metadata itself. One that throws, registers no metadata, or
  registers malformed metadata rejects with the loader's own error.
  `options.host` is handed to `register` as its second argument; left out, the
  loader's default host applies.
- `recordingHostServices()` is a host that only remembers: each call on its
  four methods is pushed to `calls` as `{ method, args }`, in call order, with
  `method` one of `captureException`, `captureMessage`, `logger.warn` and
  `logger.error`, and nothing is written to the console. A test pins what a
  fake module reported with
  `loadInlineEdition(register, { host: recordingHostServices() })`.
- `resetEditionState()` drops the state without booting, for a test that reads
  before any boot or boots through `loadEdition` directly.
- Each bundle kind has one single-item fake: `oneRouteIntent(result)`,
  `oneBeforeWriteHook(verdict?)` and `oneAfterCommitHook()`. A fake is a plain
  object of the kind's item type, named `test-ee-intent`,
  `test-ee-before-write` or `test-ee-after-commit`, and it records the
  arguments of every call in `calls`, in order. Its type arguments are those of
  the slot it is registered for.

- `oneMcpTool()` is the single-item fake for the MCP tool bundle. Every call
  returns a new plain object named `test-ee-tool`: a read tool on both faces
  with scope `profile`, no subject, no input and an empty result. Its
  `handler(input, context)` pushes `{ input, context }` to `calls`. It is
  written without `@matchwire/mcp`'s types; that package's typecheck assigns
  it to `AnyToolDefinition`, and its tests run it through a real server. A
  test varies one declaration with a spread, such as
  `{ ...oneMcpTool(), realm: "candidate" }`, which keeps recording into the
  original's `calls`.
- `oneWorkerTask()` is the single-item fake for the worker task bundle. Every
  call returns a new plain object named `test-ee-task`, scheduled daily at
  00:00 UTC (`cron: "0 0 * * * test-ee-task"`) with
  `monitor: { checkinMargin: 60, maxRuntime: 30 }`. Its
  `task(payload, helpers)` pushes `{ payload, helpers }` to `calls` and
  resolves to nothing. It is written without `graphile-worker`'s types;
  `@matchwire/jobs` assigns it to `Task` in its typecheck. A test takes the
  schedule off with a destructuring, such as
  `const { cron, monitor, ...enqueuedOnly } = oneWorkerTask()`.
- `oneHttpRoute()` is the single-item fake for the HTTP route bundle. Every
  call returns a new plain object: `POST /test-ee-route` with
  `access: { kind: "public" }`. Its `handler(req, res, caller)` pushes
  `{ req, caller }` to `calls` and answers `200 { "ok": true }`. It is written
  without Express's types; the backend assigns it to its handler type in its
  typecheck, and its tests run it through a real app. A test varies one
  declaration with a spread, such as `{ ...oneHttpRoute(), method: "get" }`.

- `oneNotificationKind(locales)` is the single-item fake for the notification
  kinds. Every call returns new plain objects: the kind `test_ee_kind` (a
  kind's name takes no hyphen), an `announcement` about a `job`, with the
  display name `test-ee kind (<locale>)` in each language of `locales`.
  `locales` is the caller's: the languages the product speaks are
  `@matchwire/schema`'s to list. The fake holds nothing to call, so it has no
  `calls`. A test varies one declaration with a spread, such as
  `{ ...oneNotificationKind(locales), subjectKind: "organization" }`.
  The vocabulary is process-wide and cannot change after its first read, so a
  test file is one state: the file that boots a module with this fake pins
  "added", and "not added" is pinned in another file. Vitest runs each test
  file in an isolated context of its own, so one file's additions never reach
  another.

- `oneNotificationChannel({ name, participates?, deliver? })` is the
  single-item fake for the notification channels. Every call returns a new
  plain object with the caller's `name` — which value of the vocabulary is
  free is `@matchwire/db`'s to know — whose `participates(event, db)` and
  `deliver(delivery, db)` push `{ method, argument, db }` to `calls`, in call
  order, then answer what the caller handed in; left out, `participates`
  answers `true` and `deliver` resolves to nothing. It is written without
  `@matchwire/schema`'s types; `@matchwire/db` assigns it to
  `NotificationChannel` in its typecheck and fires a notification through it
  in its integration lane.

- `oneApiScope(locales)` is the single-item fake for the API scopes. Every
  call returns new plain objects: the scope `test_ee:read` (a category takes
  no hyphen), grantable by both consents, with the line
  `test-ee scope, <side> (<locale>)` for each side in each language of
  `locales`. The fake holds nothing to call, so it has no `calls`. A test
  varies one declaration with a spread, such as
  `{ ...oneApiScope(locales), consent: {} }`. The rule for the notification
  kinds' fake holds here too: the file that boots a module with this fake pins
  "added", and "not added" is pinned in another file.

- `oneRelationshipGate(decide)` is the fake for the organization relationship
  gate, one of the two slots that hold a single value and have a fake.
  `decide` is the test's predicate over one `RelationshipQuestion`: `accepts`
  hands it the question and answers what it answers; `acceptsForJobs` asks it
  once per id, with `{ ...question, jobId }` in place of the list, and gathers
  the answers into a map keyed by id. Every question asked is pushed to
  `calls`, in order. Each call of this function returns a new plain object
  with its own `calls`.
- `oneStaffSessionGate(decide)` is the same for the staff non-SSO session
  gate. `decide` is the test's predicate over one
  `StaffNonSsoSessionQuestion`: `allowNonSsoIssuance` hands it the question
  and answers what it answers, and pushes every question asked to `calls`, in
  order. Each call of this function returns a new plain object with its own
  `calls`.
- `oneBearerKeyExtension(resolve, confirmPublicationAuthority?)` is the same
  for the Bearer key extension. `resolve` is the test's function over one
  `BearerKeyQuestion` and `confirmPublicationAuthority` its function over one
  `BearerKeyPublicationQuestion` (refusing every key when left out),
  synchronous or not: each member of the extension hands its question to the
  test's function and answers what it answers, and pushes every key question
  to `calls` and every publication question to `publicationCalls`, in order.
  Each call of this function returns a new plain object with its own logs.

- `oneWebRoute(file)` is the single-item fake for the web routes. Every call
  returns a new plain object whose `id` and `path` are both `test-ee-route`
  and whose `file` is the argument, outside both shells. `file` is the
  caller's: the route module lives in the package that builds it. The fake
  holds nothing to call, so it has no `calls`. A test varies one declaration
  with a spread, such as `{ ...oneWebRoute(file), shell: "staff" }`.
- `oneWebCatalog(locales)` is the single-item fake for the web catalogs. Every
  call returns new plain objects: the namespace `testEeCatalog`, without a
  tier, holding in each language of `locales` the one key `word` with the
  value `test-ee word (<locale>)`. `locales` is the caller's: the languages
  the web app speaks are the app's to list. The fake holds nothing to call, so
  it has no `calls`. A test varies one declaration with a spread, such as
  `{ ...oneWebCatalog(locales), tier: "entrance" }`.

- `oneWebFragment(point, files)` is the single-item fake for the web
  fragments. Every call returns a new plain object: `point` is the id of the
  point it was given, `component` is `files.component`, and `load` is
  `files.load` when given. The files are the caller's: a component lives in
  the package that builds it. The fake holds nothing to call, so it has no
  `calls`. `oneWebText(point, file)` is the same for a text point:
  `{ point, text }`, with `text` the file it was given. Three points exist
  for tests and are in no page: `testEeFragmentPoint` (`test-ee.fragment`),
  whose fragment takes a `label`; `testEeLoadedFragmentPoint`
  (`test-ee.loaded-fragment`), whose `load` takes a `seed` and answers a
  `count`; and `testEeTextPoint` (`test-ee.text`), whose function takes a
  `code`. None is in `webFragmentPoints`: that list is the places the web
  app's pages render and the sentences its server code asks for.
- `oneWebTab(seat, fields)` is the single-item fake for the web tabs: the
  seat's id and the four fields (`tab`, `label`, `testId`, `component`) as
  given, in a new plain object each call. `testEeTabSeat` (`test-ee.tabs`,
  staff realm) is a seat for tests, outside `webTabSeats`.
- `oneWebNavItem(seat, fields)` is the single-item fake for the web
  navigation items. Every call returns a new plain object: `seat` is the id of
  the seat it was given, `route`, `label` and `testId` are the fields', and
  `visible` is `fields.visible` when given. The route, the label and the file
  are the caller's. The fake holds nothing to call, so it has no `calls`. One
  seat exists for tests and is in no page: `testEeNavSeat` (`test-ee.nav`,
  under `test-ee/`). It is not in `webNavSeats`.

A composition point pins both sides with the same fake: register
`[oneRouteIntent(result)]` and the reader finds it; register nothing, or `[]`,
and the reader answers as it does in community. There is no fake for the empty
side.

A new bundle kind adds its fake in the same change as its item type and reader,
in `src/testing/<kind>.ts`, named `test-ee-*` and recording `calls`. A slot
that holds a single value takes a fake of the same shape when the core reads it
through a reader of its own — the organization relationship gate's
`oneRelationshipGate(decide)`, the staff non-SSO session gate's
`oneStaffSessionGate(decide)` and the Bearer key extension's
`oneBearerKeyExtension(resolve, confirmPublicationAuthority?)` are the three so
far.

## Source and contract

[loader.ts](src/loader.ts) owns startup; [registry.ts](src/registry.ts) owns
registration and lookup. Slot types live in one file per kind:

| What                                                                                                  | Where                                                                    |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| The slot primitive (`ExtensionSlot`, `ExtensionBundleSlot`)                                           | [slots/slot.ts](src/slots/slot.ts)                                       |
| Edition metadata and the migration journal                                                            | [slots/metadata.ts](src/slots/metadata.ts)                               |
| Per-route form intents                                                                                | [slots/web.ts](src/slots/web.ts)                                         |
| Before-write and after-commit hooks                                                                   | [slots/hooks.ts](src/slots/hooks.ts)                                     |
| The MCP tool bundle's slot                                                                            | [slots/mcp.ts](src/slots/mcp.ts)                                         |
| The worker task bundle's slot and item type                                                           | [slots/jobs.ts](src/slots/jobs.ts)                                       |
| The HTTP route bundle's slot and item type                                                            | [slots/http.ts](src/slots/http.ts)                                       |
| The notification channel bundle's slot and item type                                                  | [slots/notification-channels.ts](src/slots/notification-channels.ts)     |
| The notification kind bundle's slot and item type                                                     | [slots/notification-kinds.ts](src/slots/notification-kinds.ts)           |
| The API scope bundle's slot and item type                                                             | [slots/api-scopes.ts](src/slots/api-scopes.ts)                           |
| The organization relationship gate's slot, question and answer types, and its two readers             | [slots/relationship-gate.ts](src/slots/relationship-gate.ts)             |
| The staff non-SSO session gate's slot, question and answer types, and its reader                      | [slots/staff-session-gate.ts](src/slots/staff-session-gate.ts)           |
| The Bearer key extension's slot, its two questions' types, its two readers and its answer error       | [slots/bearer-key.ts](src/slots/bearer-key.ts)                           |
| The host services a module receives beside the registry (not a slot)                                  | [slots/host.ts](src/slots/host.ts)                                       |
| The entry type of the routes a module adds to the web build (not a slot)                              | [slots/web-routes.ts](src/slots/web-routes.ts)                           |
| The entry type of the catalog namespaces a module adds to the web build (not a slot)                  | [slots/web-catalogs.ts](src/slots/web-catalogs.ts)                       |
| The points a web page declares and the entry type of the fragments a module puts there (not a slot)   | [slots/web-fragments.ts](src/slots/web-fragments.ts)                     |
| The seats a web navigation declares and the entry type of the items a module adds there (not a slot)  | [slots/web-nav.ts](src/slots/web-nav.ts)                                 |
| The seats of a web screen's tab rails and the entry type of the tabs a module adds there (not a slot) | [slots/web-tabs.ts](src/slots/web-tabs.ts)                               |
| A new kind                                                                                            | Its own file under [slots/](src/slots/), re-exported by `slots/index.ts` |

A slot is declared in the same change as the composition point that reads it,
so no file is empty and no slot exists without a reader. Nothing new is
declared in `slots.ts`; it is the re-export of the per-kind files, and its
last feature seam, the market module's marker, left with the market reads
themselves. The billing engine moved the same way:
`@matchwire/edition` carries no billing name, and the one question the core
asks about an organization's relationships is the organization relationship
gate's.
The commercial implementations and their migration journal are the private
repository's `@matchwire/ee` package.

A module registers its own qualified bookkeeping table and final timestamp
in `migrationJournalSlot`. For a consolidated journal, also supply
`compatibility` with the [versioned evidence](../db/README.md#upgrading-through-the-initial-migration)
for that journal. The host validates data only. Never pass SQL or callbacks.
Require a host that checks this field before shipping such a module.
An older host checks only the timestamp. Community workers wait for core
alone. A worker with a module checks core first and then the module.

### Public names

[public-names.json](public-names.json) is the set of names each entry of this
package publishes — `.` and `./testing`, values and types, each array sorted —
and `src/public-names.test.ts` holds the barrels to it by identity: one name
added or removed is red. The EE module in its own repository is written
against these names, and its build is not visible from here, so a change that
adds, renames or removes a public name replaces the JSON in the same PR, where
the review reads it line by line. The same test refuses an `export *` in either
barrel, because the set could not be listed through it. Every slot's
`Symbol.for` key and the census of `declareExtensionSlot` calls are pinned in
`src/registry.test.ts` and the per-kind `src/slots/*.test.ts`. The names the
EE module imports from this and the other public packages are listed once
more, across packages, in
[scripts/ee-consumed-api.json](../../scripts/ee-consumed-api.json)
([the guard](../../scripts/ee-consumed-api.mjs)). The same list carries
`@matchwire/web`: the web app's `exports` are the entrances the module imports
([Entrances an EE module imports](../../apps/web/README.md#entrances-an-ee-module-imports)),
and the guard holds every one of them listed, each with a `default` that is a
source of the app.

### Vocabulary rule

Types declared in `@matchwire/edition` use words that make sense to someone
reading only the community edition, where no EE module exists. Names that mean
something only inside an EE feature — Stripe, yen amounts, prices, credits,
SCIM, market benchmark — belong to that feature's bundle on the EE side.

`scripts/ee-vocabulary-guard.mjs` (run by `pnpm test`) holds the mechanical
half: it fails when one of its listed words appears in a file that did not
already carry it, so a new file under `src/slots/` cannot take such a name.
Words outside that list are judged in review.

The same rule reaches a test: an example string or fixture spelling planted in a
new public test — a test id, a fake's key, a sample scope, a route path — counts
as a token, so one whose words contain a listed word (`org-nav-usage` contains
nav, usage, the listed `navUsage`) fails the guard the first time the full gate
runs. Spell planted examples from words the community edition already has
(`org-nav-profile`), and when a deletion in the same PR removes a hit the
baseline froze, shrink the baseline in that PR with
`node scripts/ee-vocabulary-guard.mjs --update-baseline`.

This package must remain free of imports from the commercial implementation;
see [ADR-0037](../../docs/decisions/0037-license-agpl-ee-separation.md).

```bash
pnpm --filter @matchwire/edition test
pnpm --filter @matchwire/edition typecheck
```

Run from the repository root.
