# 0006 — Dependency updates: Renovate

Status: Accepted (2026-06-23), amended 2026-08-25 — `## Manual setup` said the
GitHub App install was per-repository and was the whole of the activation. Both
claims were false. We declared setup complete before a single PR arrived.
Amended 2026-12-13 — the Claude Code CLI pin row left the table with the CI
workflows that installed the pin; amended 2026-12-20 — the rows a
person decides are carried, in this repository, by the update reader and the
step that applies its verdict; amended 2026-12-23 — an update that merges
itself has a higher limit on open pull requests than one that waits for a person

## Decision

Use **Renovate** (config: `renovate.json`) for automated dependency updates,
over **Dependabot**.

## Rationale

Renovate has first-class monorepo support (grouping, scheduling) and built-in
automerge, which suits a pnpm + Turborepo workspace better than Dependabot. We
use `:semanticCommits` so update PRs match our Conventional Commits +
commitlint setup (0005), and automerge the updates the table under "Which
updates merge themselves" names. Dependabot was the simpler GitHub-native
alternative but is weaker for workspaces.

Renovate's vulnerability pull requests carry a fix only for a dependency some
manifest names (a `package.json`, a `pnpm-workspace.yaml` catalog or its
`overrides`). A High+ advisory on a transitive dependency that exists only in
`pnpm-lock.yaml` gets no Renovate pull request: that one is repaired on an
ordinary branch by the procedure in ADR-0040. On 2026-12-07, none of the 12 open Renovate PRs, including five advisory fixes, named a transitive dependency. Four of the 17 manual advisory repairs from July 26 through December 2 changed only the lockfile.

## Lock file maintenance is off

`renovate.json` sets `lockFileMaintenance.enabled` to `false` at the top level;
`config:best-practices` would otherwise run it weekly. Lock file maintenance
deletes `pnpm-lock.yaml` and resolves it again, so its one pull request moves
every in-range version in the tree at once, and Renovate has no option that
splits it.

