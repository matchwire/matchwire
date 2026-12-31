# 0060 — CI workflow hygiene: zizmor + actionlint gate and a DCO check

Status: Accepted (2026-07-01)

## Context

GitHub Actions workflows are code that runs with repository credentials, and in
this AI-driven repo they are written and edited by agents at a pace no human
review keeps up with. Workflow bugs are their own supply-chain class — excessive
default permissions, checkout credentials persisted into later steps, template
injection via `${{ }}` expansion into `run:` scripts, and unpinned or mislabeled
action refs. ADR-0040 sets the supply-chain principles (SHA-pinned actions,
SBOM, signing); dedicated workflow lint is the executable enforcement layer.
Separately, ADR-0005 requires DCO sign-off (`git commit -s`) on every human
commit. No local hook checks the sign-off, and a local hook is no server-side
boundary anyway, so CI must verify the sign-off independently.

## Decision

Add a **Workflow lint** CI gate (`.github/workflows/workflow-lint.yml`, runs on
changes under `.github/workflows/**` and the linter configs) with two jobs, plus
a **DCO** gate on every PR:

- **zizmor** (via `zizmorcore/zizmor-action`, SHA-pinned; binary version
  pinned) audits the workflows for security footguns at the default persona;
  any finding fails. zizmor is the de facto standard workflow auditor in 2026 —
  a Trail of Bits-audited, actively maintained Rust tool with online audits
  (e.g. hash-pin comments that drift from the tag they claim). SARIF upload is
  disabled — code scanning is unavailable on this plan — so findings surface as
  plain annotations. Accepted findings live in `.github/zizmor.yml` with a
  written justification each (e.g. `workflow_run` triggers that never execute
  PR code).
- **A second zizmor step** runs one audit, `secrets-outside-env`: it fails when
  a job reads a secret and names no environment. zizmor reports this audit only
  at its `auditor` persona, where other audits report findings that the gate
  does not ask for. So the step has its own configuration,
  `.github/zizmor-secrets.yml`, which disables every other audit. Ignoring those
  findings in `.github/zizmor.yml` would also hide them at the default persona.
  The step runs only when that file exists, so a calling repository turns it on
  by adding the file, and no pin update turns a caller red. Such a job entered
  this repository twice, and no check on either pull request was red.
- **actionlint** validates workflow syntax, expressions, runner labels (config
  in `.github/actionlint.yaml`) and shell steps via shellcheck. The gate
  downloads the pinned release binary and verifies its SHA256 checksum before
  executing it — no third-party action involved.
- **DCO check** (`.github/workflows/dco.yml`): a `gh api` + jq step fails a PR
  when any commit lacks a `Signed-off-by:` line. It exempts only commits whose
  GitHub account login ends in `[bot]` (Renovate, github-actions), which are
  never DCO-signed, and only on a pull request whose head branch is in the
  repository that runs the check. Only someone who can push there, or an app
  the maintainer installed, opens such a pull request; a fork can write a bot's
  noreply address into a commit, and GitHub links that commit to the bot's
  account. So on a pull request from a fork, or one whose fork was deleted,
  every commit must carry the line, and the person who writes it certifies the
  commit whatever account its author field names. A commit whose email links
  to no GitHub account must carry the line whatever its git author name says.
  release-please runs as a GitHub App, so its release commit is exempt like any
  bot's (ADR-0041). Minimal token
  permissions (`contents: read`, `pull-requests: read`).

## Alternatives considered

- **Rely on manual / AI review of workflow changes** — rejected: it is what
  allowed the audited findings (missing `permissions:` blocks, persisted
  checkout credentials, a template-injection vector) to accumulate; a
  deterministic linter catches these mechanically and on every change.
