# 0095 — Provider gaps in Railway IaC are reconciled by a deterministic post-apply CI step

Status: Accepted (2026-07-04)

## Context

Railway hosting is provisioned through the community Terraform provider
(`terraform-community-providers/railway`, ADR-0047), and the standing rule is
that persistent Railway configuration is IaC-declared — the dashboard is
observation-only. The domain provider cannot express one required setting.
`railway_service_domain` has no `target_port` attribute, and worse, its
create/update calls always send `targetPort: 0`, actively clobbering any port
set out of band. Port-0 domains break Railway PR environments — the cloned
staged changes fail validation ("Invalid target port") and never deploy — so
"wait for upstream" leaves a core dev workflow broken, while "fix it in the
dashboard" both violates the IaC rule and gets re-clobbered by the provider on
the next domain update. A second, related gap: the provider exposes no
healthcheck/restart configuration for image-sourced services, so SRH's silent
first-boot wedge (lazy Redis pools that never self-heal after racing Valkey's
private DNS at environment bring-up) also has no declarative fix.

## Decision

When the Railway provider cannot express a needed setting, reconcile it with a
deterministic post-apply step in the infra apply workflow
(matchwire-infra `apply.yml`), holding it to the same standards as the IaC it
patches:

- **Declared in code**: the desired values (currently the domain target
  ports — web and backend both 8080) live next to the step in the workflow,
  the single place to update; nothing is ever read from or set via the
  dashboard. Ground truth for a declared port is the **live process
  binding**, not image metadata: Railway injects `PORT=8080` into any
  service that defines no PORT variable and that injection overrides the
  image ENV (the first pin used `docker/Dockerfile`'s `ENV PORT=3000` and
  502'd the web tier — the process was on 8080).
- **Deterministic**: plain curl + jq against Railway's GraphQL API with the
  existing CI `RAILWAY_TOKEN` — no agent or MCP in the deploy path (same
  posture as the deployment probes).
- **Idempotent and convergent**: already-correct state is a logged no-op;
  the step runs after every apply because the provider re-clobbers on any
  future resource update. Non-zero mismatches are converged to the declared
  map with a loud warning annotation — a warn-only path could never correct
  a wrong value the step itself once wrote (the web-3000 incident above).
- **Fail-loud**: any API error fails the workflow; a silent skip would recreate
  the invisible breakage this exists to fix.
- **Structured signals only**: the same step carries the SRH first-boot
  redeploy, keyed on the service's GraphQL `createdAt` versus a recorded
  apply-start timestamp ("this apply created it") — never text-parsing apply
  logs.

Retirement path: each reconciliation exists only while its upstream gap does.
The domain-port gap is filed as
[terraform-provider-railway#81](https://github.com/terraform-community-providers/terraform-provider-railway/issues/81);
when the provider ships `target_port`, the attribute moves into
`modules/matchwire-stack` and the pinner is deleted (or briefly kept as a
guard while the fleet converges).

Boundary: this pattern is scoped to gaps in the Railway provider. Generalising
it — other providers, or reconciling things a provider _can_ express — is a
new decision that revisits this ADR, not a silent extension; a growing pile of
post-apply patches is a signal to fix providers or change them, not to grow a
shadow-IaC layer.

## Alternatives considered

- **Wait for upstream (issue/PR only)** — leaves PR environments requiring a
  manual dashboard rescue per PR for an unbounded time, and each provider
  update re-breaks the manual fix; the issue is filed, but not waited on.
- **Tofu-native workarounds** (an `http` data-source mutation or a
  provisioner) — runs a write inside plan/apply semantics that tofu cannot
  track or diff; strictly worse than an explicit step that lives in the workflow.
- **Dashboard runbook** — violates the IaC rule for _persistent_ config,
  doesn't survive provider re-clobbering, and depends on a human noticing a
  failure mode that is silent by nature.
- **Forking the provider** — a maintenance burden far exceeding two GraphQL
  calls in CI; contribution upstream is the cheaper long-term path.

## Consequences

- PR environments deploy hands-off again and a fresh environment bring-up
  converges to a working cache without dashboard intervention.
- The workflow, not the state file, now owns two Railway settings; the module
  comment and the infra README runbook point at this ADR so the ownership is
  discoverable, and drift detection does not cover them (acceptable: the step
  self-heals after every apply).
- Each future provider gap gets a documented home with the same standards —
  and an explicit boundary against this becoming a general escape hatch.
- Follow-up: when upstream #81 ships, delete the pinner and declare
  `target_port` in the module (tracked on the issue and in the module
  comment).
