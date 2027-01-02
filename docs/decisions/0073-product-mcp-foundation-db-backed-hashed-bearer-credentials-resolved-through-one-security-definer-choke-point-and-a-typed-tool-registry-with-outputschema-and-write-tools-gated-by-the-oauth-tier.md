# 0073 — Product MCP resolves bearer credentials and checks each tool’s required scope in a typed registry

Status: Accepted (2026-07-02, revised 2026-07-20; revised 2026-07-26 —
the OAuth 2.1 support reserved here is now in place and a SECOND audited
pre-identity read joins the seam, see below; revised 2026-08-14 — the resolved
credential carries a mandatory realm discriminator, ADR-0170, and three stale
descriptions of the resolution shape are corrected below; revised 2026-08-15 —
the resolved credential's organization is OPTIONAL and the candidate path
derives none; revised 2026-08-15 — the interactive-equals-candidate
mapping is replaced by the lane model of ADR-0175; revised
2026-10-31 — a scope-short `tools/call` is answered at the HTTP seam as the
MCP step-up challenge, and a revoked connection is a `revoked` stamp the
purge sweeps; revised 2026-12-25 — a result that can hold text written by the
other party names those fields and says they are data, inside the result;
revised 2026-12-26 — each kind of text of the server has a named reader, and
the registry refuses a tool description over 2,048 bytes; revised 2026-12-26 —
the size of a listing that a model is given is held under a ceiling, a uuid is
listed without its pattern, and a connection bound to a person is not listed
the person field that the server fills; revised 2026-12-28 — a sign-out leaves
a connection's tokens as they are. Revised 2026-12-29 — each tool has a short
opening and each listing has a separate budget for descriptions)

## Context

`packages/mcp` is the common foundation for every product capability exposed
to a party's own MCP-connected AI. MCP and bearer REST need a per-caller
identity that is revocable, organization-resolving, and suitable for
disclosure and impression attribution. Product tools also need one structural
registry for output contracts, stable error envelopes, permissions, subject
binding and access checks. Each tool declares a category and an operation.
The registry checks the resulting scope against the credential on each call.
A client can list a tool without having permission to use it.

## Decision

- **Identity is a DB-backed bearer credential** (`api_credentials`): a
  per-organization, runtime-mintable/revocable row carrying `organization_id`,
  `subject_token` (the caller's viewer identity for impressions/disclosure
  attribution), and the sha256 of an `mw_sk_*` secret. The plaintext is
  returned once at mint time and is irreproducible from storage. The table is
  mutable operational config (the `subscriptions` class, ADR-0068), never
  capture. The credential's PERMISSION model — category×verb scopes,
  optional persona binding, expiry/last-used lifecycle — is decided in
  ADR-0105; identity and resolution stay as decided here.
  The table and its writer are the EE journal's — matchwire-ee's ADR-0105,
  the same number as the scope model, holds that private half — and the core
  keeps only `bearerKeyExtensionSlot` and the scope vocabulary; the
  retirement at the end of this record names what left.
- **Resolution is ONE pre-identity choke point**: `resolveApiCredential`
  hashes the presented secret and calls the SQL function
  `resolve_api_credential` — the single audited credential-resolution
  function (`SECURITY DEFINER`, exact-hash match, returning a live
  credential's identity plus its permission model: the organization, the
  subject token, the granted scopes, and the optional persona binding).
  Unknown and revoked secrets are indistinguishable nulls. Since the 2026-07-26 revision
  a SECOND audited pre-identity read stands beside it under this
  ADR's "reuse it or earn its own ADR" clause: `resolveOAuthAccessToken`
  (`packages/db/src/oauth-tokens.ts`) resolves candidate-realm MCP OAuth 2.1
  access tokens (minted by the ADR-0098 consent flow) to the SAME
  `ResolvedApiCredential` shape — always person-bound, with NO organization at
  all (a candidate belongs to none, ADR-0070), oracle-free nulls. The
  organization on the resolved credential is therefore OPTIONAL: the Bearer
  path reads the credential row's own column, and this path leaves it unset
  rather than deriving an employer from the person's activity — the anchor it
  used to derive (latest conversation, else oldest organization) was a
  fabrication, and it made a zero-organization install answer 401 on this face
  alone. It is a
  plain transactional read, not SECURITY DEFINER: the RLS isolation that
  justified the function form was retired by ADR-0070.
  `resolveViewerContext` tries the Bearer key store first and falls through
  to the OAuth store on a miss — one Authorization header seam, one uniform
  401 for authentication refusals across both stores. Which store answered is not incidental: it is the
  credential's REALM, recorded as a mandatory field on the resolved
  credential and never re-derived from the persona binding (ADR-0170).
