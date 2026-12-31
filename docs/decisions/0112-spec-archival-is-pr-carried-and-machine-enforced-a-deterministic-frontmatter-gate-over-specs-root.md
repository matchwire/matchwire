# 0112 — Archive the plan in its repository after the change lands elsewhere

Status: Accepted (2026-07-18); amended 2026-08-15 — the gate widened
from two violation classes to four (unknown status vocabulary, root/archive
duplicates); amended 2026-08-22 — the cross-repo carve-out took effect
(shipping PR in another repo: merge order stands in for the carrying PR);
amended 2026-09-01 — the cross-repo definition dropped the one-repository
parenthetical and recorded `matchwire-infra`'s merge asymmetry beside
`matchwire-site`'s

## Context

The spec lifecycle's last step — "archive the spec on merge" (move to
`specs/archive/`, `docs/spec-driven-development.md` non-negotiable 3) — existed
only in normative prose. Neither executable procedure (`agents/commands/unit.md`
step 9, `agents/skills/ship-issue/SKILL.md`) carried an archive step, and no CI
workflow inspected `specs/` root. An audit found that ~97 `status: shipped`
specs plus 3 frontmatter-less legacy specs had accumulated directly under `specs/`, hollowing out the "specs/ = in-progress
intent" invariant that agents rebuild state from. Cleanup of the existing pile
is a separate issue; this decision is the recurrence gate.

A repo-native enforcement pattern already existed to copy: the in-memory
compare + drift-listing + exit-1 gate (`packages/harness/src/sync-agents.mjs --check`,
ADR-0053).

## Decision

When the plan and implementation share a repository, the sole or last
PR carries the move. Core plans live in EE. Only a separate EE PR can
archive one, and only after the full implementation merges. This avoids
recording a cancelled or partially merged change as shipped.

- **The mechanical face is `pnpm specs:check`** (`packages/harness/src/check-specs-archive.mjs`),
  wired into the `check` umbrella and the ci.yml `check` job alongside
  `design:check` / `i18n:check`. Deterministic, network-free, dependency-free
  (node: built-ins): it scans `specs/*.md` (direct children only; `README.md`
  and `_template.md` excluded, `specs/archive/` out of scope) and fails on four
  violation classes — a frontmatter `status:` in the terminal set
  (`shipped` / `done`, trailing `# comment` ignored, naive line parsing); a spec with **no interpretable
  `status:` at all** (otherwise omitting frontmatter would evade the gate;
  unparseable forms fail closed); since the first amendment, a status outside the known
  vocabulary (`KNOWN_STATUSES`, case-insensitive — an unknown word like
  `in progress` slipped both earlier rules); and a root spec sharing its
  filename with one in `specs/archive/` (a split-PR squash can cancel the root
  add against the `git mv`, so the root copy's deletion never reaches `main` —
  observed three times). Exit contract: 0 clean, 1 violations
  (`::error::`-prefixed under `GITHUB_ACTIONS=true`), 2 usage error; the CLI
  takes no arguments.
- **Every violation fails.** There is no list of tolerated specs and no flag
  that records today's violations as allowed, so one terminal spec in
  `specs/` root is already red.

### Cross-repo units — when the shipping PR lives in another repo

The repository that holds the spec can merge independently. A hold at
creation protects an early PR because automation can merge it before a
second call adds a label. Waiting to open that PR reduces the risk.
Raw merge state, time and revisions for each layer give the merge owner
evidence that survives a restart. The record stays in the repository
that owns the plan. No plan means no archive PR.

Earlier cross-repository work illustrates the risk.

