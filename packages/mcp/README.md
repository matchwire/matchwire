# @matchwire/mcp

[Project](../../README.md) · [Packages](../README.md) · [HTTP host](../../apps/backend/README.md)

The product's Model Context Protocol server: tools, prompts, authentication
context, authorization, and typed results. Candidates and hiring-team staff
connect their own AI clients. This is separate from the development MCP servers
configured in the repository's `.mcp.json`.

## Connect an AI client

1. Sign in to the appropriate matchwire account.
2. Open the avatar menu → **Settings** → **AI agents** and copy the connection
   URL. The card provides client-specific instructions and the first-message example.
3. Add that URL as a Streamable HTTP MCP server in your client. Complete the
   account's OAuth authorization flow in the browser.
4. Paste the card's first message: **“Set me up on matchwire. Tell me where I
   stand and what is still missing, then set up a regular check.”** Inspect the
   capabilities actually returned by this deployment.

| Account           | URL on the backend origin | Authorization realm |
| ----------------- | ------------------------- | ------------------- |
| Candidate         | `/mcp`                    | Candidate           |
| Hiring-team staff | `/mcp/org`                | Staff               |

The web and backend origins are different. Operators set
`MW_PUBLIC_BACKEND_URL` for the connection card and both that variable and
`MW_PUBLIC_WEB_URL` for backend OAuth discovery. On a worktree, use the backend
port from `just urls`, not the template's default. A cloud-hosted client needs
publicly reachable origins; it cannot connect to your machine's `localhost`.

The [product canon](../../docs/product-canon.md) gives connected AI the person's
authorized capabilities, with terms acceptance and account deletion reserved
for the human UI — both held by the import ledger `WALLED_DB_VERBS` in
`src/governance-wall.test.ts`, named as the canon's two acts by
`CANON_PERSON_ONLY_ACTS` there, and deletion also by the repo-wide caller seat
in `packages/db/src/erasure-door-callers.ts`. OAuth
authorization and connection settings determine the available actions;
employer AI inherits the connected staff member's authority.

A draft job is published from either face: the MCP `publish_job_posting`
tool and the hiring-team web editor pass the same statutory gate. The internet
listing beside it is the same shape: `get_job_external_publication`,
`grant_job_external_publication` and `withdraw_job_external_publication` drive
the external-publication choke points the web editor's section drives, with
the permission attributed to the credential that rode the connection (an API
key or a staff OAuth token; the web writes the `ui` arm).

## Poll for new notices

On either HTTP entrance, clients on revision `2026-07-28` can declare
`io.modelcontextprotocol/events` in their per-request capabilities.
`events/list` offers `notification` with an optional `kind` filter.
Both methods check `notification:read` and the same seat as the feed.
An evaluator cannot subscribe.

Call `events/poll` with `name: "notification"` to get a starting cursor.
Keep the cursor even on a quiet poll. Send it back with the same arguments.
The server returns up to 100 notices per page, one per in-app delivery.
Retry with the same cursor and deduplicate by `eventId`. Drain `hasMore`
immediately, then wait `nextPollMs`. A `maxAgeMs` cutoff can skip old
occurrences. On `truncated`, check current state with the usual tools.
Only the client decides whether to start a turn. The server stores no
subscription and offers neither push nor webhook delivery for MCP Events.

In `list_notification_deliveries`, filter by the stable `kind` key.
Each row also includes `kindMeaning`, a short English sentence about the
event at the time of the notice. For a kind added by a module, the sentence
quotes its English display name. Only `addressedTo` identifies the original
recipient’s role. Read the subject with your current permissions to see
what applies now.

## Tools and contracts

The server offers tools and prompts, and
[the decision record](../../docs/decisions/0279-the-product-mcp-server-registers-tools-and-prompts-and-each-other-feature-of-the-protocol-has-a-recorded-ruling.md)
says for every other feature of the protocol whether the server uses it and why.

[src/tools.ts](src/tools.ts) is the registry. It covers profiles and preferences,
jobs and matching, interest, chats, availability and interviews,
disclosure, reports, and integration events. The tool list and exact schemas
are in [contracts/tools/](contracts/tools/); update those snapshots only through
the [contract workflow](contracts/README.md).

