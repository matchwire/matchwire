# 0039 — SAST: Opengrep with in-tree OSS rules; CodeQL once public

Status: Accepted (2026-06-27), amended 2026-12-21 — `sast` is a required check; amended 2026-12-31 — a suppression names a reason and a date, and an issue only when work remains; amended 2027-01-01 — CodeQL runs on pull requests

## Context

We want static application security testing (SAST) for the TypeScript codebase
whether or not the repository is public. GitHub code scanning (CodeQL) needs a
public repository or GitHub Advanced Security, so a CodeQL workflow gated on visibility
skipped every run and no SAST ran at all. Biome, Betterleaks, zizmor and
actionlint reported none of a planted SQL concatenation, a path built from
input, a request to a URL from input, an open redirect and `Math.random` used
for a secret, and a request to a URL from input had reached `main` through every
required check.

Agents and people write code along several paths. The `unit` build and
`ship-issue` run `pnpm check` before a pull request opens; a push to an open
pull request and the bots do not. The maintainer asked for SAST
before the push as well as in CI, and for no wait on every commit or push.

## Decision

**Tool.** Opengrep (LGPL-2.1), a single binary pinned by version and by the
SHA-256 of each platform's release asset from `github.com/opengrep/opengrep`.
Opengrep is always given `--config` with the local rules directory: without
it the tool defaults to `auto`, which sends the project's URL to an outside
registry.

