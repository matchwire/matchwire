# 0277 — The bearer entrances admit a request in one order and refuse it in one envelope

Status: Accepted (2026-12-24)

## Context

The backend serves the product's MCP tools at two entrances, `/mcp` and
`/mcp/org`, and lets an EE module add bearer routes of its own. All of them
stand behind one chain of checks in the HTTP host. Read before this decision,
that chain had properties nobody had chosen.

- **The body was read first.** The JSON parser of the entrances was mounted in
  front of the rate limit and the credential check. A caller with no
  credential could make the server parse bodies of up to 384 KiB, and a
  malformed or oversize body was answered `400` or `413` without having been
  counted.
- **The limit counted by address alone.** A hosted AI client reaches the
  server from its vendor's few addresses, so every person using that client
  would have shared one budget of 100 requests a minute, and one busy person
  could have used it up for all of them.
- **The count came before the credential, so it could not know whose request
  it was.** That order protected the credential lookup, which costs a hash and
  a database read and is what a caller guessing secrets spends. Any order
  that counts by credential has to keep that protection some other way.
- **`Origin` was not read.** The MCP transport requires a server to check it,
  because a web page can make its visitor's browser send requests to any
  server the visitor can reach. The entrances take a bearer credential and
  no cookie, so a page could not have acted as a signed-in person; but no
  decision said which pages may call, a preflight was answered `401`, and
  the SDK's own check, had it been switched on, would have answered in a
  body shape of its own.
- **The host refused in four shapes.** The `401` was `{"error":"unauthorized"}`,
  the `503` `{"error":"auth unavailable"}`, the `429`
  `{"error":{"code":"rate_limited"}}` with a code outside ADR-0073's closed
  vocabulary, the `405` a JSON-RPC error, and the `403`, `400` and `413` the
  typed envelope. A token short of a tool's scope got the envelope and no
  sentence, while the tool's own refusal for the same cause carries one.

What one session costs was measured before the numbers below were kept. An
MCP SDK client that starts with `initialize` sends four requests to a local
backend to start a session (`initialize`, `notifications/initialized`, a
`GET` that is answered `405`, and `tools/list`) and one request for each tool
call. The same client on revision 2026-07-28 sends two requests to start
(`server/discover` and `tools/list`) and one for each tool call. Claude Code
sent the same four as the older client to connect and list tools, measured
before the entrances served revision 2026-07-28. A tool call by Claude Code, and any
session of Codex, could not be measured: each needs a signed-in account that
the measurement's throwaway configuration did not have. The counts are in the
table under Decision. The longest scene of a model-driven session in the
project's quality records holds 41 tool operations, spread over minutes. A
session of a hosted client (claude.ai, ChatGPT) was not measured.

## Decision

**A request to a bearer route is admitted by one guard, in one order, and is
counted at most once: against its credential's budget when the credential
resolved, and against its address's budget otherwise. No request without a
valid credential has its body read.**

The order on the two entrances:

1. **The address's budget is read, without counting.** An address with nothing
   left is answered `429` before anything else is done for it.
2. **`Origin` is judged**, by the policy below. A page of an origin that is
   not allowed is answered `403`, and a preflight from an allowed origin
   `204`, before any credential is looked up.
3. **The guard reads the credential budget before resolving the secret.**
   A missing or malformed header skips both operations. If no slots remain,
   the guard returns `429` before opening the authentication database.
   Otherwise it resolves the credential afresh for this route. Missing or
   invalid credentials get `401`. A lookup that cannot run gets `503`.
4. **The count decides admission.** The guard charges the credential if it
   resolved. It charges the address otherwise, including for the responses
   in step 2. A count over the limit returns `429` before the guard sends
   any pending response.
5. **The method is checked.** Anything but `POST` is `405`. A `DELETE` would
   end a session, and the entrances keep none.
6. **The body is parsed**, at the entrances' own limit. Malformed JSON is
   `400`, an oversize body `413`, an unsupported charset or encoding `415`.
7. The scope check of a `tools/call`, and the MCP server.

At step 6 the ordinary JSON limit is 384 KiB. Only a person-bound
candidate with `material:write` at `/mcp` can send a larger body. It must
be uncompressed JSON with a declared length. The host checks the declared
and actual sizes against 13,981,016 bytes for a Base64 document plus
16 KiB for everything else. The tool name is unknown before parsing.
After parsing, the host refuses anything except one `register_material`
file call with `413`, before the SDK sees it. Step 7 still applies.

