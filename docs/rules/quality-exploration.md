# Quality exploration and the nightly quality intake

## What exploration is for and what automated tests are for

Exploration, in which models play the product's users, exists to discover
problems that nobody knows about yet. Automated tests exist to keep known
problems from coming back. Once a defect is fixed, the test that its fix
added, or the existing check that already fails on it, keeps it out.

- Change a scene, a prompt, a check or a starting state only to find problems
  that nobody knows about yet. Never make a change whose only gain is that
  exploration finds a defect that is already known. Never propose such a
  change, file an issue for it or ask the maintainer about it.
- The fix of a defect that exploration discovers adds an automated test,
  unless an existing check already fails on the defect. From then on, keeping
  that defect out is the work of that test or check and not of exploration.

## Run exploration, file what it finds and read its results

- Replay synthetic logical traces through the isolated real MCP world, and
  keep credentials and raw responses out of every artifact: no raw
  observation, provider output, header or storage state persists (ADR-0224).
- Let the daily `Quality writer` job of `harness-tests.yml` file what the
  daily quality run diagnoses, and let `file-main-reds` file the red jobs of
  `main` once a day (ADR-0262).
- Start `sweep-quality-issues` by hand for a local record or a pending
  finding. Give the exact `quality-bug` label URL or the URL of an issue
  with that label. The sweep does its own selection, repair and replay.
  `next` and `loop-issues` leave these issues alone (ADR-0223).
- Count new bug and harness repairs together. Resume owned work first.
  After merge, keep the issue pending until the sweep verifies the fix
  against every original record on the merged revision (ADR-0223).
- Never read a daily count of zero findings as "no defect": the count cannot
  tell a product with no defects from a search that cannot see them (ADR-0224).
