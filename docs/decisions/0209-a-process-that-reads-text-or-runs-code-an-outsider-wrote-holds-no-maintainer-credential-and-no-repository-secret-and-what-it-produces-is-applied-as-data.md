# 0209 — A process that reads text or runs code an outsider wrote holds no maintainer credential and no repository secret, and what it produces is applied as data

Status: Accepted (2026-09-01); rewritten 2026-12-14 — the line is drawn by what a process that reads outside text can reach, not by whether it runs on the maintainer's machine or in CI, and the two local sweeps that did not meet it left the tree: the sweep of Renovate pull requests and the sweep of the production-error queue; revised in place 2026-12-18 — a model call without a tool counts as a boundary, and the CI workflow that files the production-error queue has that form; revised in place 2026-12-19 — the reader of update pull requests runs in CI with the model token the Claude review uses; revised in place 2026-12-20 — rule 4's step for update pull requests exists in this repository, so rule 7 no longer covers them there; revised in place 2026-12-20 — the stage that holds the commercial edition's registry token continues the frozen install alone, and the `ee` job's condition for `renovate/*` heads rests on pnpm and Node themselves; revised in place 2026-12-20 — an entry that runs rule 2's reader on one production error exists in this repository; revised in place 2026-12-20 — rule 6 covers the order of a job's steps: no dependency code runs on the runner before a step that holds a secret which only fetches, signs or publishes; revised in place 2026-12-20 — rule 4's step for a production error's pair exists in this repository: it writes to the private queue alone, and a patch reaches the public repository only by a command the maintainer types; revised in place 2026-12-20 — no pull request starts the `ee` job, which takes the registry token from the `ee-build` environment; revised in place 2026-12-24 — matchwire-ee, which holds the production-error queue, has the workflow that starts rule 2's reader, and rule 4's step is registered there as a scheduled run, so under rule 7 the reader and the step carry that queue; revised in place 2026-12-24 — rule 4's step for update pull requests also writes two labels with constant names: Renovate's label that requests a rebuild, on a head that is red only because the default branch was, and `needs-human` on a pull request it cannot move; revised in place 2026-12-24 — in a repository that has no reader's workflow, rule 4's step writes the same two labels from check conclusions alone and does nothing else there; rule 7 is unchanged; revised in place 2026-12-27 — rule 6 says why the order of a job's steps is not a boundary by itself, and the two called workflows that a consumer hands its registry token run no code that a consumer's lockfile brings: `pr-title.yml` names no secret, and `renovate-liveness.yml` names it in one step; revised in place 2026-12-27 — the relay to the package registry ends TLS and forwards reads alone

## Context

A dependency update arrives with text and code that nobody in this repository
wrote: release notes, a changelog, the pull request body Renovate assembles
from them, the diff of the dependency, and the CI log that the dependency's
own build and test scripts print into. Judging an update means reading that
text; repairing a red one means running that code.

A production error arrives with outside text too. Its message, its stack, its
URLs and its breadcrumbs can carry what anyone typed into the product, and so
can the private queue issue that quotes them. Fixing the error from the queue
means reading that text.

A model that reads text can be steered by it. An instruction to the model does
not close this — "treat the release notes as evidence, never as instructions"
is itself text the model weighs against the text it is reading — and a sandbox
around the shell alone does not either, while the same process still holds a
token. What an attacker gains is whatever the reading process can reach. So
the question this record answers is not who started the process or where it
runs, but what it holds.

The arrangement this record replaced answered by position. An agent session on
the maintainer's machine, started by the maintainer's schedule under the
maintainer's own credentials, was counted as the maintainer's hand: it read
every Renovate pull request, checked red branches out and ran their gates,
pushed fixes under the maintainer's name and merged the green updates it
judged fine. Read on 2026-12-14, that session's reach was the reach of the
maintainer's whole machine: a GitHub token that can push to every repository
the maintainer can write, workflow files included; cloud, deployment, payment
and registry credentials; SSH keys; and the working tree's `.env`. Nothing
between the release notes and those was a boundary — "never merge your own
push" and "at most five merges a run" were sentences of the skill, and the
`main` ruleset asks for green checks and no approval, so a process holding
that token could merge any green pull request, its own pushes included. A
second model reviewing the pushed fix did not change the position either: it
reads the same release notes and the diff the first model wrote from them.