**Rules.** OSS rules only: GitLab's `sast-rules`, the `javascript/` rules (MIT)
and the `rules/lgpl/javascript/` rules (LGPL-3.0), copied with their licence
headers into `packages/harness/sast-rules/` at the source tree's relative
paths. We copy upstream's MIT and LGPL-3.0 licence texts verbatim and add the
[GNU GPL v3 text](https://www.gnu.org/licenses/gpl-3.0.txt) beside the LGPL
rules. A rule is copied only when its header is MIT or LGPL-3.0. A rule is
dropped by not copying it, with no ledger: the ReDoS and variable-`RegExp`
rules and the two timing rules
(every finding read was false, and the ReDoS rule took most of the time),
`dangerouslySetInnerHTML` (Biome's rule already holds it), the NoSQL
`findOne` injection rule (the tree has no NoSQL store, so every finding is
false), and the Commons Clause and GitLab EE rules (not OSS).

**This tree's own rules.** The copied rules do not know this tree's entry
points, so four rules of the tree's own (AGPL-3.0-or-later, the package's
licence) sit in `packages/harness/sast-rules/matchwire/`, one per sink:
`redirect()`, `fetch()`, a `node:fs` path and drizzle's `sql.raw()`. Each is
a taint rule whose sources are the input of a React Router `loader` or
`action`, of an MCP tool's `handler`, or of an Express route's `req`. A rule
leaves out a source and sink pair that a copied rule already holds (Express
to `res.redirect()` and to a request), and the pair of an MCP tool and
`redirect()`, which cannot happen. A rule follows the flow inside one function
only: following it across files did not finish on this tree. A sanitizer is
named in the rule file, one function at a time, with the reason its body can
only return a safe value, or as one written shape, such as a template literal
that starts with a fixed path; calls are never assumed safe as a class, because
that also clears a value passed straight through a helper. A Zod parse is no
sanitizer: `z.string()` passes any text.

**One place.** The harness member `mw-sast` (`packages/harness/src/sast.mjs`,
ADR-0250) holds the pin, the rules directory, the set of files read and the
suppression rule. `pnpm check` runs it with `--changed`, which reads the files
of the set that differ from the merge base with `origin/main`, uncommitted and
new files included. The CI job `sast` (`.github/workflows/sast.yml`, on every
pull request and every push to `main`, a 2 vCPU runner) runs it with `--all`,
which reads the whole set every time. A consumer repository runs
`pnpm exec mw-sast` the same way. No hook and no agent push gate runs it.

**The set read.** Every implementation file (`.js`, `.jsx`, `.ts`, `.tsx` and
their module variants) that git tracks or would add, except tests, fixtures,
stories, mocks, build output, generated trees, design mocks, migration
snapshots, seed data and `packages/db/src/schema.ts`. That file declares
tables and columns only, and three rules spend minutes each on it.

**Red.** Every finding of a copied rule is red, whatever its severity. Every
error in Opengrep's result is red, including a file and rule pair that ran
past the time limit, which Opengrep itself skips at exit 0. So are a target
the result does not report as scanned, a fetch that fails, a digest that
differs and a platform with no pinned asset. A fetch that meets an HTTP 5xx or
a network failure, a time-out included, is tried once more after 60 seconds,
and only the second failure is red: the release host's outages last seconds to
about two minutes, and the CI job fetches the binary on every run. Any other
refusal and a digest that differs are red at once, because a second attempt
cannot change them.

**Suppression.** A finding is suppressed only by a comment on its line or the
line above, of the form
`nosemgrep: <rule id> -- <reason> (YYYY-MM-DD)`: the rule, the reason and the
date it was decided. The comment is the record of a finding decided to be
false. When a fix is still to come, the GitHub issue that holds the work goes
before the date, as in `(#12, YYYY-MM-DD)`. The member switches Opengrep's own
suppression off, because the tool also accepts a bare `nosemgrep` that silences
every rule on the line. A suppression whose finding is fixed is deleted in the
fixing pull request, as in `.grype.yaml`.

**A false finding in a consumer.** When one of this tree's own rules reports a
false finding on a line of a consumer repository (ADR-0250), the consumer
answers with a suppression on the line. This tree's rule files never name a
consumer's functions as sanitizers, because that would bring another tree's
names into this one. A key in `harness.config.mjs` does not name them either.
A named sanitizer clears every call with that name. A consumer's method call
matches only a sanitizer written as that method on any object, `$X.name(...)`,
so the key would clear that method on every object. The key would then let a
consumer silence a rule widely without this tree's review. It would also move
the reason written beside each sanitizer out of the tree that holds the rules.
On 2026-12-14 the consumers had two such findings, both in matchwire-ee, so a
suppression on each line costs less than a new key.

**Required.** `sast` is a required check of the ruleset on `main` (ADR-0078).
GitHub's own auto-merge reads required checks alone (ADR-0007), so a red `sast`
outside that set would not stop it. Its runs are never cancelled (ADR-0189). The
workflow is in automerge's `workflow_run` list for the stacks.

**CodeQL.** `codeql.yml` runs on pull requests, on pushes to `main` and weekly.
Its job runs only while the repository is public and is skipped otherwise. It
is not a required check, but its name is in automerge's list, because the gate
for a stack reads every check on a head. Its runs are never cancelled, for the
same reason as those of `sast` (ADR-0189).

**Pin updates.** Renovate tracks the version in `sast.mjs`. Its pull request
moves the version alone, so `sast` refuses the new binary until the four
digests are copied from the release's assets into the same pull request.

## Alternatives considered

- **CodeQL only.** It needs a public repository or GitHub Advanced Security;
  while private it ran nothing.
- **Semgrep CE.** The same rules, but about twenty times slower to start, too
  slow for a step of `pnpm check`.
- **`semgrep/semgrep-rules`.** Its licence is not OSS, and it found nothing
  real in this tree.
- **Fetching the rules on every run.** Unpinned bytes and a network read on
  every run; the copied rules move with the harness release instead.
- **CI only.** A finding then surfaces after the push, and each fix costs one
  more round trip.
- **A commit or push hook.** A wait on every commit or push.
- **The whole set in `pnpm check`.** Over three minutes on a loaded machine. The
  maintainer chose the changed files for `pnpm check` and the whole set for
  CI, accepting that a change can be green locally and red in CI.
- **Opengrep's default time limit, with skipped pairs as a warning.** A skipped
  pair cannot be told from a pair with no finding, and which pairs are
  skipped depends on the machine's load.

## Consequences

- The checkout and harness package keep the licence headers on the rules.
  Under `sast-rules/`, `LICENSE-MIT` covers the MIT rules. Two texts cover
  the LGPL rules: `rules/lgpl/COPYING.LESSER` (LGPL-3.0) and
  `rules/lgpl/COPYING` (GPL-3.0). Keep these names. If a nested file in
  `files` is named `LICENSE`, `pnpm pack` can treat it as the package's own
  licence and omit the root AGPL-3.0 `LICENSE` from the tarball.
- A machine without the binary fetches it once into
  `$XDG_CACHE_HOME/matchwire/opengrep/<version>/` (else under `~/.cache`),
  outside every checkout; this is the one fetch `pnpm check` makes.
- matchwire-ee is the private repository that needs SAST; it calls the same
  member. matchwire-site and matchwire-infra do not run it.
- Two end conditions, each with its reader. Thirty days after the first
  CodeQL run on `main`, the maintainer compares the `sast` findings with
  CodeQL's and decides whether to drop one. On every pull request that moves
  the Opengrep pin, whoever carries that pull request (0209) reads the count of suppressions: over
  twelve goes to the maintainer, and when `sast` stopped no real finding since
  the previous pin while false-positive suppressions grew, it files an issue
  to drop rules or the job. The same reading covers this tree's own rules: one
  that stopped no real finding while its suppressions grew is dropped the same
  way.
- SCA (dependency CVEs) stays with Renovate and Grype (ADR-0006, ADR-0040).
