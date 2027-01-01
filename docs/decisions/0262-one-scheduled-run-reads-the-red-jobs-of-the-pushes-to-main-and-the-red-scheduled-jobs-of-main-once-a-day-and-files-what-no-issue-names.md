# 0262 — One scheduled run reads the red jobs of the pushes to main and the red scheduled jobs of main once a day and files what no issue names

Status: Accepted (2026-11-24), revised in place 2026-12-31 — the production
deploy's red runs are read too; amended 2026-12-31 — the reds are filed as
issues of this repository under the label `main-red`, and a red of the
production deploy is not filed; amended 2027-01-01 — a CI workflow without a
model files the reds, and it is set hours ahead of the repair because GitHub
starts scheduled runs late

## Context

A push to `main` runs the same `ci.yml` jobs a pull request does — the unit
lanes, the integration lanes, the visual lane, a migration smoke — and a red
one there stops nothing: the merge has happened, no check on `main` is
required of anything, and nobody is told. The end-to-end workflow does not
run on a push. The same push starts eight more workflows — the release tag,
the generated files, the secret and dependency scanners, the workflow lint —
and a red run of one of those is in the same place. The images, the package
publishing and the production deploy are not among them: a release tag starts
those, and a red run there waits on nothing either. Six more workflows start
when another run finishes — the release pull request, the review, the merge,
the repairs of a dependency update — and run on `main` whatever pull request
the finished run belonged to. A job a schedule starts on `main` is
in the same place: no pull request waits on it, and its workflow writes
nothing when it fails. The nightly quality sweep (ADR-0223)
reads the scheduled evaluation and exploration runs and leaves the
deterministic checks to the pull request, where they run — which is right
before a merge and leaves the push to `main` with no reader after it. That
sweep diagnoses what a run found when somebody starts it, and reaches two of
the workflows that run on a schedule; whether a red job has an issue at all
is a question it was never asked. The loop
watches the head of its own pull request and stops watching at the merge.

Measured over the 61 pushes to `main` between 2026-11-22T11:00Z
and 2026-11-24T04:40Z: four unit-lane jobs were red and none had an issue.
One was a web test that failed about one run in ten. It was red on the push
that merged it, seven minutes after the merge; `main` then ran it seven more
times and passed, and replayed the passing result four times (ADR-0062), and
eight hours later a pull request that touched none of it was refused three
times by that test. Two more were a package index that could not be fetched
while the lane installed its browser, and one was a backend test that failed
once.

Measured over the 195 pushes to `main` between 2026-11-18T15:00Z and
2026-11-25T15:00Z: fifteen jobs were red in the fourteen runs that did not
end green, and six of the fifteen were not unit lanes — four in the visual
lane, on the same package index, and two in the integration lanes. A reading
of the jobs named `check-*` passes over those six, and one of them, an
integration test that failed once, had no issue under any name. Beside the
fifteen, the two jobs that only gather other jobs' results were red eleven
times, each time for a red already counted. The jobs of those fourteen runs
are the same requests whichever of their jobs are read.

Measured over every run those 195 pushes started, 1,571 runs of nine
workflows: outside `ci.yml` two ended red, both in the one job of the release
workflow, and no issue named either. Each was green again on the next push —
one a refused pull-request operation, one a dropped connection. No run timed
out or failed to start, and none of the 1,571 had been re-run. That list is
past the thousand rows one filtered list returns; the same window asked for
the runs of one red conclusion returns fifteen rows, the thirteen of `ci.yml`
and those two. Nothing stands between that job and a red that does not clear:
it runs on a token, and with the token expired every push would be red, no
release would be tagged, and nothing would say so.

