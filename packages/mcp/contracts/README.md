# MCP tool-surface contracts

`tools/<name>.v<major>.json` pins the WIRE-level surface of every registered MCP
tool — the `{ name, title, description, inputSchema, outputSchema,
annotations }` an external agent sees in `tools/list` — byte-for-byte
(ADR-0073). The snapshots are generated from a live
`client.listTools()` over an in-memory transport, so they include the SDK's
zod → JSON Schema conversion: an SDK or zod bump that changes the emitted
schema fails the test, and that is the point — the external surface changed
and the diff must be reviewed.

Every schema declares JSON Schema 2020-12 in `$schema`, the dialect of the
current MCP revision. The files declared draft-07 until the server moved to the
second line of the SDK. That move changed the `$schema` lines and nothing else,
so no tool got a new major.

The files hold the listing of a connection that is bound to no person. That
listing shows every field that a call accepts. A connection bound to a person
is listed the same schemas without the person field that the server fills for
it (`src/listed-surface.ts`), and `src/listed-surface.test.ts` holds that
difference to exactly one field per tool. A uuid is listed with
`format: "uuid"` and without a `pattern`: the pattern left the files as a
loosened bound, so no tool got a new major for it either.

The rendering is one exported function, `renderToolSurface` (`src/tool-surface.ts`):
it takes one entry of the listing and returns the file's content. A repository
that defines its own tools snapshots them with the same function, so its files
and these have one format.

## Regenerating

```sh
pnpm --filter @matchwire/mcp exec vitest run -u
```

Then review the diff like a contract change (`src/tool-surface.test.ts` is
the verifier; a two-way index guard also fails on an orphan snapshot or a
missing one), and run `pnpm llms` in the same PR: the product corpus
(`apps/web/public/llms-full.txt`, ADR-0042) embeds every tool's name, title and
description, and `pnpm llms:check` fails on a snapshot the corpus does not
reflect.

## Review discipline (additive-only within a tool's major)

Same Parallel Change rule as the document contracts in
`packages/schema/contracts/` (ADR-0065):

- **Cheap**: adding a tool, adding an OPTIONAL input field, adding an output
  field, extending an enum, loosening a bound, editing a description.
- **Breaking — not allowed within a major**: removing or renaming a tool, removing
  a field, adding a REQUIRED input field, tightening a type or a bound. A
  snapshot diff that does any of these needs an explicit breaking-change
  declaration in the PR body, and a rename goes through Parallel Change:
  introduce the new name, deprecate the old, remove only at a major. Before
  anything is deployed, the pre-launch data posture of
  `docs/domain-conventions.md` §Conventions applies
  instead: a removal or rename passes within the current major on the
  maintainer's ruling in the issue and an explicit breaking-change declaration
  in the PR body, with
  no external caller to break. ADR-0172 §3 first applied this exception
  to the scout vocabulary. These examples show what changed before launch.

  - We retired the application flow and renamed the selection tools.
  - `get_patrol_digest` lost the three subject fields when delegation lost
    its subject axis. We also removed a candidate decision kind and its
    totals once the product could no longer produce that decision
    (`get_patrol_digest.v2.json`).
  - `search` now accepts only `"job"` as its `source`. It no longer searches
    résumé chunks (`search.v2.json`). The `report` object returned by
    `get_candidate_report` has seven keys and three possible values for
    `status` (`get_candidate_report.v2.json`).
  - A company can now request a chat without a posting. The source event
    for `list_candidate_suggestions` therefore allows a null `jobId`
    (`list_candidate_suggestions.v4.json`).
  - Occupations now use one `{ id, name? }` reference. The frame and facet
    arrays changed from ESCO URIs to occupation IDs across 18 snapshots.
  - Candidate proposals no longer carry jobs. `answer_proposal` requires
    `agreementId`, drops the `jobId` input and no longer returns `state`.
    `get_proposal` no longer returns `jobs` rows (`answer_proposal.v3.json`,
    `get_proposal.v3.json`).
  - `search_occupations` changed from matching alias text
    (`{ hits: [{ id, uri, label, matchedLabel }] }`) to matching meaning
    (`{ mode, hits: [{ id, name, exact }] }`, `search_occupations.v1.json`).
  - `get_employer_activity_summary` dropped `conversationEvaluations` from
    `total` and `last30d`. The only writer lost its screen entry when we
    removed the candidate's meet decision, and no screen read the aggregate
    (`get_employer_activity_summary.v1.json`).
  - Version 2 of the company profile removed the optional `source` field
    from each company fact in the output of `get_company_profile` and the
    input of `save_company_profile` (`get_company_profile.v1.json`,
    `save_company_profile.v1.json`).
  - When Matchwire stopped measuring how people found the service, the
    MCP server stopped returning `get_usage_measurement` and
    `set_usage_measurement` in `tools/list` (ADR-0246).

  After the first deployment that posture ends and every rename goes through
  Parallel Change again. A field whose shape changes for an external reader
  is a major of that ONE tool: `src/tool-surface.test.ts` declares each
  tool's contract major (`TOOL_CONTRACT_MAJORS`, default 1), the snapshot
  moves to `tools/<name>.v<major>.json`, and the previous major's file is
  deleted — a tool contract is a snapshot of the live `tools/list`, so no
  persisted data carries the old shape and a frozen old file would verify
  nothing (`get_employer_thread.v2.json`).

The server version is deliberately NOT snapshotted — it is the release-please
root `package.json` version (`src/version.ts`) and changes every release.
The snapshots omit internal metadata such as the scope and subject.
`src/tool-scope.test.ts` checks that metadata.
