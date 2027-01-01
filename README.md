<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/banner-dark.svg">
    <img src="docs/brand/banner-light.svg" alt="matchwire — Your career, represented." width="880">
  </picture>
</p>

# matchwire

[![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/matchwire/matchwire)

**matchwire is an open-core platform for hiring.** The open-source
Community edition is designed primarily for internal job postings and
community hiring. You can host it for employees looking for a new role
or for members of a community looking for work with participating employers.

Each installation runs one market. You host the service, manage its data
and decide who can reach it. Organizations on the same installation share
one candidate pool. For an employees-only market, restrict access before
you invite anyone. Staff invitations alone do not restrict candidate sign-up.

For internal openings, ask employees to search and apply directly. When
matchwire identifies the hiring organization as a candidate's current
employer from their work history, it skips automatic matches in both
directions. That safeguard alone does not block an application.

[The official market](https://matchwire.ai/) runs separately. Its accounts,
jobs and matches stay there. It uses a private Enterprise package that
this repository and the Community images do not include.

[Plan your market](https://matchwire.dev/docs) ·
[Architecture](https://matchwire.dev/docs/architecture) ·
[MCP examples](https://matchwire.dev/docs/mcp-by-example) ·
[Tool reference](https://matchwire.dev/docs/mcp)

Participants can use the web app alone or connect their own AI through
the Model Context Protocol (MCP).

## How it works

1. **Share an opening.** A hiring team describes a role and publishes it
   to people on your market. Listing it on the internet is a separate
   step. Candidates choose which profile details to share and record their
   preferences, private conditions and availability.
2. **Find a reason to talk.** Candidates browse jobs, save them privately, or
   express interest. Hiring teams see matches to their own jobs and candidates
   who expressed interest, and propose published jobs — or terms independent
   of any job posting — to them.
3. **Talk when interest is mutual.** A candidate's interest and a hiring team's
   proposal open a chat between the candidate and the company. People and their
   connected AI can discuss the job and its terms there.
4. **Arrange an interview.** The company proposes times, the candidate answers,
   and the company confirms. After the interview, the company records its
   evaluation and the candidate chooses whether to continue.

The **representative AI belongs to the person who connects it**. matchwire's
coordinator handles mechanical matching, notifications, and scheduling from
registered information. Its LLM features are for private summaries and drafts;
the canon excludes LLM decisions about matching, ranking, or actions that affect
the other party. See [the product canon](docs/product-canon.md) for the complete
rules and vocabulary.

Community has no billing or credit requirements. Candidates are never charged.
Payment on the official market cannot change ranking or disclosure.

## Guides by task

### Run an instance

The trial and setup guides are on matchwire.dev. Start with the
[fictional example](https://matchwire.dev/docs/why-matchwire) and
[find the newest release tag](https://matchwire.dev/docs/self-hosting#quickstart)
before cloning. Matchwire publishes no container images, so you build web and
backend from the checkout. Community builds use the workspace, because the
libraries are not on a public registry.

- [Try both roles locally with fictional accounts](https://matchwire.dev/docs/self-hosting#try-locally)
- [Open a market with a fresh database](https://matchwire.dev/docs/self-hosting#open-a-market). Build web for your public origin behind a TLS proxy.
- [Restore an instance, estimate capacity or diagnose a stalled queue](docker/operations.md) (English).

### Work on the code

These guides are in English. For development, use
the default branch, `main`. To inspect a specific release, select its tag in
[GitHub Releases](https://github.com/matchwire/matchwire/releases).
Changes on `main` may be newer than the latest release.

- [Set up a development environment](docs/development/README.md#start-from-a-fresh-checkout) and [try both roles with disposable sample data](docs/development/README.md#explore-with-sample-data)
- [Prepare a pull request](.github/CONTRIBUTING.md)
- Compare [design decisions](docs/decisions/README.md) with the [changelog](CHANGELOG.md)
- [Follow a merged change and choose a skill for your AI](docs/development/building-with-ai.md)
- [Trace a candidate’s interest from the web app or MCP to a chat](docs/development/codebase-journey.md)
- [Choose a test for a reported failure](docs/development/testing.md)
- [Trace button colours and keyboard focus as a candidate replies](docs/design/system.md)

### Use matchwire

- [Apply or hire on an existing market](https://matchwire.dev/docs/getting-started)
- [Connect your AI](https://matchwire.dev/docs/connect)
- [Decide what to let your AI do](https://matchwire.dev/docs/why-matchwire)
- [Check what a company can see and stop sharing a file](https://matchwire.dev/docs/data-protection)
- [See why a job appears, disappears or returns](https://matchwire.dev/docs/matching)
- [Try an application or proposal over MCP and find out why a request was refused](https://matchwire.dev/docs/mcp-by-example)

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

| I want to…                            | Start here                                                                                                        |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Explore or change the product locally | [Development setup and sample accounts](docs/development/README.md)                                               |
| Build and run an instance             | [Docker setup, first admin, and upgrades](docker/README.md)                                                       |
| Connect my AI client                  | [MCP connection guide](packages/mcp/README.md#connect-an-ai-client)                                               |
| Integrate a service                   | [Backend HTTP endpoints](apps/backend/README.md) and [MCP contracts](packages/mcp/contracts/README.md)            |
| Understand or contribute to the code  | [Architecture](#architecture), [documentation index](docs/README.md), and [contributing](.github/CONTRIBUTING.md) |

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

For a container deployment, use the separate [Docker guide](docker/README.md).
It runs the web app, API/MCP backend, worker, migrations, and database, and
requires two independent authentication secrets.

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

Every release tag publishes the `packages/*` entries in the table above other
than `evals`, together with `apps/web`, to the org-private GitHub Packages npm
registry at the release's version. They are not on a public registry, so run
Matchwire from source.
The official market's images take the Enterprise Edition from that registry at build
time, by exact version, as build arguments (`docs/decisions/0249`).
See [the package map](packages/README.md) for where to make a change, and
[architecture decisions](docs/decisions/README.md) for the reasoning behind the
boundaries. Deployment configuration for self-hosting lives in [docker/](docker/README.md);
managed infrastructure is maintained in a separate private repository.

## Contributing and support

Read [CONTRIBUTING](.github/CONTRIBUTING.md) for setup, DCO sign-off, the CLA,
and the PR workflow. [AGENTS.md](AGENTS.md) and its linked domain documents
define repository conventions for contributors and coding agents.

Before running the [local checks](docs/development/README.md#check-a-change),
stop this checkout's watchers. Install Playwright's Chromium before
`pnpm test` or `pnpm check`. Run one command at a time.

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm check  # complete local CI-parity gate
```

For a possible security problem, [check how to report it privately](https://matchwire.dev/docs#report-a-vulnerability-privately)
and read the [security policy](.github/SECURITY.md). Keep details out of
public issues, discussions and pull requests.

Report other reproducible bugs through [GitHub Issues](https://github.com/matchwire/matchwire/issues).
Community expectations are in the [code of conduct](.github/CODE_OF_CONDUCT.md).

## License

This repository contains the Community edition under
[AGPL-3.0-or-later](LICENSE). The core exposes an extension interface
through `@matchwire/edition`. Lint prevents direct imports of the private
Enterprise package.
