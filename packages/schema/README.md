# @matchwire/schema

[Package map](../README.md) · [Product canon](../../docs/product-canon.md)

Shared runtime contracts and TypeScript types for the web app, MCP tools, and
database operations. `CandidateProfile` and `JobPosting` are matchwire's own
versioned Zod schemas; external standards are import/export formats.

## Start here

| Source                           | Responsibility                                        |
| -------------------------------- | ----------------------------------------------------- |
| [candidate.ts](src/candidate.ts) | Profile shapes and write validation                   |
| [job.ts](src/job.ts)             | Job contract                                          |
| [index.ts](src/index.ts)         | Public exports, including domain enums and validators |
| [boundary/](src/boundary/)       | JSON Resume and schema.org projections, IndexNow wire |
| [contracts/](contracts/)         | Committed JSON Schema snapshots                       |

Use the appropriate write schema at input boundaries and the compatible read
schema when loading stored records. Parsing a value does not authorize the
caller or apply a domain operation; those checks live in [db](../db/README.md).
[`isoDatetimeSchema`](src/iso-datetime.ts) preserves minute-only and second/fractional
precision at existing public datetime boundaries. It reuses Zod's calendar and
zone grammar, requires a zone, and accepts numeric offsets only when the
caller opts in. Parsing leaves the string unchanged.
The package also owns capture-layer enums, claim-path validation, locale and
location vocabularies, and shared tool input/output shapes.
[`writtenBy`](src/text-author.ts) records who writes the value of a text field
of a shape that a tool returns: `candidate`, `company`, `either` or
`matchwire`. The record sits beside the schema and adds nothing to its JSON
Schema. [mcp](../mcp/README.md) reads it to name, in a result, the text that
the other party may have written. `.describe()` and a length check keep the record;
`.extend()`, `.omit()`, `.pick()` and `.partial()` make a new object that
needs its own.

## Boundary formats

The package exposes the same built ESM entry to import and default resolution.
Two more entries import nothing, so a browser bundle can read their constants
without the validators: `@matchwire/schema/locale` (the locale vocabulary,
[locale.ts](src/locale.ts)) and `@matchwire/schema/string-limits` (the string
ceilings, [string-limits.ts](src/string-limits.ts)). The main entry re-exports
both.
The pinned Node22 runtime can require that synchronous entry when Drizzle Kit
loads DB definitions, allowing DDL to consume the exported vocabulary directly.