Measured over the runs the release tags started: the smoke job of the package
publishing was red on every release from 2026-10-22 to 2026-11-03, 68 runs,
and the issue that names it was filed on the twelfth day. On 2026-11-02 alone
twelve tags left it red. Its job name carries the tag, so each of those twelve
had a different name. A red production deploy is recorded in a private queue
(ADR-0115), but nothing reads that queue on a schedule. Nine releases in a row
once left the deploy's `smoke` red, and nobody acted for a day. A run list
asked with no branch holds the tag runs beside those of `main`: for those
eight days, filtered to the failed runs, sixteen rows — the fifteen above and
one red deploy. A row says its ref's name and not whether the ref is a tag;
one more read answers that.

Measured over the runs a finished run started on `main` between
2026-11-18T15:00Z and 2026-11-26T15:00Z: 23 ended red, in four workflows,
and no issue named any of them. One was the job that opens the release pull
request, green again on the next run. Six were the merge workflow, and the
three read each named one pull request whose merge GitHub had refused — an
error on its side, a merge already under way, a branch that no longer merged
cleanly; that workflow writes a refusal nowhere but on its own run. Eight
were the workflow that drafts a repair on a dependency update, and the three
read had each crashed on a dropped connection while writing the comment that
is its only announcement. Eight were the review, and the five read were each
the review refusing one pull request by design — its sign-off check had not
passed or could not be tied to one pull request, or its head had moved while
the diff was read (ADR-0004); the owner of that pull request learns it from
the watch on the pull request. The count is not always
that small: from 2026-11-10 to 16 these workflows ended red 67 to 218 times a
day, and the unfiltered list of one ordinary day is 1,253 rows.

The issue had been filed as "the cache hides the flake". The count says
otherwise for a test whose inputs keep moving: `main` ran it for real more
often than it replayed it. The red was there to be read. What a replayed
result does hide is a lane whose inputs do not move — nine packages ran no
test in any of the 58 runs whose logs were read — and that is a separate
question (see Consequences).

Measured over the runs the schedules started on `main` between 2026-09-01 and
2026-11-25: the nightly evaluation's live retrieval job failed every night
from 2026-10-24 for a month, on an expired key, with no issue until somebody
read the run for another reason. The run it belongs to was no signal: another
job of the same run had been red on 66 of 78 nights, so the run was red
before that night and after it. A weekly job had failed fifteen weeks out of
sixteen, the daily quality jobs for seven weeks, a dependency-bot probe for
thirteen days. The failure mail of the account the runs belong to had
delivered nothing in that time. The reds were there to be read here too, and
only job by job.

## Decision

**One scheduled CI workflow without a model reads the reds nothing waits on
once a day and files each one that no issue names: the jobs of the pushes to
`main` and of the release tags, of the runs a finished run started on `main`,
and of the runs a schedule started.** The workflow is `main-reds.yml`. It
is set for 00:47 in the maintainer's time, because GitHub starts the scheduled
runs of these repositories four to eight hours late (measured 2026-12-24 to
2027-01-01) and the filing has to end before `repair-main-reds` starts at
09:30. It does not wait for the nightly integration run, which starts as late:
a failure that comes after the filing is filed the next day. The workflow runs
`main-reds-file.mjs` of the harness
package. That program takes four readings, which `mw-main-reds` also prints for
a person. The first lists the
`ci.yml` jobs that failed or timed out on the pushes to `main` in the last 48
hours. The second lists the jobs that failed or timed out in every
other run those pushes started that ended red, and in every run a tag
started that ended red, one line per workflow file and job name. The third lists the jobs that failed or timed out in
the newest red run of each workflow a finished run started on `main` in the
same 48 hours, keyed the same way. The fourth lists the jobs that
failed or timed out in the runs a schedule started on `main` in the last
eight days, keyed the same way.
The rules that keep this honest:

- **A reading states how much it read.** Each reading ends in a line that
  counts its runs, so no line above it means no red; a reading that failed,
  came back short or in another shape prints no count and the instrument
  exits non-zero, with the other readings still printed. The workflow
  files what the other readings found and then ends red: a missed reading is
  retried the next morning, and holding the rest for it would delay them.
