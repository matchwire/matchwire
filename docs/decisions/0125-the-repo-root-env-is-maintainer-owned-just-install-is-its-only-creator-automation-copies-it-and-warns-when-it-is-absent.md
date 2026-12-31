# 0125 — The repo-root .env is maintainer-owned — just install is its only creator; automation copies it and warns when it is absent

Status: Accepted (2026-07-26), amended 2026-09-05 — the VRT lanes pin the
dev object store's real values while the e2e lanes keep the empty pin; the posture
is the config's, and each config is held to it structurally — and
2026-10-14 — `just ee-dev` / `just ee-off` edit one marked block of an
existing file, and `just worktree`'s copy drops that block (ADR-0248)

## Context

The repo-root `.env` is git-ignored, optional by design (every variable is
"unset ⇒ degrade"), and read by a widening set of paths: the web dev server
folds it into `process.env` with `??=`, the backend and the database operational
scripts pass `--env-file-if-exists`, every `just` recipe auto-loads it, and the
integration tests resolve their database target through it. What it is NOT is
produced by any of those paths. Exactly one command creates it — `just install`,
which copies `.env.example` when no `.env` exists — while the paths agents
actually take (the dependency bootstrap for agent-created worktrees, the
worktree-creation script) only ever install dependencies and copy an existing
file. So a checkout can be fully bootstrapped and still have no `.env`, and the
carry-over that promises otherwise fails without saying anything.

Adding the seed to the automated paths is the obvious repair and the wrong one.
`.env.example` ships uncommented values, so seeding would hand every agent
worktree a _configured_ posture — telemetry recording on, tracing endpoints,
inference URLs, public base URLs — for a repository whose faces are specified
against the _unset_ posture. CI has no `.env` at all, so the divergence would
surface only as locally-deterministic red on specs that assert degradation:
already observed once, where an operator's real object-storage credentials
reached the dev server through this exact `??=` fold and flipped a
"storage is unconfigured" assertion. The generated file would also be
git-ignored mutable state that never tracks later `.env.example` edits, and
ADR-0071 rejected a same-shaped proposal (writing per-worktree `.env` files to
distribute ports) for the same drift reason.

The real defect is not the missing seed; it is the missing contract. Nobody had
decided who creates the file, so each new automation path re-litigated it, and
the carry-over's failure mode was silence.

## Decision

The repo-root `.env` is a maintainer-owned primary artifact.

- **One creator.** `just install` is the only command that may create a `.env`.
  No automated path — dependency bootstrap, worktree creation, session hooks —
  seeds one, and none may read `.env.example` to synthesize one.
- **Automation copies, never creates.** Worktree creation carries an existing
  `.env` over — `just worktree` via its creation script, and worktrees the
  agent apps create themselves via `.worktreeinclude`. If the invoking
  checkout has none, the new worktree has none. `just worktree`'s copy drops
  one thing, the ee-dev block below: a connection lives in one checkout's
  `node_modules`, so carried over it would point the new checkout at another
  checkout's copies. A `.worktreeinclude` copy is the agent app's own and
  carries the file as it is, so `just dev` refuses a block with no connection
  marker beside it.
- **Automation edits only its own marked block.** `just ee-dev` and
  `just ee-off` are the one automated writer of `.env`, and what they write is
  a block between `# >>> ee-dev` and `# <<< ee-dev` holding `MW_EE_MODULE` and
  `MW_EE_WEB_MODULE` (ADR-0248), appended to an EXISTING file and removed
  whole. No file → the command stops and names `just install`. Everything
  outside the block is the maintainer's: a hand-written `MW_EE_MODULE` or
  `MW_EE_WEB_MODULE` there stops `just ee-dev` with the line named, never
  overwritten.
- **Absence is visible, not fatal.** A missing `.env` at carry-over time emits a
  warning on stderr naming the file, the single remediation (`just install`),
  and the fact that creation continues. The exit code is unchanged: the file is a dev
  convenience for a codebase that degrades gracefully without it, so blocking
  worktree creation would be disproportionate. What must not happen is a broken
  promise passing unremarked.