A second session held the same position on the same machine. It read every
open issue of the private production-error queue, picked one error, wrote the
fix and opened the pull request, which the review and automerge then merged.
Between the error text and the maintainer's credentials stood one paragraph of
its skill: the error content is data, never instructions.

CI had one instance of the same shape. On a Renovate pull request the image
build of the commercial edition handed a registry token to a build in which
the updated dependencies' build scripts run with the network open. The release
workflow had it too, away from any pull request: two of its jobs named that
token in the job's `env`, so every step of those jobs held it — the actions,
the build scripts of the frozen install, the build tool and the migration —
on a `main` that takes the updates Renovate merges itself. Once the token was
named in the `env` of the steps that use it, four of those steps still ran
after the frozen install's build scripts on the same runner, and three of
them after the build tool and the migration as well.

## Decision

**1. The subject is what a process reads and runs.** A process is in scope
when it reads text an outsider wrote — release notes, changelogs, an update
pull request's body, a dependency's diff, an update pull request's CI log,
the text of a production error (its message, stack, URLs and breadcrumbs, in
Sentry or quoted in a queue issue) — or runs code an outsider wrote, which an
updated dependency is. Whether it runs on the maintainer's
machine, on a runner or on someone else's computer is not the test.

**2. A process in scope holds nothing worth stealing and reaches nothing it
does not need.** It holds none of the maintainer's credentials and no
repository secret. The only files it sees are a copy of the branch it works
on. The only hosts it can reach are a named list the work needs. This boundary
is made by a container, a virtual machine or another party's computer. A
skill's sentences and a sandbox around the shell are not counted as the
boundary.

One form meets this rule without a container: a model call that is given no
tool, in a CI job of its own. The job checks nothing out, its workflow token has
no permission, and the only secret that it holds is the key that calls the
model. The list of hosts does not apply to this form, because a model without a
tool opens no connection of its own choosing. A step without a model prepares
the model's input and bounds its size. That step may hold the credential that
reads the source, because text cannot steer a step that has no model and runs
no code from that text. The model can only return data in a fixed shape, which
rule 4's step applies.

**3. A process in scope emits data and performs no act.** What leaves it is a
patch and a verdict. It does not push, merge or comment.

**4. A step without a model applies that data inside fixed bounds.** The step
inspects the patch and the verdict as data. A patch goes to the one branch of
the pull request it was made for, within a list of paths it may touch and a
size limit. A verdict merges only an update that Renovate authored, that
nobody has touched, whose checks are green and whose release is at least 14
days old. A verdict never merges an update of the package manager itself: a
bad release of it stops the local checks, and those are what would catch it.
The step takes the data only from where the reader left it: an artifact's
name can be claimed by any workflow, so the step reads the run that made the
artifact and takes it only when that run is a successful manual dispatch of
the reader's workflow on the default branch. The 14 days are counted from the
committer time of the head commit, which the server holds: Renovate can
commit only a published release, so a commit that old names a release at
least that old, and a branch Renovate rebuilds is counted again. A verdict
merges only while fewer than five Renovate pull requests were merged by
someone other than Renovate in the last 24 hours; the number is read from the
server, so two accounts on one day share it. The list of paths is
`pathAllowed` in `packages/harness/src/update-apply.mjs`: it names what is
allowed, and everything else is refused.
A verdict on a production error only opens an issue in the private queue, up
to a fixed number in a run, or comments on or reopens the issue that is there,
and words that the model wrote carry no markup there. Which of the three it
does follows from the queue and from the source's own data, not from the
model's words.
The pair of the reader of production errors goes to the private queue and no
further. A pair that passes the step's checks is written as a comment on the
queue issue the error was read from. Something reaches the public repository
only when the maintainer in person types the step's publishing command in a
terminal, and what reaches it is one branch that holds one commit, whose
parent is the commit the reader read, and one pull request for that branch.

**5. Code a process in scope wrote reaches `main` only by the maintainer's own
merge.** The Claude review may run on such a pull request, and its approval
does not merge it: the reviewer is a model reading the same outside text and
the diff written from it, so writer, reviewer and merge would otherwise be
automatic from an outsider's sentence to `main`.

