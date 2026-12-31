# READMEs, the product canon, the manuals and `llms.txt`

- Run `pnpm llms` in the same PR when the market guide, repository access
  setting, README, English manuals or contracts change. The two generated
  files in `apps/web/public/` must pass `pnpm llms:check` (ADR-0042).
- Check each official destination by role and language before changing
  the links. Enable `REPOSITORY_PUBLIC` only after verifying anonymous
  access (ADR-0042).
- For READMEs, the product canon and guidance on canon compliance, follow
  the language rule in [AGENTS.md §Conventions](../../AGENTS.md#conventions).
  Keep personal translations out of version control and harness inputs
  (ADR-0222).
- Write the manuals, in all four languages, and `docker/README.md` and
  `docs/development/README.md` for the newest release, because each release
  publishes the docs host again and only the newest release receives fixes.
  Name no release as the one to install. Let a command that fetches the source
  take the newest release tag when the reader runs it, and let a command that
  reads a library take the newest published version. Write no sentence that
  holds only from a release or only before one. Put a change that people on
  an older release must know on the page of previous versions (ADR-0036).
