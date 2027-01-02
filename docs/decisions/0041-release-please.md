# 0041 — Release automation: release-please

Status: Accepted (2026-06-28), amended 2026-07-30 — PAT operation reality
(owner, repo-setting scope, DCO signoff); amended 2026-10-14 — the seventeen
workspace packages publish on the same tag; amended 2026-12-07 — the token's quota is
read before the release-please call; amended 2026-12-23 — a release pull request that the release App opens is
approved by a rule; amended 2026-12-24 — release-please runs as
the release App and no longer under the maintainer's PAT; amended 2026-12-26 — the
release pull request lands as a fast-forward of `main` and no longer by auto-merge;
amended 2026-12-27 — a tag run is green only when it sent all seventeen packages and the
registry serves them as sent, and the right to publish is to move to an environment that
admits only `v*` tags; amended 2026-12-31 — the version that the tree starts at is
released by hand, once, and a breaking change below 1.0.0 is a minor step; amended
2027-01-02 — the packages are published with the token of that environment only

## Context

We need versioning + changelog generation across the monorepo, decoupled from
publishing, driven by the Conventional Commits we already enforce (ADR-0005) and wired
to how we actually ship — the `v*`-tagged Docker image (ADR-0036) and, since the EE
module moved into its own private repository and installs the core as packages, the
seventeen workspace packages that module's imports close over: the fifteen libraries
under `packages/` other than `evals` and `harness`, `@matchwire/web`, whose
`package.json#exports` are the EE web module's entrances, and `@matchwire/harness`,
the shared harness scripts.

The repository ships one versioned line: the source and every package of one release
carry the same version. The release mechanism should therefore consume the commit
history we already curate and create the `v*` tag that drives the package publish and
the production deploy, without requiring a second per-PR intent file and without a version
written into the tree per package.

## Decision

Use **release-please** (`googleapis/release-please-action`) in **manifest mode**.
`.github/workflows/release.yml` opens/maintains a release PR that applies the version
bump + `CHANGELOG.md` derived from Conventional Commits; merging it tags `v<version>`
and creates a GitHub Release, which drives `publish.yml` and `deploy-prod.yml`.

The workflow runs release-please in two halves, each in a job of its own. **The tag
half runs on every push to `main`** and never opens a pull request or moves one's
head, so a merged release PR is tagged at once. **The pull-request half runs when `ci.yml` finishes on a
push to `main`** and never tags: it opens or moves the release PR only when that run is
green and its commit is still `main`'s head. release-please builds the PR on whatever
`main`'s head is when it runs, so without the head comparison a green run for an older
commit would build the PR on a newer one whose CI is still running. The release PR is
therefore built on a commit of `main` whose CI has finished green — a merge that reaches `main`
in the seconds between the comparison and release-please's own read can make
release-please build on a newer commit, and the step that lands the release then lands
nothing, because the head's parent is not the judged commit — and while
`main`'s newest commit is red or still running it stays where it is; a red run that is
re-run to green moves it.

The reason is runner time, not protection. A head built the moment a commit reaches `main` is
built twice over: it starts beside `main`'s own run of the same tree, before that run
has saved the turbo cache the head could replay (ADR-0062), and the next releasable
merge replaces it. Over
the seven days 2026-11-17 to 23 the release PR had 95 heads for 56 releases; 38 were
replaced before they merged, half of those within seventeen minutes, and the replaced
heads took about 490 of the roughly 1,280 runner-minutes a day the release branch
used. Waiting for `main`'s CI moves that wait off the runners: a head that would have
been replaced inside the wait is never built. The price is that each release comes out
about one `main` CI run later (about fifteen minutes), and that merges arriving faster
than `main`'s CI finishes hold the release PR until the last of them is green.
`scripts/workflow-release.test.mjs` holds the triggers, the conditions, the two
skip flags, the head comparison, the step that lands the release, the tag half's
comparison and the first release.

