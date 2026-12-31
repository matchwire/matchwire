# 0038 — Secret scanning: Betterleaks (pre-commit + CI)

Status: Accepted (2026-06-27)

## Context

Secrets must never reach the repository. `.env*` is git-ignored, but that does not
stop an accidental paste, a stray config file, or a fixture from carrying a real
token. We want defense in depth: stop secrets locally before they are committed,
and catch anything that slips through on the server.

## Decision

Two layers, both Betterleaks:

- **Local (pre-commit)**: a lefthook `secrets` hook runs `betterleaks git
--pre-commit --staged`. It degrades gracefully: without a betterleaks 1.x on
  the machine it prints one line with the install command and skips, so it
  never hard-blocks a contributor who lacks the binary (CI is the backstop).
  The hook reads the version first, because 2.x does not know these arguments
  and ends with 126 (tried with 2.0.0-rc.21), which would stop every commit.
  `mise.toml` pins the binary, so `mise install` puts CI's version in place;
  `update-apply.mjs` scans with it before it pushes a patch (ADR-0209).
- **CI**: `.github/workflows/secret-scan.yml` runs the betterleaks binary
  directly rather than a GitHub Action, so the job calls no GitHub API and needs
  no extra token permissions. A pull request scans its own commits; every push
  to `main` scans every branch. `betterleaks git` ends with 1 on a finding and
  also when the git it runs fails, so the exit code alone is the verdict. The
  `detect` subcommand ends with 0 when git fails, so neither layer uses it. The
  job does not check the count of commits scanned: a pull request whose commits
  add no lines (deletions, renames, empty commits) scans none and is right.

**Which rules run.** betterleaks does not pick up the `.betterleaks.toml` of the
tree it scans, and by default it does not log which rules it read. The `Scan`
step passes the file with `--config` when it exists and prints one line that
says whether that file or the built-in rules ran. The file is optional because
another repository can call this workflow without one. The path is relative:
with an absolute path the configuration can itself become a finding. Neither
layer passes `-v`, which can print a finding's value even with `--redact`.

**What a pull request fetches and scans.** The `scan` check is required, so it
does not ride on the fetch of every branch and tag: that fetch is the one
checkout shape seen to hang without output until the job's limit cancels it,
while checkouts of one ref at a small depth, in the same hours, were not. A pull
request therefore fetches its merge commit at a depth of its commit count plus
two — the merge commit, its own commits and the one commit below them, with no
branches and no tags — and hands betterleaks that range. A depth-limited clone
scanned without a range reports the whole tree of its oldest commit as that
commit's additions, so the range is not optional. The commit count comes from
the event, not from an API call. The range is used only when the merge commit's
second parent is the head the event names and that many commits from it are
linear, because only then are they exactly the commits the head has and the base
lacks. A pull request that contains a merge commit, and one that changes
`.betterleaks.toml` or an ignore file that betterleaks reads by itself, fetches
and scans every branch as a push to `main` does: a change to the rules is judged
against everything before it merges. A pull request's fetch of its own range carries a three-minute limit
and is not made twice: that shape has not been seen to hang. A fetch of every
branch and tag — the checkout of a push to `main`, and the `Fetch every branch`
step that takes a pull request back to the whole history — carries a
three-minute limit too, and when it fails or reaches that limit it is made once
more, from an empty directory, under a two-minute limit. Such a fetch takes
roughly 25 seconds when it returns. In the 659 pushes to `main` between
2026-11-24 and 2026-12-10, seven fetches went silent for 100 seconds or more:
four returned after 116 to 184 seconds, and three were cut off, two by a
three-minute limit and one by a limit of eight minutes. The pushes on either side ran at the ordinary speed, one of them 140
seconds before a fetch that went silent. The limit is there to start the second
fetch, not to wait longer for the first. On the days in November 2026 when
fetches hung one after another in the same hours, a second fetch of the same
shape mostly hung too; that is why an ordinary pull request's required check
does not ride on this fetch, and the second fetch is for the hang that comes
alone. A step that reaches its limit leaves its git processes running until the
job ends, so a step between the two fetches stops them and removes the
half-made repository and the credentials file before the second begins. On
every path the limits add up to less than the job's ten minutes, so a run whose
two fetches both hang ends in about five minutes — at most about eight where a pull
request goes back to the whole history — as a `failure`, not as `cancelled`,
and reaches the reading of `main`'s red runs. A run whose second fetch returns
is green and carries one warning line; what is counted afterwards is the runs
in which the second fetch ran, not issues.

