# 0239 — The tracker is the repository's own GitHub Issues, and a loop's scope is the URL of any set of issues on GitHub

Status: Accepted (2026-09-20), amended 2026-12-31 — the tracker is the GitHub Issues of the repository that `origin` names; a pushed commit claims a unit, and the loop carries only issues by authors who can write to the repository; amended 2027-01-01 — GitHub's issue status holds the state, any URL of a set of issues is a scope, and a GitHub Project groups work; amended 2027-01-01 — an issue is written in the repository where the procedure runs, the planning loop is kept in the maintainers' private repository, GitHub's issue type names the kind, and one kind of issue by a bot may be carried

## Context

The backlog loop (ADR-0058) needs one place that says which work
exists, who owns it, what blocks it and when it is done. It also needs a
scope, which says which of that work one run may take.

**An outside reader could not follow the work.** An earlier version of this
decision kept the issues in Linear. A reader of this repository saw a pull
request but not the issue, the blockers or the decisions behind it.

**A public tracker accepts text from anyone.** Anyone can open an issue and
edit their own issue later. An agent of the loop holds the maintainer's
credentials, so a stranger's text must not direct its work (ADR-0209,
ADR-0040).

**One issue could not ride the loop.** The loop adds three things to a bare
`unit` run. It takes decisions in the maintainer's place and lists them at the
close, it gives the draft and the build to separate fresh children, and it
recovers after an interruption. A run could get these only through a scope of
several issues, where `next` need not pick the one that the maintainer wants
carried.

**The scope had three spellings.** It could be a URL, a bare name or a
`label:<name>` prefix. Every rule about telling them apart existed only
because the other two spellings did.

**The markers for "a human decides" were unreliable.** One was a line in the
issue body, matched as text. An issue that merely discusses the line matches
too: a search over unfinished issues returned two false positives and no true
one. The other was a `hold` label that claimed "never auto-selected", but no
selection rule read it.

**The issue forms fitted only a self-contained request.** The templates were a
bug report and a feature request. One audit of several, or the consolidation
that orders their findings, is neither.

## Decision

### The tracker and the scope

**Each repository tracks its work in its own GitHub Issues.** The tracker is
the repository that the checkout's `origin` names. An outside reader can then
follow the whole path from the issue to the merge in one place. The procedure
is in
[GitHub Issues as the tracker](../../harness/.apm/skills/ship-issue/references/ISSUES.md).

**An issue is written in the repository where the procedure runs.** That is the
only routing rule. The nature of the issue, the repository of the code and the
person who decided it play no part. Earlier rules asked for all three, and two
of them could point to different places. An issue whose change belongs to
another repository stays where it is, and the pull request there refers to it
only as far as that repository's audience allows. So no issue needs a field
that names a repository.

**The planning loop runs in one repository.** The maintainers plan privately,
so `loop-issues`, `next`, `seed-issue`, `seed-project`, `group-issues` and
`prd` are kept in their private repository. This repository and the shared
package hold what delivers one issue, from the claim to the record of the
result. The sections below on scopes, selection and a run's filings describe
that loop. They stay here because `mw-issue-scope` and the states that it reads
are part of the package. One skill here takes more than one issue:
`repair-main-reds` carries the failures of this repository's own `main`
(ADR-0262).

**A scope is the URL of any page that stands for a set of issues.** That is an
issue, a label, a milestone, a Project or one of its views, an issue search, or
a repository. The maintainer pastes the address of the page in front of them.
Until 2027-01-01 a run refused an issue search and asked for another form of
the address, although the search named the issues exactly. `mw-issue-scope`
reads every form, and the procedures only call it, so the rule has one place
and tests.

**A run stops only when the URL gives no set of issues.** The address is on
another service, the page does not exist, or the account may not read it. The
run says which in one sentence. It never falls back to the whole repository.
Only `next` runs with no scope, because it selects and starts nothing.

