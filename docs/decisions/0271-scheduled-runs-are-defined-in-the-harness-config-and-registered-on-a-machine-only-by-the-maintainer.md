# 0271 — Scheduled runs are defined in the harness config and registered on a machine only by the maintainer

Status: Accepted (2026-12-10), amended 2027-01-01 — a task that no definition needs is deleted

## Context

A session of the maintainer's local agent may be started by a schedule the
maintainer set (ADR-0209, rule 11). Such a schedule existed only as a registration inside one
desktop application on one machine. A second machine, or the same machine after
the application was replaced, had nothing to read the intended schedule from:
which skill, with which arguments, at what time, under what task name. When the application that held
the registration stopped being opened, the runs stopped, and the registration
that would have said what was missing was in the application that was closed.

Nothing announced the stoppage either. A run that does not start leaves no
trace: a sweep with nothing to do and a sweep that never ran both produce zero
pull-request activity, which is the reading ADR-0193 already refused for
Renovate itself. One scheduled sweep stood still for twelve days and was found
through an unrelated red.

The Claude desktop application keeps its scheduled tasks per account, and
on macOS per pair of account and organization, in one file each. It starts
only the tasks of the account that is open, and its task tools list only
those. The prompt of a task is a folder named after the task, which every
account on the machine shares. A maintainer who switches accounts on one
machine therefore has as many sets of registrations as accounts. A session
once read the open account's empty list as the machine's while both of this
repository's runs were registered under another account, and would have been
told to create them a second time. Enabled daily tasks under an account that
was no longer opened had not started for eleven weeks. A start that was
missed runs late when its account is opened again: one ran nine hours after
its time.

A procedure that compared the machine with the definitions and then waited
for a yes per change was typed in five repositories on one day. One session
asked for each change and then told the maintainer to open another account.
One found the open account by matching the task list against the files,
stopped when another session added a task in between, and told the maintainer
to try later. One waited for an answer. The application hands every session
it starts the two identifiers of the open account and the session's own name.

Four repositories run the same kind of schedule and share one harness
(ADR-0250). A consumer of that harness adapts it in two places only: a
same-named skill of its own under `.apm/skills/`, and its `harness.config.mjs`.

## Decision

**1. A scheduled run's definition is a value of the harness config.** The key
`schedules` holds, per run, a name, the prompt its task is registered with, a
cron expression, the number of hours after which a missing start counts as a
stoppage, the title the application shows for its task and the model its task
runs on, plus the prefix a task name on a machine is
built from. One application runs each entry. The default is Claude because
existing definitions used its scheduler. An explicit Codex choice can replace
it. Changing applications clears an inherited model because each application
has its own model menu. The defaults hold the runs that every repository using
the harness runs, and they hold none today; each repository, the public one
included, writes its own runs in its own root config, entry by entry, and may
remove an inherited entry it does not run. A run only one repository wants is
never a default: its prompt names that repository's backlog, and every other
repository would inherit it and be red until it removed the entry. The model
is a fact of the run, as its cron is: a run that files issues unattended is a
cost the maintainer chooses, and a task left on the application's default
changes model whenever that default does. A Claude definition that writes no
model therefore runs on `claude-opus-5-6`, the harness's own default, and the
command sets that model on its task. The title is a fact of the run too:
it is one short line that the maintainer finds the task by, the same under
every account, and a definition that writes none shows `<taskPrefix><id>`. The
prompt is one line: a skill and the arguments that skill is started with. A
prompt starts one skill: a second line reaches the first skill as more of its
arguments and starts nothing, so two skills one after the other are two
definitions, the second started later. The prompt carries no procedure — the
procedure is the skill's (`AGENTS.md`) — and what it does carry is what the
maintainer would type to start the same run by hand: which backlog, attended
or not, where filings go. Those are facts of one run and not of the skill, so
they belong to the definition; a prompt left out is the skill of the
definition's own name with no argument. The name is the run's and need not be
a skill's: one skill may be defined twice, under two names, with different
arguments.

A definition can set `prompt: false` when a local argument is unavailable.
Omitting the prompt would register a different command. Removing the entry
would drop its start deadline from CI. Keeping the ID reserves the task name
and lets reconciliation leave every copy alone while it processes other tasks.

