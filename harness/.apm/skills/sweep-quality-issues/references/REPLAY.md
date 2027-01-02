# Run the replay

Use this file in step 6 of `sweep-quality-issues`. An original record is the
unchanged file that recorded what an AI agent did when a failure appeared. A
replay runs the recorded actions again on the merged code. This file says what
to prepare before a replay and what to give to the function that runs it. Step 6
says what to do with the result.

## Prepare the replay

Use a clean checkout of the merged commit and an isolated database, so that
nothing else can change the result. Give the replay a time limit.

## Call the function

Call `replayGitHubRepair` in
`apps/backend/src/testing/quality-github-replay.ts`. Describe the repair in its
first argument:

- **`destination`.** The repository, the release and the issue or label for
  which you allowed the upload of the original records in step 2.
- **`owner`.** The issue key, `github:<repositoryId>:<issueId>:<number>`.
- **`merge`.** The merge that you confirmed in step 5.
- **`originals`.** Every original record. `repairSchema` in the same file names
  the fields of each.

The `occurrence` of an original record is the `artifactId` in that record. Do
not use the `trialId` from the reports of the daily run instead. The function
refuses a record whose `occurrence` is not that `artifactId`.

In its second argument, give the function the checkout, the database, the time
limit in milliseconds and `transport`, the object that `connectGitHub` returns.
The type of that argument in the same file names its fields. The function does
not pass `transport` on to the process that runs the recorded actions.