- **One key is one issue, and a `ci.yml` red has a key too.** The key is
  `<workflow file>#<job name>`. Until 2027-01-01 a `ci.yml` red of a push was
  searched by its job id, and the filing run judged which ids were one
  failure. An id is new with every push, so a program cannot find the issue of
  yesterday's failure by it. The job name stays the same: the seventeen red
  jobs of the measured week have six names. The cost is that two different
  failures of one job share an issue while it is open. Whoever repairs the
  first one reads the job's newest runs before closing the issue. A failure
  after the close is filed again.
- **Every attempt of a `ci.yml` push is read.** A job that failed and was re-run to
  green is still a line, for every run created inside the window. The run never
  re-runs a red job on `main` to clear it: the
  green that follows says the test passes sometimes, which was not in doubt.
- **A scheduled red is read by job, and named by what does not change.** A
  run that is red every night says nothing the night one more of its jobs
  fails, so the reading goes to the jobs of every run that completed without
  ending green. A job that fails every night is one line, keyed by its
  workflow file and job name, carrying the newest failure and the number of
  red runs — a nightly job id would have the run add a new id to the same
  issue every day. An open issue that names the key answers the line; so does
  one closed after the line's newest red, which is a repair the schedule has
  not run again yet. A red after the issue closed is filed anew. A run that
  failed with no failed job in it is a line of its own under the workflow file.
- **The scheduled workflows are not listed anywhere.** The reading takes every
  run a schedule started, so a workflow added tomorrow is read without an
  edit. The exception is a table the instrument holds, each entry with its
  reason, and the three keyed readings leave out the same table: the review,
  whose red run is a refusal of one pull request that the pull request's
  owner is told of (ADR-0004). Its runs are counted and
  not read, and the instrument says so on the count line. The production
  deploy is not in the table: its alert goes to a queue (ADR-0115), and a
  queue that only receives a red is no reader of it.
  No workflow a
  schedule starts is in the table today; the schedule reading leaves out the
  same table so that one that decides its red run already has a reader can
  join. A workflow joins the table by a decision of its own, never because
  its red is expected for a while — an issue that names the key is what
  quiets an expected red. A workflow that serves pull requests is not in the
  table for that alone: the merge workflow and the repair drafter
  write a failure nowhere a pull request's owner reads it, and are read.
- **Only an issue of this repository with the label `main-red` answers a
  line, and only if its author is trusted.** Two repositories can both
  have a failing `nightly.yml#test`, and an issue in one must not hide the
  other's failure. The author is the workflow itself, `github-actions[bot]`, or
  a person who can write to the repository (ADR-0239). Anyone can open an issue
  that names a key, and such an issue would otherwise keep a red from being
  filed. An issue names a key with a line of its own, ``- Key: `ci.yml#vrt` ``,
  and a key elsewhere in the text does not count. A program cannot see that
  an issue covers the same failure under other words. A person who sees it adds
  the second key's line to that issue.
- **An open issue is left as it is.** The run adds no comment and edits no
  body. A daily comment on a failure that stands for weeks would hide the
  comments about its repair.
- **The text of an issue has a fixed form.** It holds the key, the failed step,
  the time and the URL of the newest failure and the number of red runs, all
  from the Actions API. A run can build a job name from a pull request, so a
  name is outside text. The program puts every name in a code span without
  backticks and line breaks, and percent-encodes the other unusual characters
  of a key. So a name adds no markup, no mention and no second key.
- **One run opens at most ten issues.** When a broken runner turns everything
  red, the run files the ten oldest, names the rest in its log and ends red.
  The next run files the rest.
- **A red of the production deploy is not filed.** The issues here
  are public, and a public history of failed production deploys is
  operational incident content (ADR-0115). The run still reads
  `deploy-prod.yml` and says in its log only how many of its jobs it left out.
  The workflows a repository keeps out of its issues are
  `mainReds.unfiledWorkflows` in its `harness.config.mjs`, and the default lists
  none, so another repository can decide this for itself.