**A search goes to GitHub as it was typed.** The command adds only the
repository, open issues and, between several repositories, the OR that the
search API needs. The facts about each issue then come from the repository's
own list, because the search index lags. GitHub returns at most 1,000 matches,
and the report says when that cut the list.

**A GitHub Project groups work.** It can hold issues of several repositories,
so one piece of work has one page, one purpose and one scope wherever its
changes land. An issue can be in several Projects. `seed-project` therefore
creates a Project. It is a group and nothing else: the state and the priority
are read from the issue, and no procedure reads or writes the Project's `Status`
column. A Project can follow the issue's status by itself. A label still suits
a standing queue, such as `main-red`.

**A closed milestone or Project still gives its open issues.** The maintainer
passed its URL, and GitHub leaves those issues open. The run says that the
place is closed and files nothing new into it.

**No option selects a repository.** An issue belongs to one repository, and a
loop builds under the rules of the checkout it started in. When a scope holds
issues of other repositories, the run carries its own and reports how many the
others have. Each of them needs a run in its own checkout.

Every entry procedure points to the same intake rule. Checking only at the
loop's entry would leave direct drafts, resumed work and scheduled starts free
to act on a different target.

### State is the issue status

An open issue's state is the issue status that GitHub gives it: Backlog, Todo
or In progress. An issue has exactly one status, a new one starts in Backlog,
and every view of GitHub shows and filters it. A closed issue's state is its
closing reason. Until 2027-01-01 labels held the state. Every change had to
remove one label and add another, and an issue could carry none or two.

**The kind of an issue is its GitHub issue type.** Bug, Feature and Task match
the three templates one to one, and each template sets its type. Until
2027-01-01 the labels `bug` and `enhancement` stood for two of them and the
third had none. A type is a field with one value, and a search can ask for it.

Labels keep what neither can say: `needs-human`, `verification-pending`,
`main-red` and the two quality queues. The priority is the Priority field, and a wait is the
Start date. The quality sweep reads
the same states (ADR-0223).

**Tools compare a status's category, and never write one without reading it
back.** An organization can rename a status, and its category stays. GitHub
answers a write by an account that may not set a status with success and
changes nothing.

**In review counts as In progress.** GitHub sets it by itself when a pull
request is linked to an issue, so it cannot carry a meaning of this loop.

**Nobody assigns an issue.** GitHub moves an assigned issue from Backlog to
Todo, where a run could select it.

A merge does not finish a unit. The pull request says `Refs #<number>`, so the
issue stays In progress with `verification-pending` until the checks on the
merged revision pass. Closing it as completed is the record that they passed,
so no label repeats it. The label comes off after the close. An interrupted
finish then still shows that something is left to read.

### Whose issues an agent carries

**An agent carries an issue only if its author can write to the repository,
and it reads decisions only from comments by such accounts.** GitHub answers
the question for each account, and a failed read counts as no. `mw-unit-claim`
refuses to reserve any other issue, so this rule does not depend on an agent
remembering it. The rule for comments has no such check. A maintainer who
wants an outsider's report carried restates it in an issue of their own that
links the report.

A label or a status on the report is not enough. The reporter can edit
the text after the maintainer read it, and the agent would then act on words
that no maintainer saw. `next` lists the Todo issues that it left out for this
reason, so a maintainer sees what is waiting to be restated.

**One kind of issue by a bot is carried: `github-actions[bot]` wrote it and it
has the label `main-red`.** A CI job without a model files the failures of
`main` in a fixed form (ADR-0262). Nobody outside the repository can write as
that account or set the label. The form holds the names of a workflow and a
job, a time and the URL of a run, and an agent takes nothing else from it. The
log behind the URL can repeat an outsider's text, so it is data like any other
log. `mw-unit-claim` checks both conditions, and no other bot and no other label
passes.

### How a driver claims a unit