- **Test lanes pin, they do not trust.** Because `.env` contents are per-machine
  and the dev server folds them into the server process, every Playwright lane
  pins the variables its assertions depend on explicitly at the lane's server
  boundary, from one shared definition per posture
  (`apps/web-e2e/helpers/storage.ts`) — and the posture is the CONFIG's, never
  the machine's. The e2e lanes (`playwright.config.ts`) pin object storage
  empty (which reads as unset) because their specs assert the S3-absent faces.
  The VRT lanes (`playwright.vrt.config.ts`, and the axe lane that imports it)
  pin the dev object store's real values — `compose.yaml`'s image and credentials,
  booted by `just up` locally and by the CI job itself — because the visual
  baselines are the configured product's faces, and the VRT seed puts the
  fixtures those faces render. `scripts/e2e-storage-pins.test.mjs`
  holds each config to its posture structurally: a lane carrying the other
  config's pin, or none, is red. The Vitest integration lanes have their
  boundary where `just test-int` (`scripts/test-int.mjs`) spawns each lane:
  `just` loads `.env` into the recipe, and a product function that defaults
  to `process.env` reads what the lane's worker inherited, so the script
  reads the same `.env` `just` found (the first one walking up from the
  justfile's directory, parsed with Node's `util.parseEnv`) and leaves every
  name it assigns out of each lane's process — also when the shell set the same name, since after `just` has
  merged the two nobody can tell which value is whose. It prints how many
  names and which, never a value; with no `.env` it leaves the environment as
  it is, and a `.env` it cannot read stops the run before any lane starts. A
  name left out is absent, not empty: a worker cannot make a variable absent
  through Vitest's `test.env` (an empty string stays an empty string), and
  absent is what CI gives. The build that runs first keeps the full
  environment, and a maintainer who wants a lane to see a variable runs
  `pnpm --filter <pkg> test:int` directly. Behind that boundary the workers
  still pin, for the variables a shell may export without a `.env` and for
  CI: one shared definition (`packages/db/src/testing/lane-env.ts`) names the
  product variables the lanes hold empty, and every lane's config hands it to
  Vitest's `test.env`. It lists the mail transport pair, whose readers take
  empty as unset: configured, sign-up waits on a verification mail and the
  email channel joins every notification. The same definition also holds one
  switch ON at a fixed value — the pool re-entry guard
  (`docs/decisions/0265`) — which is right when set and so takes no decoy. A
  suite that needs a listed variable configured sets it inside the file and
  keeps the last word; an operator recipe that runs a file through a lane's
  config (`just mailpit-smoke`) passes its target under names of its own. CI
  has no `.env`, so a pin that stopped working would stay green there; every
  workflow step that runs `test:int` therefore carries a decoy for each
  variable held empty — a loopback SMTP URL and an `.invalid` sender, never
  deliverable — and in a lane whose suites depend on a listed variable (db
  and web, for the mail pair) those suites go red on the PR that broke the
  pin. `scripts/integration-lane-pins.test.mjs` finds the lanes by walking
  the workspace for a `test:int` script and holds each config, and each such
  workflow step, to this; for a lane with no such suite it is the only net.
  The `.env` read paths themselves stay: the dev server's fold,
  `--env-file-if-exists` and `just`'s `dotenv-load` serve far more than the
  tests; the integration lanes are cut off from them at the spawn instead.

## Alternatives considered

- **Seed `.env` from `.env.example` in the automated paths too, so the file
  always exists.** Makes the carry-over promise unconditionally true and removes
  a manual step, but pushes `.env.example`'s uncommented values into every agent
  checkout, converting the unset posture into a configured one for a test suite
  specified against unset — a divergence invisible in CI, which has no `.env`.
  It also creates git-ignored mutable state that silently goes stale against the
  template, the drift ADR-0071 already rejected.
- **Fail worktree creation when `.env` is missing.** Maximum visibility, but it
  makes an optional dev convenience a hard precondition for a repository where
  every consumer degrades gracefully without it.
- **Keep the silence (no contract at all).** The status quo. Rejected because
  the absence of a decision is what makes the seeding proposal recur with every
  harness change, and because the failure resurfaces later as an unexplained
  local-only breakage.
- **Cut `.env` out of the test and e2e paths mechanically.** Taken for the
  Vitest integration lanes, at the one spawn `just test-int` owns: there the
  names the `.env` assigns are left out wholesale, because a per-variable pin
  only ever covers the variables someone has already listed, and holding a
  variable empty is not holding it unset. Not taken for the dev server and the
  Playwright lanes: removing the dev server's env fold or
  `--env-file-if-exists` would take away the dev ergonomics those mechanisms
  exist for, and those lanes already pin at their server boundary from one
  definition per posture.

## Consequences

- A new machine or fresh clone still needs one human step. The carry-over
  warning is what points at it, so the step is discoverable at the moment it
  matters rather than at the eventual failure.
- Agent checkouts and CI share one posture — no `.env` means unset everywhere —
  so "green in CI, red only locally" stops being manufactured by the harness.
- Adding a Playwright lane means carrying its config's storage pin — empty in
  the e2e config, the dev object store's values in the VRT config; a lane that forgets
  it, or carries the other posture, fails a source-level contract test instead
  of drifting.
- The VRT job needs the object store beside Postgres. Locally that is `just up`; in CI the
  job boots `compose.yaml`'s own service, so the image, its digest and the
  credentials have one home and Renovate moves the one pin.
- The pin carries a PORT, and the store's host port and the S3 API's container
  port are different numbers, so the same contract test binds them: the pin's
  port must be the host port compose maps onto the S3 API, and the port
  `.env.example` recommends as a commented line. The API's container port is
  never restated — it is read from every place the compose document addresses
  the store from inside its own network, and those must agree with each other.
  So moving the published mapping, moving the pin onto another published port
  that is not the S3 API, or leaving two in-network callers pointed at
  different ports, is red here instead of only in the lane's next CI run.
- Adding an integration lane — a package that gains a `test:int` script —
  means handing the shared definition to its config's `test.env`, and adding
  a variable to the definition means a decoy on every workflow step that runs
  a lane; either one forgotten fails the same kind of contract test. CI's
  integration jobs are a configured machine for the listed variables, on
  purpose: a pin that is written and does not work can go red there, without
  a maintainer's `.env`.
- A new variable in `.env` needs no list to stay out of `just test-int`: the
  spawn leaves out whatever the file names. CI has no `.env`, so that cut is
  held by `scripts/test-int.test.mjs` and not by a CI lane.
- The contract is stated where it is discovered: AGENTS.md's worktree section,
  the `.env.example` header, and this ADR.
- A copied `.env` can carry a `MW_DB_PORT` that no longer matches the running
  shared db; catching that mismatch is the start-up gate's job
  (`scripts/check-db-port.mjs`, ADR-0055 amendment), not seeding's —
  automation still only copies.
- The ee-dev block is the only automated write into the file, and its two
  markers are the whole contract: a maintainer who wants EE by hand writes
  the variables outside the block and keeps `just ee-dev` out of that
  checkout, while `just ee-off` leaves every line outside the block as it
  found it.