- **The run asks only whether an issue names the red.** It reads no log and
  diagnoses nothing: the unit that carries the issue does. What a nightly
  evaluation or exploration found, whether it reproduces and where it is
  filed stay with the quality sweep (ADR-0223). A red job with no issue is
  filed here even when that sweep would later read the same run.
- **A red is a red whatever caused it.** A lane that never reached its tests —
  a package index, a browser download — is filed in the same place. It blocks
  a pull request exactly as a failing test does.
- **The jobs of a push are not listed anywhere either.** Every job of
  `ci.yml` that failed or timed out is a line, whatever its name, so a lane
  added tomorrow is read without an edit. The exception is a job that runs
  nothing of its own and only repeats the results of the jobs it waits on:
  it would be a second line for the same failure. The instrument holds those
  names with the reason, and its count line says how many of them were red.
  The list errs toward reading: a fan-in job nobody added to it is one line
  too many, which is seen the next morning, never a red that goes
  unread. A job somebody cancelled is not a red.
- **The other workflows of a push are read by the runs that ended red.**
  All the runs a week of pushes starts are more than one filtered list
  returns, so the reading asks the run list once per red conclusion — failed,
  timed out, could not start — and reads the jobs of what comes back, in its
  newest attempt. No workflow is listed: one added tomorrow is read without
  an edit, and the exception of the scheduled reading is the same table here.
  A `ci.yml` run on those lists is counted and left to the first reading. A
  line is keyed by workflow file and job name, as a scheduled one is and for
  the same reason: what breaks such a workflow is a token, an index or the
  network, it stays broken push after push, and a job id per push would be a
  new id on the same issue nearly thirty times a day. A red that the next push
  cleared is still a line; dropping it would rest on every workflow being
  one whose next green run makes up for the red one, which holds for the
  nine and is nothing a workflow added later promises. What the lists cannot
  show is a run that did not end red: outside `ci.yml`, a run re-run to
  green or cancelled with a red job in it is no line. The count line says
  how many red runs the lists returned, since a list of reds cannot say how
  many runs there were.
- **A run a release tag starts is read with the pushes.** The three lists
  are asked with no branch, so a tag's red run is a row among those of
  `main` and a quiet day costs no request more. A row whose ref is not
  `main` is read only when one more request says the ref is a tag, asked
  once per name: a branch somebody pushed has a pull request and a reader of
  its own, and a repository whose workflows run on every branch would
  otherwise have each of those reds filed. A job name that carries the tag's
  name has it replaced in the key, so a red that stands release after
  release is one key and one issue.
- **A run a finished run starts is read by workflow, from its newest red
  run.** The lists are the same three, of `main` and that event. They do not
  say which run started a row, so the reading does not ask. Only the newest
  red run of each workflow is asked for its jobs, and the line says how many
  of the workflow's runs were red: these workflows run once per finished
  run, a bad day holds two hundred red ones, and a request each, every
  morning, would spend the hour's allowance the loops share. What that
  gives up is a job that was red only in an older run of the same workflow;
  each workflow measured has one job on this event.
- **Nothing about a merge or a release changes.** No trigger, required check
  or cache rule moves. The workflow uses its own token, which reads Actions and
  contents and writes issues, and holds no secret. The reading is cheap: the
  first and fourth
  readings are one list request each and one more per run that did not end
  green; the second is three list requests, one more per red run it reads
  and one per tag those runs name; the third is three list requests and one
  more per workflow with a red run.

**Why CI, and why without a model.** Until 2027-01-01 a scheduled AI session on
the maintainer's machine did the filing. It read the public issues to find
duplicates, and anyone can write those. A session that reads an outsider's text
must not hold the maintainer's credentials (ADR-0209), and that one did. The
first form of this decision kept the filing out of CI for a reason that no
longer holds: the tracker was a separate service, and a public workflow would
have had to hold its key. The tracker is now this repository's own GitHub
Issues (ADR-0239), and the workflow's own token can write them. A trial in
another repository of the organization on 2027-01-01 showed that one request with
that token sets the label, the type `Bug` and the status `Todo` of a new issue.
What a model gave up here is the judgement that two reds are one failure. A
duplicate costs somebody one look.