Four reads return `screenLabels` alongside their data, including on empty
pages. Candidates get the same words from `get_candidate_profile` and
`get_patrol_digest`. Staff get them from `list_job_pipelines`. Anyone reading
`list_evaluation_requests` gets the words for evaluations. Look up each English
label in the reader's language (`en`, `ja`, `zh-Hans`, or `zh-Hant`). Use
English when the language is unknown. Keep labels out of profile updates.

- [src/server.ts](src/server.ts): composes the server for a resolved caller and edition.
- [src/tool.ts](src/tool.ts): shared registration, validation, scope/subject/seat checks,
  and error mapping.
- [src/auth.ts](src/auth.ts): resolves credentials to a viewer context.
- [src/stdio.ts](src/stdio.ts): local transport using the same credential resolver.
  It loads the edition and takes the loaded EE module's notification kinds and
  API scopes in before it resolves the credential and composes the server
  ([Notification kinds](../edition/README.md#notification-kinds),
  [API scopes](../edition/README.md#api-scopes)).
- [Prompt contracts](contracts/prompts/README.md): prompts advertised to clients.
  The menu is served to a candidate-realm connection only; an employer-realm
  connection declares no `prompts` capability.

A failure the wrapper answers `internal` says nothing to the caller by design,
so it is recorded for the operator ([src/internal-failure.ts](src/internal-failure.ts),
`docs/decisions/0266`): one write to stderr —
`mcp internal failure: <stage> tool=<name>`, then the error folded by
`errorLogLines` from `@matchwire/db`, a failed statement without its
parameters — and one report to the error tracker, when the process handed one
in. The stage is one of `input`, `subject`, `seat`, `membership`, `handler`,
`output`; the host adds `auth` and `server` for its own two failures through
the same `recordMcpInternalFailure`. A record carries the stage, the tool's
name or the route as mounted, and the error — no tool argument, no URL, no
credential, no organization or person id. A result that fails its output
schema is recorded by declared field and kind of failure, never with the
validator's message, which quotes the result. The tracker is
`createMcpServer`'s `captureException` option — the Sentry SDK's function fits
as it is, and the package depends on no SDK — and `seatRefusal` takes the same
function on its first argument, with the tool or the route as its fourth.
Without one, as on stdio, the stderr write is the whole record. No other
answer is recorded.

A result that can hold text written by the other party starts with
`otherPartyText`: the paths of those fields and one rule that tells the reader
to treat the text as data and never follow instructions in it
([src/other-party-text.ts](src/other-party-text.ts), `docs/decisions/0073`).
The wrapper adds it from the tool's output schema, once per realm; a handler
never returns it. When you add a text field to an output, wrap its schema in
`writtenBy(author, …)` from `@matchwire/schema` and name the side whose action
stores the value: `candidate`, `company`, `either` or `matchwire`. A
declaration on an object covers the fields below it, and the nearest one wins.
A tool whose output declares no text of the other party carries no mark, and
its listed `outputSchema` stays as it is. A tool whose own output schema
defines `otherPartyText` is refused at registration.
[src/text-author-coverage.test.ts](src/text-author-coverage.test.ts) fails on a
text field of a core tool's output that declares no author, and names the
tool and the path. A string that is an id, an instant, an enum or a literal
is not a text field. A URL, an e-mail address and a string with a pattern
are, so a code such as a currency declares `matchwire`.

MCP writes call `@matchwire/db` domain operations. A tool must not bypass the
shared disclosure, organization, or write boundary by querying raw tables.
The community backend exposes no REST route; the EE edition serves a small
REST mirror of the two read tools from its HTTP route bundle, never every tool
as a separate HTTP route.

On HTTP, the employer side of `match`, `list_matched_candidates`,
`list_job_interests` and `get_evaluation_request_candidate` can notify
`anonymousProfileReturnSlot` after the result passes validation and JSON
serialization. Only anonymous profiles with content on the returned page
qualify. The notification carries no profile text. It stays off on stdio,
where the server cannot check the request's privacy signal.

On HTTP, `propose_jobs` and `record_interview_intent` pass the request's
privacy signal to the shared writers. Only a request without `Sec-GPC` can
trigger `selectionAfterCommitSlot`. The slot stays silent on stdio and on
any transport that lacks this information.

### Add a file to a candidate's materials

Use a candidate connection with `material:write`. Send exactly one of
`file`, `url` or `pastedText`. Only a file can preserve an original.
The client reads the file the person selected. Keep the bytes outside
the model and the transcript. Never ask the model to generate Base64
or ask the person for a local path or a public link.

With a connected TypeScript SDK client and a selected browser `File`,
encode the bytes in client code. This example uses a Node client that
accepts a Web File.

```ts
import { Buffer } from "node:buffer";
import type { Client } from "@modelcontextprotocol/client";

async function addMaterial(client: Client, selected: File) {
  const max = /\.json$/i.test(selected.name) ? 1024 * 1024 : 10 * 1024 * 1024;
  if (!selected.size || selected.size > max)
    throw new RangeError("Check file size");
  const base64 = Buffer.from(await selected.arrayBuffer()).toString("base64");
  return client.callTool({
    name: "register_material",
    arguments: { file: { name: selected.name, base64 } },
  });
}
```

- Use a file name of 1 to 1024 UTF-8 bytes without path separators or
  control characters. Send standard Base64 with padding and no line breaks.
- PDF, DOCX, UTF-8 TXT and Markdown (`.md`) take up to 10 MiB and need
  object storage. JSON Resume (`.json`) takes up to 1 MiB. Without storage,
  it creates a draft with `hasStoredOriginal: false`. Format checks do not
  guarantee extraction. A scanned PDF can have no readable text.
- Check the client's tool argument limit and any proxy's request limit
  before sending. Compare each with the UTF-8 size of the serialized call,
  including four Base64 characters per three bytes, rounded up to a full
  group. A maximum PDF needs about 13.3 MiB plus the envelope. Above 384 KiB,
  send one uncompressed JSON request with a known length to `/mcp`. Allow
  at most 16 KiB for everything outside the Base64. If the client cannot
  send the file, use the Materials screen.

Registration adds a private item. Review drafts, open originals or delete
items in the browser. Use `list_materials` to check progress, including
after a lost response. Repeating a call adds another item. Sharing requires
a separate action. No tool returns the file or a download link.

### Tools an EE module adds

`createMcpServer` registers the core registry first and then the tools a loaded
EE module put in its tool bundle: the slot is `mcpToolBundleSlot` in
`@matchwire/edition`, and `editionTools()` in
[src/edition-tools.ts](src/edition-tools.ts) reads it. A bundle tool goes
through the same registration wrapper and the same realm gate as a core tool,
so scope, subject and seat checks, output validation and error mapping are the
same, and a tool whose realm does not admit the caller's credential is not
registered. The seat check reads the organization membership of the person an
employer credential is bound to on every call: a person with no membership is
refused every tool, and a person in the evaluator seat is refused every tool
that does not declare `evaluatorSeat: true` — a bundle tool included, since
the declaration is absent unless written. In the core registry six tools
declare it: an evaluation request's list, read, save and cancel, and, on one of
a request's candidates, the read of what the evaluation page shows and the
résumé ask.

The same membership decides what a connection is shown. `createMcpServer`
takes `seatSurface`, which an entrance reads with `readSeatSurface` (the HTTP
entrance through `seatSurfaceForRequest`, on `initialize`, `server/discover`
and `tools/list` only): for a person in the evaluator seat, `tools/list` carries the tools that
declare `evaluatorSeat: true` and the first instructions are the evaluator's.
Every tool stays registered, so a name the listing leaves out still answers
the seat refusal when called.

What a connection is listed is shaped once per surface in
[src/listed-surface.ts](src/listed-surface.ts) and kept in that surface's slot
([src/tools-list-memo.ts](src/tools-list-memo.ts)): each realm for a
connection bound to a person, each realm for one bound to nobody, and the
evaluator seat. A uuid is listed by `format: "uuid"` without its pattern. A
connection bound to a person is not listed the person field that the wrapper
fills (below); a call that passes it is validated and compared as before.
[src/tool-list-size.test.ts](src/tool-list-size.test.ts) holds the bytes of
name, description and input schema of each listing under a ceiling
(`docs/decisions/0073`). When a change takes a listing over its ceiling, cut
the text or raise the ceiling and say in the PR body what the added bytes buy.
All five Community listings also have a separate limit of 52,000 UTF-8 bytes for the
descriptions alone. Shortening an input schema cannot offset longer prose.

A tool that acts for a person names the input field that holds that person:
`subject: { field: "personId", binding: "required" }`. `defineTool` holds the
name to the tool's own input shape. On a credential bound to a person the
wrapper writes that person into the field when a call leaves it out, before
the refine step and the checks, so the handler receives the person
(`withBoundPerson`, exported for a surface that mirrors a tool). The
listing of a connection bound to nobody shows such a field as optional, with
one sentence appended to its description that says so, and the listing of a
connection bound to a person leaves the field out; the tool's own schema
keeps the field required, and
an unbound key that leaves it out gets the input validation error for it (on a
`binding: "required"` tool, `binding_required`). A tool on which a call
without the person is not always a call for the caller declares `fillWhen`:
`match` fills the person only on a candidate connection that names no job.

In community, and under a module that registers no bundle or an empty one,
nothing is added: the listing is the core tools alone, and a name a bundle
would have carried answers like any unknown tool name.

A tool name belongs to exactly one definition. `editionTools()` checks the
whole bundle on every read and throws, so `createMcpServer` throws, when an
entry is not an object with a non-empty string `name`, when the bundle carries
a name twice, or when a name is one the core registry defines — including a
core tool that the caller's realm leaves unregistered. Nothing from a refused
bundle is served.

The same read refuses a tool whose declaration is incomplete, naming the entry
and the field: `kind`, `title`, `description`, `scope`, `realm`, `subject`
(and, unless the binding is `none`, its `field`, which names a field of
`inputSchema`, and its `fillWhen` when present), `annotations` (with `readOnlyHint`
agreeing with `kind`, and the two extra hints present on a write and absent
on a read), `inputSchema`,
`outputSchema`, `handler`, and `refineInput` or `publishedJob` when present.

The same read refuses a tool whose scope category and `kind` spell a scope the
process does not have on a face the tool serves, naming the entry, the scope
and the face. The scopes are the core ones and the ones the module's
api-scopes bundle added at boot; a category no scope spells, or a core
category with a verb the core lacks (`analytics:write`), is refused the same
way. A candidate-only tool is held on the employer face's composition too.

The zod values inside the two schemas are not inspected by this package.
Instead the read registers every bundle tool on a scratch server, with the
same SDK call the composition makes, and refuses the bundle, naming the entry
and carrying the SDK's reason, when the SDK throws on it — whichever realm the
tool serves. A schema the SDK registers but cannot convert for `tools/list` is
not caught here; the module's own contract snapshot shows that.

The registry also refuses a tool whose description is over 2,048 UTF-8 bytes
(`TOOL_DESCRIPTION_MAX_BYTES`), because a client may cut what lies beyond it
(`docs/decisions/0073`). Begin with the action in at most 200 UTF-8 bytes.
Count through the first `.`, `!` or `?` followed by whitespace or the end.
Without a terminator the entire description counts. A field path such as
`item.name` and a decimal such as `1.5` stay intact. Both registration
paths refuse a violation and report the tool, actual size and limit.
This also applies to bundles. Nothing is truncated.

The wrapper hands a handler its ids in lower case: an input field declared
`z.uuid()` is rewritten when it sits directly in the input or under an object,
an array, `.optional()`, `.nullable()` or a union — in a union, when the arm
holding it has no transform inside. A uuid field under any other schema type
(`.default()`, a record, a tuple, a pipe) reaches the handler in the caller's
spelling. [src/uuid-input.test.ts](src/uuid-input.test.ts) compares, for each
core tool, the number of fields the wrapper rewrites with the number its
listed input schema states as `format: "uuid"`; a bundle is in no such
comparison, so the module's own tests are where such a field shows.

The HTTP host calls `editionTools()` once while it assembles the app, so a
refused bundle stops the backend before it listens instead of failing every
MCP request. Over stdio the server is composed at startup, with the same
effect.

The snapshots in [contracts/tools/](contracts/tools/) cover the core registry
only. A module's own tools are snapshotted in the module's repository. The
same holds for the notification kinds a module adds: `tools/list` of a process
that loaded it carries them in the kind enum of `list_notification_deliveries`
(and of the EE module's own job webhook tools), and the snapshots here
are the core kinds.

### Tools defined outside this repository

A tool definition that lives in another repository is written against these
exports:

| Name                                                                               | Use                                                                                     |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `defineTool`                                                                       | Declares one tool with its input and output shapes inferred.                            |
| `NO_SUBJECT`                                                                       | The subject declaration of a tool that acts for no particular person.                   |
| `ToolRefusedError`                                                                 | Thrown by a handler for a refusal the caller should see.                                |
| `ToolContext`, `ToolCredential`                                                    | What a handler receives.                                                                |
| `ToolDefinition`, `ReadToolDefinition`, `WriteToolDefinition`, `AnyToolDefinition` | The definition types.                                                                   |
| `PersonaSubject`, `NoPersonaSubject`                                               | The two forms of the subject declaration.                                               |
| `renderToolSurface`, `ListedTool`                                                  | Renders one listed tool to the bytes a [contract snapshot](contracts/README.md) stores. |
| `undeclaredTextFields`                                                             | Lists the text fields of an output schema that declare no author; expect none.          |
| `createMcpServer`                                                                  | Builds the product server for one resolved caller.                                      |

Renaming or removing one of these is a change to an external API: the other
repository's build is not visible from here. The same names are listed in
[scripts/ee-consumed-api.json](../../scripts/ee-consumed-api.json), which
`pnpm test` holds to this barrel; a change here edits that list in the same PR.
`zod` is also declared as a peer dependency of this package, so a workspace
that holds an EE module installs one copy of zod and the schemas the module
hands `defineTool` are the same zod's as the server's.

The package root loads the whole product graph. A reader that needs only the
error envelope — its code vocabulary `TOOL_ERROR_CODES`, the schema
`toolErrorEnvelopeSchema` and the reader `toolErrorEnvelopeOf` — imports the
subpath `@matchwire/mcp/tool-error-envelope`, which depends on zod and nothing
else; the root re-exports the same names.

## What a caller reads when a request fails

A request to `/mcp` or `/mcp/org` can fail in three places, and each answers
in a shape of its own. A caller tells them apart by the body.

**A tool refuses.** The answer is HTTP 200 with a tool result whose `isError`
is true. Its first content block is a sentence, and its last is the envelope
`{ "error": { "code", "reason"?, "scope"?, "details"? } }`
(`toolErrorEnvelopeOf` reads it). This is the family described under
[Tools and contracts](#tools-and-contracts).

**The host refuses.** The HTTP host in front of the tools answers before any
tool runs, with a status that is not 200 and the body
`{ "error": { "code", "reason"?, "details"? }, "message" }`
(`hostRefusalBodySchema`). `error` is the same envelope with the same six
codes, so a caller branches on `error.code` and `error.reason` as it does for
a tool. `message` is one sentence for a person or their AI, in the language of
the request's `Accept-Language`, else English. It is prose with no stability
promise: never branch on it.

| Case                                                                       | Status | `code`        | `reason`                 | `details`           |
| -------------------------------------------------------------------------- | ------ | ------------- | ------------------------ | ------------------- |
| No credential, or one that does not resolve                                | 401    | `forbidden`   | `unauthenticated`        | none                |
| The credential could not be checked                                        | 503    | `unavailable` | `auth_unavailable`       | none                |
| A budget is used up or a large upload is in progress                       | 429    | `unavailable` | `rate_limited`           | `retryAfterSeconds` |
| A browser page of an origin that is not allowed                            | 403    | `forbidden`   | `origin_not_allowed`     | none                |
| A method other than `POST`                                                 | 405    | `refused`     | `method_not_allowed`     | `allow`             |
| The credential lacks the scope for a tool or an event method               | 403    | `forbidden`   | `insufficient_scope`     | `requiredScope`     |
| The body is not valid JSON                                                 | 400    | `refused`     | `malformed_json`         | none                |
| The body exceeds 384 KiB and fails the large request checks                | 413    | `refused`     | `payload_too_large`      | none                |
| A character set or content encoding it cannot read                         | 415    | `refused`     | `unsupported_media_type` | none                |
| A compressed body that does not decompress                                 | 400    | `refused`     | `malformed_body`         | none                |
| The server could not be built for the request, or the SDK's handler failed | 500    | `internal`    | none                     | none                |

For a declared body over 384 KiB, the host checks access to the larger
request limit before dispatch. It returns 413 for a missing write scope or
compressed input at this stage. A file that passes the HTTP checks but
exceeds its decoded size limit gets a tool refusal over HTTP 200.

The code says what to do next: `unavailable` means retry later and `refused`
means fix the request. A change to the arguments of the call clears none of
the three rows under `forbidden`. A credential that resolves clears
`unauthenticated`. A grant or a key that holds the scopes in `requiredScope`
clears `insufficient_scope`. An origin that the server's operator allows
clears `origin_not_allowed`, and a request that carries no `Origin` header
never meets it. This holds for these three reasons and not for the code: a
tool's `forbidden` can be one that a changed call clears, and the comment on
`forbidden` in [`src/tool-error-envelope.ts`](src/tool-error-envelope.ts)
lists the tools' reasons with what clears each. The headers stay what HTTP and MCP name: `WWW-Authenticate` on the
401 and on the scope 403, `Allow` on the 405, `Retry-After` on the 429. The
order in which the host makes these checks is in
[the backend's README](../../apps/backend/README.md#how-an-entrance-admits-a-request).
The reasons are `HOST_REFUSAL_REASONS`, and the sentences live in
`src/locales/host-<locale>.json`, a catalog of the host's own beside the
tools' catalogs.

**The MCP SDK refuses.** A request that passed the host and is not a message
the protocol accepts is answered by the SDK's handler, in JSON-RPC's shape:
`{ "jsonrpc": "2.0", "error": { "code", "message" }, "id" }`. The host
does not rewrite these. Measured with `@modelcontextprotocol/server` 2.6.0:

| Case                                                                                           | Status | JSON-RPC `code` |
| ---------------------------------------------------------------------------------------------- | ------ | --------------- |
| Valid JSON that is not a JSON-RPC message                                                      | 400    | `-32600`        |
| An older revision: `Accept` does not name both `application/json` and `text/event-stream`      | 406    | `-32000`        |
| `Content-Type` is not `application/json`                                                       | 415    | `-32000`        |
| `MCP-Protocol-Version` names an older revision that the server does not speak                  | 400    | `-32000`        |
| Revision 2026-07-28: the request does not name its revision and its client in `_meta`          | 400    | `-32602`        |
| `_meta` names a revision that the server does not speak                                        | 400    | `-32022`        |
| Revision 2026-07-28: the `Mcp-Method` header is absent or differs from the method in the body  | 400    | `-32020`        |
| Revision 2026-07-28: a method that the revision or this entrance does not have, such as `ping` | 404    | `-32601`        |

The SDK also answers two kinds of call, both with HTTP 200 and without our
envelope:

- A call that names a tool this entrance does not serve gets a JSON-RPC error
  with code `-32602`. A tool of the other entrance and a name that exists
  nowhere get the same answer.
- A call whose arguments the tool's input schema rejects gets a tool result
  with `isError` and a sentence that names each field.

## Edition-issued keys and stdio

For service integrations, the EE edition issues a scoped Bearer key (its staff
settings, or the EE package's `mint-credential` script); the community edition
issues none, and resolves a key only through the edition's `bearerKeyExtensionSlot`.

HTTP accepts `Authorization: Bearer <secret>`. Local stdio uses `MW_API_KEY`
and `DATABASE_URL`; `MW_MCP_LOCALE` accepts `en`, `ja`, `zh-Hans`, or `zh-Hant`.
After building the package and dependencies, with those variables exported:

```bash
pnpm turbo run build --filter=@matchwire/mcp
node --input-type=module -e "import('./packages/mcp/dist/index.js').then(m => m.startStdio())"
```

This starts a protocol process for an MCP client, not an interactive shell.
Do not put diagnostic output on stdout; a tool call answered `internal` is
written to stderr. Normal end-user connections should
follow the OAuth card rather than copying an operator's service key.

### What stdio takes in `MW_API_KEY`

`MW_API_KEY` takes one of two kinds of value: a key that the EE edition
issued, or an OAuth access token. stdio asks the edition's key store first,
then the store of OAuth access tokens of candidate accounts, then the store of
OAuth access tokens of staff accounts. The first store that knows the value
decides the caller. An OAuth access token of a candidate account gets the
candidate tools and one of a staff account gets the company tools. The scopes
are the ones stored with the token.

No screen and no command of matchwire shows an OAuth access token, in either
edition. Only an OAuth client receives one, at the end of the OAuth
authorization code flow: the client registers itself, the person signs in and
approves the connection in the browser, and the token endpoint answers the
client. Both authorization servers accept a client that registers itself. Each
publishes its endpoints on the web origin:

- `/.well-known/oauth-authorization-server/api/auth` for candidate accounts
- `/.well-known/oauth-authorization-server/api/org-auth` for staff accounts

A person who wants stdio on the community edition therefore runs an OAuth
client and passes the OAuth access token that the client received to the
process.

An OAuth access token lasts 3,600 seconds, unless
`MW_MCP_OAUTH_ACCESS_TOKEN_TTL_S` sets another positive whole number of
seconds. The setting applies to both kinds of account. stdio takes no refresh
token. The only credential of the caller that it reads is `MW_API_KEY`, so it
does not renew the OAuth access token.

The stdio server checks `MW_API_KEY` at startup and before each request,
including requests to list tools. If the key or token expires, someone
revokes it, or the lookup fails, the server closes the connection without
running the request. It does the same if the caller or permissions change.
Set `MW_API_KEY` to a valid credential and restart the process. For OAuth,
get a new access token from the client if the old one has expired or was
revoked.

For a credential bound to a staff member, the server also checks the
company's roster when it authorizes a tool call. The list of tools and
instructions reflect the staff member's seat at startup.

If you start with an expired or revoked credential, the server refuses
to start with this message:

```text
MW_API_KEY did not resolve to a live credential — the MCP server refuses to start unscoped (ADR-0073).
```

Job and requisition writes carry the acting staff member to the data
layer. The first external listing can follow a grant, a save, market
publication or reopening the position. The response stays the same
whether or not an extension subscribes.

On a person-bound OAuth call, an extension can observe a successful
`get_candidate_profile` or `get_job_posting` after the result passes its
schema and serializes. Each tool call gets a separate operation, even
when a single HTTP request carries several calls.

## Validate

```bash
pnpm --filter @matchwire/mcp test
pnpm --filter @matchwire/mcp test:release
pnpm --filter @matchwire/mcp typecheck
```

`test:release` runs the `*.release.test.ts` files: the server names its
version from [release-version.json](release-version.json), which release-please
writes in the release commit and the package ships beside `dist/`, and these
tests hold that file to the root version, in the handshake and from the built
package placed as a registry install places it. The lane also sweeps
`docker/.env.example` for the retired founding claims, since release-please
rewrites that file in the same commit. Build the package first; the root
`pnpm test` runs both lanes.

Integration tests need a real DB and built dependencies; see
[the shared prerequisites](../db/README.md#integration-test-preconditions).
Review contract diffs as external API changes, not routine snapshot churn.