The encoded text and decoded document can coexist with copies in the SDK.
Allow one large request per process through completion and answer another
with `429` and `Retry-After` instead of queuing it. Close an unfinished
upload after 30 seconds. Smaller calls and the staff entrance keep the
ordinary parser.

A bearer route of an EE module takes steps 1, 3 and 4 from the same guard,
then its scope and seat checks. It judges no `Origin` and answers no
preflight. Its body is read last, by a parser of the route's own: the raw
parser of a route that reads the body unparsed, or else the JSON parser at
100 KiB, which answers the `400`, `413` and `415` of step 6. The host mounts
no parser outside a route, so a request that no route serves is answered
`404` and nothing of its body is read.

- **Two budgets, one pair of numbers.** Each budget is `MW_API_RATE_LIMIT`
  requests per `MW_API_RATE_WINDOW_S` seconds, 100 per 60 by default: 100 a
  minute for each credential, and 100 a minute for each address's requests
  without a valid credential. One credential's budget holds a session start
  and 96 tool calls in a minute, more than twice the longest recorded scene
  even if that whole scene fell inside one minute.

  | Client                                                  | Requests to connect and list tools | Requests per tool call |
  | ------------------------------------------------------- | ---------------------------------- | ---------------------- |
  | MCP SDK client (TypeScript), starting with `initialize` | 4                                  | 1                      |
  | MCP SDK client (TypeScript), revision 2026-07-28        | 2                                  | 1                      |
  | Claude Code 2.1, starting with `initialize`             | 4                                  | not measured           |
  | Codex                                                   | not measured                       | not measured           |

  These numbers rest on clients run on the developer's machine. What a hosted
  client sends, and from how many addresses, is not known here; the numbers
  are revisited when it is.

- **The credential's key names nobody.** A credential is counted under
  `cred:` followed by 32 base64url characters of a SHA-256 over a fixed prefix
  and the presented secret. The derivation is the same for a key, a
  candidate's token and a staff member's token. The prefix makes the value
  differ from the hash the credential store keeps, so a counter key read out
  of the limiter's store matches no credential row. The guard derives the key
  once per presented secret and never logs it. Only successful resolution
  permits a charge against that key. An address is
  counted under the bare address, as before.
- **The headers describe the budget that was used.** `RateLimit-Limit`,
  `RateLimit-Remaining` and `RateLimit-Reset` on an answer are those of the
  budget the request was judged against, and a `429` carries `Retry-After`.
- **A store failure ends limiter calls for the request.** The guard records
  one outcome under ADR-0267. Authentication and authorization still apply.
  A read that sees exhaustion skips the count. A count that times out may
  still complete.
- **The limiter's read without counting is part of its seam.** The shared
  limiter and the in-process one both answer it. A limiter that only counts
  stays a valid limiter for callers that only count.

### Which origins may call the entrances

**A request without an `Origin` header passes. A request with one passes only
when the origin is one of the deployment's own.**

No browser page needs to call the entrances today. Every client the product
names connects from its own process or from its vendor's servers, and such a
client sends no `Origin`, so the first sentence keeps every one of them
working. A request that does carry the header was sent by a browser for a
page, and the allowed origins are:

- **the origin of `MW_PUBLIC_WEB_URL`**, the product's own web app. It is the
  one page that could come to call the entrances, for example to test a
  connection from Settings, and it is under the operator's control.
- **the origin of `MW_PUBLIC_BACKEND_URL`**, the backend itself. A page served
  from the backend's own origin is same-origin with the entrances, and
  browsers send `Origin` on a same-origin `POST`. Refusing it would refuse
  the server's own pages.
- **each origin listed in `MW_MCP_ALLOWED_ORIGINS`** (comma-separated,
  optional). A hosted client's origin was not measured. If one sends the
  header, its users are refused until the operator lists it here, with no
  change of code.

The three are read per request and compared as exact strings with the
header: scheme, host and port, with no pattern and no wildcard. With none
configured, every present `Origin` is refused. The opaque origin `null`, which
a sandboxed frame or a local file sends, is never allowed and cannot be
listed.

