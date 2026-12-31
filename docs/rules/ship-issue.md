# Local rules for `ship-issue`

Follow the [external plan policy](../spec-driven-development.md)
for private evidence, review of the published body and completion.
Keep private details out of all public reports below.

## Prepare each push (step 4)

- Run each generator whose inputs changed. Use `pnpm llms` for the inputs
  in `readmes-and-llms.md` and `pnpm agents:sync` for those in
  `agent-harness.md`. Include the generated files and run `pnpm format`.
- Before updating MCP snapshots in `packages/mcp/contracts/tools/*.json`
  with the [regeneration command](../../packages/mcp/contracts/README.md#regenerating)
  that also runs `forbidden-words.test.ts`, run
  `pnpm --filter @matchwire/schema build` from that layer's checkout.
  A build left by a higher layer would put its types in the lower layer's snapshots.
- Leave integration tests to CI's required `db-int` check (ADR-0056).
- Open the PR of a UI change without the VRT baselines that it moves,
  because only CI draws them. A red `vrt` fails the required `check`, so
  the PR cannot merge without them. Harvest them as `apps/web-e2e/README.md`
  §Harvest VRT baselines from CI says and push them in that PR before you
  report it as open, and again after a later push that moves a picture
  (ADR-0097).

## Record what a guard of a retired thing did (steps 4 and 6)

A guard of a retired thing is a test or a check that fails when a name or a
behaviour that a decision retired comes back. Write one line in the PR body
when such a guard goes red on your change, at home or in CI, because the log of
that red expires or was never kept (ADR-0264).

- When the change brought the retired thing back, take it out and write the
  first line.
- When nothing retired came back and you corrected the guard, write the second
  line.

```text
Guard stopped a retired thing: `<test file or check>`, <what came back>
Guard of a retired thing corrected: `<test file or check>`, <what it read wrongly>
```

- Write one line for each thing that came back, however many guards or runs
  went red on it, and name one of those guards.
- Start the line at the left margin, outside a list and a code block, and keep
  its first words as they are, because the count below reads them.
- Add the line with `gh pr edit` when the PR is already open. In a stack, put it
  in the PR of the layer that carried the change.
- Write no line for a return that you planted to try a guard, or for a guard
  that changes because the decision itself was reversed.
- Describe what came back only in words that the guard's own file uses, because
  a PR body is public.

Count the lines with this command, which also reads PRs that closed unmerged:

```bash
gh pr list --state all --limit 1000 --search '"retired thing" in:body' --json number,body \
  --jq '.[] | .number as $n | .body | split("\n")[] | select(test("^Guard (stopped|of) a retired thing")) | "\($n) \(.)"'
```

The number is a lower bound, because a builder can forget a line and a return
can be taken out in work that opened no PR. Two people read it: whoever decides
whether such a guard stays, and whoever reports how often one stopped
something. Whoever closes the issue for that report removes this section
and the sentences in ADR-0264 that name it, unless a decision about a guard
has used a line by then.

## Show the screens a UI change moved (step 6)

When the PR changes a light VRT baseline of a desktop, mobile or tablet
picture, post one pull request artifact named `screens` once the PR is open,
and again after a push that changes a baseline (ADR-0275). Post nothing when no
such baseline changed.

- Run `pnpm vrt:pr-screens prepare`. In the `screens.md` it names, give each
  heading the screen's name and replace each TODO line with one sentence
  that says what changed on that screen. Then run `pnpm vrt:pr-screens
publish`.
- Put the link that `publish` prints inside the sentence of the PR body that
  speaks of the baselines, as link text. A bare URL of the same repository
  renders as the PR's own number.
- The artifact holds, per screen, a heading, that one sentence and the
  pictures before and after, cut to the rows that changed. Before is the merge
  base. It holds no dark picture, no verdict, no acceptance criterion and no
  run metadata.
- A failure to post never holds the PR. Report its one line and go on.

Without the script, the same three calls are these. Upload each picture, then
post the Markdown that embeds the returned URLs:

```bash
curl -sS -X POST "https://uploads.github.com/user-attachments/assets?name=<file>.png&content_type=image%2Fpng&repository_id=$(gh api repos/{owner}/{repo} --jq .id)" \
  -H "Authorization: token $(gh auth token)" -H "Accept: application/vnd.github+json" \
  -H "Content-Type: application/octet-stream" --data-binary @<file>.png
jq -n --rawfile body screens.md --arg oid "$(git rev-parse HEAD)" \
  '{type: "generic", body: $body, commit_oid: $oid}' |
  gh api -X PUT "repos/{owner}/{repo}/pulls/<number>/artifacts/screens" --input -
```

The link is `<PR URL>/artifacts/<number in the answer>`.

## Open a stack (step 6)

Use `just open-stack [--hold] <layer1> <layer2> …` bottom up, never
`gh stack submit`. The helper opens drafts on the default branch so
Railway can clone a complete preview for each layer (ADR-0150).

Pass `--hold` when a hold applies. The helper labels a new bottom draft
before it waits. For an existing bottom PR, apply any required hold
before invoking the helper, because it skips existing PRs.

Let the helper wait for each preview. If any are still missing after
five minutes, it names those PRs and continues. It retargets the upper
layers to their parents and runs `gh stack link --open` last to mark
every layer ready.
