# 0250 — Shared harness distribution: skills and hooks ride one apm package of plain SKILL.md, the scripts closure rides the published @matchwire/harness, the review and pure-copy CI lanes ride reusable workflows, and a consumer adapts only by .apm/skills/ overrides and harness.config.mjs

Status: Accepted (2026-11-02), amended 2026-12-13 — the skills and hooks are one apm package at `harness/` that this repository deploys to itself, and Codex reads the hooks from `.codex/hooks.json`; amended 2026-12-21 — the merge path rides reusable workflows too, with the merge token in each consumer's own `release` environment; amended 2026-12-24 — a consumer passes the release App's key in place of a merge token; amended 2026-12-27 — the called `renovate-liveness.yml` and `pr-title.yml` install no lockfile of the consumer: the first runs the harness's sources, the second this repository's commitlint; amended 2027-01-01 — a consumer takes only the skills it uses, and the package holds no skill that plans or loops over issues

## Context

Four repositories run the same development harness: this public repository,
where it is authored, and the private enterprise, infrastructure and site
repositories. Each private tree carried its own copy of the skills, the view
generator, the hooks and the `scripts/` instruments, taken from the public tree
by hand. The copies drifted the way hand copies do. Measured before the ruling,
no copy had been re-synchronised in the seven weeks after 2026-09-05 while the
public `scripts/` tree accumulated 256 commits, and the last copy to follow the
public tree had done so on 2026-09-21. Improvements made inside a copy stayed
there, repairs made here never reached the copies, and a private repository
running the loop ran a harness hundreds of commits behind the rules its agents
were reading.

An earlier plan was one bespoke npm package whose generator would merge the
package's skills with the consumer's own and drop sections behind capability
flags. The maintainer declined to decide on that plan and sent the question back
to investigation with one direction: prefer an existing tool over a special
mechanism of our own. The investigation installed every candidate against a real
consumer and measured the result. The only skill
package manager that places a copy per tool, keeps a lock file, detects drift,
installs frozen and has a Renovate manager is Microsoft's Agent Package Manager
(apm), which also carries lifecycle hooks. The `scripts/` instruments are
JavaScript with npm dependencies, which only an npm package carries together
with their resolution. The CI lanes every repository copies unchanged are what
GitHub Actions' `workflow_call` exists for.

That first investigation rested on three premises. The skill sources were
templated (ADR-0053) and a package manager copies a `SKILL.md` verbatim, so
only the generated views could be distributed. A consumer would keep generating
skills of its own, and apm refuses to overwrite an unmanaged file of the same
name, so the consumer's package declaration had to list the skills to leave
out. And the merge rail — review, approval, automerge — could not be shared,
because it was tied to each repository's own required checks.

The redo of 2026-12-12 measured the three premises against real consumers and
found each false. Plain `SKILL.md` files in one apm package were
deployed byte for byte to both tools the package's `targets` name. A skill
under a consumer's own `.apm/skills/` with the name of a distributed one took
its place in both tools, with no generator involved. The four repositories'
rulesets had one shape, approvals at zero, and differed only in their lists of
required check names. And Renovate failed to move a consumer's package line for
a reason that was not the choice of apm: the package sat in a hidden directory,
and because apm refuses a string-form path whose last segment holds a dot, the
consumer wrote its entries as objects, which Renovate's apm manager does not
read. These were measured on 2026-12-12 and 2026-12-13 with apm-cli 0.35.1 and
0.40.1, hosted Renovate 45.30.1 and Codex 0.176. On the same
runs a lock written by apm-cli 0.35.1 was refused by 0.40.1, and hosted
Renovate, holding no token for a private source, could not run `apm install`.

On the same day the consolidation plan had approved two answers that
pointed the other way: move the skills and hooks off apm onto npm (its question
4), and stop serving Codex (its question 5). After reviewing the plan the
maintainer cancelled both, with the reason that a package
manager which already serves several agent tools is the one to use, because
serving several tools was why apm was chosen. The archived plan keeps the
answers it approved; this record carries their reversal.

## Decision

The shared harness is distributed through three existing vehicles, each
carrying the kind of thing it was built to carry.

