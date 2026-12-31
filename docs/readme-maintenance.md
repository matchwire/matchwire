# Maintaining the README family

[Documentation](README.md) · [Contributing](../.github/CONTRIBUTING.md) · [Decision](decisions/0222-readme-maintenance-combines-change-impact-structural-checks-and-semantic-review.md)

README maintenance is part of the code change. The builder checks the promises
and instructions affected by the diff; the reviewer reads the diff against the
same READMEs.
CI catches missing entrypoints and broken local targets. It cannot determine
whether prose still describes the product correctly.

## Before completing a change

1. Run `pnpm readmes:impact --base <PR-base-ref>` from the repository root.
   Use the actual PR base, including the parent branch of a stack. The reference
   must exist locally; fetch it when needed. The command compares its merge-base
   with HEAD to the working tree, including staged, unstaged and untracked files.
   Without `--base`, it uses HEAD and reports only local uncommitted changes.
2. Read the suggested READMEs alongside the changed implementation. Use the
   ownership table below to include consequences not visible from paths or links.
3. Update affected instructions, capabilities, limits, code maps and examples
   in the same PR. Keep the English README aligned with the product canon. A rename may require
   updating a source link; a changed default may require changing prose even when
   all links still resolve. An internal refactor can require no README edit.
4. Verify changed commands/configuration against their actual definitions. For
   changed user journeys or screenshots, walk the relevant app surface in the
   browser. Regenerate derived output when its input changed (`pnpm llms`, `pnpm agents:sync`, etc.).
5. Run `pnpm readmes:check`.

## Which README owns the explanation?

| Changed contract                                                          | Check these first                                                                                               |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Product actors, available capabilities, user journey, license boundary    | Root `README.md`; the affected app/package README; the product canon                                            |
| Setup commands, runtime versions, ports, environment variables, bootstrap | `docs/development/README.md`, `docker/README.md`, affected app/package README, root quickstart                  |
| HTTP/MCP routes, authentication, tool availability, schema import/export  | `apps/backend/README.md`, `packages/mcp/README.md`, `packages/schema/README.md`, relevant contracts and manuals |
| Package API, responsibilities, dependencies or directory layout           | Owning package/app README; `packages/README.md`, `apps/README.md`, root architecture table                      |
| Jobs, storage, connectors, mail/SMS, telemetry, edition behavior          | Owning package README and configuration guides for both local development and self-hosting                      |
| Migration/bootstrap, vocabulary or test-data workflow                     | `packages/db/README.md`, development guide, Docker guide, affected test README                                  |
| Test commands, lane isolation, browser configuration                      | `apps/web-e2e/README.md`, affected package README, development guide                                            |
| Documentation source/generator changes                                    | `apps/docs/README.md`, `docs/README.md`, owning README and generated output                                     |

The impact tool derives workspace ownership from **pnpm's actual workspace
inventory**, and additional candidates from local README links. Root overviews
are always candidates for a nonempty diff; command/infrastructure paths also
select both setup guides. It is a reading list, not a call graph or a semantic
coverage proof. The reviewer must follow indirect effects such as a DB permission
change altering what an MCP tool can do.

## What the automated gate establishes

`pnpm readmes:check` runs in `pnpm check` and in the static lane of CI's required `check`.
It requires the English root README, app/package indexes, documentation/development/Docker
guides, and a README for every pnpm workspace. Each must have an H1. It parses
Markdown with micromark/GFM and embedded HTML with parse5, then verifies local
relative link and image file targets (`a[href]`, `img[src]`) exist. Reference
links and percent-encoded paths work; fenced examples are not links.

The gate does **not** check remote URLs, site-root URLs, fragment identifiers,
`srcset`, MDX components, the text of shell examples, or whether a changed API
still matches its description. It does not read generated database manuals or
every nested reference README. Those remain review/generator responsibilities;
there is no README checksum or requirement to touch a file merely to satisfy CI.

The instrument's explicit interpretation refusals are a missing/malformed pnpm
workspace inventory, a workspace outside the repository, a missing README/H1,
and a local reference leaving the repository or naming a missing target. Invalid
URLs and unreadable files also fail rather than silently dropping evidence.

## Review and implementation

The [shared review rubric](../.claude/REVIEW.md) treats a materially false
capability or broken setup instruction introduced by the diff as blocking.
Review the diff and the docs that cover it even if the structural gate passes
or the author says no update is necessary.

The existing `review` procedure and required Claude review use that rubric.
No new scheduled agent, PR-writing bot or prose-pinning workflow is involved.

Implementation: [scripts/readmes.mts](../scripts/readmes.mts).
Tests: [scripts/readmes.test.mts](../scripts/readmes.test.mts), run automatically
in the default `pnpm test` script lane. TypeScript checking is included in
`pnpm typecheck`. A focused run is:

```bash
node --test scripts/readmes.test.mts scripts/test-lanes.test.mjs
pnpm readmes:check
pnpm readmes:impact --base HEAD
```

Tests create their own temporary repositories and exercise real pnpm discovery
and git diffs, missing/renamed targets, nested workspaces, reference links,
HTML images and the CLI's failing exit codes. The tests judge the instrument's
behavior, not the wording of instructions or the shape of a workflow file.
