<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/banner-dark.svg">
    <img src="docs/brand/banner-light.svg" alt="matchwire — Your career, represented." width="880">
  </picture>
</p>

# matchwire

[![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/matchwire/matchwire)

**matchwire helps people find a role and talk to the hiring team before
committing to an interview.** You can host the open-source Community edition
for a community, such as a professional association that connects members
with employers.

[Try both sides of a hire](https://matchwire.dev/docs/self-hosting#try-locally) ·
[See an example](https://matchwire.dev/docs/why-matchwire) ·
[Contribute](.github/CONTRIBUTING.md)

## How it works

1. **Find an opening.** Hiring teams publish jobs. Candidates can browse,
   save a job privately or apply by selecting **Tell them you're interested**. They choose
   when to share their name and contact details.
2. **Start a conversation.** A hiring team can propose an eligible role to a candidate
   who matches one of its openings or has expressed interest. Once both
   sides are interested, they can discuss the role and its terms in a
   shared chat.
3. **Arrange an interview.** The team proposes times and confirms a slot
   after the candidate replies. After the interview, the team records its
   evaluation and the candidate decides whether to continue.

You can do all of this in the web app. You can also
[connect your own AI](https://matchwire.dev/docs/connect) over MCP to act
on your behalf within the permissions you grant.

The **AI coordinator** is built into matchwire. It uses the information
both sides register to find matches and send notifications. If a candidate
opts in, matchwire can also answer interview invitations within the hours
they choose. The people involved and their own AI decide what terms to
propose or accept.

## Guides by task

### Run an instance

- [Decide whether Community fits your organization](https://matchwire.dev/docs).
  **Internal hiring is limited.** When matchwire identifies the hiring team’s
  company as a candidate’s current employer, the candidate can apply but the
  team cannot propose that job. The application alone cannot open a chat.
- [Set up a new instance](https://matchwire.dev/docs/self-hosting#open-a-market)
  or [operate an existing one](docker/operations.md).

### Use matchwire

- [Apply for a job or hire someone](https://matchwire.dev/docs/getting-started)
  on your organization's instance or on [matchwire.ai](https://matchwire.ai/).
- [Check what a company can see](https://matchwire.dev/docs/data-protection)
  or [find out why a match disappeared](https://matchwire.dev/docs/matching).
- [Try an application or proposal over MCP](https://matchwire.dev/docs/mcp-by-example)
  and [look up a tool](https://matchwire.dev/docs/mcp).

### Work on the code

- [Set up your checkout](#get-started) and [try both roles with sample data](docs/development/README.md#explore-with-sample-data).
- [Trace an application through the code](docs/development/codebase-journey.md),
  [choose a test](docs/development/testing.md) or [check keyboard focus](docs/design/system.md).
- [Explore the architecture](#architecture), [read the product rules](docs/product-canon.md)
  or [browse the documentation](docs/README.md).

## A look inside

Candidate view: keep jobs in a private saved list before deciding whether to
express interest.

![In this fictional example, Mirai Ito privately saves Frontend Engineer and Data Engineer jobs.](docs/images/candidate-saved-jobs.png)

<details>
<summary>Hiring-team view: conversations and team ownership</summary>

![In this fictional exchange, Taro Test handles Hanako Kato’s request to schedule an informal chat.](docs/images/employer-chat.png)

</details>

These are real local app screens with fictional acceptance data, not mockups.
The interface supports English, Japanese, Simplified Chinese, and Traditional
Chinese. Follow the [sample-data walkthrough](docs/development/README.md#explore-with-sample-data)
to explore both sides.

## Get started

For a [release trial](https://matchwire.dev/docs/self-hosting#try-locally), use the tagged checkout and disposable database in the guide.
To contribute on the default branch, install the toolchain in [mise.toml](mise.toml), Docker
with Compose, and [just](https://github.com/casey/just).

```bash
git clone https://github.com/matchwire/matchwire.git
cd matchwire
mise install
just install
just up
just dev
```

`just install` installs dependencies and creates `.env` only when it is absent.
`just dev` migrates the local core database and starts the web app, backend,
worker, and documentation server. Open the **web** URL printed by `just urls`
(normally `http://localhost:5173`; worktrees get their own ports).
If ClickHouse starts slowly, mail cannot find `SupportedLocale` or the sign-in
pages return HTTP 500, follow the
[development guide](docs/development/README.md#start-from-a-fresh-checkout).

Start at `/signin` for a candidate account. Hiring-team accounts have a separate
entrance at `/org/signin`; create the first admin using the
[bootstrap instructions](docs/development/README.md#create-the-first-hiring-team).
Model keys and optional integrations are described in the development guide.
A running UI alone does not mean indexing or background processing is configured.

## Architecture

A TypeScript monorepo using pnpm workspaces and Turborepo. The web app and MCP
server share domain operations in the database package; the web app calls those
operations directly from its server loaders/actions.

```mermaid
flowchart LR
  People[Candidates and hiring teams] --> Web[Web app]
  AI[Their AI clients] --> Backend[HTTP / MCP backend]
  Web --> Domain[Shared domain operations]
  Backend --> Domain
  Domain --> DB[(PostgreSQL / pgvector)]
  Domain --> Queue[(Graphile Worker queue)]
  Queue --> Worker[Background worker]
  Worker --> Domain
```

| Workspace                                                                           | Responsibility                                                                                                      |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| [apps/web](apps/web/README.md)                                                      | React Router app for candidates and hiring teams                                                                    |
| [apps/backend](apps/backend/README.md)                                              | Two MCP entrances, the EE module's HTTP route seat, and the worker executable                                       |
| [apps/docs](apps/docs/README.md)                                                    | Fumadocs site and generated API/contract references                                                                 |
| [apps/web-e2e](apps/web-e2e/README.md)                                              | Browser journeys, visual regression, accessibility checks                                                           |
| [schema](packages/schema/README.md)                                                 | Versioned Zod contracts and JSON Resume / JSON-LD projections                                                       |
| [db](packages/db/README.md)                                                         | Domain operations, disclosure, identity, migrations, capture records                                                |
| [rag](packages/rag/README.md)                                                       | Indexing, embeddings, retrieval, and matching computations                                                          |
| [mcp](packages/mcp/README.md)                                                       | MCP server each party's own AI client connects to: tool registry, authentication/authorization, prompts, transports |
| [agent](packages/agent/README.md)                                                   | Internal model routing and structured LLM calls                                                                     |
| [prompts](packages/prompts/README.md)                                               | Typed, versioned prompt templates                                                                                   |
| [jobs](packages/jobs/README.md)                                                     | Durable background processing and recurring tasks                                                                   |
| [mail](packages/mail/README.md) / [sms](packages/sms/README.md)                     | Email rendering and SMS delivery                                                                                    |
| [storage](packages/storage/README.md) / [connectors](packages/connectors/README.md) | Private files, import sources, calendar free/busy                                                                   |
| [cache](packages/cache/README.md)                                                   | Redis helpers and rate limiting                                                                                     |
| [observability](packages/observability/README.md)                                   | OpenTelemetry, Langfuse, and PII scrubbing                                                                          |
| [evals](packages/evals/README.md)                                                   | Output-quality datasets and evaluation tools                                                                        |
| [vc](packages/vc/README.md)                                                         | Verifiable-credential parsing and verification                                                                      |
| [edition](packages/edition/README.md)                                               | Core extension interface; the commercial implementations are an npm package from the private repository             |

See the [package map](packages/README.md) to find the code to change and
the [decision records](docs/decisions/README.md) for the reasons behind
the architecture.

## Contributing and support

[Report a bug or suggest a feature](https://github.com/matchwire/matchwire/issues/new/choose),
[prepare a pull request](.github/CONTRIBUTING.md) or read the
[code of conduct](.github/CODE_OF_CONDUCT.md).
For a possible vulnerability, [report it privately](.github/SECURITY.md).

## License

The Community edition is licensed under [AGPL-3.0-or-later](LICENSE).
[matchwire.ai](https://matchwire.ai/) also runs proprietary extensions
that are outside this repository.