**A release whose tag run goes red waits for the next push to `main`; the job does not
retry.** The tag half does not read the pushed commit. release-please reads the 200
most recently updated merged pull requests on `main`, takes every one still labelled
`autorelease: pending`, creates the GitHub Release — and with it the tag — on that pull
request's merge commit and swaps the label for `autorelease: tagged`. So when the run
on a release PR's own push goes red, the tag half of the next push to `main` — whatever
that push carries — puts the same tag on the same commit, and the same holds whatever
stopped the run: a 5xx from GitHub, a dropped connection or the token's rate limit. A
run that stopped after it had created the Release leaves the next run red once on the
duplicate, and that run swaps the label. Until the tag exists the pull-request half
opens no next release PR: while a merged release PR among those 200 is still
`autorelease: pending` it stops without writing anything, so no second release PR
opens on top of an untagged one. The next push is the retry. The price is that the
release's image, packages and production deploy wait for whatever reaches `main` next.
Of the 400 release PRs merged from 2026-10-04 to 2026-12-07, 399 had their Release
within four minutes of the merge and one — 30.256.7, whose tag run ended in
`Server Error` — waited. The red run is one line in the loop's read of `main`
(ADR-0262) and the loop re-runs no job; a release that cannot wait for the next push is
released by the maintainer re-running the red job, which picks up the same pull request.

**Before its one release-please call each job reads the token's quota, and waits up to
five minutes for it.** A step ahead of release-please reads `GET /rate_limit` once — a
read GitHub does not count — and writes one line to the log: what is left of the REST
(`core`) and GraphQL quotas and when each resets. Both at 100 or more, the job goes on.
A quota below 100 whose reset is within five minutes is waited for, to two seconds past
the reset, with a notice on the run; then release-please is called, once. A quota at
zero whose reset is further off leaves the run red before release-please is called,
with one error line that names the quota, the reset time and that the next push to
`main` picks up what the run would have done — the tag, or through that push's CI run
the release PR. A quota that is low but not zero with a distant reset is left to
release-please, and a quota that cannot be read is a warning and the call goes ahead as
before, so the step adds no red of its own. This is a wait before the call, not a
retry: nothing has been written when the step decides, so the duplicate Release and the
twice-written skip flag that rule out a second call do not arise. A call that runs out
part-way is still red and still the next push's. In the pull-request half the wait
sits between the head comparison and release-please, so on a run that waits, the time
in which a merge can reach `main` is those minutes and not seconds; the commit that reaches `main` in
it brings its own CI run and the next update, and the run that waited lands nothing. Five minutes is the wait `automerge.yml`
gives the same quota (ADR-0007).

**Reading a rate-limit red.** The error line of the quota step says which quota and
when it is back; the run's log line says what was left of the other. What to do is
unchanged: the next push to `main` tags, and a release that cannot wait is the
maintainer's re-run of the job after the reset time.

**The token has a quota of its own.** An installation of a GitHub App has at least 5,000
REST requests and 5,000 GraphQL points an hour, apart from every person's. Until
2026-12-24 release-please ran under a PAT of the maintainer and shared the hourly quotas
of that user with the maintainer's own `gh` and watchers and with the merge automation.
All eighteen rate-limit reds of the push runs from 2026-09-20 to 2026-12-07 were that
shared quota: ten the GraphQL one, eight the REST one, none a secondary limit. The quota
step stays, because every repository that uses the App draws on the one installation, and
because a tag that stops on a quota waits for the next push.

**A release PR that the release App opens is approved by a rule, not by the review.**
`matchwire-release` is the GitHub App that release-please runs as, so the App is the
author of the release PR. The Claude review does not start for a head that a bot pushed,
so `merge-hold.mjs` judges the App's (ADR-0004). It approves a head only when all of
these hold:

- the App opened the pull request and pushed that head;
- the pull request targets the default branch;
- every commit names the App as its author, `web-flow` as its committer and carries a
  signature that GitHub verified;
- the files change only the version. The manifest moves one `x.y.z` to the next major,
  minor or patch version, `CHANGELOG.md` only gains lines, no file is added, removed or
  renamed, and every other changed line is the old line with the version replaced. Such a
  line is a `"version"` key indented by two spaces, as at the top level of a JSON file, or
  it carries the mark `x-release-please-version`.

A head of the App's own pull request that fails one of the last three ends the job red
with the condition it failed. The branch name is not read, because anyone can choose one.

The content is judged because the identity is not enough. The App that writes code and
the App that approves it are separate so that no single key does both, and an approval
by identity alone would let whoever holds the release App's key merge any change. The
line itself is judged, and not only the digits in it, because a dependency or a tool can
carry the same number as the project. The version takes one step only, so that nobody
picks the number the files get.

