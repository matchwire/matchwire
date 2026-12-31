# 0275 — The screens a pull request changed are shown before and after in one pull request artifact

Status: Accepted (2026-12-19)

## Context

A pull request that changes a screen on purpose carries the new VRT baselines
(ADR-0097), so the change is already in "Files changed" as image diffs. Those
pictures are whole pages, up to 6,600 pixels tall, one file per viewport and
theme, and the reader looks for the part that moved. The maintainer asked for
the changed part alone, before and after, in one place on the PR.

GitHub opened Pull Request Artifacts as a public preview on 2026-12-15: a tab
on the PR that holds named Markdown or HTML pages tied to a commit. What was
measured on this private repository on 2026-12-19, with a throwaway PR:

- A user token publishes with `PUT repos/{owner}/{repo}/pulls/{n}/artifacts/{name}`
  and uploads a picture with a POST to `uploads.github.com/user-attachments/assets`.
  `gh api` and `curl` were enough; the `gh-pr-artifact` extension was not
  installed.
- The tab shows only for an account that turned the feature preview on. With
  it off the tab is absent and its URL returns to the PR. The API answers
  either way.
- Three whole-page pictures side by side in a table were unreadable. One
  picture at full width was readable, and two mobile pictures side by side
  were.
- A bare artifact URL in the PR body rendered as the PR's own number.

## Decision

The author of a PR that changes a light desktop, mobile or tablet baseline
posts one artifact named `screens` and links it from the sentence of the PR
body that speaks of the baselines. `docs/rules/ship-issue.md` holds the rule
and `scripts/pr-screens.mjs` does the work.

- Only screens whose baseline changed in the PR appear. A PR that changed
  none posts nothing.
- Before is the baseline at the merge base and after is the baseline at the
  head, so the artifact shows the same pictures the VRT job compares and needs
  no browser run of its own.
- Each pair is cut to the rows between the equal rows at the top and the
  equal rows at the bottom. Desktop and tablet pairs are stacked and a mobile
  pair stands side by side.
- Each screen has a heading and one sentence by the author. Nothing else: the
  artifact exists on a PR whose checks pass, so a verdict, an acceptance
  criterion or run metadata would say nothing.
- Dark pictures are left out. A dark picture moves where its light picture
  moves (the history ADR-0097 records), so it would show the change twice.
- The author posts from their own session with their own token. No workflow
  gains a permission and nothing is fetched into CI.
- Nothing waits for the artifact. Review and automerge do not read it, and a
  failure to post is reported in one line and passed.

## Alternatives considered

- Leave it to "Files changed" — the pictures are whole pages and the reader
  searches each one.
- Screenshots from `verify` instead of baselines — they have no before, and
  they cover states the maintainer did not ask to see.
- Posting from CI — it needs `pull-requests: write` and an uploader in a job
  that today reads only, for pictures the author already has.
- The `gh-pr-artifact` extension — a binary to install and pin on every
  machine for three calls that `gh` and `curl` make.
- A slider in an HTML artifact — the sandbox runs no inline script, and the
  stacked pair was readable.

## Consequences

- The maintainer sees what moved on each screen without opening a diff. Only
  an account with the preview turned on sees the tab; nothing tells the others
  it exists.
- The feature is a preview. If its API changes, the script fails with exit 1
  and PRs go on without the artifact until the rule is corrected.
- A change to a state that no baseline pictures is not shown.
- A PR that moves many screens shows the first twelve and names the rest.
  Retention and size limits of artifacts are not published and were not
  measured.
