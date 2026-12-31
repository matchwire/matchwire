# What a workflow step fetches and is handed

- Pin everything that a workflow fetches, so that a run executes the bytes
  that were reviewed (ADR-0040):
  - a `uses:` step by SHA — zizmor and Renovate hold those;
  - a package that a `run:` step installs by exact version or lockfile
    (`pkg@1.2.3`, `pnpm install --frozen-lockfile`) — a dist-tag such as
    `@latest` or `@stable` is a channel, not a pin;
  - a downloaded archive by a checksum that the same step verifies
    (`sha256sum -c`).
- In a reusable workflow, name an action of this repository as `$/<path>` in a
  step that a called run needs. The runner fetches it from the commit of the
  workflow file, so it takes no ref. It fetches it for a skipped step too
  (ADR-0250). Add the action to the entry in `.github/actionlint.yaml`, because
  actionlint reports the form.
- Raise the version and the digest of `http-parser-js` in `claude-review.yml` by
  hand, both in one change, and try the step's commands before you push. The
  review runs from the default branch, so no check on the pull request reads
  the new digest, and a wrong one stops every later review (ADR-0250).
- The `--with-deps` installs in `harness-tests.yml` are the one recorded
  exception: apt authenticates them, and neither job holds `contents: write`
  (ADR-0040).
- Hand a repository secret to a step in which dependency code runs only when
  that code is what uses the secret, and on a pull request hand such a step
  none. Dependency code is whatever the lockfile or a `uses:` line brings: an
  install script, a build tool, a migration library, an action (ADR-0209).
- Name a secret that only fetches, signs or publishes in the `env` of the
  steps that use it, never in a job's or the workflow's `env`, which every
  step inherits (ADR-0209).
- Run no dependency code in a job before a step that holds such a secret,
  because a later step runs the files that an earlier one left on the runner.
  Until the secret-holding step has run, install with `--ignore-scripts`, and
  run a build or a migrate only inside a container. The actions that check
  out the tree and set up the toolchain are the exception (ADR-0209).