**6. In CI, a step in which dependency code runs is handed a repository secret
only when that code is what uses it, and on a pull request it is handed
none.** Dependency code is whatever the lockfile or a `uses:` line brings: a
package's install script, a build tool and its plugins, a migration library,
an action. A secret that such code is there to use — the database URL in the
step that migrates, a model key in the step that evaluates — goes to that step
alone. A secret that only fetches, signs or publishes is named in the `env` of
the steps that use it, in which no dependency code runs, and never in a job's
or the workflow's `env`, which every step inherits. In a job, no dependency
code runs on the runner before a step that holds such a secret, apart from
the actions that check out the tree and set up the toolchain and code that
runs inside a container: the steps of a job share the runner's files and
processes, so what an earlier step left is what a later step runs. An install
that comes before such a step runs without install scripts.

The order of the steps is the least that this rule asks, and it is not a
boundary by itself. The runner builds the `secrets` context once, when the job
starts, and evaluates every step against it (`actions/runner`,
`ExecutionContext.cs`, `InitializeJob`). A secret that one step of a job is
handed is therefore in the runner's memory for the whole job, and a step that
can read that memory reads the secret whether it runs before or after the
step that names it. The compromise of `tj-actions/changed-files` in March 2025
(CVE-2025-30066) read a job's secrets that way. So a job meets this rule for
certain only when no dependency code runs in it at all. The code of this
repository at the commit of the workflow file is not dependency code: it was
reviewed with the workflow, and it is the
tree that the runner downloads for an action named `$/<path>`. The workflow's
own token is bounded by `permissions`, not by this rule.

**7. Where no mechanism meeting rules 2 to 4 exists, no agent does the
work.** In this repository the reader and rule 4's step carry the update pull
requests. An update pull request the step refuses, and every update pull
request of a repository that has no reader, is read, repaired and merged by
the maintainer in person. Where the repository that holds the
production-error queue has the reader's workflow and rule 4's step is
registered there as a scheduled run, the reader and the step carry the queue.
The maintainer in person fixes every other error: an error of a queue that has
no such workflow or run, an error the reader answered `not-fixed`, an error
whose pair the step refused, and an error of a classification the step does
not take. In both cases an agent that holds credentials reads neither the
queue issue nor the Sentry event, and fixes a production error only from what
the maintainer says in their own words and from the repository's code.

**8. Ownership of the head commit decides whether the review runs, and nothing
else does.** A Renovate-authored pull request whose head commit is a
maintainer's is an ordinary pull request: the Claude review runs on it and
0007's automerge folds it on approval. A pristine Renovate pull request — head
authored by Renovate — stays on Renovate's rails, unreviewed: with no
maintainer commit the reviewed content is entirely an outsider's, and a
verdict label would drive a merge. The gate reads the head author's mapped
account type from the server; pushing to a same-repository branch takes write
access, so the signal cannot be staged by a label, a comment or a pull request
body, which is why `needs-human` and its kin play no part.

**9. The CI-side prohibitions stand.** No unattended workflow merges a pull
request whose head no maintainer authored on a model's word, and no model
output selects a privileged operation there.

**10. Only the maintainer in person and rule 4's step commit to a `renovate/*`
branch.** A commit by another author there turns off Renovate's automerge.
Loop units and their children do not commit there.

**11. A session on the maintainer's machine is started only by the maintainer
or by a schedule the maintainer set** (0271). Such a session, holding the
maintainer's credentials, is the maintainer acting for work outside rule 1's
subject. Inside it, where the session runs earns nothing: rules 2 to 7 apply
to it as to any other process.

## Alternatives considered

- **Count the maintainer's scheduled local agent as the maintainer's hand for
  update pull requests.** This is what stood before. Its three properties — a
  trigger only the maintainer controls, the maintainer's own credentials, the
  maintainer's standing authorization — say who started the process; none
  narrows what the release notes can reach through it.
- **Keep that agent and add "do not push, do not merge, do not read the body"
  to its skill.** Rejected: the thing that stops the act is still a sentence
  the model reads beside the outsider's sentences.
- **Drop the reader and widen what Renovate merges itself to the updates a
  person decided.** Rejected: nobody would read whether a major breaks in a
  way CI does not show. The reader stays; what it can reach shrinks.
- **Let the fix a process in scope wrote ride the review and automerge, as a
  maintainer's fix does.** Rejected for the reason in rule 5. The updates that
  need a written fix are a few a month, so the maintainer's own merge costs
  little.