**Skills and hooks ride one apm package.** The skills and the lifecycle hooks
are one apm package at `harness/`: skills under `.apm/skills/`, each
a plain `SKILL.md` with its references (ADR-0053), hooks under `.apm/hooks/`, with the hook scripts
beside their declaration — apm refuses a path that leaves the package root, so
the two modules the hooks share with `@matchwire/harness` sit there as byte
copies the public tests pin. This repository is the package's first consumer:
its root `apm.yml` depends on the local path `./harness` for Claude Code and
Codex, and `apm install` deploys the committed views, merges the hook
declaration into `.claude/settings.json` and writes it to `.codex/hooks.json`,
the one Codex representation. A consumer declares the same package, pinned to a
release tag of this repository with the string form
`matchwire/matchwire/harness#vX.Y.Z`; the manifest's own version stays at zero
and names no release. The hooks therefore run in a consumer before any install,
from the deployed scripts, reading the consumer's values through the same
configuration file the scripts read. Codex runs the hook commands relative to
the session's directory, so Codex is opened at the top of the tree.

**The scripts closure rides the published `@matchwire/harness`.** The
instruments the loop, the hooks and the CI lanes run — the deploy command, the
PR watcher and its closure, the merge rails and the stack tools, the worktree
safety predicates, the ledger, the liveness probe — are one workspace package,
published on every release tag with the other packages (ADR-0041). A consumer
installs it as a fixed-version development dependency and runs a member as
`pnpm exec mw-<name>`; every member resolves the repository through the current
working directory, or `MW_REPO_ROOT`, never through its own location, because
under a registry install the package sits inside `node_modules/`. The package ships the scripts
only: no skill sources, hook bodies, templates, loop contract or review canon.
Its tests live beside the sources and run in this repository's lanes
(ADR-0220), except the learning helper's suites in `src/learning/`, which run
in the package's own Vitest lane; a consumer receives the package, not its
tests. This repository's
own product packages never import the harness: a pure contract both sides need
(the native issue identity, the quota classification) is copied into the
product side with its wire format pinned by spelling on both sides, because
the harness is a registry dependency of a consumer repository, never a
dependency of the product — and a product dependent goes cold, with its own
dependents, on every harness commit (ADR-0062). The learning helper has one
copy, in the harness: no product package calls it, so it needs no copy on the
product side.

**The pure-copy CI lanes ride reusable workflows.** A lane whose body is the
same in every repository — DCO, secret scanning, supply-chain audit, Renovate
liveness, PR-title linting, workflow linting, the filing of failures on `main`
(ADR-0262) — declares `workflow_call`, and the
consumer's workflow is a few lines that call it and pin its SHA. A called lane
whose audit reads this repository online — workflow linting's impostor-commit
check lists its tags — takes the token that read needs as an optional
`workflow_call` secret from a same-org private caller and falls back to the
job token, so this repository's own runs are unchanged; the secret matters
only where the job token cannot read this repository. A lane that needs the
consumer's installed tree installs the caller's lockfile and runs the harness bin;
`automerge.yml` is the one that does. `merge-hold.yml` and
`claude-review.yml` do not: a ruleset requires what they report, and an
install would stop every pull request of a consumer whose lockfile on `main`
cannot be parsed, the repair included. `main-reds.yml` does not either, because
it must file the failures of a consumer whose install is what broke. Their
called runs name the action
`$/.github/actions/harness-source`, which the runner downloads from this
repository at the commit of the called file, and it links `packages/harness`
into the consumer's tree. The review also downloads the one npm package its
tools import, by version and checksum. `renovate-liveness.yml` and
`pr-title.yml` do not install the caller's lockfile either, for another
reason: a consumer hands them its registry token, and the code that a
consumer's lockfile brings does not run in a job that such a token reaches
(ADR-0209). The called liveness run names the same action and runs its
judgements from the linked sources; one of them is a `.ts` file, so the
consumer's Node is one that runs TypeScript directly, 22.18 or later. The
called title run names `$/.github/actions/commitlint-source`, which installs
this repository's commitlint at the commit of the called file with this
repository's Node and pnpm; the run loads the consumer's
`commitlint.config.mjs`, installs nothing of the consumer and names no
secret. So a consumer's title is judged by the commitlint version of the
release it pins and by its own rules, which can extend only a shared config
that this repository's root project installs. The Claude review
rides the same way: the consumer's `.github/workflows/claude-review.yml` is a
caller of this repository's file under the same file name, run name and
`DCO` trigger, because the review tools recognise a run by exactly those, and
the consumer's own `.claude/REVIEW.md` is the rubric it reads. The merge path
rides reusable workflows too: `merge-hold.yml`, the `auto-merge` job of
`claude-review.yml` behind its `auto-merge` input, and `automerge.yml`. A
consumer passes the release App's key by name, and the key and the App's ID stay
in the consumer's own `release` environment, where the called job mints a token
for that repository alone. The secret that a file no longer reads stays declared
until every consumer has moved: GitHub refuses the whole call when it passes an
undeclared secret, and a refused `claude-review.yml` leaves the consumer without
the approval that its repair needs. What a merge requires stays ADR-0004's
and ADR-0007's, and each repository's ruleset stays its own, kept in
matchwire-infra.