Every repository that calls the workflow reads its own runs and files into its
own issues. The repair is not in CI: it needs a model and a branch, and stays a
run on the maintainer's machine that starts from an issue this workflow or a
writer filed.

**Who sees that the filing itself failed.** A red run of `main-reds.yml` is a
red scheduled run, so the next run files it under `main-reds.yml#file`, once
however often it repeats. A run that cannot file at all leaves no issue.
Therefore each scheduled run on the maintainer's machine, when it records its
start, also looks for a successful run of `main-reds.yml` in the last three
days and says so when there is none (ADR-0271).

**Why one scheduled run, and not the loop.** Several loops run side by side,
and each starts an iteration often; a reading at the head of every iteration
read the same reds many times an hour, spent the tokens of each loop on it,
and could file one red twice when two loops read in the same minute. The
scheduled runs on `main` also do not stop when the loops do: the nightly
integration run without the cache, the evaluations and the dependency probe
run every day whatever the loops are doing. One run a day reads each red once,
whether or not a loop is running. It files under the label `main-red` of this
repository. The label exists for these reds alone, so one scheduled run on the
maintainer's machine, `repair-main-reds`, can carry them. That run is defined
in this repository's own config, not in the harness defaults, because each
repository decides whether it has one (ADR-0271).

The 48-hour window covers a day on which GitHub dropped the scheduled run, and
a line read on two mornings is answered by the issue the first one filed; a red older than
the window that was never read stays unread. The eight days of the scheduled
reading hold one run of a weekly schedule with a day to spare for a late
start, and because a line there is a job and not a night, a longer look costs
requests and not lines.

## Alternatives considered

- **Read `main` at the head of every loop iteration.** Loops running side by
  side read the same reds many times an hour and spend each loop's tokens on
  it, two of them can file one red twice, and while no loop runs, a night's
  red waits however many days the next loop is away.
- **Start the loop on a schedule with a budget of no unit.** It reads only
  once a day too, but every run pays for the loop's own rehydration, and the
  reading stays a step of a procedure that every loop iteration reads.
- **Keep the filing in an AI session on the maintainer's machine.** It can tell
  that an issue covers the same failure under other words. It also reads
  outsiders' text beside the maintainer's credentials (ADR-0209), runs only
  while that machine is awake, and spends a model on a comparison of strings.
- **File from the failed run itself, one step per workflow.** A workflow that
  could not start has no step that runs, and every workflow would need the
  permission to write issues.
- **Search every issue for the key, whatever its label.** The issues of the
  repository are public, and the search would read all of them each day to find
  the few that this workflow or a writer labelled.
- **Update the open issue with each day's newest failure.** The edit could
  overwrite a line that a person added to the body at the same time. The key
  names the job, and the newest run is one look away.
- **Start the quality sweep on a timer so it reads the scheduled runs.** It
  reaches two of the scheduled workflows, and a timer would run a model's
  diagnosis every night to learn what a job's conclusion already says.
- **File the reds to the private queue of the deploy alerts.** Neither the loop
  nor the sweep reads that queue, and its own issues stand open for months.
- **Leave the production deploy's red runs to that queue alone.** The first
  form of this decision. The nine red releases showed that nobody reads it.
- **File the production deploy's red with only a run number.** That still
  leaves a public history of failed production releases (ADR-0115).
- **Leave the tag runs unread.** A day without a red tag run costs nothing
  to read, and the one red that stood was found after twelve days.
- **Read the tag runs by naming their workflows.** A workflow a tag starts
  tomorrow would be passed over in silence.
- **Read every push run that is not on `main`, without asking whether its
  ref is a tag.** Where workflows run on every branch, each pull request's
  red would be a line.
- **Read the jobs of every red run a finished run started.** On the worst
  measured day that is 218 requests an iteration.