**2. A registration is a fact of one machine and, in Claude, of one account on
it, and the maintainer makes it by typing one command.** A definition is
registered under each Claude account the maintainer uses on a machine, because
the application starts only the open account's tasks: a run registered under
one account stops whenever another is open. Several accounts on one machine
are the normal case, and the reason the command exists.

The maintainer types `reconcile-schedules` in a session of the repository, and
typing it is the agreement to everything it then does. It creates the task of
each definition the open account lacks. It updates a task whose cron, prompt,
title or named model differs, and resumes it when it is paused. It deletes a
second task of the same definition, and a task whose definition was removed
or renamed. It asks nothing, waits for nothing, and ends with what it
did. It changes the open account only, since the task tools reach no other.
Another account gets the same from the same command typed while that account
is open, and the command never tells the maintainer to open one, to start it
again or to wait.

The first registration on a machine is named `<taskPrefix><id>`. A further
account's registration is named `<taskPrefix><id>-<n>`, with `n` from 2,
because the prompt folder of that name is shared and already taken. That name
is internal: the application shows the definition's title instead, so the
number never reaches the screen. Both forms name the same run, and a name that
is another definition's own name belongs to that definition. Registrations of
one definition under different accounts are not duplicates; two enabled
registrations of one definition under one account are, and the second is
deleted. On a day when the maintainer switches accounts a run may start twice,
which the skills a definition starts already tolerate, as they tolerate a
start by hand.

Claude's create control takes no working folder: a task keeps the folder of
the session that creates it. So a task is created only when the session's own
folder is the main checkout, and that folder is read from the record the
application keeps of the session, not from where a shell happens to stand.
From any other session nothing is created and the reason is said. A task of a
definition's name whose folder lies under the main checkout was created from
a worktree and is deleted.
The same name in any other folder is another repository's task, since the
prefix is not unique on a machine, and it is neither counted nor touched.

A task in the main checkout that has the prefix and that no definition owns
is deleted too. Until 2027-01-01 the command left it alone.
That day `file-main-reds` and two loops left the config, and their tasks would
have gone on starting skills that no longer exist. The prefix in this folder
therefore belongs to the definitions, and a task registered by hand takes a
name without it. Any other task that no definition owns is never touched.

The command deletes and never pauses, because a paused task that nobody will
resume only fills the maintainer's list. The application also refuses a
creation whose title a listed task has, a paused one included, so the
deletions come first. The definition in the repository can create a task
again, and the application keeps the prompt file of a deleted one.

A committed definition starts nothing. No loop unit and no scheduled run
writes a registration, its own included: only the maintainer's typing starts
the command. This keeps ADR-0209's rule 11 — the trigger is a schedule only
the maintainer controls — true after the schedule became readable by everyone
who can read the repository. A definition that names Codex is outside the
command, which neither reads nor changes Codex automations: no repository
defines such a run.

**3. The cron is read in the machine's local time and carries no machine
detail.** An application may shift a task by some seconds of its own; that
shift is the machine's and is not written down.

The command that plans the changes reads everything itself and takes no input
from the session. It reads every account's file, because the task tools show
one account, and names an account by the first eight characters of its two
identifiers, so that no identifier of an account reaches a session's output or
this repository. The open account is the one the application names to the
session in two environment values. Nothing is matched or inferred, so a task
that another session adds a moment later changes no answer. An open account
whose folder or file cannot be read is a refusal, never an account that holds
nothing. Another account is printed as one line and never counted: no tool in
the session reaches it, and a count nobody in the session can clear becomes a
request to the maintainer. The command prints each change as the tool to call
and its exact arguments, so the session copies and composes nothing. A cron is
equal when its text is equal.

**4. A run records its own start where CI can read it.** The skill a schedule
starts begins by writing the instant into a repository variable, one entry per
run. The mark is of the start, not of the work: a sweep may stay with a pull
request for hours, and what is being asked is whether the schedule fired. A
run the maintainer starts by hand leaves the same mark, which is right — the
question is whether the work is being done at all. The record sits in the
skill, not in the task's prompt: the prompt never spells the command that
writes the mark, so no registration can leave it out or copy it wrongly. What
the skill records under is the definition's name. A skill written for one
definition has that name as its own. A skill that may run under any
definition, as the backlog loop may, is handed the name in the prompt, as
`--scheduled-run <name>`, and records under it; started without that argument
it is no definition's run and records nothing. A prompt that hands over a name
no definition has, or leaves the argument out, leaves that definition without
a mark, and decision 5 turns that red by the definition's name: no second
check reads the argument.