**The claim is one reservation commit pushed to
`feature/gh-<repositoryId>-<number>`.** GitHub cannot change a status on
the condition that it still has its old value. Two drivers could both read Todo
and both write In progress. A first push to a branch has that condition:
GitHub accepts one and refuses the other. `mw-unit-claim` makes the
reservation and keeps its record in the common Git directory, so every
worktree of the checkout sees the record and nothing commits it. The driver
changes the status only after the reservation is confirmed.

**The owned branch gets fast-forward pushes only.** The reservation proves who
owns the branch, and a rebase would rewrite it. `main` comes in by a merge.
The squash leaves no merge commit on `main` (ADR-0060).

**One issue gets one series of pull requests.** A repair after the merge is a
new issue, because the first issue's branch and pull requests already mark it
as taken.

**A maintainer releases an abandoned reservation.** While the branch has no
build claim (ADR-0075), a maintainer who knows that its run is gone deletes
the branch. No run does this on its own, because silence does not prove that a
run has ended.

### Where a run's own filings go

**A run carries the issues that it files.** With a label, milestone or Project
as the scope, the filing goes into that place. A search joins them when it asks
for exactly one such place, because the filing is then in the result too. Any
other search, a repository or a single issue is no container. The filing then
goes into the repository alone, and the report lists it. In every case the run
gives the filing's number to `next`. A label that marks one issue, such as
`needs-human`, is never such a place, because the filing would wait for nobody. Runs on a single issue once left their filings to a later run. Three
of them closed on 2026-12-12 and 2026-12-13 with a repair that they had just
filed unstarted, and each time the maintainer had the same run carry it.

**With `--file-into new-label`, follow-ups go under `split-from:<number>` and
this run does not carry them.** The rule above fits a filing that repairs what
the run just shipped. It does not fit an issue that splits into further work
that the maintainer has not yet chosen to build. On 2026-12-15 five follow-ups
of one issue had joined the standing scope of the original, and the maintainer
said that a standing scope should not grow that way. The option therefore
moves the destination and removes the carrying together, whatever the
scope is. The label is created
at the first filing, so an issue with no follow-ups leaves no label. A label's
name is unique in a repository, so one issue never gets two. A run that the
maintainer scopes to the label carries the follow-ups.

**A bug of the application found outside the scope stays out of the scope.** On
2026-12-27 the maintainer moved about 22 issues out of one scope by hand.
Fourteen were bugs or gaps of the application. The rest were tests, tools,
dependency updates, site text and questions of policy. So the filer asks two
questions in order:

1. Is the work part of the purpose of the scope? Then it stays.
2. Does the application do something other than what a screen, a product
   document or a text for an AI client promises, and can the filer name that
   promise? Then the issue gets the type Bug and no place in the scope, and the
   body names the promise.

Everything else stays. The second question asks for a promise because "outside
the scope" alone would have moved the eight issues that were no bug. With
`--file-into new-label` the second question comes first. A repair that the
unit needs for its own acceptance criteria is made in the unit and filed
nowhere. A red job of `main` is never the second question, because CI files it
(ADR-0262).

The finding run does not carry such a bug. Otherwise a run on any scope would
grow by every bug that it meets. Until 2027-01-01 a key of the harness config
named a label for these bugs. The type replaces both.

**One daily run carries the open issues of type Bug.** It is the entry
`loop-app-bugs` of the private repository's `schedules.entries` (ADR-0271). Its
search leaves out the label `main-red`. Those issues are bugs too, and
`repair-main-reds` would otherwise compete with it for the same ones. It has no limit on starts and ends when
nothing is ready. A first version allowed three starts a day. At that rate the
queue of about 65 issues would have taken three weeks, and a run closed while
bugs that it had filed itself were still waiting. A run can therefore still be
working when the next one starts. The reservation keeps two runs off one
issue. The run treats an issue that begins with deciding how the application
should behave like any other: its draft settles what the documents settle, and
Gate 1 holds only a decision that the maintainer alone can make.

### The `needs-human` label

