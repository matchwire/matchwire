# @matchwire/agent

[Packages](../README.md) · [Prompts](../prompts/README.md) · [Evals](../evals/README.md)

Internal LLM utilities built on the AI SDK: model routing,
structured extraction, and private drafts. The package name is historical;
it is not the candidate's or employer's MCP-connected representative AI.

## Main seams

- [src/model.ts](src/model.ts): `modelFor(role)` and `modelIdFor(role)` for
  `fast` and `reasoning`. Use roles at call sites, not provider model IDs.
  The model it returns names what the provider answered to a failed attempt:
  one `model_call_failed { cause, role }` log line and, when the call carries
  `telemetrySettings()`, the same word on the attempt's span
  (`@matchwire/observability/provider-failure`). An attempt the provider
  refused for good (`provider_rejected`) is also reported there, by word and
  role, to the process's error tracker (ADR-0168). The error reaches the
  caller unchanged.
- [src/structured-output-seams.ts](src/structured-output-seams.ts): structured
  output seam registry and live schema-smoke coverage.
- [src/llm-failure.ts](src/llm-failure.ts): typed failure classification, and
  `providerFailureWord` — the closed word for what a provider answered.
- [src/index.ts](src/index.ts): exported drafting and extraction functions.

Current model calls use `ANTHROPIC_API_KEY`. Override logical roles with
`MW_MODEL_FAST` or `MW_MODEL_REASONING`. Never cache search or
match result sets.

The [product canon](../../docs/product-canon.md) permits summaries and drafts
read privately by their owner, and excludes LLM decisions that drive matching,
ranking, disclosure, or actions toward another party.

## Validate

```bash
pnpm turbo run build --filter=@matchwire/agent
pnpm --filter @matchwire/agent test
pnpm --filter @matchwire/agent typecheck
```

`pnpm --filter @matchwire/agent smoke:live` calls the real provider and requires
configured credentials. Run it deliberately when checking provider/schema
compatibility; it is not a substitute for deterministic tests or output-quality
[evals](../evals/README.md).
