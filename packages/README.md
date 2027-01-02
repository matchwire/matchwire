# Shared packages

[Project](../README.md) · [Apps](../apps/README.md) · [Development](../docs/development/README.md)

Use this map to find the package that owns a change. Run the examples and
checks from the repository root. Applications and tests use the workspace
packages, so you can change a library and its callers in the same checkout.

## Find the owning package

| Change                                                               | Package                                                                       |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Input/output types, enums, versioned contracts, standard projections | [schema](schema/README.md)                                                    |
| Domain transitions, disclosure, identity, persistence, migrations    | [db](db/README.md)                                                            |
| Indexing, search, matching calculations                              | [rag](rag/README.md)                                                          |
| An AI client's available tools, prompts, scopes, typed failures      | [mcp](mcp/README.md)                                                          |
| Internal LLM calls and model routing                                 | [agent](agent/README.md)                                                      |
| Prompt wording and typed variables                                   | [prompts](prompts/README.md)                                                  |
| Background tasks and recurring work                                  | [jobs](jobs/README.md)                                                        |
| Transactional email HTML                                             | [mail](mail/README.md)                                                        |
| SMS delivery and its limits                                          | [sms](sms/README.md)                                                          |
| Object storage and download URLs                                     | [storage](storage/README.md)                                                  |
| Source import OAuth and calendar free/busy                           | [connectors](connectors/README.md)                                            |
| Redis or request-rate helpers                                        | [cache](cache/README.md)                                                      |
| Tracing and PII scrubbing                                            | [observability](observability/README.md)                                      |
| Golden datasets and output-quality scoring                           | [evals](evals/README.md)                                                      |
| Verifiable credentials                                               | [vc](vc/README.md)                                                            |
| Core extension interfaces and loading                                | [edition](edition/README.md)                                                  |
| The shared harness scripts the loop, hooks and CI lanes run          | [harness](harness/README.md)                                                  |
| Commercial extension implementations                                 | `@matchwire/ee`, an npm package from the private repository, not in this tree |

## Follow the shared boundaries

`schema` defines data contracts; `db` owns domain operations. Web actions and MCP
tools call those operations, and database writes enqueue durable jobs in the
same transaction when needed. `jobs` provides task bodies; `apps/backend` hosts
the worker process. `agent` is the internal LLM library, not the person's
external representative AI.

Read the [product canon](../docs/product-canon.md) and
[domain conventions](../docs/domain-conventions.md) before product changes.
Use the canon to describe who can make each decision, even if the current
implementation still allows an older workflow.

The core must not import `@matchwire/ee`. It depends on `@matchwire/edition`
interfaces and loads configured extensions at boot.

## Build and test

Most packages expose `build`, `typecheck`, and `test` in their `package.json`.
Use Turborepo when dependencies also need building:

```bash
pnpm turbo run build --filter=@matchwire/mcp
pnpm --filter @matchwire/mcp test
```

`--filter=@matchwire/mcp^...` builds only its dependencies. Database integration
lanes read built exports and need fresh `dist` output; follow the
[DB prerequisites](db/README.md#integration-test-preconditions). Live model
evaluation is separate from deterministic unit tests.