The rule limits what reaches `main` without a review: the next version number, changelog
text and a commit message. It does not limit releases. release-please takes the version
of the tag from the pull request's title, which the rule does not read, and the App may
create a release tag without any pull request. Whoever holds its key can therefore
release under any number, and a tag, an image or a package that is out is not taken back.
Because the App also holds Workflows, the commit it tags can carry workflow files of the
holder's own, and the environments that admit a `v*` tag admit its runs (ADR-0035).
The key is guarded by the `release` environment, which admits runs on `main` only.

The rule reads no list of file names and runs from the default branch, so a calling
repository needs no configuration and no pull request can change it. The commits and the
files come from one comparison with the commit that the event names, because a pull
request's own lists follow its branch.

**The release PR lands as a fast-forward of `main`, or not at all.** A release PR
fixes its notes and its version when it is built. Until 2026-12-26 the last step of the
pull-request half turned GitHub's auto-merge on, and GitHub squashed the PR onto
whatever `main` was when its checks turned green. A pull request that merged in between
is inside the release tag and in no notes, and no later release lists it, because
release-please reads the commits of `main` only back to the commit of the last release
tag. The ruleset on `main` does not ask for an up-to-date branch, and a merge call can
pin the head of a pull request but not the commit it lands on. Read on 2026-12-26: 290
commits of the kinds that release-please lists were inside 210 of 1,977 release tags
and in no section of `CHANGELOG.md`; 53 of them asked for a larger version step than
their release took, 52 features inside patch releases and one breaking change inside
v43.0.2. Of the last 120 releases, 28 held a commit that merged while the release PR was
open, and the release PR was open for 297 seconds at the median.

The last step of the pull-request half now lands the release itself, for a release PR
that the release App opened, and does nothing on one that anyone else opened:

1. It turns auto-merge off when it is on, so that no squash can land the PR later.
2. The PR's head must have exactly one parent, the commit that CI judged. `main` only
   moves forward, so such a head has notes read from that commit. When the head is
   another one, the step reads `main`. If `main` has moved, the step ends green with a
   notice and lands nothing, because the run for the newer commit takes over. If `main`
   is still the judged commit, GitHub may have answered with the head from before
   release-please moved the branch. The step then prints one line and reads the PR,
   the head's parents and `main` again every five seconds, seven reads in all, about thirty seconds. It goes
   on to step 3 as soon as it reads a head built on the judged commit, and ends green
   with a notice when the PR is no longer open.
3. It waits up to ten minutes until GitHub reports that the head can merge. It ends
   green with a notice as soon as `main` is no longer the judged commit or the PR is no
   longer at that head.
4. It moves `refs/heads/main` to the head with the release App's token and without
   force. GitHub accepts that only as a fast-forward, so only while `main` is still the
   commit the head was built on, and the comparison and the write are one call. GitHub
   then shows the PR as merged with the head as its merge commit, which is where
   release-please's tag half puts the tag.
5. When GitHub answers that the move is no fast-forward, the step ends green: the PR
   stays open with auto-merge off, and the run for the newer commit rebuilds and lands
   it. When GitHub refuses for another reason, when a read fails or when the ten minutes
   pass, the step ends red with GitHub's answer or the checks that are not green. It
   also ends red when the thirty seconds of step 2 pass and `main` has not moved: no
   newer commit has a run that would land the release, so a green end would leave it
   waiting with nobody told. A re-run of the job, or the next green CI run on `main`,
   tries again.

The reads in step 2 repeat because of what the logs showed on 2026-12-30. Of the 72
landings tried since 2026-12-26, four read the previous head 1.5 to 2.0 seconds after
release-please had moved the branch. The step ended green each time although `main` had
not moved, and the release waited for the next commit. CI started on 73 release heads
four to eight seconds after each was made, so thirty seconds leave room. A fixed pause
before the first read would cost every run the wait and still miss a longer delay.
Reading the branch instead of the PR would go on to step 3 while the PR still shows the
old head, and step 3 ends green on that.