A pull request does not re-read branches it does not touch. Every commit passes
the same rules before it reaches `main`, and the push to `main` that merges it re-reads
every branch. A pull request that only raises the betterleaks version changes no
rule file and so scans its own range; whoever raises the version runs the new
binary over the whole history once and states the result in that pull request.
The version is written twice, in `secret-scan.yml` and in `mise.toml`. The
workflow does not read `mise.toml`, because other repositories call it and it
verifies its own archive by digest. Renovate reads the two under two dependency
names, so a group in `renovate.json` puts both in one pull request, and the
digest below keeps that pull request red until a person has finished it.
In the workflow Renovate moves the `VERSION` line alone. The SHA-256 beside it names the old
archive, so `scan` refuses the new one until that person copies the digest of
the linux x64 archive from the new release into the same pull request. A 2.x
also needs other arguments and another form of allow-list, so its pull request
stays red until both are changed.

**False positives** (e.g. test fixtures) are suppressed in `.betterleaks.toml`
by an entry that names one rule and the exact paths it misfires on, so every
other rule still scans those files. Where a person writes the file, the entry
also names the shape of the value, so the same rule still reports any other
value there. The entries for the two machine-written files, the spec-archive
baseline and the IndexNow record, name no shape. A `.betterleaksignore`
fingerprint pins a commit SHA and breaks again the moment a squash merge
rewrites that SHA, so the file is not used. A single line takes a
`betterleaks:allow` comment.

Two built-in rules are narrowed. `generic-password` and `generic-credential-uri`
judge the name or the URL and not how random the value is: over the whole
history on 2026-12-14 they reported 530 and 108 values, all of them test
passwords, local database URLs and interface text. Here both need an entropy
above 3.5, the line `generic-api-key` draws, and drop a value made only of
letters, dots, underscores and hyphens; `generic-password` also drops a value
with a space or a letter outside ASCII. In 18 listed test files,
`generic-password` also lets through words and a short number joined by hyphens.
With that the history reports nothing, and a random password placed in any of
those files is still reported. The cost is that neither rule reports a random
value of 11 characters or fewer, which cannot exceed 3.5, or one made of letters
alone. A new test password of that shape in a file that is not listed goes red,
which is expected a few times a month, and its line takes the comment.

One rule is our own. `password-assignment` reports a random password in the
forms `generic-password` skips: a default after `||`, a second argument after a
comma, an unquoted value in a source comment, and a name that goes on after
`password`, such as `PASSWORD_PROD`. It draws the same entropy line and needs a
digit in the value. It has two limits. In test files it does not report words
and a short number joined by hyphens, nor a random string cut into that shape.
It can also report a line that holds no secret, such as the file name of a
template assigned to `passwordResetTemplate`; a list of about 1,400 words would
avoid most of those and would make the configuration 24 KB, so the line takes
the comment instead.
**End condition**: the rule goes once betterleaks' own rules report the same
forms. Whoever raises the version checks that in the same pull request.

GitHub's own **secret scanning + push protection** is the ideal server-side
layer. It is available to a public repository, and to a private one with GitHub
Advanced Security. Enable it wherever it is available, beside Betterleaks, which
also reads a commit before it leaves the machine.

## Alternatives considered

- **GitHub secret scanning only**: unavailable on private Free, and no local
  pre-commit layer.
- **Gitleaks**: compared and not chosen. It ends with 0 when the git it runs
  fails, so a scan that missed commits passes unless its log is read as well,
  and it has no rule for a database password inside a URL. It does report some
  values that Betterleaks' own rules do not: the forms `password-assignment`
  adds, and those listed under Consequences.
- **TruffleHog**: a scanner of the same kind, not measured here. Betterleaks
  covers what the two layers need: a mode that reads only the staged changes,
  and suppressions kept in a file in the tree.
- **A scan packaged as a GitHub Action**: rejected. Such an action talks to the
  GitHub API, which costs an Actions allow-list entry and a wider token than a
  scan needs. A workflow step that downloads a checksum-verified binary and runs
  it buys the same scan with neither cost.

## Consequences

- Secrets are caught locally (when betterleaks 1.x is installed) and always in CI.
- A secret sitting on a branch no pull request touches is found at the next
  push to `main`, not at the next pull request.
- Some values are not reported: an AWS access key ID that stands without its
  secret key; a key whose only clue is the name of its service, such as Etsy's
  or Algolia's; and words and a short number joined by hyphens under a name such
  as `secret` or `token`.
- Contributors get the binary from `mise install`; the hook no-ops without it
  rather than blocking.
- Every CI job that sets up the toolchain from `mise.toml` installs betterleaks
  too, about 10 MB, which `scan` fetches in a second or less.
- When GitHub Advanced Security becomes available, add push protection as a third
  layer — it complements, not replaces, the local hook.
