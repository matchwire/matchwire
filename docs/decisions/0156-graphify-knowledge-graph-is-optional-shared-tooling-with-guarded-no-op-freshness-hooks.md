# 0156 — graphify knowledge graph is optional shared tooling with guarded no-op freshness hooks

Status: Accepted (2026-08-06), revised in place 2026-12-26

## Context

The repo supports a graphify knowledge graph (`graphify-out/`) that agents can
query instead of grepping broadly. It is deliberately zero-commit: the output
is a per-machine artifact and `/graphify-out/` is git-ignored. That choice left
two structural gaps that made the graph go unused in practice: linked worktrees
never contain git-ignored output, so agent sessions — which run in worktrees —
never see a graph at all; and nothing refreshed the graph after commits or
pulls, so it silently staled. As an OSS project, any fix must not make
installing graphify a prerequisite for contributing. The repo already ships
committed automation that contributors run — Claude hooks in
`.claude/settings.json` and lefthook jobs — including one that degrades
gracefully when an optional tool is absent (the betterleaks pre-commit scan), and
other OSS projects ship graphify the same way (guarded git hooks in
platform9/vjailbreak and jvgomg/podkit; "optional, a convenience" wording in
wmayner/pyphi). CI-side consumption is a separate, settled decision — the
review job builds and serves a per-PR graph over MCP (ADR-0128); this ADR
covers only the local checkout/worktree surface.

## Decision

Ship the freshness plumbing in-repo as guarded no-ops. A single script,
`graphify-refresh.mjs` in the `harness/` hooks (node built-ins only, so it runs before
`pnpm install`), is triggered from the Claude SessionStart hook and from
lefthook `post-commit`/`post-merge` jobs. It seeds a linked worktree by
copying the main checkout's `graphify-out/`, which holds the graph and the
LLM-extracted `cache/` that an AST rebuild cannot recreate. The copy leaves out
graphify's dated backups, which no command reads, and the main checkout's log
and record of its last refresh. The script then refreshes via
`graphify update .` (AST-only, no API cost) in a detached background process —
hooks and session start never wait on it.

That process starts no update when a record in `graphify-out/` proves that every
input equals the last clean refresh of the same checkout. The record holds
digests of the files that graphify can read, the git-ignored files that its
import resolution can test for, the earlier results in `graphify-out/`, and the
releases of graphify and of its parsers. An input that differs, or that the
script cannot compute, means a refresh. A refresh leaves a record only when it
succeeds, reads no file that the record misses, and the script finds no input
file outside `graphify-out/` that was written, made or removed meanwhile. It
cannot tell whether another graphify command wrote to `graphify-out/` during the
refresh.

Each checkout has its own lock directory, which serializes its refreshes, and a
stale lock is reclaimed. Without the graphify CLI every path is a silent no-op,
and a missing graph is never built unprompted — opting in stays a deliberate
contributor choice. `graphify hook install` is not used: its stock hooks exit
immediately in linked worktrees, which is exactly where agent sessions commit.

## Alternatives considered

- Machine-local plumbing (user-global session hooks plus hand-edited
  `.git/hooks`) — proven to work, but unshareable by construction: no
  contributor ever benefits. Rejected for being a private fix to a shared gap.
- `graphify hook install` — the stock post-commit/post-checkout hooks
  self-disable in linked worktrees, and the merge driver it registers only
  matters when the graph is committed.
- Committing the graph with CI rebuilds (the Azure/LogicAppsUX pattern) —
  the strongest passive benefit (no install needed to read the graph), but
  `graph.json` weighs tens of megabytes and this repo's commit velocity would
  bloat history; committing only the report halves the value because
  query/path/explain need `graph.json`. A `main`-built shared copy was also
  already tried as a CI artifact and retired for having no consumer
  (ADR-0126) — agent consumption needs the PR's own HEAD, which ADR-0128
  provides. Revisitable if the contributor base grows.
- Skipping a refresh by the commit id, or by the tree plus `git status` — the
  first misses uncommitted edits, and the second misses a file with git's
  assume-unchanged bit and one that only the global excludes file hides.
  Hashing the content of git's file list covers all three in about a second.
- Seeding via `.worktreeinclude` — only covers worktrees Claude Code creates
  itself; the script's copy-from-main covers `just worktree`, other agents'
  worktrees, and manual `git worktree add` uniformly.

## Consequences

Contributors who install graphify get seeded, continuously fresh graphs in
every worktree with no further setup; contributors who don't are untouched —
no new dependencies, no prompts, no output. Graph freshness is bounded by the
last commit, pull, or session start. A background refresh extracts the whole
monorepo again: on one busy day in December 2026, 27 refreshes of a maintainer's
main checkout took 1.7 to 39.8 minutes each, with a median of 5.6. An event that
finds nothing changed costs a few seconds of one background process instead. The
lock belongs to one checkout, so refreshes of several checkouts can run at the
same time.

A fresh graph alone did not make agents use it. The only instruction stood in
the rule file for work on graphify, and of 715 kept sessions one had queried
the graph. `unit` therefore names `graphify affected` in the step that looks
for callers, on the condition that the command and a graph are there.
`affected` follows indirect callers, to a depth of 2 by default, which one
text search does not. It adds to the text search and does not replace it: for
38 exported functions, graphify 0.9.27 missed 42 of the 310 files that call
them. `query` is not named, because a question in prose also returned many
unrelated items. `explain` is not named there either, because it can show one
of several items with the same name without saying that others exist.