- **`rhysd/actionlint` GitHub Action** — rejected: `rhysd/*` is not on the
  **repo-level** Actions allowlist (`allowed_actions = "selected"` +
  `patterns_allowed`, IaC'd in matchwire-infra `github-repos.tf`); the
  org-level policy is allow-all + SHA-pin-required, so the repo policy is the
  binding one. Independently, the checksum-verified
  release binary gives stronger integrity than even a SHA-pinned action ref,
  which still fetches and runs third-party repo content at run time.
- **actionlint alone (no zizmor)** — rejected: actionlint checks correctness
  (syntax, expressions, shellcheck), not security posture; permissions,
  credential persistence and injection audits are zizmor's domain. The two
  overlap almost nowhere, so both run.
- **DCO via commitlint rule or app** — rejected: enabling commitlint's
  `signed-off-by` rule only guards machines with hooks installed, and the DCO
  GitHub App needs installation surface we do not want on this plan; a
  20-line `gh api` check inside our own CI is auditable and dependency-free.
- **Exempt a fixed list of bot logins (`renovate[bot]`, `github-actions[bot]`)
  on every pull request** — rejected: it closes the path of a self-made app,
  but GitHub links a commit that writes a listed bot's noreply address to that
  bot's account, so a fork still passes with it; and every new bot means an
  edit to the list.
- **Exempt a bot commit only when GitHub verified its signature** — rejected: a
  commit forged with local git fails the check, but a self-made app that
  creates commits through the API gets them verified, so that path stays open;
  and the CLA gate (ADR-0090) has no input that reads the verification.

## Consequences

- Workflow edits get the same mechanical gating as source code; the same
  linters run locally (`zizmor .github/`, `actionlint`) so agents can fix
  findings before pushing. Suppressions are visible and justified in
  `.github/zizmor.yml`, not scattered.
- `secrets-outside-env` has limits. It skips every workflow with a
  `workflow_call` trigger, and every job that calls a reusable workflow and
  passes it a secret. It does not read a workflow's `env` or a composite
  action. It cannot tell whether a job names the right environment, and it
  accepts a secret in the `env` of a whole job that names one. Review holds
  those (ADR-0209). `zizmor` is not a required check, so a red one does not by
  itself stop auto-merge.
- The second step ends when zizmor reports `secrets-outside-env` at its default
  persona. Whoever carries that zizmor update deletes the step and its file, and
  moves any `allow` list to `.github/zizmor.yml`.
- On a calling repository's pull request zizmor runs without its online audits
  (`impostor-commit`, `known-vulnerable-actions`, `ref-confusion`,
  `ref-version-mismatch`, `stale-action-refs`). Those audits need a token that
  reads this repository's tags, and a pull request
  hands no secret to a step that runs dependency code (ADR-0209). The five run
  on the caller's push to `main` and on a manual run, which are handed the
  token. A caller whose job token can read the tags, as with a public
  repository, passes no token, and the five run on its pull requests too.
- zizmor's online audits fail when an upstream moving major tag (e.g. `v1`)
  advances past a pinned SHA whose comment cites it — the cure is exact-version
  pin comments (`# v1.0.159`), which this repo now uses where that occurred.
- Unsigned human commits are rejected in CI. Renovate (ADR-0006) passes
  through the bot-login exemption, which its pull requests reach because their
  head branches are in this repository; on a pull request from a fork an
  unsigned commit is rejected whatever account it names. release-please
  (ADR-0041) passes through the same exemption.
- A merge commit on the head branch is a commit of the pull request and needs
  the line too. `ship-issue` brings `main` into a branch that is already on
  origin with `git merge --signoff origin/main`, so no pushed commit is
  rewritten. Measured with git 2.50.1 on 2026-12-28: a merge without a conflict
  carried the line; after a conflict, `git merge --continue` wrote a merge
  commit without it and `git commit -s` wrote one with it.
- Two pinned tool versions (zizmor, actionlint + its checksum) must be bumped
  by hand or by Renovate regex rules — a deliberate trade for reproducible
  gates, matching how betterleaks is pinned (ADR-0038).
- matchwire-infra adopts the same gates (its workflows are production IaC
  rails), keeping the two repos' CI hygiene identical.