External job publication has dedicated
[grant and withdrawal input contracts](src/job-external-publication.ts), separate
from `JobPosting` and market visibility. They export the closed `market-only` /
`indexable` modes, policy version `1`, and bounded integer permission/posting
versions. Both inputs reject extra own enumerable string keys, including
`__proto__` and caller-supplied authority or attribution. The server obtains
authority and attribution separately; parsing grants no permission.
The same file holds the publication outbox's event kinds and the
delivery receipts' vocabulary: the two destinations (`google_indexing`,
`indexnow`), the receipt statuses (`pending`, `accepted`, `unneeded`,
`superseded`, `failed`) and the outcomes of an attempt. A receipt records that
a destination accepted a notification, so no status or outcome names a place
in search results.
[The public job view](src/job-public-view.ts) is the one allowlist of what an
external publication discloses: `publicJobPostingView` projects a parsed
`JobPosting` to `PUBLIC_JOB_POSTING_FIELDS` (deep-copied; the contract's own
bookkeeping, the occupation classification, the deprecated single location and
the submission materials never cross), and `publicJobPath` is the one home of
the public page path the web shows and the MCP tools return.
`PublicJobPublication` is the one public MODEL an anonymous surface reads: that
view plus the employer's stated publication facts (original listing date,
deadline, last posting change) — posting content enters only through the view,
and `PUBLIC_JOB_PUBLICATION_FIELDS` pins the key set.
[`markdown-blocks.ts`](src/markdown-blocks.ts) holds the product's three-form
Markdown grammar (`parseMarkdownBlocks`, the parser the web's React renderer
draws) beside `renderMarkdownBlocksHtml`, the HTML-string renderer of the same
block list for structured data — text escaped rather than sanitized.
[IndexNow's wire rules](src/boundary/indexnow.ts) are a dependency-free file
another host can take as it is: `isIndexNowKey` (8–128 characters of letters,
digits and `-`), `isIndexNowHostKey` (a key a host may serve: that shape and
not `indexnow-key`), `indexNowKeyFilePath` (`/<key>.txt`), `indexNowSubmission` (one request body for one host's own
https URLs, always naming the key's own file as `keyLocation` — a single URL
of another host, or a key no host may serve, refuses the whole submission),
`classifyIndexNowStatus` (200, 202 with the key still being verified, 400,
403/422, 429, anything else), the endpoint, the retired fixed path every host
answers 404 at, and the case tables a copy pins itself to. A key and its receipts belong to one host.
[The Google JobPosting projection](src/boundary/google-job-posting.ts)
(`toGoogleJobPosting`) is the SEO structured data over that model — a separate
house from the lossless schema.org export: every work location as a Place, a
country-only address for a whole-country location, `TELECOMMUTE` for full
remote only, applicant countries only when named, the salary copied without
estimation, no vendor properties, the `description` rendered through
`renderMarkdownBlocksHtml` — and `null` when no location arm can carry a rich
result.
[External-publication readiness](src/job-external-publication-readiness.ts) is
the pure sibling of the market publish gate: seven items (the recruiting
entity's six disclosure items plus the Japan work-location condition of policy
version 1) judged over a parsed `JobPosting`, the four items shared with the
market gate read from it by the same id. The posting's optional
`hiringOrganization.address` line is one of those items. No choke enforces it;
readers call it.

UUID and timezone-bearing calendar timestamps are bounded strings. Accepted
timestamps are preserved verbatim. These schemas validate syntax and finite
instants only: expiry, date ordering and original-publication immutability belong
to the server operation. Parsing does not read the wall clock.

- `fromJsonResume` / `toJsonResume` import/export JSON Resume, with matchwire
  fields under `x_matchwire`.
- `toSchemaOrgJobPosting` projects a job into schema.org JSON-LD.
- External verifiable-credential verification is a separate
  [vc package](../vc/README.md); it is not a substitute for the profile schema.

For actor permissions and terminology, follow the
[canon](../../docs/product-canon.md).

## Read an old document

If a schema URI returns 404, look up the contract below. The docs site
still serves frozen snapshots of earlier majors when a contract gains a new
major. The contracts below ended or moved to the commercial edition (EE).
Their URIs remain reserved and return 404.

Releases before 0.1.0 were never published, so this repository does not hold
the schemas that they used. To read such a document, ask its producer for the
original schema and the exact revision that wrote the document. Check that the
file's `$id` matches the full URI you need, for example
`https://matchwire.dev/schema/saved-search/1`. Register the unchanged bytes
under that URI in your local resolver for that revision.

Keep different revisions separate, because an earlier release could change a
schema without changing its URI. If the producer cannot supply the file, or
its ID differs, stop. For either market contract, the producer needs the
licensed EE release that matches the document.

For a public release, read the file at the exact tag or commit that produced
the document. For example, to recover the third major of the employment
schema for `v0.9.0`, run
`git show v0.9.0:packages/schema/contracts/employment.v3.schema.json`.
Use that tag only for that release. Check the full `$id` as above.
Clients that imported `employmentSchema` or `EMPLOYMENT_VERSION` need their
own copy of the matching validator to keep reading old documents.

Each name below stands for `https://matchwire.dev/schema/<name>/1` unless
it ends in `/2` or `/3`, which gives the major instead.

| Name                                                                                                         | Why the URI returns 404                                                    |
| ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| `candidate-list-entry`, `candidate-search-hit`, `saved-search`, `saved-search-entry`, `saved-search-arrival` | Employers no longer search for candidates (ADR-0134).                      |
| `rescout-candidate-entry`, `send-scout-input`                                                                | Employers no longer initiate outreach (ADR-0135).                          |
| `rising-talent-entry`                                                                                        | The separate list of candidates ended (ADR-0139).                          |
| `organization-field-settings`                                                                                | Matchwire retired the organization override and its table (ADR-0183).      |
| `saved-search-criteria`                                                                                      | No stored rows needed the criteria after employer search ended (ADR-0134). |
| `market-transparency`                                                                                        | EE owns the market reports (ADR-0037).                                     |
| `market-benchmark-own-stats`                                                                                 | EE owns the benchmark (ADR-0037).                                          |
| `candidacy`, `requisition`                                                                                   | Nothing produced or read either document (ADR-0066).                       |
| `candidacy/2`, `requisition/2`                                                                               | Nothing produced or read either document (ADR-0066).                       |
| `employment`, `employment/2`, `employment/3`                                                                 | A hire writes the tenure directly to the database (ADR-0066).              |

## Notification kinds

[notification.ts](src/notification.ts) writes out the core notification kinds
and subject kinds, and a loaded module may add kinds beside them. The additions
are plain data handed to `installNotificationKinds` once per process, at its
boot, before anything reads the vocabulary; the package reads no registry and
depends on nothing new.

- A name that says `core` (`CORE_NOTIFICATION_KINDS`, `coreNotificationKindSchema`,
  `coreNotificationSubjectKindSchema`) is the core
  vocabulary alone. `notificationKinds()`, `notificationKindSchema`,
  `notificationSubjectKindSchema`, `notificationKindSpec()`,
  `jobScopedNotificationKinds()` (and, in the EE module, its
  `webhookEndpointKindsSchema`) read the core kinds and the added ones together;
  `subscribableJobScopedNotificationKinds()` is that job-scoped set minus the
  kinds whose spec says `dormant` (fire point retired, `isDormantNotificationKind()`),
  the only set a NEW webhook subscription may name — delivery and the reading of a
  stored filter keep the full set.
- An added kind has one shape: its recipient is the organization's staff, its
  subject is never a person, and it passes no disclosure gate. Everything a
  candidate can receive or subscribe to — `CANDIDATE_NOTIFICATION_RECIPIENT_KINDS`,
  the person-webhook contracts, a chat's subject — is derived from the core
  kinds, so an addition cannot reach it.
- An added kind never has to name a seat: `seatScopedNotificationKinds()` —
  the organization-subject kinds whose event is refused without `subject.seat`
  (the job or the agreed terms the event is about) — holds core kinds only.
- An entry carries its work class, its subject kind, one sentence for the
  machine-readable contracts and a display name in every supported language.
  `installNotificationKinds` checks every entry before it keeps any, and its
  error names the entry. A name every object already has (`constructor`) is
  refused, so a lookup keyed by kind cannot mistake it.
- `send` says how a kind goes out by email and push. It holds the subject
  and the body in every supported language, each one plain line, the `path` of
  the page that the link opens, and `control`, the way to stop the notice:
  either `settingsRow`, a line in the staff notification settings, or
  `askedFor`, one sentence for a notice that the person asked for on another
  screen. Kinds with the same `settingsRow.key` share the line and must give it
  the same label. An announcement takes `askedFor` only (ADR-0147). An entry
  without `send` goes out by neither.
- `externalNotificationSettingFor(kind)` answers what decides email and push
  for a core or an added kind, and `addedStaffNotificationSettingsRowsFor()`
  lists the added settings lines of one staff member.
- The additions are fixed from the first read of the composed vocabulary on:
  the validators resolve it once. The same additions again change nothing;
  different ones throw. Importing the package reads nothing, so module scope
  must not compute anything from a composed read.
- A process that never installs — a script, a browser, a test — has the core
  kinds and refuses an added kind like any unknown one. With nothing added, the
  contract snapshots are byte-identical to the core vocabulary's.
- In TypeScript, `NotificationKind` is the core kinds until a module merges its
  own into `NotificationKindExtensions` (and `NotificationSubjectKindExtensions`)
  by declaration merging; only that module's program sees the wider type.

A test that needs added kinds installs them at the top of its own file, and the
state with nothing added lives in another file: the additions are process-wide
and cannot change after a read, and Vitest runs each test file in an isolated
context of its own, so one file's additions never reach another.

## API scopes

[api-scope.ts](src/api-scope.ts) writes out the core API scopes and the two
core consent allowlists, and a loaded module may add scopes beside them the
same way it adds notification kinds: plain data handed to `installApiScopes`
once per process, at its boot, before anything reads the vocabulary.

- A name that says `core` (`CORE_API_SCOPES`, `CORE_API_SCOPE_CATEGORIES`,
  `CORE_CANDIDATE_OAUTH_SCOPES`, `CORE_EMPLOYER_OAUTH_SCOPES`) is the core
  vocabulary alone. `apiScopes()`, `candidateOAuthScopes()`,
  `employerOAuthScopes()`, `apiScopeSchema` and `apiScopeListSchema` read the
  core scopes and the added ones together, the core ones first.
- An entry is `{ scope, consent }`. `scope` is a new `<category>:<verb>`
  string with the verb `read` or `write`, in a category of the module's own:
  never a core category, so a core category never gains a verb the core lacks. `consent` says
  whose consent can grant it by which lines it carries: `candidate`,
  `employer`, both, or `{}` for a scope only an API key can hold. Each line is
  that side's consent-screen text in every supported language;
  `addedApiScopeConsentLabels(side, locale)` hands them to the screen. An entry
  cannot change which consent grants a core scope.
- `installApiScopes` checks every entry before it keeps any, and its error
  names the entry.
- The additions are fixed from the first read of the composed vocabulary on:
  the mint validator resolves it once, and an authorization server is
  configured with the list it read. The same additions again change nothing;
  different ones throw. Importing the package reads nothing.
- A process that never installs — a script, a browser, a test — has the core
  scopes and refuses to mint an added one like any unknown scope. Stored scope
  lists are not validated when read (`hasApiScope` is plain membership), so a
  scope left on a credential after its module is gone opens nothing and breaks
  no read.
- In TypeScript, `ApiScope` is the core scopes until a module merges its own
  into `ApiScopeExtensions` by declaration merging, and `ApiScopeCategory`
  follows it; only that module's program sees the wider types.

The rule for tests is the one above: additions at the top of the file that
needs them, the state with nothing added in another file.

## Validate and update contracts

Run from the repository root:

```bash
pnpm --filter @matchwire/schema test
pnpm --filter @matchwire/schema typecheck
pnpm --filter @matchwire/schema build
pnpm --filter @matchwire/schema mutate
# Only when intentionally changing the contract snapshots:
pnpm --filter @matchwire/schema exec vitest run src/contracts.test.ts -u
```

Review snapshot changes together with compatibility tests and consumers. The
docs site copies these snapshots into its generated reference; see
[apps/docs](../../apps/docs/README.md).

`mutate` runs Stryker locally and in the shared PR mutation job, which measures
this package only when the PR diff reaches it — a file its sandbox copies, an
external dependency, or the shared Vitest floor, as decided by
`scripts/mutation-affected.mjs`. It runs in a repository-root sandbox,
including the shared Vitest configuration and only this package's tests and
mutation targets. HTML and JSON reports stay in `packages/schema/reports/mutation/`;
CI retains successful and failed measurements for seven days.
