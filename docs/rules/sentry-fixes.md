# Fixes for Sentry errors

- Keep operational incident content out of this public repository. An issue,
  a pull request, a commit, a branch or a test name carries no Sentry URL,
  error message or stack trace (ADR-0115).
- Name an error by its bare Sentry ID only. State `Fixes <SENTRY-ID>` in the
  body of the fixing pull request. Sentry's GitHub integration then resolves
  the error when the release deploys (ADR-0115).
- An agent that holds a maintainer's credentials reads no text of a Sentry
  event, because it can carry what anyone typed into the product. The agent
  works from what the maintainer says in their own words and from this
  repository's code (ADR-0209).
