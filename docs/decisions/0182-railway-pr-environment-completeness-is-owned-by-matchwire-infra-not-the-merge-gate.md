# 0182 — Railway PR-environment completeness is owned by matchwire-infra, not the merge gate

Status: Accepted (2026-08-17, revised 2026-12-21)

## Context

Railway creates a PR preview environment by cloning the dev base, and the clone
is not guaranteed complete. Two failure modes are measured. PR #2490 produced
an environment missing the `worker` service outright. A measured clone
had twelve variables, all `RAILWAY_*` — no `DATABASE_URL`, no `PGDATA`,
no `POSTGRES_PASSWORD` — so the services existed but could not reach a
database. Railway reports neither: nothing fails at clone time, and the loss
surfaces later as a failed deploy, or as a lane that passes while the preview
serves nothing.

Two natural-looking homes for the fix were already closed off.

**The merge gate cannot judge this.** ADR-0007 records that Railway is not a
required ruleset context, and the measurements showed why GitHub cannot
decide it either. An absent deploy commit status has two readings — the
service is missing, or Focused PR Environments legitimately skipped a deploy —
and one of the fifteen PRs sampled carried zero statuses while being healthy.
A gate built on that signal blocks good PRs and passes broken ones.

**The detection cannot live in the app repository.** It needs an account-scoped
Railway credential, and ADR-0035 keeps that out of the app repo. ADR-0007's
Consequences already record the decision approved when the preview
investigation shipped. Detection belongs in matchwire-infra. This
ADR is the standing record of the decision itself, which lives in the app repo's
ADR set because Railway hosting is app-coupled (matchwire-infra's
`docs/decisions/README.md` reserves its own ADRs for IaC-mechanism decisions).

The remaining question was what a completeness check compares against. Railway
exposes no completeness signal, and a baseline inferred from an observed
environment always agrees with what it observed, so it detects nothing.

## Decision

PR-environment completeness is owned by matchwire-infra, as a
deterministic detect / sweep tool built on the account token that repository
already holds. The merge gate does not judge it, and nothing repairs an
incomplete environment after the fact: Railway never clones one again — not on
a push, a ready-for-review, a reopen, or after the environment is deleted
(probed 2026-10-03). Completeness is therefore protected where it is decided,
when the PR opens: Railway clones a whole environment for a PR opened on the
default branch, and stacked layers open there before being retargeted
(ADR-0150).

- **The baseline is declared in code, in one place, and pinned by
  identity.** A complete dev clone is a named set of services, each with the
  credential keys it requires. That set is derived from the IaC that
  creates those services and never from a live environment, since a baseline
  inferred from an observation agrees with it by construction. It is
  pinned against its single declaration rather than against a count, because a
  count is satisfied by the wrong set of the right size (see also
  ADR-0180 and PR #2520).
- **Credential values are never read out.** A completeness check needs to know
  whether a key is present and non-empty, never what it holds. Values are
  discarded at the boundary that reads them, so that keeping secrets out of the
  output is a structural property rather than a standing obligation on every
  later edit to the print statements.
- **The blast radius is contained in code, not in the credential.** Every path,
  reading or mutating, asserts that the resolved project is the dev project,
  and refuses without issuing anything further when it is not.
- **The scheduled run deletes only on explicit evidence.** The daily sweep
  deletes in the run that finds. It removes two things: the environment of a
  PR that GitHub answers as closed, with a closing time more than 60 minutes
  old, and a deployment that still runs in an environment Railway deleted more
  than 60 minutes ago. On an answer that it cannot read, or one that lacks
  this evidence, the run deletes no environment and ends red: a broken
  PR-state query fails in the direction of deleting a _live_ preview
  environment, which Railway will not bring back. After deleting, the run
  reads the environments again and ends red on any that are still listed.
- **An unreadable answer is a failure, not an empty result.** In the tool, an
  absent credential, an enumeration of zero environments and an API error each
  fail loudly; the scheduled run without its secrets skips the step and says
  so in a notice. A silent green cannot distinguish "nothing to find" from "we
  never looked".

## Alternatives considered

- **Promote Railway to a required ruleset context.** Rejected in ADR-0007's
  Alternatives, on the grounds that it presupposes reliable environment
  creation. It becomes reconsiderable once completeness is actually enforced —
  which is the point of this decision, not a substitute for it.
- **Detect from the GitHub side by counting deploy commit statuses.** The
  measurements above ruled this out. A missing status has two explanations.
- **Repair in place** — create the missing services, volumes and variable
  wiring. The estimate covered sixteen services across four environments plus
  volume and reference-variable rewiring, for an environment the PR's next
  layer would open broken again. Preventing the incomplete clone costs one
  ordering rule at PR creation.
- **Delete the environment and let Railway clone it again.** Rejected by
  measurement: a deleted PR environment stays gone for the life of the PR.
- **Declare PR environments in tofu.** They are ephemeral objects Railway
  creates on its own schedule; declaring them makes every apply fight the
  provider. The existing posture — IaC owns the _toggle_, not the instances —
  stays.
- **Take the baseline from tofu outputs instead of a code declaration.**
  Rejected: the dev outputs expose five service ids and omit three of the eight
  services, so they would have to be widened first — and widening them creates
  a second path by which the baseline moves silently when a service is renamed
  on the Railway side. A declaration that must be edited deliberately is the
  property worth keeping.
- **Keep deletion as an operator's step after a scheduled report.** This was
  the first form of this decision. The operator's command did not delete what
  the report listed. It repeated the same enumeration and the same queries, so
  the person in between added delay and no safety. Once the maintainer kept
  secrets off the operator's machine, nobody could run the step at all.
- **Put the tooling in the app repository, as the original request suggested.**
  Requires the dev Railway token in the app repo, against ADR-0035 and
  ADR-0007. The issue's wording constrained the _shape_ — a script plus tests
  behind a `just` recipe — not the repository, and matchwire-infra could carry
  that shape.

## Consequences

- Railway PR-environment completeness gains one responsible repository and one baseline, and the
  merge gate keeps not judging it. ADR-0007's open remainder — that the PR lane
  never observes container startup — is unchanged by this decision; closing it
  is a separate unit, and one this decision gives something to build on.
- The baseline becomes a maintenance obligation: adding a service to the dev
  environment means adding it to the baseline too, or a completeness check
  passes over its absence. An identity pin between the two is what makes that
  divergence loud, and paying that cost on every service change is deliberate.
- Orphaned environments, and deployments that outlive their environment, are
  removed by the daily run that finds them. A red run no longer means that an
  orphan waits for a person. It means that the run could not delete something,
  could not read an answer, or lacked the evidence to delete. The cost that
  remains is a wait: an orphaned environment lives at least 60 minutes past
  the close of its PR, and until the next daily run.
- The original question was "does PR-close teardown work?" It does not
  (six survivors, the oldest merged 2026-07-17). This decision does not repair
  teardown; it stops depending on it.
- The implementation lives in matchwire-infra: `scripts/railway-preview.mjs`,
  with a `detect` verb that only reads and a `sweep` verb. The daily
  `railway-preview-sweep.yml` run is the only caller that passes `--apply` to
  `sweep`. Starting that workflow by hand is the way to run the sweep at
  another time. matchwire-infra's README says how each verb is started.