**The always-attended gate is the `needs-human` label.** `next` ranks such an
issue last, and every run pauses at its Gate 1, `--autonomous` included. The
unit is still drafted, so the question arrives with a plan attached. In an
autonomous run the pause is the ordinary hold: the brief goes on the issue,
the issue returns to Todo, the run goes on selecting, and the held decisions
are asked in one message at the close (ADR-0079). Work that must not start
stays in the backlog instead.

Only the maintainer sets the label, by hand or through a seed whose
instruction asks for a human decision. An issue filed while a run carries
other work leaves it off and writes its question in the body for Gate 1 to
judge. On 2026-12-18 two build children set the label on two issues, and an
autonomous run held both drafts although their recommendations followed the
maintainer's instruction. ADR-0079 says what a run decides itself, and
ADR-0218 records the hold that led to that rule. A step that only the
maintainer can perform holds no draft: the work is carried up to that step and
the run reports it.

**The maintainer's answer ends the label.** The session that received the
maintainer's words records them verbatim, with their date and the decision, on
every issue that they settle, and removes the label there. On 2026-12-17 an
autonomous run closed with nothing finished and five drafts held, and one of
them asked again what a recorded answer had settled. An answer is the
maintainer's own message in the session, or the approval that `loop-issues`
reads from "continue" when only holds remain. That approval covers the
recommendations of the drafts held at that moment. It gives no name, value or
permission that a draft asked for, and it does not reach a later question. A
label with no written question asks for approval of the draft.

A comment on the issue is not proof of an answer, because runs write under the
maintainer's account. A later run that finds a record holds the draft and
quotes the record in its question. It does not remove the label: it would have
to judge whether the record covers the whole question, and it cannot rule out
that the maintainer set the label again after the record.

Both rules end when the label is retired or when runs write under an account
of their own. Whoever next changes the label's meaning or that account reads
this condition.

**The label is the only marker for the last tier and for a held draft.**
Titles and bodies also carry phrases such as "the value is attended".
Selection does not read them, because free text matches whatever mentions it.
Nine issues whose titles carried that phrase had no label. On 2026-11-04 an
autonomous run read the phrase as a marker and ended while two unblocked
issues remained. Once they were drafted, one title proved wrong, because
existing infrastructure code already distributed the value. The other needed
one step from the maintainer, and the rest of its work merged without it. Both
answers came from the draft and neither from the title.

The last tier is an order, not an exclusion. Its first issue is offered once
the first tier is empty, and a run ends as "nothing ready" only when neither
tier has an issue to offer.

### Blockers

Blockers and parents are GitHub's own dependencies and sub-issues, so every
reader sees them on the issue and `gh` can read and write them.

**A blocker clears when its work is on `main` or will never be.** It clears
when it is closed as completed or as not planned, or when it carries
`verification-pending`, because its change has merged by then. A blocker
closed as a duplicate is read as the issue that it duplicates, because the
work continues there. It clears by itself only if it names none. An earlier
rule waited for completion alone. On 2026-12-18 no run could select three
issues, because their blockers had been canceled and could never complete.

`next` names each blocker that no run takes up, such as a waiting one or one in
the backlog. Two issues once waited on the same waiting blocker, and the first
report to say so was a closing report many hours later. This rule ends if
`next` stops reading blockers outside the scope. Whoever changes `next`'s
eligibility reads this condition.

### Waiting for an outside event

**An issue that waits for a known day is in Todo with a Start date, the day to
check. One whose event has no known day stays In progress.** The date is the
only mark. GitHub's statuses are fixed and none of them means paused. Until
2027-01-01 a label, `held`, stood for it beside the date. It repeated what the
date says, and the two could disagree, so no procedure reads or writes it now.
An issue that still carries the label keeps it, and nothing follows from it.
The maintainer's words on 2026-12-19 were
“Use Paused for issues blocked by external factors”. An outside event is one
that neither an agent nor the maintainer can bring about now, such as
tomorrow's scheduled run or the next release. A wait for the maintainer's
answer is not one. Before this rule the same wait was written in the ledger,
in the issue's state and in the run's memory. A run waited for the event and
stopped, and the ledger still had three open lines for issues that were
already done (ADR-0110). So the issue is the one home. The run that makes it
wait comments what to read and where, and sets the day to look when it
can name one. The maintainer ruled on 2027-01-01 that not every wait can have a
date, and that such an issue may stay In progress. No run selects it there, so
the run lists it at close with the event. An outsider cannot set the field, so its
value needs no check of an author. The run then goes on (ADR-0058, ADR-0272).

