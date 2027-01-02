# Contributing to matchwire

[Report a vulnerability privately](SECURITY.md). For other problems and
ideas, start with an [issue](https://github.com/matchwire/matchwire/issues).
Please follow our [code of conduct](CODE_OF_CONDUCT.md).

## Community reports

Search for the problem first. If someone has reported it, add any steps
or environment details that help reproduce it. Otherwise,
[open an issue](https://github.com/matchwire/matchwire/issues/new/choose).

- For a bug, include the version, what you did, what you expected and
  what happened instead.
- For a feature, describe what you are trying to do and where you get stuck.
- For an agreed task, link to the discussion that describes it.

Issues and pull requests are public. Remove personal information,
credentials, private links and confidential material from examples, logs
and screenshots. If the problem depends on someone's profile, replace
their details with made-up values that still reproduce it.

## Choose a change

Look for [help wanted](https://github.com/matchwire/matchwire/labels/help%20wanted)
or [good first issue](https://github.com/matchwire/matchwire/labels/good%20first%20issue).
Check for work in progress and leave a comment before you start.
If you plan to change behavior, describe the outcome you have in mind
so others can discuss it before you invest in a solution.

## Set up your fork

1. Fork the repository and create a branch from `main`.
2. Follow the [development guide](../docs/development/README.md#start-from-a-fresh-checkout)
   to install the pinned tools and start the services you need.
3. Make the change. For a bug, use the [testing guide](../docs/development/testing.md)
   to find a check that reproduces it and confirm the fix. Update any
   instructions or examples that would lead a reader astray.
4. [Run the local checks](../docs/development/README.md#check-a-change),
   including `pnpm check`. Record anything you could not run.

## Commits

Use [Conventional Commits](https://www.conventionalcommits.org/) for commit
messages and the pull request title. Sign off each commit with `git commit -s`
to certify the [Developer Certificate of Origin](https://developercertificate.org/).
If you work together, each person should submit and sign off their own commits.

## Pull requests

Open a pull request against `main` using the [template](PULL_REQUEST_TEMPLATE.md).
Link a related issue with `Refs #123`. For a typo outside a locale catalog, a summary is enough.
For a change in behavior, give reviewers enough information to try it themselves.

- Describe who sees the change, what happens before and after, and any
  exceptions. Explain why you chose this approach.
- Identify the relevant [product rules](../docs/product-canon.md) and
  [design rules](../docs/design/README.md), or explain why they do not apply.
  Record a new or revised architecture or tooling decision in
  [the decision records](../docs/decisions/README.md).
- Give the steps or commands, inputs, expected and observed results, and
  any gaps. Include a failure case when one matters. If you change the
  behavior during review, update the description, tests and documentation.

You can submit your change using just this repository and GitHub.
If a check on your fork is waiting for approval, you can leave the
pull request open while you respond to review comments.

## Contributor License Agreement

On your first pull request, read the [Contributor License Agreement](../CLA.md)
and follow the prompt to sign it in a comment. Each contributor signs once,
in addition to signing off their commits. If your pull request exceeds
100 commits, combine your own commits or split the change.