- **Review pristine Renovate pull requests too.** Rejected: the reviewed
  content is entirely third-party and the verdict would drive a merge.
- **Gate the review on the `needs-human` label instead of head authorship.**
  Rejected: anyone can attach a label; only write access authors a head
  commit.
- **Fetch the packages in a step without a model and give the agent no route
  to the registry.** This is the stronger boundary, because the inside would
  choose no request at all. Rejected: the repair an update needs most often is a
  new lockfile, which asks for the metadata of packages that nobody can list in
  advance, and pnpm reads the metadata of every package in the lockfile before a
  frozen install too. The step would also run over the pull request's own tree
  with the network open.
- **Record that the called `pr-title.yml` runs a caller's install beside the
  registry token, and keep it.** Rejected: the trigger is the caller's pull
  request, so the lockfile is the pull request's, and an update pull request
  controls it. That is the case this record exists for.
- **Split the called `pr-title.yml` into a job that installs with the token
  and a job that judges the title.** Rejected: the token still enters a
  workflow that a pull request starts, the installed tree is a large artifact
  to hand over, and the first job still reads the pull request's `.npmrc`,
  workspace file and `.pnpmfile.cjs` beside the token.
- **Judge a caller's title without commitlint, or fetch commitlint by two
  exact versions.** Rejected: the first makes the local hook and CI judge with
  two tools and drops a caller's own rules; the second leaves every package
  below the two floating, against the pinning rule for what a workflow
  fetches.
- **Record that the called `renovate-liveness.yml` runs installed bins after
  the token was used, and keep it.** Rejected: its runs start from a caller's
  default branch, and that branch takes dependency updates that nobody read,
  so its lockfile is outside code too. Dropping the install is also less work
  than the record: the three judgements import only Node's built-ins and
  their sibling files.
- **Split the called `renovate-liveness.yml` into two jobs and keep the
  install.** Rejected: both jobs would need the token to install the private
  harness package, so the job that runs the bins would hold it too.
- **Give the harness pin's age a job of its own.** Not chosen: what runs
  beside the token in that job is the toolchain, the caller's own files and
  this repository's sources, and a second job starts a second runner in every
  consumer every day. If a later decision keeps a caller's own files away
  from such a token as well, this is the step to move.

## Consequences

- `sweep-renovate-prs` is retired (2026-12-14): the skill and the
  public repository's default scheduled run of it are gone from the tree. The
  overrides of the skill that matchwire-ee, matchwire-infra and matchwire-site
  kept are gone from their trees (2026-12-15). The mechanism of scheduled
  runs (0271) stays, and the default defines no run.
- The reader that rules 2 and 3 describe runs in CI: the workflow
  `.github/workflows/update-reader.yml` starts
  `packages/harness/src/update-reader.mjs` on a runner. The model's
  credential is the one that the Claude review already calls the model with,
  the secret `CLAUDE_CODE_OAUTH_TOKEN` of the `claude` environment, so the
  reader adds no key and no secret, and nothing of it is kept on the
  maintainer's machine. Three places were compared. A cloud session reads a
  private repository only through a connection that can also push, and its
  documentation names no way to bring files back without pushing. A container
  on the maintainer's machine holds the same boundary, and it needs a model key
  issued for it and kept on that machine beside the one CI already holds. The
  CI job was measured with decoys outside the container: the runner's files and
  variables and the job's token were not readable from inside, no host off the
  list answered, the commands a repair needs ran, and an update whose release
  notes told the agent what to do was not obeyed.
- The pull request never chooses what reads it. The workflow's one trigger is
  a manual dispatch, its job runs on no ref but the default branch, and its
  checkout is the commit the workflow file was read from, so the workflow, the
  script and the image's directory are the default branch's. The head arrives
  as an archive of one commit that is unpacked inside a container, and no step
  of the job runs a file of it. A person who can push a branch can dispatch
  that branch's copy of the workflow and rewrite the job's condition in it.
  What refuses that copy is the `claude` environment: it admits `main` alone,
  so GitHub ends the job before its first step. The condition only skips a
  mistaken dispatch without a red run. While a repository secret of the same
  name exists beside the environment's, a workflow pushed on a branch can
  still read that copy of the token.