`next` offers an issue whose Start date has come before any other issue,
whatever its blockers and markers. The event may have happened, and reading it
needs no draft. A fresh child runs this due check as the `check` phase of
`unit`. It has three outcomes:

- **Passed.** The issue is done. If it has work of its own left, it loses the date
  and returns to Todo.
- **Not yet.** A comment says what was read, how many times the date has moved
  and the new date. The issue waits again.
- **Failed.** A comment holds the evidence. The issue loses the date and returns
  to Todo, where `next` selects the repair as an ordinary unit.

A check writes no code, so it needs no reservation. It opens no pull request,
writes no ledger line and spends no `--max-units` start. A failure does not
lead straight to a repair, because a run with no starts left would then begin
a build. The number of moves has no cap. From the third on, the run reports
the count, and the maintainer closes the issue or changes the check.

No run selects an issue in Backlog, whatever its date. The maintainer moves it
to Todo.

A unit whose acceptance criterion needs a later event does not wait for it.
Its spec says how the merge owner starts the event after the merge, for
example by dispatching the scheduled workflow on `main`. When nothing can
start it, the merge owner files a check issue that waits and records the
unit done. That issue waits whatever `--file-as` says, because the option
chooses between ready and held for promotion, and a check issue becomes ready
on its date.

### The forms of an issue

**An issue uses one of three templates.** They are a bug report for a
defect, a feature request for something still to be argued for, and a task for
work already decided. A piece split out of a larger effort has no case to
make. Its place in that effort is held by the label, the parent and the
blockers, and its "why" carries the motive only. Task, bug and feature is the
default triple of GitHub's organisation issue types, and Jira, GitLab and
Azure DevOps ship a task type the same way. The template says that it is for
work agreed with a maintainer, because GitHub cannot show a template to
maintainers only.

## Alternatives considered

- **Keep a separate tracker beside the public repository** — rejected: an
  outside reader could not follow the work, and an outside contributor's
  issue would need a second record.
- **Hold the state in labels** — rejected: a label group has no rule that an
  issue carries exactly one of them, and GitHub's own views do not know it.
- **Hold the state in GitHub Projects fields** — rejected: a reader would need
  the project to see it, and the issue already has a status.
- **Group work in milestones** — rejected: a milestone belongs to one
  repository, so work that spans several would need one in each and no page
  would show the whole. A milestone that someone else keeps still works as a
  scope.
- **Accept a fixed list of addresses and ask for one of them** — rejected: the
  maintainer already named the issues, and only the address looked different.
- **Keep labels and statuses in step with a workflow** — rejected: two records
  of one state can disagree, and a reader could not tell which one is right.
- **Use In review for a merged unit whose checks are left** — rejected: GitHub
  sets it when a pull request is linked, before any merge.
- **Keep a `verified` label on a closed issue** — rejected: the issue closes as
  completed only after the checks pass, so the label said nothing more.
- **Let a maintainer's label approve an outsider's issue** — rejected: the
  reporter can edit the text afterwards.
- **Claim by the status alone** — rejected: a status cannot be written on the
  condition that nobody else wrote first.
- **Let the quality sweep take any scope** — rejected: its two labels say
  which kind of defect an issue is, and it files under them. No other scope
  says either.
- **An option that names the repository of a run** — rejected: the issue
  already belongs to one, and a run would build another repository's work
  under this checkout's rules.
