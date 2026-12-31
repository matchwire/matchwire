# prd/

A product requirements document (PRD) explains who has a problem, why
it matters and how to measure success. One initiative can span several
changes. Each spec describes how to implement and verify one change.
[Architecture decisions](../docs/decisions/) explain lasting choices.

This directory holds no PRD. Maintainers keep them in a separate
repository, as [spec-driven development](../docs/spec-driven-development.md#product-prds-initiative-level)
describes (ADR-0051). Contributors describe the behavior and show
their results in the [PR template](../.github/PULL_REQUEST_TEMPLATE.md).
`pnpm specs:check` refuses every file here except this README and
`_template.md`.