- **Why order is the only instrument.** The two repos' merge machinery is
  asymmetric. Here a PR merges **unattended** once the review has approved it
  and its required checks are green (ADR-0004 / 0007): GitHub's own auto-merge
  lands one that is in no stack, and `automerge.yml` lands a stack. No human is
  in the loop between the last green check and the merge.
  `matchwire-site` has **no automerge path for an authored PR**: it carries no
  automerge workflow, and its `AGENTS.md` says twice that merging to `main` IS
  the production deploy (Railway) and that a human merges deliberately (only
  Renovate's own dependency rules opt into automerge there, and Renovate has
  opened no PR on that repo). `matchwire-infra` sits on the same side for the
  same structural reason: it carries no automerge workflow either, and merging
  to `main` triggers `tofu apply` against production, so a human merges
  deliberately — its `claude-review.yml` says in as many words that the review
  is advisory only. Open both at once **with no hold** and only the
  main-repo PR merges unattended, freezing a `status: shipped` spec in
  `specs/archive/` while the behavior it claims to have shipped still waits in
  the other repo. The ordering follows from that asymmetry — not from
  precedent, and not from a one-off maintainer ruling.
- **Precedent, and the single deviation.** All four cross-repo units that
  carried a spec, to date, measured 2026-08-22 with
  `gh pr view --json mergedAt`:

  | site merge             | main merge (archive move) | Order                             |
  | ---------------------- | ------------------------- | --------------------------------- |
  | `2026-08-17T04:26:30Z` | `2026-08-17T06:13:28Z`    | site leads by 1h47m — rule        |
  | `2026-08-18T00:22:53Z` | `2026-08-17T23:51:47Z`    | main leads by 31m — **deviation** |
  | `2026-08-18T16:37:11Z` | `2026-08-18T16:37:17Z`    | site leads by 6s — rule           |
  | `2026-08-20T05:38:24Z` | `2026-08-20T05:38:43Z`    | site leads by 19s — rule          |

  Three to one for site-first. **The second pair was the sole exception**.
  It does not establish a precedent.

- **Why this section exists.** While building the third pair, the orchestrator read
  only the second and took the exception as the rule. It reversed the draft's
  correct plan (site first) to main-first. It restored the plan only after
  measuring the 1h47m lead of the first pair. The orchestrator made both changes
  without a maintainer ruling.
  Writing the order down here is what stops the next orchestrator from
  re-deriving it from whichever precedent it happens to read first.
- **Scope: only a cross-repo unit that HAS a spec.** A cross-repo unit that
  skipped the spec gate (`docs/spec-driven-development.md`, "When to write a
  spec") has no archive move, so this section asks nothing of it and **no
  main-repo PR is required** — four changes merged on site on 2026-08-21
  with no main-repo PR and no spec
  in `specs/archive/`. Never open an empty main-repo PR to satisfy this
  section.

## Alternatives considered

- **Verify "is the corresponding issue actually merged?" via gh / git history** —
  `gh pr list --search --state merged`
  depends on network and a token (non-deterministic in CI), `git log --grep`
  sees nothing in a shallow checkout (fetch-depth 1), and both misfire on
  stacked partial merges, where a spec legitimately stays in root while later
  PRs merge. Frontmatter-only checking is decidable from the working tree alone;
  the residual hole (merging with a stale non-terminal status) is closed by the
  procedure text plus review, not the gate.
- **Freeze existing violations in a shrink-only baseline** — a file of
  tolerated filenames that an `--update-baseline` flag can only shrink. Once
  the cleanup moved the pile out, such a list stays empty, and the
  flag that measures and rewrites it remains an entrance that records today's
  violations as allowed. A gate with no list cannot be updated into
  tolerating anything.
- **Diff-based checking (changed files only)** — needs a base ref, so push and
  PR runs diverge, and it permanently grandfathers existing violations instead
  of failing them.
- **A dedicated workflow** — duplicates checkout + mise
  setup for a sub-second script; `design:check` / `i18n:check` already live as
  steps in the ci.yml `check` job.

## Consequences

- A terminal-status, status-less, unknown-status, or archive-duplicated spec
  left in `specs/` root now fails the PR that introduces it; `specs/` root
  converges toward in-progress intent only.
- A stale active spec still passes. Review and the merge owner establish
  order. The check reads archive filenames for duplicates and cannot
  attest to an archived file's content or the outcome of another PR.
