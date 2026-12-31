# @matchwire/prompts

[Packages](../README.md) · [LLM runtime](../agent/README.md) · [Quality evals](../evals/README.md)

Git-versioned prompt templates with typed variables. This package renders text;
it does not call a model, resolve permissions, or perform domain writes.

[src/index.ts](src/index.ts) exports the task-specific templates and variable
types. [src/render.ts](src/render.ts) provides the shared renderer:

```ts
import { renderPrompt } from "@matchwire/prompts";

const text = renderPrompt("Summarize these facts: {{facts}}", {
  facts: "Maintained a Kubernetes platform for three years.",
});
```

A referenced variable that is missing throws instead of silently becoming
blank. Keep model-output contracts aligned with callers in `@matchwire/agent`
and the golden datasets in `@matchwire/evals`.

The [product canon](../../docs/product-canon.md) governs what the model may be
asked to do: private summaries and drafts, with decisions about matching,
ranking, disclosure, and actions toward another party reserved to the parties.

## Validate

```bash
pnpm turbo run build --filter=@matchwire/prompts
pnpm --filter @matchwire/prompts test
pnpm --filter @matchwire/prompts typecheck
pnpm --filter @matchwire/prompts mutate
```

`mutate` runs StrykerJS locally and in the shared PR mutation job, which measures
this package only when the PR diff reaches it — a file its sandbox copies, an
external dependency, or the shared Vitest floor, as decided by
`scripts/mutation-affected.mjs`. Its sandbox starts
at the repository root so the package can use the shared Vitest configuration;
tests and mutation targets stay scoped to this package. Reports remain under
`packages/prompts/reports/mutation/` (HTML and JSON); CI keeps both successful
and failed measurements for seven days. Mutation measures substitution, missing
inputs, branch selection, sentinels and shared heading vocabularies. Narrow
Stryker comments exclude model-only prose chunks from the score, regardless of
whether their deletion previously survived; input-bearing strings and executable
composition remain measured ([target policy](../../docs/decisions/0045-testing-ai-generated-code.md)). Live output quality
is checked through the [eval workflow](../evals/README.md), separately from
template unit tests.
