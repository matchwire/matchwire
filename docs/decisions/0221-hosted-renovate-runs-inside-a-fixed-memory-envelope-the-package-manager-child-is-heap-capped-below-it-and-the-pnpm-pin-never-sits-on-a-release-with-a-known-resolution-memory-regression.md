# 0221 — Hosted Renovate runs inside a fixed memory envelope: the package-manager child is heap-capped below it, and the pnpm pin never sits on a release with a known resolution-memory regression

Status: Accepted (2026-09-05)

## Context

Renovate runs for this repository on Mend's hosted app (0006), whose Community
plan gives each job one fixed memory envelope. That envelope is shared by two
processes with nothing in common: Renovate's own Node process, which holds the
lookup results for every dependency in the repository, and the package manager
it spawns to regenerate the lockfile whenever a branch needs one. Nothing in
`renovate.json` or in the repository's toolchain pin was chosen with that
envelope in mind, and until 2026-08-31 nothing had to be.

On 2026-08-31 two consecutive jobs were kernel-killed while rebasing a
dependency-pin branch. Both died inside
`pnpm install --lockfile-only --recursive`, measured from the job pages of the
Mend Developer Portal:

| job (JST)                 | outcome                       | memory at exit |
| ------------------------- | ----------------------------- | -------------- |
| 02:17, the last to finish | done, no lockfile regenerated | 2.3 GiB of 3.0 |
| 03:19                     | `kernel-out-of-memory`        | 3.0 GiB of 3.0 |
| 03:22                     | `kernel-out-of-memory`        | 3.0 GiB of 3.0 |

The second failure is what did the damage. Mend's scheduler sorts repositories
into tiers by the outcome of their latest job, and a `kernel-out-of-memory`
outcome moves the repository to the weekly "blocked" tier. In that state five days of pushes to the default branch and one Dependency Dashboard checkbox enqueued nothing: no job ran until the fix. A human ticking a dashboard checkbox in that
window bumped the issue's `updatedAt`, which is the very signal 0193's liveness
probe reads, so the probe reported a running Renovate throughout — the gap that
closes under a separate issue.

Two things made the envelope too small at once:

- **The pnpm pin sat on a release with a known resolution-memory regression.**
  pnpm 11.0 through 11.10 retain every registry response body in the resolver's
  memoization map for the whole resolution phase; upstream measured the
  cold-cache peak on a large graph at about 2.4 GB against about 1.7 GB for the
  fixed resolver (pnpm/pnpm#12868, fixed by #12870 in 11.11.0). The hosted job installs pnpm from scratch on every run (the log shows it), so the cold-cache figure is the one to assume.
- **Nothing bounded the child.** A V8 process left to size its own heap grows
  toward the machine's physical memory, which inside a cgroup is the whole
  envelope, and the kernel kill arrives before V8 sees any pressure. Renovate
  exposes a repository-level cap for exactly this, `toolSettings.nodeMaxMemory`,
  which becomes the child's `--max-old-space-size`; Mend's own guidance for
  kernel-killed jobs is to set it.

## Decision

**The package-manager child runs under an explicit heap cap that fits inside
the hosted envelope, and the pnpm pin is never left on a release with a known
resolution-memory regression.**

1. `renovate.json` sets `toolSettings.nodeMaxMemory` to 2048 MiB. The number
   is sized from two facts, not from the envelope alone: the fixed resolver's
   measured cold-cache peak (about 1.7 GB, upstream's number) fits under it
   with headroom, and it sits well below the 3 GiB envelope so that Renovate's
   parent process has room beside it. If the pair still does not fit, the
   child now fails with a Node heap error that the job reports as an ordinary
   failure — the scheduler's daily tier, from which the next run recovers by
   itself — instead of the kernel kill that blocks the repository for a week.
   The cap is a repository value on a Community-plan envelope; a plan with a
   larger envelope re-derives it rather than inheriting it.
2. The pnpm pin (`mise.toml`, `packageManager`) moves off the regressed range
   and stays off it. When Renovate proposes a pnpm bump, the release notes are
   read for memory behaviour before it is judged like any other tooling bump;
   when upstream publishes a resolution-memory regression, the pin moves as a
   fix, not on the update's own cooldown.

Neither half is sufficient alone. The fixed resolver's 1.7 GB still shares the
envelope with a parent process measured at 2.3 GiB in a job that regenerated no
lockfile, so an unbounded child on a fixed pnpm can still be kernel-killed; and
a cap on a regressed pnpm converts the kernel kill into a heap error on every
lockfile branch, which stops the bleeding but produces no lockfiles.

## Alternatives considered

- **Self-host Renovate in GitHub Actions on a larger runner.** Removes the
  envelope entirely and the repository already has larger runners for CI. Lost
  because it trades a two-line configuration for a new privileged workflow —
  a token that can open branches and pull requests, its own pins, its own
  zizmor surface (0040) — to solve a problem that a heap cap and a version bump
  solve at zero spend, and because 0006's reason for the hosted app (no
  operational surface of our own) still holds.
- **Buy a larger envelope (Enterprise plan).** Lost on cost for a repository
  whose lockfile fits comfortably once the resolver is fixed; the cap stays
  correct at any envelope size, so this remains available if the graph outgrows
  the Community tier.
- **Stop regenerating lockfiles in Renovate (`updateLockFiles: false`, or
  dropping lockfile-only updates).** Removes the child process from the job.
  Lost because lockfile-only updates are how in-range patches ship at all, and
  a dependency-pin or version bump that does not touch the lockfile is red on
  `pnpm install --frozen-lockfile` and waits for a hand to regenerate its
  lockfile on every branch (0209). Lock file maintenance is off for a reason of its
  own (0006), and the child still runs for every other update.
- **Bound pnpm through its worker count (`PNPM_MAX_WORKERS`, which Mend's
  environment allows).** Workers bound fetching and linking, not resolution;
  upstream's measurements put the regression in the resolver's memoization, so
  the knob does not reach the peak that killed the job.
- **Bump pnpm only, no cap.** Fixes the measured cause but leaves the failure
  mode: any future growth in either process re-enters the kernel-kill path and
  the weekly tier, with the same five-day silence.

## Consequences

- A lockfile-regenerating Renovate branch either merges or fails visibly in
  the job log as a heap error; it no longer takes the scheduler down with it.
- The pnpm pin carries a second reading beyond "is the new version green":
  memory behaviour of the resolver on a cold cache. Never pin a release known
  to need more memory to resolve, and keep `renovate.json`'s
  `toolSettings.nodeMaxMemory` at the size decision 1 sets;
  `docs/rules/toolchain.md` and `docs/rules/renovate.md` state those two
  rules.
- The cap is a hosted-plan constant living in repository configuration. A
  move between Mend plans, or to self-hosting, re-derives it; the description
  beside it in `renovate.json` says where the number comes from so that a
  reader can tell a stale constant from a chosen one.
- Recovery from the blocked tier is manual once: after the fix merges, one
  job has to be requested from the Mend Developer Portal (or the dashboard's
  manual-job checkbox) and observed to finish, because the tier is decided by
  the latest job's outcome and no push reaches a blocked repository.
- 0193's instrument has a blind spot this incident exposed — an issue edit by
  a human is indistinguishable from Renovate's rewrite when only `updatedAt`
  is read. That is a separate decision about the probe — 0193, revised
  2026-09-06, which now reads Renovate's own newest body edit; this
  ADR only records that the blind spot is real.
