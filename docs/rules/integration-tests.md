# Integration tests

## Choosing cases for the real database

- Add a case to `db-int` only when detecting the failure requires a real
  database, as with SQL, constraints, transactions or the caller's connection
  to the database. Test pure logic in a unit test (ADR-0264).
- Choose one representative input for each distinct failure. Cover a
  combination separately when the interaction between its inputs can cause
  a failure that the individual cases miss (ADR-0264).
- Exercise a shared sequence of steps in full in one representative scenario.
  In each other scenario, go only as far as needed to detect failures specific
  to that scenario, including any that surface in a later step (ADR-0264).

## Running integration tests

- To reproduce a CI failure locally, run `just test-int <lane>` for the
  failing lane (ADR-0056).
- In a timed test, never take a lock that another run can hold. Use a
  database that needs no replay of the role migrations
  (`createScratchDb(tag, { afterRoleMigrations: true })`), or take the lock
  in a `beforeAll` with the time limit 0 (ADR-0056, `packages/db/README.md`).
- Leave a lane's two time limits to `load-setup.ts`, which multiplies them by
  the machine's load when each file starts, and state a limit on a test only
  when the test costs more than the lane's limit on an idle machine: a limit
  that a test states is not stretched (ADR-0056).
- A bare `pnpm --filter <pkg> test:int` reaches the development `db` through
  `.env`, so use `just test-int`. Every `test:int` script stops on a stale
  build and prints the rebuild command, because a lane runs its dependencies'
  built output, not their source. `packages/db/README.md` has the table of
  symptoms (ADR-0056).
- CI runs each suite as turbo's `test:int` task and replays a suite whose
  inputs did not move. When a suite comes to need an environment variable,
  add it to that task's `passThroughEnv` in `turbo.json`, because turbo
  withholds every variable the task does not name. When a suite reads a file
  outside its package, add the file to the task's `inputs`;
  `scripts/turbo-root-inputs.test.mjs` fails on a path the task does not
  hash (ADR-0056).
- A test that overlaps two writers in a fixed order waits on observed state:
  it starts the second writer once the first one's write has run, and lets
  the first commit once the second is seen waiting on the lock
  (`behindUncommitted` in `packages/db/src/testing/lock-race.ts`, or
  `waitForLockWaiters` in `packages/db/src/testing/lock-waiters.ts`). Never
  order the two with a fixed wait, because a slow runner outlasts the wait
  and the test takes another path: this turned `db-int-rest` red on `main`
  (job 152104266744).