The step approves nothing and bypasses nothing. The ruleset on `main` judges the move
as it judges a merge: the commit must be the head of a pull request, every required
check must be green on it, `claude-approved` among them, and the history stays linear.
The ruleset names no bypass for the App. A private repository with the same rules showed
this on 2026-12-26 before the step was written: a commit in no pull request was refused,
the head of a pull request was refused while its required status was missing, pending or
failing, the same head was accepted once the status was green and the pull request then
read as merged with that head as its merge commit, and a green head was refused after
the default branch had gained a commit. The pusher in that reading was a person whom
the ruleset does not let bypass, not an App: the first release after the change is the
first reading with the release App's token on this repository, and if GitHub refuses
the move, the step ends red, `main` does not move and nothing is released (ADR-0078
records the same reading).

`release-please-config.json` sets `always-update`, so that every run of the
pull-request half rebuilds the release commit on `main`'s head. Without it
release-please leaves a release PR alone while its notes are the same, and a head
built before a commit that the notes do not list, a `docs` commit for example, could
never be landed as a fast-forward.

The price of the wait in step 3 is the runner that waits: about five minutes of the
small runner for each release, about 80 runner-minutes a day at the sixteen releases a
day of the week before the change. The job's `timeout-minutes` is 25, for the quota
wait, release-please and the ten minutes. When the ten minutes pass, the error line
names the check runs and the statuses of the head that are not green, read with the
job's own token (`checks: read`, `statuses: read`); a required check that never
reported is in neither list.

**The tag half refuses a release commit that holds other commits.** The step above
cannot produce one, but a person or a tool that merges the release PR with the merge
button can, and so can the auto-merge of a release PR that a person opened. Before
release-please, the tag half reads the merged pull requests from the release branch
that still carry `autorelease: pending`, whoever opened them, because release-please
tags by that label and not by the author. For each, the first parent of the merge commit
must be the parent of the PR's head, which is true for a fast-forward and for a squash
only when nothing merged in between. Otherwise, and when a read fails, the run ends red
before any tag exists and names the release and the commits between the two parents.
The red is one line in the loop's read of `main` (ADR-0262), and no next release PR
opens while this one is merged and untagged. A release PR that was open with
auto-merge on when this step first reached `main` could be squashed once more and be
refused here; the way out is the same. The way out: the version exists in no tag,
so a pull request reverts the release commit, the label `autorelease: pending` comes off
the merged release PR, and the next green CI run builds a release PR that lists
everything since the last tag. The step goes when GitHub can no longer squash the
release PR.

This happened with 0.2.0 on 2027-01-01. The maintainer's agent merged #17 by hand after
#4 had landed, and the step refused the tag. A check on GitHub that day found no
`v0.2.0` tag, `v0.1.0` as the newest version release and no run of `publish.yml` for any
tag but `v0.1.0`, so no package and no image has the version 0.2.0. #17 no longer carries
the label. #19 reverts the release commit, and 0.2.0 is cut again from the next release
PR. Nobody merges the App's release PR by hand.

**The release PR's head is judged as a version change, and the heavy lanes do not run
on it.** A release commit moves six files: `.release-please-manifest.json`,
`CHANGELOG.md`, `docker/.env.example`, `docker/compose.yaml`, the root `package.json`
and `packages/mcp/release-version.json`. All 115 release commits from 2026-11-20 to
2026-12-02 are that shape, and in each the five files other than the changelog are,
byte for byte, the parent's with the old version replaced by the new. So on the branch
`release-please--branches--main--components--matchwire` a job-level `if` skips
`vrt`, `e2e.yml`'s `e2e` and `docker.yml`'s `build` and `residue`, and step-level
`if`s skip the integration suites of `ci.yml`'s `db-int` (the PostgreSQL 18 migration
replay among them). Skipping these jobs whole, and `ee`, which pull requests started then, saved 979 of the 1,170 runner-minutes a day
the branch used over 2026-11-25 to 2026-12-02; `db-int` now gives about a minute a run of that
back, the service containers it starts on that head. `db-int`, a required context, still runs on that head, and its
one step there checks the diff instead of the suites: the base is `main`, the manifest's version is `x.y.z` on both sides
and different, no file outside the six changed, none was added, deleted or re-moded,
and each of the five is the parent's file with the version replaced on the lines that
release-please writes: those marked `x-release-please-version` and a top-level version
key. On 2027-01-01 the step replaced the version everywhere and refused 0.9.0, because
the range `^0.8.15` of a dependency in `package.json` starts with 0.8.1. A release that
starts moving a seventh file is red there until the list in `ci.yml` names it.