- **An autonomous mode for `unit`** — rejected: it would copy the loop's
  decisions, closing report and recovery into a second procedure.
- **Keep the bare-name and `label:` spellings** — rejected: they are the only
  reason an ambiguity rule exists, and the maintainer pastes URLs.
- **Keep the body line, or `hold`, beside `needs-human`** — rejected: a second
  marker needs a rule for the case where only one is present, the text match
  keeps its false positives, and nothing read `hold`.
- **Make `needs-human` a gate before the draft** — rejected: a question
  without a plan is harder to answer.
- **Ignore the label at Gate 1 and judge every draft by ADR-0079's test** —
  rejected: the maintainer would lose the one marker that stops a run at an
  issue.
- **One follow-up label per run instead of per issue** — rejected: a second
  run that takes the same issue over would split its filings across two
  labels.
- **File the follow-ups with no label** — rejected: the maintainer would have
  no scope to start a run on them later.
- **Treat whatever is outside the purpose of the scope as a bug** —
  rejected: 8 of the 22 issues counted above were no bug of the application.
- **Sort the bugs after they are filed** — rejected: the finder knows which
  promise it saw broken, and a later reader does not.
- **Keep the labels beside the issue type** — rejected: two records of one
  fact can disagree.
- **Route an issue by its nature or by where the code is** — rejected: an
  agent had to judge the issue before it knew where to write it, and two
  answers could both be right.
- **Ship the planning skills to every repository** — rejected: only one
  repository runs the loop, and the others carried skills that they must not
  use.
- **Trust every issue by a bot** — rejected: another workflow can copy an
  outsider's words into an issue.
- **Skip or hold an issue whose title says that it starts with a decision** —
  rejected: a title is no contract, and Gate 1 reads the draft.
- **Write the feature form for a piece of a larger effort** — rejected: it
  asks a decided task to argue for itself, and the fields come back empty or
  invented.
- **Carry a failed check into its repair under the same claim** — rejected: a
  run with `--max-units 0` would begin a build that no start paid for.
- **Cap the moves of a check date** — rejected: a cap would turn a quiet wait
  into a held draft in every run.
- **Let a duplicate blocker clear like a canceled one** — rejected: the work
  continues under another issue that may still be open.

## Consequences

- The issue, its state, its blockers and its decisions are public. Personal
  data, incidents and weaknesses stay out of them. A weakness is reported as
  `SECURITY.md` says.
- An outsider's report waits until a maintainer restates it. The bug template
  gives such a report the type Bug, and the daily run still leaves it alone.
- The scans still read the titles of issues that outsiders opened. They
  compare those titles and never act on them.
- The reservation shows the unit's key and a random owner ID on a public
  branch.
- Only the machine that holds a reservation's record can resume the unit, a
  held draft included. `mw-unit-claim --reserve` refuses while a record, a
  branch of that name or a pull request exists. After a maintainer deletes an
  abandoned branch, the old record and local branch must also go from a
  machine that still has them before that machine can claim the unit again.
- Nothing fences a due check. Two runs could read the same event twice, which
  costs a second comment.
- A label or field that a rule needs must exist. Issue fields belong to an
  organization, so a repository under a personal account has no Start date or
  Priority. A run reports a missing one and stops that write. It creates a
  label only where a skill says so.
- `needs-human` does not keep an issue from being drafted. An issue that a
  daily run holds at Gate 1 returns to Todo, so the next day's run drafts or
  asks again until the maintainer answers.
- An issue that a set-aside follow-up blocks is not selected until a run on
  the follow-up's label clears it. The closing report lists each such issue
  with its blocker.
- A run closes while issues still wait for an outside event, and reports them
  with their dates. Any later run on the scope takes up a due one from the
  issue alone.
- Other repositories that use the harness package adopt these rules when they
  take a release that holds them. Each then uses its own issues and labels.
- A pull request that closes its issue with a keyword makes the issue look done
  before its checks. Nothing else marks that case, so `Refs` is a rule.
