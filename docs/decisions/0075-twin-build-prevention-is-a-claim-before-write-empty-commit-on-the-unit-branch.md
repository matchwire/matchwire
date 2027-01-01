# 0075 — Twin-build prevention is a claim-before-write empty commit on the unit branch

Status: Accepted (2026-07-03), amended 2026-12-31 — the claim and the branch name the GitHub issue

## Context

The desktop loop (ADR-0058) dispatches each unit's build to a fresh subagent.
Completion notifications route only to the orchestrator, so a builder that
stalls looks identical to one that died, and the documented recovery is for
the orchestrator to resume or re-dispatch. On 2026-07-02 a
re-dispatched builder started implementing in the same unit worktree while the
original was still writing; the twin noticed by coincidence and stood down.
Nothing detected the collision, and nothing was required to: the orchestrator
had no mechanical way to check whether a dispatched builder was alive. Claude
Code's own `git worktree lock` protects only its session worktrees, not the
`just worktree` unit trees.

Four incidents explain why the activity reader cannot establish ownership.
An exact branch lookup missed stack layers. A new branch
inherited the age of main's commit. A sleeping host showed
511 minutes of silence for a live build. An unclaimed branch
appeared stale 12 seconds after a second builder started.

## Decision

The builder claims the unit on its own branch before implementation.
The branch of an issue is `feature/gh-<repositoryId>-<number>`. The driver
reserved it before the draft, so no other driver works on the issue
(ADR-0239). The build claim is a second commit on the same branch. It
separates two builders that one driver started.

After the approved draft the builder creates and pushes an empty signed-off
commit named
`chore: claim github:<repositoryId>:<issueId>:<number> build [<session id>]`.
The key uses GitHub's numeric IDs, which stay the same when a repository is
renamed. A resuming builder checks the claim in
`git log origin/main..HEAD`. A different builder's claim, or implementation
commits without a claim, stops the build. So does a rejected push, because
another builder pushed first.

`ship-issue` also accepts a branch name that a maintainer assigned for work
planned elsewhere. It uses the exact name. No commit, branch, spec or pull
request then names a tracker or a key, because a public reader could not
open what it points to.

The driver uses the runtime to resume the builder it dispatched (ADR-0087).
No activity verdict transfers ownership. If the original session is lost,
the claim remains visible for explicit recovery.

## Alternatives considered

- **A lock file in the worktree root** — an untracked file keeps the worktree
  permanently dirty, so `just worktree-clean` (docs/decisions/0074) would
  refuse post-merge cleanup forever; it is also invisible from other checkouts
  and survives its owner's death with no built-in staleness signal.
- **Process-level liveness (PID files, session registries)** — subagents span
  separate OS processes and sessions with no shared registry; a claim readable
  from `git log` needs no infrastructure and survives restarts.
- **Claude Code worktree locks (`git worktree lock`)** — scoped to harness
  session worktrees, not unit worktrees, and a lock without an owner heartbeat
  cannot identify the builder that claimed the unit.
- **Expire a claim after a quiet period.** A second builder could start
  during the first builder's checks or while its machine slept.

## Consequences

- Twin builds become detectable and the response is codified (stand down /
  verifier), instead of relying on the second builder noticing by luck.
- The claim squashes away at merge and keeps the worktree clean, so it cannot
  interfere with post-merge cleanup (docs/decisions/0074).
- Build claims bind agents following `unit` and `DELIVERY.md`; direct manual writes
  remain outside that convention.
- An abandoned claim may need manual recovery. The loop leaves that work
  in place rather than launching a second writer. ADR-0239 says how a
  maintainer releases a reservation that never reached a build claim.