The branch name only routes. Anyone can spell it, a fork included, and the author is no
guard either, because whoever holds the release App's key can open any diff as the App; a
diff that carries more than the version is red on `db-int` whoever wrote it. The heavy jobs are
skipped by a job's or a step's `if` and never by a `paths` filter: GitHub reports a skipped
job as success, while a workflow that never starts leaves its required contexts pending
(ADR-0078). `db-int` itself carries no job-level `if`, so its required row is the judgement
of the diff and never a skipped one.
`check`, `fixed-quality`, `mutation`, the compose job and the
light workflows run as on any pull request; `check` holds the version's own tests
(`test:release`, ADR-0062). `check` also waits for `vrt` and the harness lane
(ADR-0227). On this head `vrt` is skipped, and `check` accepts the skip and judges the rest.

What is given up: the parent tree has had its integration lanes and `vrt` on the push to
`main`, but `e2e` runs on pull requests only, so no end-to-end run sees the merged tree
before a release. Over the 87 heads of that week `e2e` was red on five; four were green
on the second attempt and one was replaced. The image jobs check the pull requests that
touch an image, and `ee` builds the Enterprise Edition on the push to `main`. The tag
starts no image job, and `deploy-prod.yml`'s `rc-verify` is the first boot of a release's images,
before production's migrate (ADR-0035).

Config (`release-please-config.json` + `.release-please-manifest.json`): a **single
top-level release** at the repo root (`packages: {".": {}}`, `release-type: node`,
`include-component-in-tag: false`) so exactly one `v<version>` tag is emitted and matches
the `v*` glob of `publish.yml` and `deploy-prod.yml` — not per-package `<pkg>-v*` tags.
`bump-minor-pre-major` keeps a breaking change below 1.0.0 to a minor step, so only a
person takes the line to 1.0.0. release-please ignores the setting from 1.0.0 on.

**The version that the tree starts at is released by hand, once.** The repository starts
at 0.1.0 in its manifest, its version files and `CHANGELOG.md`. release-please releases
merged release PRs and nothing else, and it counts on from the manifest: on this tree its
first PR would be 0.2.0, and 0.1.0 would never come out. So the maintainer starts
`release.yml` by hand on `main`, and its `first-release` job creates the GitHub Release
`v0.1.0` on `main`'s head, with the notes that `CHANGELOG.md` carries under that version.
The release App makes it, as it makes every other release, so the tag starts
`publish.yml` and `deploy-prod.yml` and passes the ruleset that lets the App alone create
a `v*` tag. The job refuses when any `v*` tag exists, so it runs once in the life of a
repository. It also refuses while CI on that commit is not green, because a published
version cannot be replaced, and on any read that fails. Until the manifest's version has its
tag, the pull-request half opens nothing. From then on the release is the boundary that
release-please reads: the notes of the next version list the commits after it. That is
why the config names no `bootstrap-sha`: it would matter only before the first release,
and a commit cannot carry its own hash.

The tag→Docker handoff needs a token other than the default `GITHUB_TOKEN` (tags it
creates do not trigger other workflows): release-please runs as the release App. Each
job mints one installation token with `actions/create-github-app-token`, and the quota
step, release-please and the step that lands the release use it. The App's key, `RELEASE_APP_KEY`, is a secret of the
`release` environment and its ID, `RELEASE_APP_ID`, a variable there. The environment
admits runs on `main` only, and both jobs run in it with `deployment: false`, so no run
writes a deployment record.

The token reaches one repository and no more than the job needs. The step names neither
`owner` nor `repositories`, and the action then asks for the repository of the run alone;
with an owner and no repository it would ask for every repository of the installation.
Both jobs ask for Contents and Pull requests, `write`. The tag half also asks for
Workflows, because GitHub wants that permission for a release on a commit whose workflow
files differ from `main`'s, and they can differ when a later push makes the tag. The
action revokes the token when the job ends, and an unrevoked one expires after an hour.

