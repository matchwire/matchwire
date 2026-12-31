# 0144 — Model and effort selection is written policy: per-role binding constraints, pay for signal not noise, and the eval gate arbitrates upgrades

Status: Accepted (2026-08-01)

## Context

ADR-0018 routes every model call through two logical roles (`fast`,
`reasoning`) so that concrete model ids live in one seam. It does not say how
the concrete model and effort behind each role are chosen, so every vendor
release reopens the assignment as an ad-hoc debate. Vendor guidance alone is
generic and shifts with each launch; third-party intelligence indices measure
neither our domain nor our prompts; and effort tiers price capability on a
curve where the top steps often differ by less than the measurement noise of
the published benchmarks.

## Decision

Role→model+effort assignments are derived from written rules, not per-release
judgment calls. The concrete ids and effort levels themselves live in the
routing seam and its tests (ADR-0018), never in this document.

**1. Each role declares its binding constraint, which decides what is
optimized:**

- `fast` is the production bulk path: cost×latency binds. Choose the cheapest
  tier whose quality clears the eval gate. Effort stays unset when the tier's
  model does not support it.
- `reasoning` is the arbiter tier (eval grading, deep judgment): quality
  binds, because its output quality bounds the reliability of the eval gate
  itself, and its call volume keeps absolute spend immaterial.

**2. Pay for signal, not noise.** Walk the effort curve upward and buy each
step whose published capability gain is outside measurement noise; stop at the
knee. Never pay real tokens for a difference within noise, and never trade
away a real difference to save a cost that the role's volume makes
immaterial. Treat single-point index differences as noise unless replicated.

**3. Same-price dominance flips the default to upgrading.** When a new model
at the same tier price meets or exceeds the incumbent across the effort
curve, the burden of proof is on staying, not on moving.

**4. Indices are priors; the eval gate is the arbiter.** Third-party
intelligence indices rank candidates and locate the knee of the effort curve.
The final decision is the repository's own prompt quality gate (ADR-0019): an
upgrade swaps ids in the seam and must pass the gate, and a regression there
vetoes any index ranking. The gate generates with the role and the call shape
the product's code uses, so it arbitrates that role's upgrades, and the grading
role is still bought for quality upfront under rule 1.

## Alternatives considered

- **Adopt vendor recommendations as-is** — workload-blind, marketing-adjacent,
  and re-litigated every release; this is the status quo the policy replaces.
- **Cheapest-that-passes-evals for every role** — correct for volume-bound
  roles, circular for `reasoning`: the gate cannot cheaply detect its own
  grader degrading, so the grader's quality must be bought upfront.
- **Always-max for the quality-bound role** — pays real tokens for
  within-noise differences and risks overthinking; the knee rule captures all
  demonstrated capability at lower spend.
- **Move selection into a gateway config (ADR-0018 Phase 2)** — relocates the
  knob without deciding its value; orthogonal to this policy.

## Consequences

- Model upgrades become mechanical: index check → seam swap → eval gate →
  merge, with disagreements resolved against written criteria instead of
  chat-thread relitigation.
- The policy names no concrete models, prices, or scores; those change per
  release and live in the seam, its tests, and the upgrade PR's description.
- Judging "noise" still requires care: published indices rarely ship
  confidence intervals, so replication (multiple benchmarks or repeated runs)
  is the bar for treating a small gap as real.
- If `reasoning` ever enters the production request path, its binding
  constraint changes to include volume cost, and the assignment must be
  re-derived under rule 2 with the eval gate deciding any step down.