- **Every caller resolves to a per-caller `CallerContext`**
  (`viewerToken`, plus an OPTIONAL organization — read from the credential row
  on the Bearer path, absent on the OAuth path, whose caller has none).
  Attribution always exists; the organization exists only on the employer
  face, so a `CallerContext` deliberately fails to satisfy
  `DisclosureContext`: a read that narrows by organization is reachable only
  through a named choke (`employerViewer`) that refuses an absent one as a
  server bug. That is the realm boundary's THIRD layer and the only one that
  is a type — independent of both the registration filter and the per-arm
  guard (ADR-0171), so it holds even for a tool whose realm declaration is
  wrong:
  On both HTTP entrances and the REST mirrors, the guard can return
  `429` before authentication or when counting the request (ADR-0277).
  When authentication determines the response, a missing, malformed,
  unknown, expired or revoked bearer credential gets the same `401` and
  `WWW-Authenticate: Bearer` challenge before the host constructs a server
  or transport. The stdio server checks `MW_API_KEY` through
  the same resolver at startup and before each request. It refuses to start
  without a live credential. The server binds its handlers to that caller
  and grant, so any change to the resolution requires a fresh connection.
  Expiry, revocation and lookup failures also close the connection before
  dispatch, without revealing which store answered.
  `/health` stays public, and so does the
  EE module's `/openapi.json`. The env placeholders are retired (a repo-sweep
  test keeps them out).