Nothing stands in for the token. When the environment hands over no key or no ID, or
GitHub refuses the token, the mint step fails and every later step of the job is skipped,
so the job is red and has written nothing. A re-run mints a new token from the key that
the environment holds by then, so a wrong setting is repaired by correcting it and
re-running the job.

Two operational consequences: the repo setting "Allow GitHub Actions to create and approve
pull requests" is not required (the setting is off); and a release commit is the App's,
which `dco.yml` exempts as a `[bot]` author on a branch of this repository, so
`release-please-config.json` names no `signoff`.

**Package publishing rides the same tag.** `.github/workflows/publish.yml` runs on
`v*`: it installs the dependencies and builds the seventeen in that job, from the
tagged commit and with no cache restored (ADR-0062), stamps the tag's version into
their manifests with `scripts/release-publish-version.mjs` — which refuses a tag that does not equal the
manifest's root version, and refuses a tree whose non-`private` manifests are not
exactly the seventeen it names — then `pnpm -r publish` walks them in dependency order,
rewriting `workspace:*` and `catalog:` ranges to the real versions. It then reads all
seventeen back from the registry at that version, printing what any read that did not
answer came back with and re-reading only those names after a pause. The run compares the
integrity that the registry reports for each package, the SHA-512 of its tarball, with
the integrity of the tarball that this run sent, which `pnpm -r publish` writes to its
summary. **A tag run is green only when this run sent all seventeen and every pair is
equal.** pnpm skips a version that the registry already holds, so a package that is not
in the summary was there before the run, and the run is red for it. A re-run can therefore
be green only when no earlier attempt sent a package. After an attempt that sent some of
them, or all of them without an answer from the registry in time, a re-run sends what is
missing and stays red; the next release is the way out. The tree keeps
`version: 0.0.0` everywhere; only the published tarballs carry the release version. The
registry is the org-private GitHub Packages npm registry (`publishConfig.registry` on
each manifest, the token of the environment `publish`). The packages stay private there
when the source repository is public: others run Matchwire from source, and a move to a
public registry is a separate decision with no date. A smoke job installs the release from the registry into an empty directory and
resolves `getEdition` and a web entrance, and runs a harness bin. No provenance yet: npm's publish refuses it
against a registry that does not report the package public. A move to npmjs changes
four lines —
`publishConfig.registry` and `.access` on the manifests, `--provenance` and
`id-token: write` in the workflow — and nothing in how the version is chosen. The trusted
publisher then names the environment below.
`@matchwire/harness` alone has a consumer other than the EE module: the sister
repositories' development harness installs it as a fixed-version devDependency
and runs its bins, so its version rides the same release line as everything else
(ADR-0250). Per-package releases stay off the table: one line, one version,
seventeen tarballs.

**The right to publish belongs to an environment that admits only `v*` tags**, because the
release App alone creates such a tag. The environment `publish` holds a registry token,
`MW_PUBLISH_TOKEN`, a classic token with `write:packages` alone: GitHub Packages accepts
no other kind. The publish job sends and reads back with it. Nothing stands in for it, so
an empty or expired token makes the tag's run red. Each of the seventeen packages gives
this repository Read and inherits no access from it, so `GITHUB_TOKEN` can write them in
no job, whatever permissions the job asks for. On npmjs the trusted publisher names the
same environment, so it stays when the registry changes.

## Alternatives considered

- **Starting the manifest at `0.0.0` and letting release-please open the first release
  PR**: no job of its own, but the first PR would replay the whole history into the notes
  unless a `bootstrap-sha` is written in a second commit, and every file that names a
  version would name one that nobody can install until that PR merges.
- **Pushing the first tag by hand**: the ruleset lets the release App alone create a `v*`
  tag, and an exception for a person would outlive the one time it is needed.
- **Changesets**: explicit per-PR intent files and precise
  independent multi-package bumps — strengths that pay off only when several packages
  publish on independent semver. The seventeen always publish at one version, and it
  ignores the Conventional Commits we already enforce, demanding a hand-written file
  per change.
- **semantic-release**: commit-message-driven like release-please, but single-package by
  design and less monorepo-ergonomic (manifest/components are first-class in
  release-please); it publishes on its own rather than via a reviewable release PR.
- **Manual versioning / tagging**: error-prone changelogs; the manual `v*` tag was the one
  step this automates away.