**5. A lane that already runs daily turns red on an old mark.** The
`renovate-liveness` lane is handed the variable and judges each defined run
against its own limit: no mark, or one older than the limit, is red. It asks
for no new permission and no new notification path — a red scheduled job on
the default branch is already read and filed (ADR-0262). The limit is written
in the definition rather than derived from the cron, so nothing has to
interpret a cron.

**6. The run watches the lane back, and nothing watches both.** Nothing turns
red when a lane has stopped. Each record therefore reads the lane's newest
successful run and, when there is none for longer than the lane could plausibly be late, says so in the line the
run's report opens with. It reads `main-reds.yml`, the workflow that files the
failures on `main`, in the same way, because that workflow cannot file the
failure that keeps it from filing (ADR-0262). No third watcher is added: the two watch each other,
and when the machine and the lane stop together nobody is told. That is the
residue of this decision, accepted because each further watcher has the same
question asked of it. The registering command shows neither: the lane's own
run is where a start's age is read.

## Alternatives considered

- **Ask the maintainer for a yes per change.** Rejected: the maintainer typed
  the command to have the changes made. Each question stops a run that could
  have ended, and five repositories ask five times.
- **Count a difference under another account.** Rejected: nothing in the
  session can clear it, so the procedure ends by telling the maintainer to
  open that account, which is the request this decision forbids.
- **Find the open account as the file whose task names equal the tools'
  list.** Rejected: a second session that adds a task between the two reads
  leaves no file that matches, and the run stops on a machine where nothing
  is wrong.
- **The session collects the task list and hands it to the command.**
  Rejected: an inventory written out by prose came out differently in each
  session, and every disagreement with the files stopped the run as
  unconfirmed.
- **Leave a paused task paused.** Rejected: a run that should stop is removed
  from the config, so a pause is no lasting decision, and a
  definition that stays unstarted after the command reports success is the
  stoppage this decision exists to end.
- **Let a scheduled run copy a registration to the account it runs under.**
  Rejected: the application may show an approval prompt for a creation, and an
  unattended run would wait on it. A run can also create tasks only in its own
  folder, so it could not bring a new account to a repository.
- **Register every repository's definitions from one session.** Rejected: a
  task keeps the folder of the session that creates it, so a session in one
  repository cannot create another repository's task.
- **Read and change Codex automations in the same command.** Rejected: no
  repository defines a Codex run, and the inventory would again be collected
  by the session. It is built when a definition exists to build it against.
- **Delete every task whose name starts with the prefix and that no
  definition owns, whatever its folder.** Rejected: the prefix is shared by
  other repositories. Only such a task in the main checkout is deleted
  (decision 2).
- **Pause a task that no definition needs.** Rejected by the maintainer on
  2027-01-01: it starts nothing, but it stays in the list for good and its
  title blocks a new task.

- **Drop the number from the internal name.** Rejected: the prompt folder is
  shared by every account, and the application refuses a second task of the
  same name. The number is needed inside; only the shown name drops it.
- **Build the title from the repository's name and the definition's id.**
  Rejected: such a name does not say what the run does, and the repository's
  name could come from the config or from the checkout's folder and differ
  between machines.
- **Write the folder into the account's file.** Rejected: a session never
  writes the application's files.
- **Create nothing until the create control takes a folder.** Rejected: every
  repository would then end its registration with nothing created.
- **Name one account per definition.** Rejected: the run stops whenever
  another account is open, and the definition would carry an account's
  identifier in a repository that others read.
- **The session reads the application's files and hands them over.**
  Rejected: a model would collect dozens of files by prose and carry account
  identifiers through its context. A function is tested against a made-up
  home and prints a label.
- **Identify the open account from the application's own configuration
  file.** Rejected: that file also holds sign-in tokens, and the application
  already names the open account to each session.

- **One file per definition, read by a reader of its own.** Rejected: it adds a
  second reader and a second distribution path beside the config a consumer
  already has, for values that fit in one key.
