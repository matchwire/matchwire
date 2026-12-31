# 0228 — In-range dependency updates bump the manifest range: under a strict catalog pnpm update writes the lockfile alone, and the maintainer fixes a lockfile that still drifts

Status: Accepted (2026-09-07); amended 2026-12-13 — the backstop for a drifting lockfile is a fix on the branch, because the deterministic lane retired; amended 2026-12-14 — that fix is the maintainer's in person

## Context

Renovate offers two shapes for a release that already satisfies a manifest's
range. Under its default strategy it leaves the manifest alone and asks the
package manager to move only the lockfile, which for pnpm means
`pnpm update --no-save <name>@<version> --lockfile-only`. Under `bump` it
rewrites the range in the manifest and regenerates the lockfile with
`pnpm install --lockfile-only`, the same command every other branch class and
the deterministic repair lane of the time (0207) used.

The two commands are not equivalent under this repository's catalog (0059).
`catalogMode: strict` is a rule for the _writing_ commands: `pnpm add` and
`pnpm update` route the dependency they touch through the catalog, so an
update of a dependency that only one package uses, and that therefore lives
outside the catalog by 0059's own rule, writes a fresh `catalogs.default`
entry for it into `pnpm-lock.yaml`. Renovate takes back the lockfile only, so
the entry has no counterpart in `pnpm-workspace.yaml`, and the next
`pnpm install --frozen-lockfile` refuses the branch with
`ERR_PNPM_LOCKFILE_CONFIG_MISMATCH` before any job runs. Measured on the
`@ai-sdk/anthropic` and `@upstash/redis` branches of 2026-09-07 and reproduced
locally with Renovate's exact command: the strict and `prefer` modes add the
entry, `manual` does not, and a cataloged dependency is unaffected because its
entry already exists. `pnpm install` itself does not reject a manifest whose
direct range disagrees with the catalog; strict's enforcement lives in the
writing commands, which is what makes it bite here.

The deterministic lane of the time healed this class: regenerating the
lockfile from the manifests drops the orphan entry and nothing else, so its
diff passed the lane's path guard and Renovate's automerge folded the repair.
Two branches were healed that way the same day. But the heal costs one fully red CI run per
in-range update and returns after every Renovate rebase, because Renovate
re-runs the same `pnpm update`.

## Decision

**Renovate's npm manager runs with `rangeStrategy: bump`, so no Renovate
branch is ever produced by `pnpm update`.** Every dependency update, in range
or not, edits the manifest (a package's own range, or the catalog entry in
`pnpm-workspace.yaml`) and regenerates the lockfile through
`pnpm install --lockfile-only`, which derives `catalogs` from the workspace
file and cannot write an orphan entry.

The catalog stays strict. The mode guards the writing commands a person or an
agent runs locally, which is the drift vector 0059 closed; the failure it
caused was Renovate driving one of those commands with only half the result
kept, and that is what the strategy change removes.

A lockfile whose `catalogs` disagree with the workspace file is one more
instance of "lockfile behind its manifests". If a future path reintroduces it,
the maintainer (0209) fixes the branch with
`pnpm install --lockfile-only`. The deterministic lane (0207) held that
backstop until it retired on 2026-12-13.

## Alternatives considered

- **Leave the strategy and let the lane heal each branch.** Works today, but
  every in-range update of a single-consumer dependency costs a red run and
  a repair commit, and the repair is undone by each Renovate rebase. A class
  that is known in advance is prevented, not repaired.
- **Relax `catalogMode` to `manual`.** Removes the orphan entry at the source
  as well, but by giving up the only enforcement the mode provides: `pnpm add`
  of a cataloged dependency at a diverging range would succeed again, which is
  exactly the drift 0059 exists to refuse.
- **`in-range-only` or `replace`.** Both stop the manifest edit; the first
  keeps `pnpm update` and so keeps the failure, the second drops in-range
  updates altogether and lets patch releases go unnoticed.
- **Teach the lane to strip orphan `catalogs` entries by hand.** Redundant:
  regeneration already removes them, and a hand-written stripper is a second
  parser of the lockfile for no new coverage.

## Consequences

- In-range updates now touch a manifest, so the Renovate PR shows the new
  range and the branch name loses its `-lockfile` suffix. Ranges creep upward
  with each release, which for an application is the intended reading: the
  range records the version actually verified.
- Catalog entries move the same way, one line in `pnpm-workspace.yaml`, as
  0059 already describes for a bump.
- A red Renovate branch with `ERR_PNPM_LOCKFILE_CONFIG_MISMATCH` after this
  decision points at some other path that writes a lockfile with `pnpm update`
  under the strict catalog. The maintainer fixes the branch, and the path is
  the finding.
- Single-package repositories with no catalog (the site and infra repositories)
  never had the failure and need no change.