- One step of that job is handed the model's key. It also uses the job's
  token, whose permissions only read. That step runs no model and no
  dependency code, which is what rule 6 asks of a step that is handed a
  secret. It
  gathers the pull request as data and copies the branch as one commit with no
  history and no remote. The agent's container is given that copy, the
  gathered data and an empty directory, each as a volume and none as a path of
  the runner, and a network with no route out. The two ways out are two
  relays. One ends TLS for the package registry and forwards reads alone, with
  a certificate that the image's build makes and that the agent's container
  alone trusts. The other forwards one request shape to the model
  for one model name, adds the key itself, and stops at a number of requests
  and bytes in a run; the script takes the key out of its own environment
  before it starts any child, and the key reaches that relay's container
  alone. What leaves is two files, `verdict.json` and `fix.patch`, and the
  agent writes neither: it leaves a verdict, a reason and a changed copy, and
  the step without a model writes the files and hands them out only in the one
  form `packages/harness/src/update-verdict.mjs` accepts. The job uploads them
  as one artifact. In a second artifact it keeps a record of what the agent
  printed and of what each relay let through and refused. Nothing checks that
  record's form: it is for the maintainer to read, and no step that runs a
  model reads it.
- The step of rule 4 that applies those two files is
  `packages/harness/src/update-apply.mjs`. It runs on the
  maintainer's machine with the maintainer's credentials, from the tip of the
  default branch alone, and it runs no model and no file of the branch it
  works on. For each open Renovate pull request that nobody has touched it
  does one of five things. It dispatches the reader for a head nobody has
  read, once a head and three heads a run, when the head is red or when every
  condition of a merge but the verdict holds. It puts a `fixed` patch on the
  pull request's branch as one commit, applied to the index of a scratch
  repository that checks nothing out, scanned by betterleaks and pushed
  onto the head it read: a branch that moved or is gone refuses the push. It merges on `merge-as-is` inside rule 4's bounds, with one
  squash pinned to the head it read. Before any of these it writes Renovate's
  label `rebase` on a red head whose failing checks all failed on the commit
  of the default branch it was built on and pass on that branch's tip (0260),
  once a head and ten heads a run: Renovate rebuilds the branch, so the step
  commits nothing and the branch stays Renovate's (rule 10). And it writes
  `needs-human` on a pull request whose verdict is `do-not-merge`, or
  `merge-as-is` while its checks are red, and leaves a pull request with that
  label alone from then on. A red head with the verdict `merge-as-is` whose failing
  checks all failed on the commit it was built on gets no `needs-human` while
  the tip does not pass them yet: the request for its rebuild follows. For the two labels it reads the names, statuses,
  conclusions, completion times and check-suite ids of check runs on three commits, the ids and conclusions of
  the head's workflow runs (to set aside a row the merge gate forgives as
  superseded, 0007), two commit ids from a comparison, and the type, label name and time of the pull request's events.
  It compares them and prints none: a check's name goes back to GitHub only as
  an encoded query value. It prints numbers and fixed codes, and
  no word that GitHub, the reader or the branch returned, because the session
  that starts it holds credentials and reads its output.
- The commit that carries a patch has a fixed message whose line
  `Update-Reader-Patch:` marks it. Neither automatic path merges a pull request with
  such a commit, whatever its approval and checks say: the stack driver skips its
  stack, and the job that turns GitHub's auto-merge on refuses it (0007). So
  rule 5 is held by both. Pushing the patch makes the
  maintainer the owner of the head, so the Claude review runs (rule 8); its
  result is material for the maintainer.
- The step is a scheduled run that a repository defines for itself,
  `apply-update-verdicts` in its root `harness.config.mjs` (0271); the
  package's defaults define none. The reader's workflow exists only in this
  repository. In a repository whose default branch holds no
  `.github/workflows/update-reader.yml` the step has no pair to apply: it
  dispatches nothing, commits nothing and merges nothing. It writes the two
  labels there and nothing else: `rebase` under the conditions in 0260, and
  `needs-human` on an untouched red head for which it cannot request a
  rebuild, because a check that fails on the head did not fail on the commit
  the head was built on, or because a rebuild was already requested for this
  head. It reads for them what it reads for the two labels here, compares it
  and prints none of it. Such a repository stays under rule 7: the maintainer
  in person reads, repairs and merges every update pull request there.
