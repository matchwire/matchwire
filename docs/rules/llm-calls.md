# LLM calls, their cache and enqueued jobs

- Pick a Claude model by its logical role with `modelFor(role)` from
  `@matchwire/agent` (`fast` or `reasoning`), never by a hard-coded
  id, so that one place moves a role to another model. `MW_MODEL_<ROLE>`
  overrides a role (ADR-0018).
- Use the provider's prompt caching for repeated prefixes (ADR-0018).
- Never cache search or match results. Serving them from a cache skips
  the impression write (ADR-0072).
- Record every LLM attempt in the service-wide daily spend ledger
  (`spendLlmAttempt` in `@matchwire/db`) — the worker's calls and every call
  that a person's or a staff member's action starts. The ledger observes
  volume and never stops a call (ADR-0199).
- Give every enqueued job its band's priority constant (`JOB_PRIORITY`), so
  that delivery runs before reaction, reaction before sweeps and sweeps
  before maintenance (ADR-0199).