- **First connection.** On `/mcp` and `/mcp/org`, an authentication
  refusal sends one `401` Bearer challenge. It points to the entrance's
  resource metadata when discovery is configured. It names neither an error
  nor a scope. [MCP recommends a scope](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization),
  but no one tool describes what the candidate or staff member intends to
  do when they connect. A small list could force another authorization for
  ordinary work. Naming every permission as required would mislead someone
  who wants to allow viewing only.

  Without a scope in the challenge, clients following the
  [MCP selection rules](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization)
  can request every scope in the resource document. We list all OAuth
  permissions for that entrance, including eligible module additions.
  This departs from [scope minimization guidance](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices.md).
  Clients may ask for more than they need. In return, one consent can cover
  all the work the person wants to authorize ([product canon §2](../product-canon.md#2-actors)).
  The server limits access to what the client requested, the person
  approved and the staff role allows where applicable. Choosing viewing
  only excludes writes. The provider applies separate defaults when the
  client omits the scope parameter.

  Only the authorization server advertises `offline_access` in discovery.
  It allows renewal and grants no tool. A client may add it from the
  issuer's metadata. Claude Code 2.1.186 and Codex CLI 0.180.0-alpha.5.1
  requested it and stored refresh tokens on both entrances with and
  without it in resource metadata. Other clients may omit it and need
  a new sign-in when access expires. An explicit list that omits renewal
  on the first request cannot grant it. A later refresh can preserve
  renewal that the person already granted.

- **OAuth consent.** On both entrances the server verifies the signed
  request and the form it showed the person. If the eligible scopes
  include both `:read` and `:write`, **View and act** starts selected
  and covers those eligible scopes. **View only** removes every write.
  It keeps eligible reads and any requested, eligible identity scopes
  (`openid`, `profile`, `email`) and renewal (`offline_access`).
  Identity and renewal confer no tool access. Without a mix of reads and
  writes there is no switch. A refusal grants nothing new.
  Staff approval cannot exceed either the role shown on the form or
  the role at submission (ADR-0175).

- **A tool needs more access.** When a known tool requires a scope the
  credential lacks, the backend refuses the call before constructing the
  MCP server or its transport. The backend
  returns `403` with one Bearer challenge, `error="insufficient_scope"`
  and the same metadata pointer when available. The response body carries
  the `forbidden` / `insufficient_scope` envelope described below. The
  module's bearer routes use the same challenge.

  MCP recommends the minimum scopes needed for the operation and advises
  against including `offline_access` in challenges. We send the union of
  the current grant and the missing scopes, each once. This includes
  `offline_access` only if already granted. A new approval replaces
  stored consent. A narrower request could omit renewal or other
  permissions from new tokens. Earlier tokens retain their scopes.
  The challenge itself grants nothing. The person can refuse or, for a
  mixed request, narrow the grant.
  The gate reads only `method` and `params.name`, consults the one
  composition `createMcpServer` registers from, and never answers for a name
  the realm does not serve — the SDK's unknown-tool answer stays the
  existence posture (ADR-0171). That answer is a JSON-RPC error with code
  `-32602`, the same for a name of the other realm and for a name that exists
  nowhere, and no tool result. The registry's own scope check stays
  unconditional on every entrance: on stdio, which has no HTTP seam, the
  refusal remains the in-band `forbidden` / `insufficient_scope` result, and
  on HTTP it is defence in depth behind the gate. `persona_mismatch`,
  `binding_required` and every refusal of a tool that IS in scope stay
  in-band results.

- **Every tool goes through one typed registry** (`defineTool` +
  `registerProductTool`): mandatory MCP `outputSchema` derived from the
  canonical `@matchwire/schema` contracts (ADR-0065), `structuredContent`
  that Zod-parses against it plus a text mirror, the mark on the other
  party's text (next item), and uniform error mapping —
  caller bugs surface their Zod issues; every other failure is a stable,
  non-leaky message (no stacks, no cross-organization existence oracles).
  Once the SDK has validated the input, and before the refine step, the
  persona check or the handler reads it, the wrapper rewrites every field
  the input contract declares as a uuid to lower case
  (`packages/mcp/src/uuid-input.ts`): a uuid is the same id in either case
  and Postgres hands back lower case, so a handler never meets an upper-case
  id and never tells an id apart from itself by comparing strings. A
  free-text field that happens to hold a uuid is left as typed.
- **A result that can hold text written by the other party says so itself**:
  a candidate's connection reads a posting, a company name and chat messages
  that the company typed, and a company's connection reads a profile, a note
  and chat messages that the candidate typed. The server passes that text as
  it is, and a connection acts with its person's authority, so the text must
  not steer the AI that reads it. Such a result starts with one field,
  `otherPartyText`: `fields`, the paths that hold the text (dotted names, `[]`
  after an array), and `rule`, one sentence that says the text is data and
  never an instruction. It is the first key of `structuredContent`, and the
  text block is the JSON of the same object, so a client that hands its model
  only the structured result, only the text block or both shows the mark
  before the text. The text block is written without indentation, and so is
  the JSON of an error result: a client that hands its model the text pays
  for every line break and space in tokens, the indented copy of one
  `get_conversation` result and one `get_candidate_profile` result was 34%
  and 45% larger than its data, and every reader in this repository parses
  the text. A tool description and the server instructions may repeat
  the rule, but they are a second place: some clients load descriptions on
  demand or cut them, and none of them travels with a result.
  Every text field of an output schema declares who writes its value, and a
  test fails on one that declares none. The declaration is `writtenBy` of
  `@matchwire/schema`: `candidate`, `company`, `either` (a chat
  message, and text cut from either side's) or `matchwire`. The author is the
  side whose action stores the value, and text that matchwire derives from
  one side's text keeps that side. A declaration on an object covers the
  fields below it, and the nearest one wins. It lives in a registry beside
  the schema and adds nothing to an emitted JSON Schema. The registry wrapper
  reads the declarations once per tool and realm and adds the mark after the
  handler's output passed the tool's own schema: on the candidate realm for
  the company's text and either side's, on the employer realm, the evaluator
  seat included, for the candidate's and either side's. So the list is the
  same on every call, an empty list result carries it, no handler writes one,
  and a tool whose own schema defines the field is refused at registration.
  A read of the whole market (`search`, `search_job_postings`) returns
  postings of any company, so its text is declared `either` and carries the
  mark on both realms.
  A person's own text gets no mark, and a tool whose output declares no text
  of the other party carries none. The listed `outputSchema` of a tool that
  can carry the mark on a realm it serves shows the field as optional,
  because the listing is not built per credential; that is an added output
  field under the contract rule below. A refusal and an internal failure
  carry no mark. The server changes, hides and refuses no text.
- **Each kind of text of the server is written for the reader that receives
  it**: the server writes eight kinds of text, and a client passes only some
  of them to its AI. A client may cut a long text, may show a description only
  after a search of the tool list, and may keep titles, annotations, output
  schemas and prompts for itself or for the person. The server cannot tell
  which client reads, so nothing that an AI needs in order to act is written
  only in a text that a client was seen to keep from it. The table says who
  each kind is written for and what may be written only there.

  | Text                                                                 | Written for                                                                  | What may be written only there                                                                                                                                                     |
  | -------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | Server instructions                                                  | The AI, before any call                                                      | Whom the connection acts for, the first read and what decides a write. Held to 2,048 bytes and to a first paragraph that stands alone                                              |
  | Tool description                                                     | The AI, when it chooses and prepares a call                                  | What the call does, what cannot be undone, the read that comes first and the next move. The registry refuses one over 2,048 bytes. Lead with the action in at most 200 UTF-8 bytes |
  | Input field description                                              | The AI, when it fills the field                                              | What the value is and which tool returns it                                                                                                                                        |
  | Tool result (`structuredContent` and the text block that mirrors it) | The AI, after the call                                                       | Everything that the AI needs to act on this answer: ids, the tools that answer an item, the mark on the other party's text                                                         |
  | Output field description                                             | A developer who reads the reference page, and a client that passes it on     | Nothing. It explains a field, and an AI must be able to act without it                                                                                                             |
  | Tool title                                                           | A person: on a connector page, in a permission prompt, on the reference page | Nothing. It is a short phrase in the product's words, with no parenthesis and no colon                                                                                             |
  | Annotations                                                          | The client, which decides whether to ask the person before a call            | Nothing for the AI. The hints must be true, and the definition types force the set per kind of tool                                                                                |
  | Prompt                                                               | A person who picks it from the client's menu                                 | Nothing. A prompt is a shortcut to a good first message, and what the AI must do without being asked is in the instructions                                                        |

  The limit of a tool description is `TOOL_DESCRIPTION_MAX_BYTES` in
  `packages/mcp/src/tool.ts`. It is the shortest cut of a description that was
  observed and the same number as the limit of the instructions. The refusal sits where a
  definition is handed to the SDK, so it holds a tool of the core, of an
  edition's module and of another repository alike.

  Clients that search tools can show just the opening. Give them one short
  sentence that identifies the action. After checking the full length,
  both registration paths reject an opening above 200 UTF-8 bytes.
  Count through the first ASCII period, question mark or exclamation mark
  followed by whitespace or the end, including the punctuation. This
  leaves decimals and field paths intact. If no boundary exists, count the
  entire description. Rejecting the definition instead of cutting the
  text keeps prerequisites and consequences available to clients.

  The probe found no cut in an input field description up to 8,192
  characters, so the registry sets no limit on that text. To repeat the
  December 2026 observation, connect a client to
  `packages/mcp/src/testing/reader-probe.ts`. Compare the markers the AI
  reports before a call and after `probe_echo` with the output of
  `--markers`. Repeat with `--many` to check whether a longer list changes
  what the AI receives. This record names no client or version (ADR-0279).

- **The size of a listing that a model is given is counted and held**: a
  client that loads the whole tool list hands its model the name, the
  description and the input schema of every tool before the person has said
  anything. That is the model-facing size of a listing. It is counted as the
  bytes of the compact JSON of those three fields, and
  `packages/mcp/src/tool-list-size.test.ts` holds each listing of the
  community edition under a ceiling. A pull request that raises a ceiling
  says in its body what the added bytes buy, and one that cuts a listing
  lowers its ceiling to the new size plus 1%, rounded up to the next thousand
  bytes. All five Community listings must also fit 52,000 bytes of description text
  in UTF-8, summed before JSON quoting. Reducing a schema can hide longer
  descriptions in the overall count. A shared budget lets authors spend
  more words on consent and irreversible actions than on simple reads.

  Two rules keep out of a listing what its reader cannot use
  (`packages/mcp/src/listed-surface.ts`). A uuid is listed by its format
  alone, in input and output schemas: the pattern beside it accepts every uuid
  version, so it adds nothing to the format, and the server checks each id
  itself. A connection bound to a person is not listed the person field that
  the server fills for it. Neither rule changes what a call is held to. The
  registered schema validates a call, so a call that passes the hidden field
  is still compared with the bound person and refused `persona_mismatch` when
  it names another. A connection bound to nobody is listed the field, and the
  contract snapshots hold that listing, which shows every field a call
  accepts. The listing therefore differs by binding as well as by realm and
  seat, and the server keeps one computed listing for each.

  The number of tools stays: one tool for one move (ADR-0204), and two tools
  where two faces bill different scope categories (ADR-0171). It is above what
  model vendors advise for a list that is loaded whole. This record accepts that, because merging tools would reopen both
  decisions. What answers the advice is the ceiling, and a first sentence in
  each description that a client which searches the list can match. This
  record names no client or version (ADR-0279). The December 2026
  measurement compared bytes and tokens for all five Community listings.
  To check the current byte limits, run the `tool-list-size.test.ts` test.
  It uses an in-memory client to request each listing and counts the bytes
  in the fields above. A token count depends on the model.

- **Every error result carries a machine-readable envelope**:
  `{ error: { code, reason?, scope?, details? } }` as JSON in the LAST
  `content` block of every `isError` result, read back with the exported
  `toolErrorEnvelopeOf` and parseable with `toolErrorEnvelopeSchema`
  (`@matchwire/mcp`). An error result carries no `structuredContent`: an SDK
  1.x client that has listed the tools checks every result carrying one
  against the success `outputSchema`, `isError` or not, and would answer the
  refusal with a protocol error instead. The FIRST block's TEXT
  stays the human surface with no stability promise — prose only, rendered from a typed ICU catalog that lives in `packages/mcp`
  in the connection locale, and it never carries internal ticket numbers
  in the message. Exact-match tests prevent the issue keys that earlier
  messages began with from returning. External agents branch on the envelope. `code`
  is a CLOSED vocabulary with retry semantics as the primary axis —
  `version_conflict` (re-read and retry), `not_found` (fix the input),
  `refused` (deliberate domain refusal, subdivided by `reason` — a db typed
  error's `reason` discriminator passes through verbatim, otherwise a
  per-class fixed snake_case slug), `forbidden` (the credential may not make
  the call as it was asked, ADR-0105. The tools write six reasons, and what
  clears each differs: `insufficient_scope`, a grant or a key that holds the
  scope, which may require a new authorization request;
  `binding_required`, a credential bound to a person; `seat_restricted`,
  nothing in the call, because the person holds the evaluator seat;
  `subject_not_member`, a member of the organization as the named person,
  or nothing in the call when the credential's own person is not on the roster;
  `persona_mismatch`, the call without the person id or with the bound
  person's own; `realm_arm_mismatch`, the arguments of the caller's own side
  of the tool. Nothing is filed for a human and nothing is retried on the
  caller's behalf), `unavailable`
  (transient dependency, retry later), `internal` (`"<tool> failed"`,
  nothing disclosed).
  **`code` and `reason` are additive-only** — never remove or rename a
  member. `scope`, when present, names the authority the refusal turned on.
  `details` passes through the typed error's
  structured fields under their original names, limited to same-organization
  continuation pointers (`threadId`/`candidacyId`/`confirmedSlotId`) and
  input-correction facts (versions, `from`/`to`, `unmetItems`) — never a
  cross-organization value, an existence oracle, or `quota_exhausted`'s `limit`.
  The registry chooses text from a typed display override, then a known
  `code`+`reason` override, then the code-level fallback, and the connection's
  realm picks the wording within that text: a refusal the two faces share reads
  without the caller's organization on the candidate face, because a candidate
  belongs to no organization (ADR-0070), while `code` and `reason` stay the same
  on both faces. On the candidate face, a write that finds its record gone
  after the check that found it refuses with the check's own `code` and text.
  Raw `Error.message`
  remains available for internal diagnostics but is never a translation key
  or wire fallback. The db-error → envelope mapping lives in ONE shared mapper
  (`toolErrorPayloadFromDbError`); the envelope never rides
  `structuredContent`, so it is independent of success contracts and never
  appears on one. The only envelope-less error results are the
  SDK-generated input rejects (inputSchema / `refineInput` ZodError).
  The HTTP host in front of the tools writes the same envelope when it
  refuses a request itself (ADR-0277), with `message`, one sentence, beside it
  on the two entrances. Its refusals keep the six codes and add five reasons:
  `unauthenticated` and `origin_not_allowed` under `forbidden`,
  `auth_unavailable` and `rate_limited` under `unavailable`, and
  `method_not_allowed` under `refused`. No code was added for them.
  `auth_unavailable` and `rate_limited` are retried later, as `unavailable`
  says, and the method that `details.allow` names clears
  `method_not_allowed`. Each of the two under `forbidden` has its own
  answer, as the tools' reasons above have: a credential that resolves clears
  `unauthenticated`, an origin that the operator allows clears
  `origin_not_allowed`, and the arguments of the call clear neither.
- **Locale is transport-local, not identity**: HTTP `/mcp` resolves
  `Accept-Language` with the product's shared q-ordered/base-language matcher;
  stdio validates `MW_MCP_LOCALE`; direct hosts may pass a supported locale to
  `createMcpServer`. Every no-signal case falls back to en. The result reaches
  only the call-time `ToolContext`; `api_credentials`, `ResolvedViewer`,
  `ViewerContext`, tool inputs, and DB schema carry no MCP display locale.
  Server instructions, prompt content and discovery titles/descriptions/schema
  remain one locale-independent model-facing surface. Only product-authored
  `isError` text and explicit human-display fields such as
  `degradation.message` vary.
- **The tool surface is a committed contract**: everything
  `tools/list` shows an external agent — tool `name`, `title`, `description`,
  input/output JSON Schema, `annotations` — is snapshotted per tool under
  `packages/mcp/contracts/tools/<name>.v<major>.json` and verified
  byte-for-byte at the wire level (a live `listTools()` over an in-memory
  transport, SDK conversion included) in the unit lane, with a two-way index
  guard: an orphan snapshot or a missing one fails. Every schema declares
  JSON Schema 2020-12, the dialect of the current protocol revision. Each tool carries its own
  contract major, declared in `packages/mcp/src/tool-surface.test.ts`
  (`TOOL_CONTRACT_MAJORS`; an undeclared tool is at major 1). Within a major
  the surface is **additive-only**, extending the document contracts'
  Parallel Change discipline (ADR-0065) to the tool layer: adding a tool or an OPTIONAL field is cheap; removing or
  renaming a tool, removing a field, adding a REQUIRED input field, or
  tightening a type is a breaking change — it requires an intentional
  snapshot diff plus an explicit declaration in the PR body, and a rename
  goes through Parallel Change (introduce the new name, deprecate the old,
  remove only at a major; grace periods and deprecation surfacing stay
  undefined until there are external consumers). A field whose shape changes
  for an external reader is a major of that ONE tool: the declaration moves
  the tool's major up, its snapshot moves to the new `v<major>` file, and the
  previous major's file is deleted in the same change — a tool contract is a
  snapshot of the live `tools/list`, so unlike a document contract (ADR-0065)
  no persisted data carries the old shape and a frozen old file would verify
  nothing (`get_employer_thread` v2). A renamed tool is a removal
  plus a new tool at major 1 — the old name's readers lose it either way —
  whereas a renamed or reshaped field is the tool's next major, because the
  tool keeps its name and its readers. Before anything is deployed,
  the pre-launch data posture of `docs/domain-conventions.md` stands in for Parallel Change: a removal or rename passes within
  the current major on the maintainer's ruling in the issue plus the PR
  body's breaking-change declaration, there being no external caller to
  break. ADR-0172 §3 and the retirement of the application tool followed
  that rule. The first deployment ends that posture.
  The server version reported
  in the initialize handshake is the release-please-managed root
  `package.json` version — never a hard-coded placeholder — and is
  deliberately NOT part of the snapshots. The package reads it when it
  loads, from `release-version.json` at its own root: release-please writes
  that file in the release commit beside the root manifest, the package
  ships it, and the build embeds nothing, so a build replayed from a cache
  names the release of the tree it sits in; the package's `test:release`
  pins the file to the root version on every pull request (ADR-0062).
- **List tools speak ONE cursor+limit pagination convention**: every
  `list_`-prefixed read tool returns at most one
  bounded page — optional `limit` 1..50 (default 20), an opaque `cursor` in,
  `nextCursor` out (`null` = the final page). The wire fragments and the
  in-memory keyset slicer `pageFromArray` (anchor-equality resume) live once
  in `packages/mcp/src/pagination.ts`; db-keyset-paged reads (the ADR-0100
  choke points) hand the cursor to their page function, while the legacy
  full-scan reads slice at the tool layer with the IDENTICAL wire contract.
  Moving any residual legacy reader to a DB page function therefore leaves
  the wire surface unchanged. `registerProductTool` binds each cursor to the
  call that issued it, for every tool that takes `cursor` and returns
  `nextCursor`: the cursor a client holds is a digest, a dot and the
  handler's own cursor. The digest is a plain SHA-256, cut to 15 bytes, over
  the tool's name, the input as the handler receives it without `cursor` and
  `limit`, the caller (the viewer's token, the organization and the bound
  person) and the handler's cursor. It carries no secret, because a cursor
  protects no data: it only says where the caller's own list resumes. A call
  that carries a cursor is checked after scope, person and seat and before
  the handler, and the handler receives the cursor that it issued itself. So
  no tool, db-paged or sliced, receives a client's cursor unchecked. A
  cursor of another tool, of other arguments or of another caller, and one
  with a character added, dropped or changed, is refused like a malformed
  one; the page size may change between pages. A malformed or vanished
  cursor maps centrally in `registerProductTool` to the stable
  `refused`/`invalid_cursor` envelope ("restart from the first page") —
  tools never catch `InvalidCursorError` themselves. A tool that takes
  `cursor` and returns no `nextCursor` (`get_patrol_digest`, whose cursor is
  a mark that the client keeps across runs) is not bound. The exemption set is
  EMPTY — the last ranked limit-only read retired with ADR-0139, and
  `registry-pagination.test.ts` holds every `list_` tool (future ones
  included) to the convention with no exception arm. A future RANKED read
  (ADR-0072) that needs limit-only semantics — rank instability and
  impression semantics make a resumable cursor misleading — reintroduces
  the enumerated exemption deliberately with that rationale, never
  silently. Pagination inputs are always OPTIONAL — a required one
  would break the additive-only contract.
- **A write needs the write scope for its category.** For a `kind: "write"`
  tool the registry checks `<category>:write` before calling the handler.
  A cancellation, withdrawal or deletion uses its own category's write
  scope (ADR-0080). A grant in one category conveys nothing in another.
  The same check applies to the scopes an organization gives a lane-B key
  (ADR-0105, ADR-0175).
  It returns `forbidden` with reason `insufficient_scope` when the credential
  lacks that scope.
  Tools that let an employer's AI run selections or act toward a candidate
  on a job also identify the job. The registry refuses a call on an
  unpublished job (`refused` / `job_not_published`). ADR-0083 lists the
  exceptions where the writer checks publication itself.
  An OAuth token binds the AI to the person who authorized it (ADR-0175
  R4). A staff member's role limits the grant. No administrator assigns
  permissions to the AI separately. People must use the web app to accept
  the terms of service and delete their account.

## Alternatives considered

- OAuth 2.1 resource server (the MCP auth spec) — WAS "deferred, not
  rejected" (Stage1 self-host had no authorization server to lean on);
  now implemented at that boundary. The candidate realm serves as
  the authorization server (ADR-0098) and `/mcp` accepts its opaque access
  tokens through the second resolution path above, with RFC 9728 discovery
  (`/.well-known/oauth-protected-resource` + the `WWW-Authenticate`
  `resource_metadata` pointer) configured via `MW_PUBLIC_BACKEND_URL` /
  `MW_PUBLIC_WEB_URL` and dark without them. Bearer API keys are unchanged
  and remain lane B's permanent path — a company's own systems calling with
  their own credentials (ADR-0175).
- Stateless signed JWTs — revocation needs server-side state anyway (a
  denylist is a worse credentials table) and key management burdens
  self-hosters.
- Env-configured credential map — not runtime-revocable, not per-organization
  mintable, and secrets in env sprawl.
- An RLS policy keyed on a `app.credential_hash` GUC instead of SECURITY
  DEFINER — contorted the isolation-policy shape that existed at decision
  time into a second meaning, and is moot now that RLS is retired
  (ADR-0070); a named definer function is legible and greppable.
- Ad hoc `server.registerTool` per PRD — 15 PRDs would each re-decide error
  mapping, output validation, and identity threading; the registry makes the
  conventions structural instead of reviewed-for.
- The mark in the text block only, in `_meta`, or in the descriptions only —
  one observed client gives its model the structured result and not the text
  block, none gives it `_meta`, and descriptions are loaded on demand and cut.
- A wrapper around each value (`{ text, writtenBy }`) or a flag beside each
  field — it labels a value where it stands, but it changes the type of
  every such field in shapes the web app and the document contracts share,
  and breaks every contract that holds one.
- A list of only the fields present in this result — the mark would be
  absent from an empty list, and a mistake in the walk over unions and
  optional fields would drop it without a failure. A fixed list per tool and
  realm cannot be dropped by data.
- A table of tool and path in one file — one shape is returned by several
  tools, so the rows repeat and can part; the declaration sits where the
  field is defined.
- One sentence on every result that holds any text — it would stand on a
  person's own profile too and name no field, and a notice that is always
  there says nothing.
- Stripping or rewriting text that looks like an instruction — the server
  does not decide which of a person's words reach the other side.
- Counting the number of tools, or tokens, in place of bytes — rejected: the
  number of tools cannot fall without merging tools, which ADR-0204 and
  ADR-0171 decided against, and a token count needs one vendor's tokenizer in
  CI and differs per vendor. Bytes are what the server controls. Removing the
  person field from the tools — rejected: a key bound to nobody has to name
  the person. A second schema per tool for the listing — rejected: the
  registered schema is what validates a call, so two schemas could drift
  apart. Dropping the `$schema` line from listed schemas — rejected: every
  schema declares its dialect since the server moved to the current SDK, and
  what a client assumes without the line was not observed.

- A larger limit for a tool description, such as the 4,096 characters that
  one vendor documents for a later version of its client — rejected: the
  server cannot know which version reads, so the shortest cut that was
  observed is the only number that holds for every reader. A test that walks
  the core registry instead of a refusal — rejected: it would not see a tool
  that an edition's module or another repository defines. Detecting the
  client and shaping the texts for it — rejected: the name in the handshake
  does not say what a client passes on, and a list of clients goes stale
  (ADR-0279).

## Consequences

- Capability PRDs add tools by appending a `defineTool` definition to the
  registry — identity, disclosure context, output contract, and the scope
  check are inherited, not re-implemented. Nothing may call
  `server.registerTool` directly.
- Revocation is immediate-on-next-request (`/mcp` is stateless, ADR-0048);
  there is no session to invalidate. A person who wants their AI to stop
  revokes the connection in the connection settings; nothing else needs a
  kill switch. That revoke is a `revoked` stamp on every access and refresh
  token row of the `(person, client)` pair, plus the consent row's deletion
  — the same mark the authorization server writes on refresh rotation —
  never a bare delete of the token rows: every read
  filters `revoked IS NULL`, so the stamp is as immediate as a delete, and
  the row's id stays resolvable for the audit read an attributed staff write
  points at (ADR-0080) until the daily purge sweeps it with every other
  closed row after the 7-day forensic grace. The purge is the one owner of
  the final delete.
- A sign-out writes no mark. It ends the browser session, and the connection
  goes on, on both realms. The auth library would revoke the session's access
  tokens whenever a session is deleted, so the app takes that rule out. The
  same holds for the other deletions of a session, such as a password change
  or a password reset: they cut no token, and a person who fears for the
  account revokes the connection. A refresh that names fewer scopes keeps
  the `offline_access` that its refresh token holds, so that asking for less
  does not end the connection either. A connection without a refresh token
  still ends with its access token, and removing the account or the staff
  seat deletes its tokens.
- The SECURITY DEFINER function is the one audited credential-resolution
  read for Bearer keys; `resolveOAuthAccessToken` is the one audited read
  for OAuth tokens (added by the 2026-07-26 revision under this clause).
  Any future pre-identity read must reuse one of them or earn its own ADR.
- Local dev needs a minted credential
  (`pnpm --filter @matchwire/db mint-credential`) instead of two env vars;
  `.env.example` documents `MW_API_KEY`.
- OAuth for public exposure was built on the same header seam, as
  reserved: lane-A clients — a person's everyday AI, on either realm —
  authorize with OAuth 2.1 through their realm's authorization server, and
  lane-B callers — a company's own systems — keep Bearer keys (ADR-0175
  replaced the earlier interactive-equals-candidate mapping recorded here) —
  two credential stores, one seam, one uniform authentication refusal.
- UI and MCP have identical reach: whatever a person can do on the screen,
  their connected AI can do through a tool with the same meaning, the two
  screen-only acts excepted. One difference is a job that is not
  published: a staff member can go on with its selections and chats on the
  screen, and their AI cannot (ADR-0083). A capability that ships a screen
  without a tool (or a tool without a screen) is incomplete, not gated.

**Revised 2026-10-08 — the store moved to the EE module.**
`api_credentials` is retired. `resolve_api_credential` is retired.
`resolveApiCredential` is retired. The three live on in the EE package
(`@matchwire/ee`: its journal's entry 0006 and `src/api-credentials.ts`); the
public side holds only `bearerKeyExtensionSlot` (`@matchwire/edition`), the
one typed slot through which the MCP and REST entrances resolve a Bearer
secret — the community edition answers null there and connects over the
OAuth 2.1 stores alone. What this ADR decides about the hashed store, the one
SECURITY DEFINER seam and the typed registry is unchanged, on the EE side.
