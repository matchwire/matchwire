# 0057 — AI runtime verification and end-to-end testing strategy

Status: Accepted (2026-07-01, revised 2026-07-20)

## Context

ADR-0045 hardens _unit-level_ correctness (spec-derived, property, mutation) and
ADR-0056 gives real-database isolation, but neither confirms that the running app
behaves correctly through a browser against the **real external stack**: TEI
(ADR-0024), S3-compatible object storage (ADR-0050), Langfuse (ADR-0020), and MCP-over-HTTP (ADR-0048).
The execution loop (ADR-0054) also wants an agent to _see_ that a change works — the
way a human would look — before it judges its own work. These are two different needs:
**interactive developer verification** during a unit, and an **unattended,
reproducible gate** in CI. Conflating them produces either a flaky CI gate that needs
a human session, or a "gate" that never actually drives a browser.

## Decision

Two **distinct, callable (not always-on)** runtime checks:

- **AI browser verification — `verify`** (authored in `agents/`, ADR-0053). An agent
  drives a **real browser** to confirm behavior the way a human would, capturing
  **screenshot / GIF evidence** that a **builder ≠ judge** subagent (ADR-0054)
  evaluates against the acceptance criteria. Per-agent adapter, keyed on the
  **execution environment**: Claude → **Claude in Chrome** (headed, agent-driven,
  uses a human's real browser/session, best when a human machine is in the loop) —
  this is the **default during development and does not require the human to ask each
  time**; Codex → its own real-Chrome/browser control; Gemini CLI and runtimes
  without a native real-browser adapter → **Playwright MCP**. `verify` is **interactive developer
  verification, not an unattended gate**.
- **End-to-end suite (Playwright) — the unattended, reproducible gate,** run via
  **`just test-e2e`** (ADR-0056). It drives **browser → app** and exercises the
  **real external dependencies**: TEI, S3-compatible object storage, Langfuse, and **MCP-over-HTTP
  through a real StreamableHTTP client** plus MCP conformance; REST via
  **supertest + black-box**. It **shares the migrated-template DB harness**
  (ADR-0056) for isolation, and Playwright's `webServer` **starts-or-reuses** the
  app against the infra/inference stack brought up by ADR-0055. **Headless
  Playwright is the CI gate** because Claude in Chrome cannot run unattended.

**MCP is checked at two layers:** in-process contract via
`InMemoryTransport.createLinkedPair()` (the official SDK, ADR-0014) in the
integration suite (ADR-0056), and **black-box e2e** here.

- **Start minimal and grow.** The suite begins with the smallest real check — the app
  boots and a route renders — which is enough to **establish and prove the harness**
  (infra up via `just up` (ADR-0055) → app start/reuse → browser drive → real-DOM assert
  → evidence capture), not to test rich UI. Concrete assertions live in the tests, which
  track the UI; they are not pinned in this ADR. Splitting a fast subset from a full
  suite is deferred until the suite is large enough to warrant it.
- **Cadence:** run the full E2E suite and fixed MCP/UI journey on every PR
  revision, including each native stack layer, and on `workflow_dispatch`.
  Require both contexts through the server-side gate (ADR-0078), without
  schedule duplication or label/path exemptions. The one exemption is the
  release PR's head, which skips the full suite and keeps the fixed journey:
  its diff is required to be the version alone (ADR-0041). A run on a revision that a
  newer push to the same PR replaced is cancelled; a run on the latest
  revision always finishes, and a manually dispatched run is never cancelled
  (ADR-0189).
  Keep the one-way-door fixture chain's order: it runs as two columns, each on
  its own database, and each column keeps the order its projects had in the
  single chain. Interactive evidence is
  saved under **`artifacts/verify/<MW-id>/`**.

## Alternatives considered

- **Claude in Chrome as the CI gate.** Rejected: headed, needs a human session, and
  is non-reproducible unattended — the opposite of a gate.
- **Assertion-only e2e with no evidence.** Rejected: the judge (ADR-0054) needs to
  _see_ it — capture screenshots / GIFs, not just green assertions.
- **Mocking external APIs in e2e.** Rejected: e2e's job is the **real stack**; the
  in-process contract layer (ADR-0056) already covers isolated boundaries.
- **Deferring the e2e harness until there is substantial UI.** Rejected: establishing
  and proving the harness early de-risks the pipeline and lets the suite grow with the
  product, instead of retrofitting test infrastructure onto accumulated UI.
- **One browser tool for all agents.** Rejected: interactive verification should
  use each runtime's real-browser control when it has one, with Playwright MCP as
  the portable adapter for runtimes that do not.

## Consequences

- A **`verify` command in `agents/`** (generated per ADR-0053), **Playwright + an
  `apps/web-e2e` project**, and an **`artifacts/` directory** for evidence.
- **`verify` is wired into `unit`** (ADR-0054) as a callable verification step.
- **Full E2E and fixed MCP/UI checks on every PR** (the release PR excepted from
  the first, above) detect regressions before merge. The standalone **`e2e.yml`** lane runs without repository secrets
  under `pull_request` read-only permissions and retains manual dispatch.
  Failures belong to the PR owner; no nightly alert or collector registration
  duplicates them. Both jobs consume runner time even when they overlap other
  checks; measure setup, test steps, queue time and PR wall time separately.
  CI runs the suite against the **prod server bundle** (`MW_E2E_WEB_SERVER=prod` — `build` + the app's own server),
  the SSR layer nothing before the tag-time deploy smoke exercised; local
  `just test-e2e` keeps the dev server. Retries are pinned to **0**
  unconditionally (the suite's serial chain — two columns, each
  serial on its own database — crosses one-way doors — org
  lifecycle and consent scenes; originally the organization-global scout
  quota, retired with ADR-0135 — so a retry replays inside an
  already-mutated world), with `trace: retain-on-failure` in CI as the
  diagnostic. The "fast e2e on PR" subset remains deferred until the suite
  warrants the split.
- Depends on **ADR-0055** (infra/inference Compose profiles brought up via `just up`,
  plus `webServer` app start-or-reuse) and **ADR-0056** (DB isolation and the
  `just test-e2e` recipe); DBOS system tables (ADR-0049) are handled by that reset.
- **Interactive real-browser verification is human-in-the-loop, never a CI
  gate** — the two checks stay deliberately separate on the "human machine
  present?" axis.