- **A preflight is answered by the same rule.** An `OPTIONS` request with an
  allowed `Origin` and `Access-Control-Request-Method` is answered `204` with
  that origin, `Access-Control-Allow-Methods: POST`, the headers the
  page asked to send, and `Access-Control-Max-Age: 600`. No credential is
  asked for, because a browser sends none with a preflight. A preflight from
  any other origin is the `403`. An `OPTIONS` without `Origin` is not a
  preflight and goes on down the order.
- **An answer to an allowed origin says so.** It carries
  `Access-Control-Allow-Origin` with that origin, `Vary: Origin`, and
  `Access-Control-Expose-Headers` naming `WWW-Authenticate`, `Retry-After`
  and the three `RateLimit-*` headers, so the page can read why it was
  refused. No answer carries `Access-Control-Allow-Credentials`: the
  entrances set no cookie and read none.
- **The host answers, not the SDK.** The transport is still created without
  the SDK's origin options, so there is one check, in one place, with one
  body shape.

### What a refusal looks like

**Every refusal the host writes has the body
`{"error":{"code","reason","details"}}`, the envelope of ADR-0073 unchanged,
and on the two entrances `message` beside it.**

| Case                                        | Status | `code`        | `reason`                 | `details`           |
| ------------------------------------------- | ------ | ------------- | ------------------------ | ------------------- |
| No credential, or one that does not resolve | 401    | `forbidden`   | `unauthenticated`        | none                |
| The credential could not be checked         | 503    | `unavailable` | `auth_unavailable`       | none                |
| A budget is used up                         | 429    | `unavailable` | `rate_limited`           | `retryAfterSeconds` |
| `Origin` not allowed                        | 403    | `forbidden`   | `origin_not_allowed`     | none                |
| Method other than `POST`                    | 405    | `refused`     | `method_not_allowed`     | `allow`             |
| Short of scope                              | 403    | `forbidden`   | `insufficient_scope`     | `requiredScope`     |
| Malformed JSON                              | 400    | `refused`     | `malformed_json`         | none                |
| Body over the limit                         | 413    | `refused`     | `payload_too_large`      | none                |
| Unsupported charset or encoding             | 415    | `refused`     | `unsupported_media_type` | none                |
| Body under a type the host does not read    | 415    | `refused`     | `unsupported_media_type` | none                |
| Body that does not decompress               | 400    | `refused`     | `malformed_body`         | none                |
| The server could not be built               | 500    | `internal`    | none                     | none                |

- **No code is added.** The code is ADR-0073's retry axis, and each case has
  its answer there: `unavailable` means retry later and `refused` means fix
  the request. The table holds three reasons under `forbidden`, and a change
  to the arguments of the call clears none of them: a credential that
  resolves clears `unauthenticated`, a grant or a key that holds the scopes
  in `requiredScope` clears `insufficient_scope`, and an origin that the
  operator allows clears `origin_not_allowed`. That is a rule of these three
  reasons and not of the code, because ADR-0073 lists reasons of the tools
  that the caller clears by its own input. Five reasons are new, and reasons
  are additive.
- **Status and headers do not change.** The `401` keeps its
  `WWW-Authenticate` challenge, the scope `403` its step-up challenge, the
  `405` its `Allow` and the `429` its `Retry-After`. A client that acts on the
  status, as the MCP SDK's client does on the `405`, sees no difference.
- **`message` is one sentence for a person or their AI.** It says what
  happened and what the caller can do next, in the language of the request's
  `Accept-Language`, else English. The sentences are a catalog of the host's
  own in `packages/mcp`, beside the tools' catalogs and rendered by the same
  formatter; a tool's sentence is a template over the tool's name and the
  reader's face, and the host has neither. It is prose with no stability
  promise, and nothing of the request reaches it but the refusal's own
  details.
- **A bearer route of an EE module gets the envelope without `message`.** The
  module's REST document declares the envelope with no further member.
- **A body under a type the host does not read is refused on a route of an
  EE module, not on an entrance.** A route of the module that does not read
  the body unparsed answers `415` to a request that declares a body under a
  `Content-Type` other than `application/json`, behind the guard when the
  route has one. On an entrance the SDK answers that request itself, in
  JSON-RPC's shape.
- **The SDK's own errors are not rewritten.** A request that passed the host
  and is not a message the protocol accepts is still answered by the SDK in
  JSON-RPC's shape. `packages/mcp/README.md` lists both families.

## Alternatives considered

- **Add `rate_limited` and `unauthorized` as codes** — a caller that knows the
  six codes would meet a seventh, and ADR-0073's vocabulary is closed so that
  it never does.