- **Versions written into the tree per package** (release-please's per-package
  manifests, or a bump commit before the tag): seventeen files move on every release and
  the EE module's `workspace:`-free install still needs the registry, not the tree.
  Stamping at publish time keeps the tree at `0.0.0` and the version in one place.
- **Rebuilding the release PR on every push and keeping the squash**: the time in which
  a merge can slip in shrinks from minutes to seconds and stays open. A repository that
  rebuilt on every push lost one release that way by 23 seconds.
- **Completing the notes when the tag is made**: the notes can be repaired there, the
  version cannot, because it is in the tree by then. 33 releases would have ended red
  for a person to renumber.
- **Tagging the release PR's head and leaving `main` to the squash**: the tag would stand
  on a commit that is not on `main`, and release-please would then read 500 commits
  for every later release.
- **A merge queue, or a ruleset that asks every pull request to be up to date**: it
  changes how every pull request of the repository merges, to protect one.
- **A bypass of the ruleset on `main` for the release App**: the App could then push any
  commit to `main`, and the rule that judges the content of its pull request would no
  longer stand between its key and the branch.
- **Holding every other merge while a release PR is open**: it needs a required status
  on every open pull request that a job flips, and a job that dies in between leaves
  the repository closed.
- **A second job that lands the release when the checks of the release branch end**:
  only the job that built the head knows that it was built on the judged commit. A
  second job would need a mark on the head to carry that fact and a list of workflow
  names to start from.
- **Opening the release PR on every push to `main`**: no wait before a release, but
  every head starts cold beside `main`'s run of the same tree and the next releasable
  merge replaces it — the 38 replaced heads above.
- **Holding the heavy lanes on the release PR's head for a fixed time**: the waiting
  jobs hold runners for the wait, which gives back most of what it saves. Waiting on
  `main`'s CI run costs no runner.
- **Approving the release App's pull request by its identity alone, or by a list of file
  names**: identity alone gives the App's key every merge, and a file list lets a script
  in `package.json` through. `db-int` judges the content too, but from the pull request's
  own workflow file, and a calling repository has no such job.
- **The branch name as the only key**: the content check is three steps fewer, and a
  pull request that borrows the name merges with no end-to-end run at all.
- **A `paths-ignore` filter**: the required contexts never report and the release PR
  cannot merge; ignoring `package.json` would also stop the image build of an ordinary
  pull request that moves a dependency.
- **A first job that judges the diff and that the heavy lanes `needs`**: the condition
  is written once, and every ordinary pull request waits for one more runner to start.
- **One retry inside the tag job** (wait a minute, call release-please again — the
  shape `supply-chain.yml` uses for its tool downloads): a release stopped by a 5xx or
  a dropped connection would not wait for the next push. Of the 29 red push runs of
  `release.yml` from 2026-09-20 to 2026-12-07 that is four, and one of the four was a
  release PR's push; eighteen were the token's rate limit. For
  seventeen of those the log gives no reset time; the one that is known, 2026-11-30, was
  69 seconds before the reset, which is why the job now reads the quota and waits
  **before** its one call. A wait after a failed call has the other two costs: a first call that created the Release and then failed leaves the second call
  red on the duplicate, and the job's shape — the skip flag
  `workflow-release.test.mjs` holds — would be written twice.
- **Staying on the maintainer's PAT**: no new identity and no new key, but it expires on
  a date, and every release stops on that day. It carries a person's name and shares that
  person's quota, which stopped eighteen push runs in eleven weeks.
- **Falling back to the PAT or to `GITHUB_TOKEN` when no App token can be minted**: a
  fallback to the PAT would hide a broken App until the PAT expires, and a tag made with
  `GITHUB_TOKEN` starts no publish and no deploy.
- **Leaving the permissions out of the mint step**: shorter, but each token would then
  hold every permission of the App.
- **Waiting for the reset however far off**: up to an hour holding a runner and a
  longer `timeout-minutes`, for a tag the next push brings anyway.
- **A green run when the quota is used up**: a run that did nothing would read as a
  run that tagged (the rule `automerge.yml` follows, ADR-0007).
