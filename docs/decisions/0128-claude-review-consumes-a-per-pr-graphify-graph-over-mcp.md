# 0128 — Claude review consumes a per-PR graphify graph over MCP

Status: Accepted (2026-07-26); revised 2026-07-27 — sole graphify-in-CI ADR: main-push artifact publishing retired (0126), standard Python setup/caching and the paths-gated toolchain gate recorded

## Context

graphify turns the codebase into a queryable knowledge graph. Its consumption
surface for AI assistants is an MCP server (`graphify.serve`) over a built
`graph.json`, exposing scoped structural queries and PR tools —
`get_pr_impact` maps a PR's changed files onto graph nodes and communities to
compute blast radius. Upstream ships no GitHub Action and documents no
CI-review integration, so the CI wiring is ours to define.

Three constraints shape it. First, impact mapping is path-based: a graph
built from `main` lacks files a PR adds or renames, silently dropping them
from the blast radius, so the graph must be built from the PR's HEAD — which
also means a `main`-built shared copy has no agent consumer (that was
ADR-0126's model; it is retired). Second, per-file caching cannot soften the
rebuild: graphify deliberately bypasses its AST cache for the whole JS/TS
family (cross-file symbol resolution is not per-file cacheable), and
`graphify update` re-extracts every file on this TypeScript monorepo —
measured, a warmed cache changes nothing. The full AST-only pass is the
floor, and it is a small fraction of the review job's own runtime. Third,
Renovate PRs skip the Claude review (bot PRs ride their own merge rails —
ADR-0006), so a graphify version bump would otherwise merge unexercised and
then fail-close every subsequent human PR review.

## Decision

The Claude review job builds a fresh AST-only graphify graph of the PR HEAD
(`extract --code-only` + `cluster-only --no-label` — no LLM backend, no API
key) and serves it to the reviewer through a stdio MCP server declared via
`--mcp-config`. The review prompt directs the reviewer to open with
`get_pr_impact` for blast radius and to prefer scoped graph queries over
broad greps; the allowlist admits only the read-only graph tools it needs.
The server's PR tools authenticate through the job's existing `GITHUB_TOKEN`.
Trusted preparation materializes exact-head blobs without executable permissions;
symlink blobs remain inert text. It replaces every nested ignore rule with the
control revision's rules and starts with an empty graph directory. The trusted
Python interpreter runs with `-I` from the control checkout, so source files
cannot become Python modules or tool settings. The model reads the separate source
tree and immutable diff; base-only or merge-ref graphs do not substitute for HEAD.

The toolchain rides the standard Python setup action (the Blacksmith fork of
`actions/setup-python`, version-pinned to the lock's compile target, with its
built-in pip wheel cache keyed on the lock) and is installed from a
checked-in, hash-locked requirements file (`pip --require-hashes`, lock
generated with `uv pip compile --universal --generate-hashes`), so CI never
trusts PyPI name resolution alone. Renovate reads the lock as a
`pip-compile` output: an update edits the direct pin in the source file and
re-runs the compile command from the lock's header, so one pull request
carries the whole re-resolved, re-hashed lock rather than one line of it.
A transitive line moves only when that re-resolution or a vulnerability
alert moves it (the alert without the release-age wait, like every alert in
this repository); lock file maintenance stays off. Because a pristine Renovate
PR never enters the review (below), Renovate folds non-major bumps of this
lock itself after
the same 14-day release-age window `renovate.json` gives dev tooling — what
the job executes is a supply-chain input, so it gets the discovery window,
not a human backstop it would otherwise wait on indefinitely.

The `graphify` workflow is a paths-gated pipeline check, not a publisher: it
runs the same install + extract + cluster pipeline plus an MCP-server
handshake, only when the toolchain itself changes (workflow, requirements,
`.graphifyignore`), gating Renovate bumps before they can break the review
path. It publishes nothing. `graphify-out/` stays git-ignored everywhere;
the semantic (LLM) pass stays a local concern.

## Alternatives considered

- Build on `main` and share the graph as an artifact (ADR-0126) — no
  consumer: agents need the PR's own HEAD, and human browsing never
  materialized; every `main` push ran a build for an artifact nobody
  downloaded.
- Warm graphify's AST cache across runs (CI cache or artifact) — a no-op on
  this codebase by upstream design; shipping a cache step that saves nothing
  would misrepresent where the time goes.
- Hand-rolled venv + whole-venv cache — marginally faster than the wheel
  cache (skips the install on a hit), but bespoke plumbing where a standard,
  pinned setup action does the same job legibly.
- Commit `graphify-out/` (upstream "Team setup") — a generated multi-MB
  `graph.json` churns on every code change, bloats history, and invites
  merge conflicts.
- CLI-only access (`Bash(graphify query:*)` etc.) without MCP — fewer moving
  parts, but each invocation reloads the multi-megabyte graph, and the MCP
  server is upstream's documented assistant surface with the PR tools
  (`get_pr_impact`) the review actually needs.
- Let the review job itself gate toolchain bumps — it never runs on Renovate
  PRs, so the gate would sit exactly where the traffic isn't.

## Consequences

- Every AI-reviewed PR gets structural context: blast radius up front, scoped
  who-calls-what queries instead of repo-wide greps.
- The review job runs the graph build on every run; if the corpus grows
  enough for that to hurt, the lever is upstream's cache policy for JS/TS,
  not CI-side caching.
- Review quality now depends on a second pinned tool: a graphify regression
  can degrade or break the review path; the paths-gated check catches it at
  the bump, and version bumps regenerate the hash lock.
- The sibling infra repository mirrors this layout (its graphify pipeline
  uses the HCL grammar instead of SQL); structural changes here should be
  mirrored there.