- **Keep the `405` in JSON-RPC's shape, since the SDK writes its own `405`
  that way** — the host writes this one, before the SDK runs, and a second
  shape among the host's own refusals is what this decision removes.
- **Put the host's sentences in the tools' catalogs** — every key there is a
  template over a tool's name and a face, held to that by the catalog's test.
- **Send no sentence** — the caller's AI then has to explain a `403` from a
  reason slug, and a tool's refusal for the same cause already speaks.
- **Allow every origin** — a bearer credential is not ambient, so a page
  cannot use a visitor's session. But a page can still reach a server on the
  visitor's network that the page's own server cannot, and a credential that
  a page holds would be usable from any site.
- **Allow no origin at all** — the simplest rule, and the deployment's own
  web app could then never call its own backend from a page.
- **Switch on the SDK's origin check** — it runs after the body was parsed
  and the server was built, and it answers in the SDK's body shape.
- **Match origins by pattern** — a pattern is where origin checks go wrong
  (a suffix that also matches another host). An exact list has no such case.

- **Count every request by address as well as by credential** — the lookup
  stays behind a count, and every person behind one vendor's address still
  shares one budget, which is the defect.
- **Check only the address before authentication** — a client with an
  exhausted credential could make the host consult the credential stores
  for each further request. A separate refusal marker would add a write
  and could outlive the exhaustion as capacity returns.
- **Remember refused addresses in the process, with no second read of the
  store** — no added latency, but each instance learns of a block only from
  its own refusals, and it is a second, hand-made copy of what the store
  already knows. The read costs one more request to the store per request.
- **Key the authenticated budget on the person** — one person with several
  connections would share one budget. An unbound service key has no person,
  the candidate's token carries no credential row id, and a person's id in
  the limiter's keys would make those counters personal data.
- **Separate variables for the two budgets** — a second pair of numbers
  before any measurement shows that the two should differ.
- **Count a request the gate refuses** — it changes nothing for an address
  that is already out of budget.
- **Leave the parser in front and count before it** — the body of a caller
  with no credential would still be read and parsed; counting it first only
  bounds how often.

## Consequences

- People who use the same hosted client no longer share a budget. Each
  connection has its own.
- An address that sends 100 requests without a valid credential inside a
  minute is refused until the window frees a slot, and a request with a valid
  credential from that address is refused with it. That is the price of
  refusing before the lookup. The guard charges an address for
  a missing or unknown secret,
  a refused `Origin` and a preflight, and also a request answered `503` while
  the credential store could not be read. So an outage of that store can leave a shared address refused for up
  to one window after the store is back.
- A credential's budget spans all bearer routes. The presenter can observe
  exhaustion even after revocation or on a route for another audience.
  The `429` discloses that the budget is spent. It grants no access and
  says nothing about current validity.
- A read reserves nothing. Concurrent requests can all see the last slot
  and run their lookups. The count decides which one passes. The guard
  avoids the lookup only when a read observes exhaustion.
- A normal bearer request costs three serial limiter operations instead
  of two. Even an unknown secret costs the extra read, which creates no
  counter. An exhausted credential costs two reads and no count.
- With both Upstash settings present, instances share the existing Redis
  counters. The sliding window adds the current count to the rounded-down
  weighted previous count. With a limit of three, one current request and
  three previous requests halfway through the window leave one slot.
  Capacity can return before the reported reset. The guard checks the
  remaining count on each request. A local block in the client can still
  reject the final count. Without both settings each process has its own
  sliding log.
- A hosted client that sends `Origin` is refused `403` until its origin is
  listed. Whether any does is checked on the deployed backends after release.
- A preflight and a refused origin each use one slot of the address's budget.
- A caller that parsed the old `401`, `503`, `429` or `405` body reads a
  different body. None is documented to. The quality harness read the `401`
  body, and reads the new one.
- A malformed or oversize body on an entrance is now answered only for a
  valid credential, and that answer carries the `RateLimit-*` headers of the
  credential's budget.
- A malformed or oversize JSON body on a bearer route of an EE module is
  answered only for a credential that the guard admits, with the
  `RateLimit-*` headers of the credential's budget, as on an entrance. A
  caller whom the guard stops gets the guard's answer whatever the body.
- A request with a malformed or oversize body to a path that no route serves
  is answered `404`. It was answered `400` or `413` while a parser stood in
  front of the routes.