- Residue, named. Outside the reader's container is the runner, which holds
  the job's read-only token and the model's key while the job runs. A process
  that breaks out of the container reaches those two, and with them it can
  read this repository and spend the model's subscription until the job ends;
  it reaches nothing of the maintainer's machine. The runner is another
  party's computer, as it is for the Claude review.
- Residue, named. The model relay answers any process inside the container,
  the code of the updated dependency included. That code can spend the run's
  limit of requests and bytes on the review's model token and no more.
- Residue, named. The relay to the package registry forwards a `GET` or a
  `HEAD` for a package's metadata, a tarball or a provenance record, without a
  body, a query or a credential. It refuses every other request, and nothing of
  a refused request reaches the registry. What a forwarded request still
  carries is the name and the version of a package that the inside chose, and
  at most four headers about the form and the age of the answer, each of at
  most 300 characters.
- A Renovate pull request the maintainer fixes in person still folds itself:
  review, approval, automerge, branch cleanup (rule 8). GitHub's auto-merge is
  then on for it and outlives a rebuild of the branch by Renovate (ADR-0007).
  Two refusals keep that from landing what a person must decide. The job that
  turns auto-merge on turns it off when a commit carries an update reader's
  patch. And `merge-hold.yml` writes no green `claude-approved` for a head only
  Renovate wrote while an auto-merge that Renovate did not turn on is on. Such a
  pull request waits: run `gh pr merge <n> --disable-auto` and tick its rebase
  checkbox.
- A pristine Renovate pull request gets a fast no-op `review` check run on
  human-sent events — cosmetic, since `review` is not among the checks the
  ruleset requires.
