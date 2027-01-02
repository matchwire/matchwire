# Run the replay

Use this file in step 6 of `sweep-quality-issues`. It says what to prepare
before a replay and what to give to the function that runs it. Step 6 says what
to do with the result.

## Prepare the replay

Use a clean checkout of the merged commit and an isolated database, so that
nothing else can change the result. Give the replay a time limit.

## Call the function

Call `replayGitHubRepair` in
`apps/backend/src/testing/quality-github-replay.ts`. Describe the repair in its
first argument:

- **`destination`.** The repository, the release and the issue or label for
  which you allowed the upload of the originals in step 2.
- **`owner`.** The issue key.
- **`merge`.** The merge that you confirmed in step 5.
- **`originals`.** Every original, each with its `reference`, its `digest`, its
  size in `bytes` and its `occurrence`.

The `occurrence` of an original is the `artifactId` in its record. Do not use
the `trialId` instead. The function refuses an original whose `occurrence` is
not that `artifactId`.

Give the function the checkout, the database and the time limit in its second
argument, as `checkout`, `databaseUrl` and `budgetMs`. The time limit is in
milliseconds. That argument also takes `transport`. The function does not pass
it on to the process that runs the recorded actions.
