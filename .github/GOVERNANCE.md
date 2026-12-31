# Governance

matchwire is open source (AGPL-3.0-or-later) and currently maintainer-led. This
document is deliberately lightweight while the project is young; it will
formalize (e.g. a steering group) if and when the contributor base grows.

## Roles

- **Maintainer (BDFL)**: [@yujiosaka](https://github.com/yujiosaka) has final say
  on technical direction, releases, and what merges.
- **Contributors**: anyone who opens an issue or pull request. See
  [CONTRIBUTING.md](./CONTRIBUTING.md).

## How decisions are made

- **Code & day-to-day**: pull requests are reviewed and merged per
  [CONTRIBUTING.md](./CONTRIBUTING.md) (CI green + review approval).
- **Architecture & tooling**: durable decisions are recorded as ADRs in
  [`docs/decisions/`](../docs/decisions). Propose one in a PR; discussion happens
  on that PR. These ADRs are the canonical "why" for the project.
- **Scope & roadmap**: the maintainer reviews public suggestions and [plans the roadmap privately](./CONTRIBUTING.md#roadmap).

## Changing this document

Open a pull request. Governance changes are at the maintainer's discretion until
a broader group is established.