- **Publishing from `release.yml` after the tag**: release-please's tag is created by
  the release App precisely so that tag-triggered workflows fire; a separate `v*` workflow keeps
  the publish re-runnable on its own (a re-run sends the versions the registry does not
  hold) and keeps the right to publish off the release job.
- **Leaving the right to publish as it is until the packages move to npmjs**: no work now,
  but the move has no fixed day, a release can prove its own packages today, and npmjs
  needs the same environment.
- **Checking a version where it is installed, in the EE repository**: a rebuild from the
  tag is not byte for byte the published tarball for every package, because the order of
  members in some declaration files changes between builds, so the check would be red
  without a cause. Reading this repository's tag run from there needs a wider token, and
  the tag run now proves the same thing itself.
- **A skipped package as a line in the log of a green run**: nobody reads the log of a
  green run.
- **Red for a skipped package on the first attempt only**: a re-run would then clear the
  finding.

## Consequences

- A clear path: merge Conventional Commits → `main`'s CI goes green → release-please
  maintains a release PR → merge → `v<version>` tag + GitHub Release →
  `publish.yml` publishes the seventeen packages at that version and smokes the install.
- A red `ci.yml` run on `main`'s newest commit stops the release PR from moving until
  that run is re-run to green or a later commit's run is green. The pull-request half
  runs from the workflow definition on `main`, so a change to it is proven by the first
  release after it merges, not on its own pull request.
- A red run on the release PR's own head holds the release until the next releasable
  merge replaces the head or someone makes it green, and nothing announces it. Over
  2026-11-25 to 2026-12-02 eleven runs on 87 heads were re-run; every one a re-run
  turned green belonged to a lane that no longer runs there, and of the lanes that
  still do only `supply-chain` was red, on its second attempt too and on `main` at
  the same hours.
- A red tag run on a release PR's push holds that release — tag, image, packages and
  production deploy — until the next push to `main` or a maintainer's re-run of the
  job, and holds the next release PR with it.
- A run can be up to five minutes longer when the token's quota is short. The numbers
  the quota step prints are GitHub's `/rate_limit` answer for the token, not a count of
  what release-please will read.
- Infra/tooling-only commits (`chore:`/`ci:`/`docs:`) don't trigger a release; `feat:`/
  `fix:` do. No hand-written changeset files.
- A release lands without a person: the rule in `merge-hold.mjs` approves the release
  App's pull request, and the pull-request half moves `main` to its head when the
  required checks pass and `main` has not moved (ADR-0004, ADR-0007). A release PR that
  a person opens gets the review instead. A `do-not-merge` label holds either, and on
  the App's it leaves each run of the pull-request half red after its ten minutes.
- A release tag holds the release commit and the commits its notes list, and nothing
  else. A release whose head lost the race with another merge is not cut; the next
  green CI run on `main` cuts one that lists the commit that arrived. When merges
  arrive faster than the release PR's checks finish, the release waits until one head
  gets through.
- The commit of a release on `main` is the release PR's own commit. Its subject carries
  no pull request number, and the App is its author as before.
- A release of the App's that the rule does not know stays open with a red
  `approval-status`: a new extra file whose version sits deeper than the top level of a
  JSON file, or a version that a `Release-As` footer sets past the next one. The rule
  learns the first; a person opens the second.
- Requires the `RELEASE_APP_KEY` secret and the `RELEASE_APP_ID` variable in the
  `release` environment, the App's installation on the repository and its place in the
  exception of the `v*` tag ruleset. Without one of the first three both jobs go red at
  the mint step, and without the last the tag half goes red on the tag. No release PR,
  tag or publish happens until it is back. Until a releasable commit
  reaches `main`, `release.yml` is a no-op.
- The first release needs one manual run of `release.yml`. A published version cannot be
  replaced, so the run waits until `main` holds the tree that the first version is to be.
- A new workspace package goes red on its first PR until its author decides whether it
  publishes: `private: true`, or a line in `PUBLISHED_PACKAGES`. The dry-run job of
  `publish.yml` runs on every PR touching a manifest, the stamp script, the workflow,
  the setup action, the lockfile or a notice file that the audit names inside a package,
  so a broken publish shows there and not on the next tag.
- A published version is immutable on GitHub Packages; a bad release is fixed by the
  next release, never by overwriting. The same holds for a publish that sent only some of
  the packages: a re-run completes the version and stays red.
