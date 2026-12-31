# Documentation

[Project overview](../README.md)

The [Community guide](../apps/docs/content/docs/en/index.mdx) introduces
matchwire's open core for internal job postings and community hiring.
Use the guides below to run, integrate or maintain it.

## Guides by task

### Use matchwire

- [Decide what to let your AI do](../apps/docs/content/docs/en/why-matchwire.mdx)
- [Check what a company can see and stop sharing a file](../apps/docs/content/docs/en/data-protection.mdx)
- [See why a job appears, disappears or returns](../apps/docs/content/docs/en/matching.mdx)
- [Try an application or proposal over MCP and find out why a request was refused](../apps/docs/content/docs/en/mcp-by-example.mdx)

### Work on the code

- [Follow a merged change and choose a skill for your AI](development/building-with-ai.md)
- [Trace a candidate’s interest from the web app or MCP to a chat](development/codebase-journey.md)
- [Choose a test for a reported failure](development/testing.md)
- [Trace button colours and keyboard focus as a candidate replies](design/system.md)

### Run an instance

- [Restore an instance, estimate capacity or diagnose a stalled queue](../docker/operations.md)

## Set up and integrate matchwire

| Task                                       | Guide                                                                                                          |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| Develop locally and explore sample data    | [Development](development/README.md)                                                                           |
| Build and run an instance                  | [Self-hosting](../docker/README.md)                                                                            |
| Connect a candidate's or staff member's AI | [MCP](../packages/mcp/README.md)                                                                               |
| Understand who does what                   | [Product canon](product-canon.md)                                                                              |
| Browse the user-facing manuals             | [Documentation site sources](../apps/docs/README.md)                                                           |
| Integrate notifications                    | [Person webhooks](../apps/docs/content/docs/en/person-webhooks.mdx); job webhooks are the commercial edition's |
| Integrate identity or an ATS               | [SSO](../apps/docs/content/docs/en/sso.mdx); the ATS integration is the commercial edition's                   |

## Work on the repository

| Question                                 | Source                                                                                     |
| ---------------------------------------- | ------------------------------------------------------------------------------------------ |
| Which app or package should I change?    | [Apps](../apps/README.md), [packages](../packages/README.md)                               |
| What are the contribution rules?         | [Contributing](../.github/CONTRIBUTING.md), [AGENTS.md](../AGENTS.md)                      |
| Which domain rules must remain true?     | [Domain conventions](domain-conventions.md)                                                |
| Why was a technical choice made?         | [Architecture decision records](decisions/README.md)                                       |
| Which document holds which rules?        | [Document kinds](#document-kinds), [surface rule files](rules/)                            |
| How are non-trivial changes specified?   | [Spec-driven development](spec-driven-development.md)                                      |
| Where are the tables and relationships?  | [Generated database reference](db/README.md)                                               |
| How do I translate UI copy?              | [i18n conventions](i18n.md), [glossary](i18n-glossary.md)                                  |
| How do I investigate model failures?     | [LLM operations](llm-ops-runbook.md), [observability](../packages/observability/README.md) |
| What happens to model-provider data?     | [Provider data terms](llm-provider-data-terms.md)                                          |
| Where are the logos and identity assets? | [Brand assets](brand/README.md)                                                            |

The product canon defines actors, flow, and authority. Research documents
record evidence and verification scope.

Maintainers can request [group-issues](../harness/.apm/skills/group-issues/SKILL.md)
to propose parent issues for small tasks that share one reviewable outcome,
or opt into it within the [execution loop](../harness/.apm/skills/loop-issues/references/LOOP.md)
with `loop-issues --group`.

## Document kinds

To change an existing procedure, find its owner in
[Operating documents and rule files](rules/operating-documents.md#find-the-file-to-edit).
To add a rule, use the [ordered questions below](#where-a-new-rule-goes).

### Which documents set rules?

| What do you need to know?                                 | Read                                                                                                  | When it applies                        |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | -------------------------------------- |
| Which conventions apply everywhere?                       | [AGENTS.md](../AGENTS.md)                                                                             | Every agent session                    |
| Who does what next?                                       | [LOOP.md](../harness/.apm/skills/loop-issues/references/LOOP.md), [skills](../harness/.apm/skills/)   | When carrying out the procedure        |
| Which instructions apply to this task or path?            | [Rule files](rules/)                                                                                  | Before starting that work              |
| Which product decisions and domain constraints must hold? | [Product canon](product-canon.md) and [domain conventions](domain-conventions.md)                     | Before changing product or domain code |
| How should a screen work?                                 | [Design guide](design/README.md) and [design decisions](design/decisions.md)                          | When working on the UI                 |
| What will this issue deliver and how will we verify it?   | The [PR](../.github/PULL_REQUEST_TEMPLATE.md) and the maintainer's [plan](spec-driven-development.md) | Only for that unit, for its lifetime   |

### Where can I find the background?

These documents explain decisions, goals and ways to contribute. They
do not set rules.

- Read the [ADR](decisions/) before changing a decision or to understand
  why it was made. If the ADR disagrees with the rule, follow the rule
  and correct the ADR. A reader can follow the rule without opening the ADR.
- Maintainers read the [PRD](spec-driven-development.md#product-prds-initiative-level) at the start of an initiative to learn what
  we plan to build and why.
- Use the READMEs and [contribution guide](../.github/CONTRIBUTING.md)
  to run the project or take part.

### Where a new rule goes

Use the first answer that fits.

1. **Does a check already catch the violation?** If the typecheck, lint,
   a `pnpm *:check` command or a test catches it, name that check in a
   one-sentence rule. Put the remedy in the check's error message.
2. **Can a check detect it?** Write a check against the code, configuration
   or tool output and include the remedy in its error message. Never check
   the wording of a document.
3. **Does the rule apply to one path or task?** Use one file per area in
   `docs/rules/`. If the [Surface index](../AGENTS.md#surface-index)
   has no entry for that work, add a row that leads to the rule.
4. **Does it apply to every unit?** Only then put it in `AGENTS.md`.

If the rule will not fit, use the [file limits and editing options](rules/operating-documents.md#make-room-without-losing-meaning).
An ADR can hold the evidence and history. The rule stays in one of the
documents above.

## Maintain the right source

| Output                                                                                                                           | Edit here, then regenerate                                                                                |
| -------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `apps/web/public/llms*.txt`                                                                                                      | Root README or English product manuals; run `pnpm llms`                                                   |
| `docs/db/`                                                                                                                       | DB schema comments and migrations; run `just db-docs`                                                     |
| Docs site's MCP and schema references                                                                                            | Snapshots in `packages/mcp/contracts/` and `packages/schema/contracts/`; docs lifecycle scripts copy them |
| `.agents/skills/` and `.claude/skills/`                                                                                          | `harness/.apm/skills/`; run `pnpm agents:sync`                                                            |
| The hooks in `.claude/settings.json` and `.codex/hooks.json`, `.claude/hooks/harness/`, `.codex/hooks/harness/`, `apm.lock.yaml` | `harness/.apm/hooks/`; run `pnpm agents:sync`                                                             |

Keep the product description aligned with the English canon. Put detailed commands in
the owning guide and link there from higher-level READMEs. Follow
[README maintenance](readme-maintenance.md) for change-impact analysis,
same-PR updates and the automated checks.

The [crawler delivery policy](crawler-policy.md) records host/environment and
crawler controls, implementation owners and search delivery verification.