- Between 2026-09-06 and 2026-12-07 Renovate rebuilt that pull request (#3651)
  on 105 heads, and none of the newest 100 CI runs on its branch was green.
- The cause of the red kept changing: stripe, better-auth and zod in September,
  undici and playwright in October, opentelemetry in November, and in December
  a `drizzle-orm` install split in two by its `@opentelemetry/api` peer, a
  split Playwright `Page` type and a changed fumadocs string list. Repairing
  one left the next rebuild to bring another.
- It delivered no advisory fix either: on 2026-12-02 it was the only pull
  request holding the fixed cross-spawn and ws, and it could not merge.
- Each rebuild ran the whole CI, a little over one head a day; one head of
  another Renovate pull request (#5946) measured about 105 runner-minutes.
- Closing the pull request by hand does not stop it: Renovate recreates a
  closed lock file maintenance pull request, so the switch is the only stop.

With it off, a transitive dependency moves when an update of its parent
re-resolves it, or when the ADR-0040 procedure names it. One that has no
advisory and whose parents do not move stays where the lockfile has it.

Turn it back on only after a branch with a regenerated lockfile has passed CI
once, locally or on a pull request, at a time when no backlog of
direct-dependency updates is waiting. The graphify lock's own switch under
`pip-compile` is separate and stays off for its own reason (0128).

## Which updates merge themselves

An update merges itself only when a rule in `renovate.json` names it; every
other update waits for a person. One dependency type is switched off instead:
Renovate offers no update of `engines`. "Merges itself" means Renovate merges
the pull request once CI is green and the release is as old as the row says. A
vulnerability fix does not wait for the release age in any row.

| Update                                                                                                                                                                           | Class                       | Why                                                                                                                                                                                                                                      |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pin` and `pinDigest`                                                                                                                                                            | merges itself, no wait      | It writes down the version already in use; no new code ships.                                                                                                                                                                            |
| `patch` and `digest`                                                                                                                                                             | merges itself after 14 days | Low risk, and the 14 days are the supply-chain discovery window.                                                                                                                                                                         |
| Minor of a `devDependencies` entry, of a dev-only catalog line, of `@types/*`, of a GitHub Action (and `claude-code-action`'s pin beside it); the graphify toolchain's non-major | merges itself after 14 days | Tooling: when one breaks, CI goes red. A catalog line cannot be told by its kind, so the dev-only lines are listed by name (below).                                                                                                      |
| Minor of a dependency production uses: a `dependencies` entry, and a catalog line any production field uses                                                                      | a person decides            | What runs changes.                                                                                                                                                                                                                       |
| Minor of an `overrides` line                                                                                                                                                     | a person decides            | Each line is a floor set by hand against an advisory, and the line does not say whether the transitive dependency it moves is a production one or a development one.                                                                     |
| Any update of `engines`                                                                                                                                                          | Renovate offers none        | It declares the range of Node versions that may run the tree; it is not an update, and the floor is raised by hand in the change that needs a newer Node (0063). Changing the root manifest also makes every turbo task run cold (0062). |
| Minor of `packageManager` (pnpm)                                                                                                                                                 | a person decides            | Each minor release is read for a resolution-memory regression before the pin moves (0221).                                                                                                                                               |
| Minor of a container image tag                                                                                                                                                   | a person decides            | It is the version of a service the dev and e2e stacks stand on, and its data format can change; CI does not exercise every one of those services.                                                                                        |
| `major`                                                                                                                                                                          | a person decides            | A human decides and merges every one (0209).                                                                                                                                                                                             |
| An update no rule names                                                                                                                                                          | a person decides            | Renovate's default. Only what a rule puts in a merging class merges itself.                                                                                                                                                              |

A branch that carries several updates merges itself only when every one of them
does, so a group follows its most careful member: a minor of the Playwright
packages, which the `group:monorepos` preset puts on one branch, waits for a
person because `playwright-core` is a catalog line production uses.

"A person" is the maintainer in person. A process that reads an update's
release notes or runs its code holds none of the maintainer's credentials, and
what it produces is applied as data inside fixed bounds (0209). In this
repository that mechanism carries these rows: a verdict may
merge a green, untouched update that is 14 days old, and never one of the
`packageManager` row: a bad release stops the local checks that would catch
it, so the maintainer merges that row. A row the mechanism refuses, and every
row of a repository without the mechanism, waits for the maintainer.

Renovate reads every line of the default catalog in `pnpm-workspace.yaml` with
the depType `pnpm.catalog.default`, whichever manifest field uses it (0059), so
the `devDependencies` rule cannot see a catalog line and the depType alone would
take in the lines production uses. The rule for dev-only catalog lines therefore
matches that depType **and** a list of names, and a test holds the list to the
tree: it turns red on a listed name that a `dependencies`, `peerDependencies` or
`optionalDependencies` field starts to use, and on a line used
only from `devDependencies` that no rule names. The depType stays in the
condition because an `overrides` line carries the name of the package it pins
(`next>sharp` is read as `sharp`) and belongs to the `overrides` row.

## How many update pull requests may be open

An update that waits for a person opens only while fewer than **10** ordinary
update pull requests are open. An update that merges itself opens while fewer
than **30** are open. The 10 is the top-level `prConcurrentLimit` in
`renovate.json`. The 30 is the same key on every rule with `automerge: true`.

- Renovate compares one count with both limits: every open update pull request,
  whichever limit it opened under. It counts vulnerability fixes apart, and they
  have no limit.
- A branch takes the lowest limit of the updates on it. So a branch that
  carries both kinds, and therefore waits for a person, keeps the 10.
- One update with a limit of `0` lifts the limit from its whole branch. That is
  why the number is not `0`.
- A later rule that sets `automerge: false` on updates that an earlier rule
  lets merge must set the limit back to 10. The rule for minor updates of
  `dependencies` does so, because it follows the `@types/*` rule. The rule for
  major updates does not need it: no rule with `automerge: true` matches a
  major.

With one limit of 10 for both kinds, updates that merge themselves waited
behind updates that wait for a person. On 2026-12-22 ten were open and none
could merge itself in the state it was in. Renovate had opened no ordinary
update since 2026-12-20. Behind the limit waited 88 branches, and 17 of them
would have merged themselves.

The number follows from two measurements of that day.

- **Room.** Updates that wait for a person can hold at most 10 places, so at
  least 20 stay for updates that merge themselves. Some of those get stuck,
  because they are red, edited by hand or still waiting, and hold a place too.
  Five were stuck, and four of them had opened in the last 17 days. If people
  hold ten places, those five leave 15 free, about nine weeks at that rate. A
  limit of 20 would leave five, about three weeks.
- **Cost.** A red npm branch costs up to about 30 runner-minutes a day in
  rebuilds. The limit caps that at about 900 a day with all 30 red, where a
  limit of 10 capped it at 300. With `0` nothing caps it.

Renovate 45.43.5's own code gave the same picture on the dependencies of that
day, in a model of 298 branches. The 74 that merge themselves get 30. The 220
that wait for a person and the 4 that carry both kinds keep 10. With `0`, those
4 would have had no limit. The set of branches that merge themselves did not
change.

An update that merges itself still counts toward the 10, so the higher limit
opens no update that waits for a person any sooner. If stuck updates fill the 30,
the queue stops again: clear them before you raise the number.

## Manual setup

Two activations, on two different systems, and **the GitHub App install is
necessary but not sufficient** — nothing about a repository's GitHub state tells
you whether the second one happened.

1. **The App is installed once per ORG, not per repository.**
   `GET /orgs/<org>/installations` reports `renovate` with
   `repository_selection: all`, created 2026-07-02 — so every repository in the
   org is already covered and installing it again on one of them changes
   nothing.
2. **The org must also be onboarded on the Mend Developer Platform, and the
   repository must be in Interactive rather than Silent mode.** Silent mode
   still runs the job and still rewrites the Dependency Dashboard issue; what it
   suppresses is branch and pull-request creation. Nothing on GitHub
   distinguishes it from a repository with nothing to update.

The wording this replaces — "install the Renovate GitHub app on this repository
to activate; until then `renovate.json` is inert" — led us to declare setup complete
one minute after installation. The App went in on 2026-07-02 and no pull request
appeared for the next seven and a half weeks, because the org had never been
onboarded and sat in Silent mode; onboarding it and switching to Interactive on
2026-08-24 is what ended that, on the Community (Free) plan at zero spend.

So do not read a missing pull request as a missing install, and do not read it
as a stoppage either: dependency-update liveness is measured off the Dependency
Dashboard issue's freshness, for the reasons and with the instrument in 0193.