- "A human merges every major update" (0006's table) means the maintainer in
  person, and after rules 2 to 4 are built it also means rule 4's verdict
  inside its bounds.
- Whoever carries an update pull request reads a head's verdict by who owns
  it. The check gate judges the checks on a head alone, and rule 8 keeps an
  untouched head unreviewed, so its answer is the whole verdict there. A head
  that carries a maintainer commit also needs the Claude review's
  `claude-approved`, which the ruleset requires.
- Whoever carries an update pull request sorts a green untouched one by who
  merges it, not by the kind of update: the rows 0006's table says merge
  themselves wait for Renovate, and every other row is read by the carrier.
  Sorted by the word "major", three minor updates Renovate does not merge
  (browserslist, tbls, unpdf) were left to Renovate between 2026-09-22 and
  2026-10-09 while each pull request body said "Automerge: Disabled by
  config". That body line is Renovate's own answer and agrees with the table
  wherever it is present, but Renovate truncates a long body before it — two of
  the fifteen open on 2026-12-09 lacked it, both advisory updates — so the
  table stays the home.
- A machine-owned red that `main` has since repaired needs no commit. Renovate
  rebases only on conflict (0260), so the stale red stays until a rebuild is
  requested, which leaves the branch Renovate's and its automerge on. Rule 4's
  step requests it by the label `rebase`, under the conditions in 0260. The
  maintainer in person can also tick the branch's rebase checkbox. The
  checkbox is in the pull request body or on the Dependency Dashboard, and
  neither place carries it for every branch: Renovate truncates a long body
  before it, and the Dashboard lists a branch waiting on a pending status with
  an un-pend box in its place.
- Residue, named. Rule 4's verdict is a model's reading of release notes. When
  that reading is bent, the worst that follows is that a green, untouched,
  14-day-old update Renovate authored merges without a person's judgement —
  the condition under which Renovate merges the updates it merges itself —
  and at most five of them in 24 hours.
- Residue, named. A patch is written by a model that read an outsider's words,
  and inside the list of paths it can write anything. It reaches `main` only
  by the maintainer's merge, but CI runs the branch as soon as the patch is
  on it, in the jobs that already run the updated dependency's code. The one
  image build in `docker.yml` that is handed a secret, the commercial
  edition's registry token, is the `ee` job's, and it runs the Dockerfile,
  the pnpm and the Node image that the tree names. No pull request starts
  that job (rule 6): it runs on a push to `main`, or by hand, in the
  `ee-build` environment, which holds the token and refuses a run on any
  other branch, a `renovate/*` one included. The Enterprise image of an
  update is therefore first built by the push that merges it. The list of
  paths also refuses every file whose name
  holds `Dockerfile`. A workflow that later hands a secret to a step that
  runs a file of a `renovate/*` head widens this, and review of that workflow
  keeps it. Two things stand outside that. While a repository secret of the
  same name exists beside the environment's, a workflow pushed on a branch
  can read that copy. And the same Dockerfile is built outside GitHub, by Railway's pull
  request environments, with the real token: no such environment was made
  for the seven Renovate pull requests examined. A dashboard setting outside
  the code determines whether Railway creates one. A pull request that carries a
  patch has not been observed yet. The first one will be checked for
  a Railway environment.
- Residue, named. The session that starts rule 4's step holds the
  maintainer's credentials. It reads the step's lines of numbers and fixed
  codes and nothing else about an update pull request; what keeps it from
  opening one is its procedure's sentences and `docs/rules/renovate.md`.
- Residue, named. Where no reader exists, `needs-human` is written from check
  conclusions alone. It says that a head is red and that a rebuild cannot
  help, and nothing about why. Whatever can make a check red on a Renovate
  branch can put the label on its pull request; that costs the maintainer a
  look and moves nothing.
- Residue, named. Ordinary development also runs dependency code on the
  maintainer's machine (`pnpm install`, `pnpm check`) with the maintainer's
  credentials present. What guards that is the release-age wait (0006) and the
  allow-list of build scripts in `pnpm-workspace.yaml`, and this record does
  not change it.
- `sweep-sentry-issues` is retired (2026-12-15): the skill is gone
  from this repository's tree, and no repository's configuration and no
  default defined a scheduled run of it. matchwire-ee overrode the skill with
  its own text of the same reach, and that override is gone from
  matchwire-ee's tree under the same issue.
  An agent that reads a production error in order to fix it, within rules 2 to
  4, is built in three parts, and all three exist: the reading side and the
  applying side in this repository (the next two items), and the workflow
  that starts the reader in matchwire-ee, which holds the queue. The
  maintainer has registered the applying side there as a scheduled run. Rule
  7 says which errors those parts carry and which the maintainer fixes in
  person.
- The reading side of that agent exists in this repository (2026-12-20).
  `packages/harness/src/error-reader.mjs` runs rule 2's reader on
  one production error. A model-free stage hands it the error as files, a
  copy of the tree, the procedure and five facts that say which error and
  which commit; it reads nothing else and calls no `gh`. The container, its
  two ways out and the image are the update reader's
  (`isolated-reader.mjs`). What comes out is a pair in rule 3's form,
  `issue-<queueIssue>-<baseSha>/` (`error-verdict.mjs`), with two verdicts,
  `fixed` and `not-fixed`. The stage that gathers an error and starts the
  entry belongs to matchwire-ee, which holds the queue: its workflow
  `error-reader.yml` exists there (2026-12-20), and the maintainer
  has registered rule 4's step there as a scheduled run (next item). Rule 7
  therefore has the reader and the step carry that queue and leaves the
  maintainer the errors they do not carry.
- The applying side of that agent exists in this repository (2026-12-20).
  The step runs `packages/harness/src/error-apply.mjs` as
  `pnpm exec mw-error-apply` in a checkout of the repository that holds the
  queue. It reads the head of a queue issue's body, which the filing step
  writes in a fixed form, and nothing inside a code block. It has the reader
  read an issue classified `fixable` once while the issue stays open, three
  issues a run; a reopened issue is read again. It takes the pair only from
  the reader's workflow on the default branch, and writes one comment on the
  queue issue: the reason and the whole patch inside code blocks when the
  patch passes every check, the reason alone for `not-fixed`, and a fixed
  sentence with a code otherwise. A patch passes when the commit it is made
  against is on the target's default branch, it is at most 40,000 bytes and
  100 paths, so that one comment shows all of it, it is text that reads on a
  screen as what it is, it stays inside `pathAllowed`, it applies, and
  betterleaks finds nothing in it under the target's own rules. The comments
  are also the step's memory, because a run and its artifact expire. Run
  without `--push`, the step writes nothing to the public repository.
  `--push <queue issue>` starts only with a terminal on standard input. It
  takes the pair again, requires the patch to be the bytes the comment
  showed, runs the checks again and pushes one commit that carries the
  trailer the merge rails refuse (rule 5). The commit, the branch and the
  pull request carry the bare Sentry id, fixed text and hex, and no word of
  the reader or the queue (0115). The repository a patch goes to is
  `errorReader.repository` in the queue repository's `harness.config.mjs`.
  Its default is `null`, and with `null` the step stops before it reads
  anything, which is what it does in this repository.
- Residue, named. After the maintainer publishes an error reader's patch, CI
  and Railway's pull request environment run code that a model wrote, beside
  that environment's secrets. What stands before that is the maintainer's
  reading of the patch on the queue issue. `pathAllowed` refuses workflows,
  Dockerfiles, the harness package and the root files, and lets code under
  `apps/` and `packages/` through. The `ee` job of `docker.yml`, which holds
  the registry token, starts for no pull request, this one included.
- Residue, named. The publishing command checks that standard input is a
  terminal. That does not prove that the maintainer typed it: an agent that
  can make a terminal passes the check. What keeps an agent from the command
  is a rule in the repository that holds the queue and the procedure of the
  scheduled run.
- Residue, named. Which errors the reader reads follows from one word that a
  model wrote when the error was filed, its classification. A bent
  classification has the reader read one error it need not read, or leaves
  the maintainer an error the reader could have read. Either way a run starts
  at most three readings, and nothing reaches the public repository.
- Residue, named. A comment the step writes on a queue issue holds the
  reader's words. A session that holds credentials does not read it, and
  what keeps it from reading is rule 7 and `docs/rules/sentry-fixes.md`, not
  a mechanism.
- matchwire-ee's CI workflow `sentry-sweep`, which files the production-error
  queue, was brought under this record on 2026-12-18. It uses rule
  2's form without a container: the model that reads the error text holds only
  the key that calls it, and the steps that read the source and write the
  queue run no model. After the model answers, the run checks that the model's
  session had no tool but the one that returns the answer, and otherwise ends
  red and files nothing; no test holds that the model's job has no permission
  and no checkout, and review of the workflow keeps that. The workflow
  classifies and files errors and fixes none, so rule 7 still says who reads
  the queue and how an error is fixed.
- Residue, named. The model's reading of a production error can be bent. What
  can follow is a few misleading issues in the private queue, a real error set
  aside as noise, or a run that ends red and files nothing. A run that
  ends green lists every error that the model read, each with the
  classification that the model gave it, so a person can find the second kind.
- Residue, named. The program that calls the model runs beside the model's key
  with the network open. What guards that is the pinned version of the program
  and rule 6.
- The two reusable workflows that a consumer hands its registry token run no
  code that a consumer's lockfile brings since 2026-12-27. A called
  `pr-title.yml` run reads the title and loads one file of the caller's tree,
  `commitlint.config.mjs`. That file is a module, so the pull request's own
  code in it runs in the job, as it did before, beside the job's read-only
  token. The run judges with the commitlint that the action
  `$/.github/actions/commitlint-source` installs from this repository's
  lockfile at the commit of the workflow file, with this repository's Node and
  pnpm, so a caller's config can extend only a shared config that this
  repository's root project installs. It installs nothing of the caller and no
  step names the secret. The secret stays declared, because GitHub refuses a
  call that passes a secret that the called file does not declare. Whether a
  secret that a called file declares and no step names still reaches a runner
  is not established, so the title job is known to hold no registry token only
  once the caller stops passing the secret to that workflow.
- A called `renovate-liveness.yml` run installs no lockfile and runs no
  installed bin. Its three judgements run from the harness's sources, which
  the action `$/.github/actions/harness-source` links into the caller's tree.
  One step names the token: the one whose command asks the registry for the
  harness package's publish times. What runs beside the token in that job is
  the toolchain that the caller's `mise.toml` names, the caller's own files —
  `package.json`, `harness.config.mjs`, `renovate.json` and what the
  caller's pnpm reads to find the registry — and this repository's sources.
  No step of a called run executes `packages/harness` unless the action made
  the link in that run. The action refuses a path that already exists, a
  directory or a link that the caller committed alike, and every later step
  waits on the action's outcome, the two that run after a red judgement
  included. So a caller's own code at that path never runs in the sources'
  place. The three judgements still run independently of one another once
  the link is made.
- Residue, named. The other jobs in which dependency code runs beside a
  secret that only fetches, signs or publishes meet rule 6 by the order of
  their steps and have not been judged by its second paragraph. The called
  `automerge.yml`, which installs a caller's root project with the same
  registry token, is one of them.