- **The definition carries a procedure.** Rejected: a prompt that copies a
  procedure drifts from the skill it copied. Arguments copy nothing — they
  say what one run is about — so the prompt holds the skill and its arguments
  and stops there. Several skill lines copy nothing either, but the runtime
  starts only the first, so the config reader refuses a prompt of more than
  one line rather than let the rest be read as arguments.
- **The definition names a skill and carries no argument.** Rejected: a skill
  that needs to be told what to work on, as the backlog loop needs its scope,
  could then be scheduled only through a second skill written to hold those
  arguments, one per run, and that skill would be the copied prompt under
  another name.
- **The skill finds its definition by comparing its own invocation with the
  defined prompts.** Rejected: an invocation is rewritten while a run lasts
  (a remaining budget, a wake marker), a difference of one space would lose
  the mark in silence, and the same line typed by hand could not be told
  apart. An explicit argument is either there or not.
- **The registering procedure adds the mark's name to the prompt.** Rejected:
  the registered prompt would no longer be the defined one, and comparing the
  two would need to know what was added.
- **The repository registers the task itself, from a unit or from the run.**
  Rejected: a merged change would then start work on the maintainer's machine
  under their credentials, which is the trigger ADR-0209 reserves to the
  maintainer.
- **Read the run's own traces** (comments, merges, pushed commits). Rejected:
  a day with nothing to do leaves none, so zero cannot be told from stopped.
- **Record into an issue body, a commit status on the default branch, or a
  workflow started for the purpose.** Rejected in turn: an issue must first be
  created per repository and found again by number; a status on the default
  branch lands where the readers of that branch's reds look, with a different
  meaning; a recording workflow is one more file per repository and makes the
  lane read runs. A variable exists in every repository already and reaches a
  workflow without a request. Its weakness is that it keeps no history.
- **Leave the model to the registration.** Rejected: the model would then be
  the one fact of a run that no machine can read back from the repository, and
  a second machine would register the same run on whatever its default is.
- **The application's own run history.** Rejected: it is on the machine, and a
  stopped machine cannot report itself.
- **Leave the schedule on the machine and document it in prose.** Rejected: it
  is what stood before; prose nobody reads against the machine is not a
  definition.

## Consequences

- A machine that has never run the schedule can read what it should be.
- A consumer that writes the key must first take a harness release that knows
  it, in all three places it pins one (ADR-0250): the hooks read the same
  config and refuse a key they do not know.
- The definition and the registration can disagree. Making them equal needs
  the machine, so it is a command the maintainer types in a session there, not
  a check of the repository: `reconcile-schedules` makes the open account
  equal the definitions and reports what it did (decision 2).
- An account under which the maintainer has never typed the command holds no
  task, and a day on which only that account is open starts nothing. The lane
  turns red after the definition's limit (decision 5). That is the residue of
  the application keeping tasks per account, and the command's line per other
  account is where it is read.
- A pause made by hand does not survive the command: it resumes the task. A
  run that should stop is removed from the config.
- A definition removed from the config leaves its task running until the
  command is typed under that account.
- A deletion stops a run of that task that is in progress and archives the
  sessions of its runs.
- A task registered by hand in the main checkout under a name with the prefix
  is deleted by the command.
- A task that starts a defined skill under a name without the prefix is not
  seen.
- The reading of the per-account files exists because the task tools show
  one account. It knows the layout of one application on macOS and the names
  of three environment values. On another system, or in a session the
  application did not start, the command refuses and changes nothing. When the
  application lists registrations across accounts, or keeps one set per
  machine, the reading is removed. The person who sees the command refuse on a
  Mac inside the application is the reader of that condition: the layout
  changed.
- What is judged is that a run started, never that it did useful work.
- A stoppage is announced after the limit plus the lane's own period, not at
  once.
- Whoever can write the variable can forge a mark, and that is whoever can
  disable the lane; the record adds no trust the lane did not already rest on.
- A consumer's own copy of a scheduled skill needs the record line added to
  it: an override skill does not inherit the public one (ADR-0250). A consumer
  that takes the lane before that line is red, and the red names the line.
- A repository that defines a run the lane cannot see starting — because the
  variable is not the caller's, or the skill never records — is red every day
  until it is fixed; the lane does not learn to stay quiet.