- **Read only the release workflow among them.** That is a table of names
  to read, and a workflow added later would go unread.
- **Put every workflow that serves pull requests in the table.** Two of the
  three write their failure nowhere but on the run.
- **Leave it to the failure mail.** It speaks per run, and the run in question
  had been red most nights for months.
- **Read only each workflow's newest run.** A workflow with two schedules does
  not carry every job in its newest run, so finding each job's last run means
  reading the jobs of green runs too. A window read by job costs requests in
  proportion to the reds.
- **Read every scheduled workflow with no exception.** A workflow that decided
  its red run already has a reader would get an issue filed by this step on
  its first red day, which overturns that decision from the side.
- **The pull-request watcher waits for the `main` run of the commit it
  merged.** Each unit would wait about ten more minutes. Reading the last day
  each morning finds the same red without the wait, and also finds the reds
  of merges the loop did not make.
- **Feed the reds to the nightly quality sweep (ADR-0223).** That entrance
  preserves evidence, re-delivers and confirms a writer; a red job with a URL
  needs none of it.
- **Run the unit lanes without the cache on every push to `main`.** About
  435 more runner minutes a day, for a red that was already on `main` and
  unread.
- **Retry a failed test and record the retry.** It changes what a merge is
  allowed to carry: a test that fails every other run would merge.
- **Promise that `main` shows a flake before any pull request does.** No
  reading can: pull requests run a test more often than `main` does (twenty
  runs to eight in the measured night), so a test that fails a few times in a
  hundred will often fail on a pull request first. What can be promised is
  that a red on `main` is read the next morning.

## Consequences

- A red job of a push to `main` becomes an issue by the next morning instead
  of when a bystander's pull request is refused. A red the loop's own merge
  caused waits for that morning too; a pull request that the same red refuses
  before then is the first to say so.
- A red run of any other workflow a push starts becomes an issue by the next
  morning too, and one issue however many pushes repeat it. A red the next
  push cleared is filed as well: one such line in the measured week.
- A red run a release tag started becomes an issue by the next morning. A tag
  since deleted reads as a ref that is not a tag: its run is counted and is
  no line.
- A red production deploy is in no issue here, and no loop carries it. It is in
  the private queue (ADR-0115), and `mw-main-reds` prints the job that stopped
  it (`deploy-prod.yml#smoke`, for example). Each morning `repair-main-reds`
  tells the maintainer how many such failures there were and when the newest
  one started.
- A red run of the release pull request's job, the merge workflow or the
  repair drafter becomes an issue by the next morning, one issue per
  workflow and job. The merge workflow's red is the same key whether a
  finished run or its own schedule started it. A refusal the next run
  cleared is filed as well, and the line does nothing while its issue is
  open.
- A review that breaks for every pull request is not read here: each pull
  request's owner sees it on the watch, and nothing gathers those into one
  issue.
- A scheduled job that turns red has an issue by the next morning too. A job
  that fails some nights keeps its line for eight days after each red, and
  the line does nothing while its issue is open.
- `main` is read each day whether or not a loop runs and whether or not the
  maintainer's machine is awake. GitHub can start a scheduled workflow late.
  An issue filed after the day's repair run has started waits for the next one.
- One broken runner that fails four jobs at once is four issues, because each
  job is a key of its own. The repair run closes three as duplicates and adds
  their keys to the one it keeps, so that the next such failure is not filed
  again.
- The issues' author is `github-actions[bot]`, which cannot write to the
  repository as a person can. ADR-0239 accepts that author as an exception,
  for issues with the label `main-red` alone.
- One reader files each red once, and a loop files only what its own units
  found.
- A lane whose inputs do not move still shows the green of the day it last
  ran (ADR-0062). Running the unit lanes without the cache on a schedule would
  show a test that rots with the date or with something it fetches; that is
  recurring runner spend and is decided separately, and its reds would be read
  by the scheduled reading without an edit.
