# 0005 — Commit conventions: Conventional Commits, commitlint, DCO

Status: Accepted (2026-06-23)

## Context

We want a machine-readable commit history that drives changelogs and release
automation, plus an explicit inbound-licensing trail for an
AGPL-3.0 project.

## Decision

- **Conventional Commits**, validated by **commitlint** using the default
  `@commitlint/config-conventional` ruleset (no custom rules).
- Validation judges the subject that lands on `main`. `main` takes squash
  merges only, so that subject is the pull request's title with ` (#<pr>)`
  appended, and the `PR title` workflow (`.github/workflows/pr-title.yml`)
  runs commitlint over exactly that string. The subjects of commits inside a
  branch are not validated: the squash discards them.
- **lefthook** is the repo's git-hook runner, for the pre-commit hooks (lint,
  format, secret scan); `lefthook install` is wired into the `prepare` script
  so the hooks activate on `pnpm install`.
- **DCO sign-off** (`git commit -s`) on every commit, as the per-commit
  provenance trail.
- **A license-grant CLA**, Documenso-style — the contributor keeps copyright
  and grants the project a broad, sublicensable license, which keeps the open-core dual
  licensing (ADR-0037: AGPL core + a commercial edition in a private repository) workable without
  copyright assignment. This is locked while the contributor set is small because
  retroactive CLA collection needs every past contributor's consent
  (the licensing analysis: Mozilla's relicensing took five years). DCO stays alongside
  the CLA. The CLA text and PR gate are specified in ADR-0090;
  lawyer review of the text remains an OSS-launch gate.

## Rationale

- **commitlint + the conventional preset** is the de-facto default and needs no
  tuning — exactly what a solo project wants.
- **Judging the title, not each commit**: the title is the one subject
  release-please reads, and a check in CI also covers the server-side squash
  that no local hook sees. A `commit-msg` hook would judge only subjects the
  squash throws away, and would add a second instrument for the same rule.
- **lefthook** (Go, parallel, no Node dependency in the hook path) gives one hook
  runner across a polyglot repo. Husky (Node-centric) and prek (a Python
  pre-commit reimplementation) were the alternatives; lefthook was preferred for
  polyglot uniformity.
- **DCO + license-grant CLA**: DCO alone only attests the contributor's right
  to submit — it does not grant the sublicensing rights a commercial edition
  needs from core contributions it builds on. A license-grant CLA (vs
  copyright assignment) keeps contributor ownership, which keeps the
  contribution friction lower than copyright assignment.

## Consequences

- A pull request whose title is not a Conventional Commits header turns its
  `commitlint` row red, and that pull request does not merge until the title
  is fixed with `gh pr edit --title` (ADR-0007).
- The server-side DCO check (ADR-0060) rejects unsigned human commits.
- Release tooling (release-please, ADR-0041) derives versions and changelogs from
  this history.
- The in-repo CLA text and gate (ADR-0090) collect the broad license grant while
  preserving contributor copyright and the promise-back to an OSI license.