**The driver's guide is a skill reference.** Three repairs to autonomous
approval missed local manuals. APM deploys `ship-issue/references/DELIVERY.md`
with the skill to both tools. In this repository the [surface index](../../AGENTS.md#surface-index)
links directly to issue intake in that guide. The procedure consults the
checkout's approval and merge rules where it acts on them. A pin update
carries the next fix without a second edit to a local manual.

**A consumer takes only the skills that it uses.** Its `apm.yml` names the
package as an object with `git`, `path`, `ref` and a `skills` list. Until
2027-01-01 every consumer got every skill and hid the ones it had no use for
behind a local skill of the same name that only said so. An agent still read
those names and had to open the file to learn that they were empty. apm 0.40.1
installs all hooks of the package whatever the list says. A local skill that
replaces a listed one replaces its whole folder, so the package's `references/`
of that skill disappear. A consumer therefore never overrides `ship-issue`,
whose references the other skills read.

**The package holds no skill that plans, selects or loops over issues.** Only
one repository runs that loop, so its skills are kept there (ADR-0239).

**Apart from that list, a consumer adapts in exactly two ways.** A skill whose text must differ is a
plain `SKILL.md` of the same name under the consumer's own `.apm/skills/`, and
apm deploys it to both tools in place of the distributed one. Every other
difference is a value in the consumer's `harness.config.mjs`: the hooks and the
package's bins read it, it knows a fixed set of keys, an unknown key is an
error, and an absent file means this repository's values. A procedure reads a
value too, by importing the same reader. A value that a procedure needs therefore gets a key and no bin of
its own. A consumer has no
generator, and there is no capability vocabulary.

**What travels and what stays.** The skill rules, the hook bodies, the scripts
closure and the pure-copy lanes travel. What stays in each consumer is its own:
the loop entry point, the spec template, the issue and PR templates, the review
canon, its own entries in the tool settings and the MCP inventory, its
`justfile` and root scripts (the gate list is a value in the configuration; the
install is `pnpm install --frozen-lockfile` in every tree, behind the
configuration's launcher), its ruleset and the lines that call the shared merge path, its ADR numbering, its override
skills and its configuration file. An ADR number in a distributed skill names
this repository's decision, never the consumer's own record of that number.
Each consumer's `AGENTS.md` says so in one sentence. A consumer pins one release in three places
— the development dependency's version, the `ref` of the apm manifest's one
entry and the workflow's SHA — and its Renovate harness group names
`matchwire/matchwire` beside `@matchwire/harness`, so one PR moves all three.
Renovate's apm manager reads only entries written as one string, and a string
cannot name the skills to take (read in Renovate's source on 2027-01-01). So
each consumer's `renovate.json` has a regex manager for the `ref`. That manager
runs no `apm install`, so the PR moves `apm.yml` without the lock or the
deployed files and is red, and whoever carries that repository's update pull
requests finishes it (ADR-0209). The string form could have let Renovate finish
the PR itself. That was reproduced locally and never seen on hosted Renovate,
and taking only the skills in use was worth more. A hand that has not come is announced where
a consumer already looks every day: its called `renovate-liveness` run also runs
the harness's `harness-pin-age.ts`, which reads the pin from the consumer's
`package.json` and the publish times from the registry that the consumer's
pnpm reads, and is red once the first
release after the pin is more than seven days old. The same run judges whether
the consumer's scheduled runs are still starting, from the consumer's own
`schedules` and its own repository variable (ADR-0271). The registry a consumer
installs from follows ADR-0041; where the tests run follows ADR-0220.

The registry retains the private releases, which start at 30.185.0.
The new series starts at 0.1.0. A consumer accepts versions below 30.0.0
from that publication onward. The age check verifies both the major
version and the publication time. If they disagree, the check stops.
This preserves the seven-day limit for new releases while keeping the
old packages available for recovery. Revisit the boundary before the
new series reaches major version 30.

## Alternatives considered

- **One bespoke npm package with a merging generator and capability flags** —
  the original plan: skill sources, hook bodies and templates inside
  `@matchwire/harness`, the consumer's generator merging the package's skills
  with its own and dropping sections behind `{{when:<capability>}}`. Two tools
  instead of three, and no whole-file copies of the long procedures whose shape
  differs by capability (`unit` for a repository without stacks or VRT is about
  a third of its length). Rejected because the merge and the flag are a
  mechanism of our own to build and maintain — the special thing the maintainer
  declined — and because the hooks that run before an install would have stayed
  hand copies regardless.
- **Drop Codex and ship the skills and hooks through npm** — questions 4 and 5
  of the consolidation plan, the plan’s option A. Approved, then
  reversed by the maintainer: apm was chosen to deploy to
  several tools, and the Renovate failure that pointed to npm came from the
  hidden directory the package sat in, not from apm.
- **One apm package for Claude Code only** — the plan’s option C. Rejected
  because Codex stays served.
- **Each consumer keeps a generator and owns its differing skills whole under
  `agents/`** — the form before this decision. It keeps a template grammar and
  a generator alive in four repositories, and apm's same-name override does the
  same job with neither.
- **Vercel's `skills` CLI** — carries skills only, and its lock records neither
  a ref nor a digest, so a consumer can neither pin nor audit what it received.
- **A Claude Code plugin** — moves every procedure into a `harness:` namespace,
  is unavailable in GitHub Actions and in cloud sessions, and has no Renovate
  manager. A Codex plugin shares those limits and carries hooks only on the
  desktop client.
- **`git subtree`** — puts the whole public repository under the prefix, and
  Renovate has no manager for it.
- **`git submodule`** — one clone of the public repository per worktree, and
  Renovate opens a PR per commit.
- **Template synchronisation** — a scheduled squash with `-X theirs` and a
  wholesale ignore list, plus a `workflow`-scoped personal access token for
  every consumer: a mechanism of our own again, holding a wider credential.
- **Keep copying by hand** — the measured state above.

## Consequences

- Three tools are in play: apm, npm and Renovate, which moves the npm
  dependency, the `uses:` pins and the apm `ref` in one PR; who finishes the lock
  is as above. apm is a Python tool, so updating a consumer and auditing it in
  CI need a second runtime; the hooks themselves run under Node from the bundle
  and need none. An audit that fails a correct install cannot be a consumer's
  acceptance gate, so apm's CI audit is not one.
- A lock written by one apm series is refused by another, so a consumer moves
  its lock and the apm its CI installs together.
- This repository releases several times a day, and a consumer pinning tags
  sees a Renovate PR per release unless it groups them and widens the ranges;
  the release line is the product's (ADR-0041), not the harness's.
- A skill a consumer overrides under `.apm/skills/` does not follow the
  distributed one; keeping it current is the consumer's. The package ends the
  copying of everything else, not of those.
- Codex has one representation of the hooks per configuration layer:
  `.codex/hooks.json`, written by apm from the one package. The package
  carries the hook closure once, so no hook fires twice, and `.codex/config.toml`
  holds no hooks.
- Two gaps remain in Codex. apm writes its hook commands relative to the
  session's directory, so a Codex session opened in a subdirectory runs no hook
  and says nothing; Codex is opened at the top of a repository or a worktree.
  And the matchers written for Claude Code's tool names, `Agent|Task` and
  `SendMessage`, never fire in Codex, so the guard against a stalled child does
  not cover Codex's children.
- The consumer repositories' own decision records, which described their
  harness as a static copy, are rewritten to refer to this one.
- `mw-sync-agents` gains one obligation: running `apm install` at the version
  `apm.lock.yaml` records, and checking its result with `--frozen`, a walk
  for files the lock does not list, and apm's audit; this repository's CI
  installs that apm version for it. In a consumer with its own skills under
  `.apm/skills/`, it also answers for each of them. apm skips such a skill,
  exits 0 and leaves it out of the lock when its folder holds a file that apm
  did not deploy, so the audit alone would pass a tree that lost it. The
  command therefore stops before it removes anything when something it cannot
  safely remove is in the way, and both modes fail when the lock does not list
  an own skill (ADR-0053).
