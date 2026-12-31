# 0090 — The CLA is an in-repo license-grant text with a promise-back, gated by a SHA-pinned CLA Assistant Lite action

Status: Accepted (2026-07-04), amended 2026-09-05 — the action's post-close
conversation lock is disabled: the signature record is the JSON on
`cla-signatures`, and the lock fenced out the repo's own review bot

## Context

ADR-0005 locks the inbound-licensing policy: a license-grant CLA under which
the contributor keeps copyright and grants a broad, sublicensable license,
with per-commit DCO alongside it. The operational half needs an agreement text
and a PR gate that remain under repository control. Research covering CLA legal
structure, Japanese-law issues, real contributor agreements, and gate-tooling
mechanics establishes these constraints:

- **Hosted cla-assistant.io cannot serve this repo.** Private repositories are
  unsupported (closed wontfix, cla-assistant/cla-assistant#296); the service is
  effectively unmaintained (last release 2023-08, 2026 reports of 503s and
  login hangs), and signature data lives in SAP's Azure Cosmos DB with
  CSV-export-only access — the merge path would depend on a declining external
  service that also owns the signature record.
- **The model CLAs have holes.** Documenso's CLA (the ADR-0005 archetype)
  omits "irrevocable", a moral-rights clause, and any promise-back; Cal.com —
  the other archetype — turned out to have **no CLA at all** and went
  closed-source in 2026-04, which is exactly the "rug-pull" outcome CLA
  critics predict and a promise-back forecloses. Elastic's 2021 relicense
  showed a bare license-grant CLA permits full closure.
- **Japan-law tailoring is required, not optional.** Moral rights are
  inalienable (Copyright Act Article 59) so the standard drafting is a non-exercise
  covenant (non-exercise agreement) — enforceable when scoped to a stated purpose;
  work made for hire (Article 15) makes the employer the _author_ outright, so an
  Apache-style "my employer waived its rights" representation can be a
  statement by a non-owner; and the Japanese precedents (Mercari, Yahoo!
  JAPAN) both choose Japanese law + Tokyo District Court exclusive
  jurisdiction. A GitHub-comment signing flow is valid assent under the METI
  electronic-commerce guidelines (notice + explicit act), and stronger
  evidence than Mercari-style "deemed agreement by submitting".

## Decision

**The agreement text** lives at `CLA.md` in the repo root (versioned by git,
publicly linkable, reviewable by PR — not a mutable Gist). It is one document
for individuals and entities, assembled from the surveyed sources:

- Apache ICLA v2.2 skeleton: definitions ("Contribution", "Submit" with the
  "Not a Contribution" opt-out), the dual grant **to Us and to recipients of
  software distributed by Us**, the scoped patent grant with defensive
  termination, knowledge-qualified representations, AS-IS disclaimer, and the
  notification duty.
- Harmony elements: the ownership-retention sentence, "transferable" +
  multi-tier sublicensing in the copyright grant, Effective-Date backdating to
  the first submission, and the **Option Five outbound clause as a condition
  on the grant**: we may license contributions under any terms including the
  commercial edition's license, _provided_ the contribution is also
  licensed under the Submission-Date open-source license (AGPL-3.0-or-later),
  **plus an OSI floor**: the Material incorporating the contribution stays
  available under that license or another OSI-approved one. Breach the
  promise, lose the grant. This deliberately forecloses a Cal.com-style full
  closure — the strongest single answer to CLA friction, at the cost of
  permanently binding the core to OSI terms.
- Japan-law clauses: moral-rights **non-exercise/non-assertion first, waiver
  second**, scoped to use as part of the Material including commercial
  editions; an employer representation that names the
  work-in-course-of-duties case (Article 15); age-of-majority representation;
  governing law Japan + Tokyo District Court exclusive first instance
  (Mercari/Yahoo! precedent); assignment permitted only to a successor steward
  that assumes the promise-back in writing (the future-incorporation path).
- A plain-language summary sits on top, marked as not part of the agreement.

**The gate** is CLA Assistant Lite (`contributor-assistant/github-action`),
SHA-pinned to v2.6.1, in `.github/workflows/cla.yml`: `pull_request_target` +
`issue_comment` triggers, signatures committed to `signatures/version1/cla.json`
on the unprotected `cla-signatures` branch of this repo (the `main` ruleset
does not cover it), `allowlist: yujiosaka,*[bot]` (bots are not contract
counterparties; the maintainer cannot contract with himself). The job's `env`
holds the maintainer's login once, and the allowlist, the step below and the
tool `scripts/cla-gate.mjs` read it. It holds the path and the branch of the signature
record the same way, for the action and the tool. The allowlist trusts the maintainer and a bot only on a pull request
whose head branch is in this repository, which only someone who can push here,
or an app the maintainer installed, opens. A fork can make any commit resolve
to the maintainer or a bot: GitHub links a commit to an account by the email
address the commit writes, signed or not; the action takes a commit's identity
from the author's account, else the committer's, else the git author name; it
matches `*[bot]` anywhere in that identity and the maintainer's login exactly;
and it drops github-actions by account id before the allowlist is read. So on
a pull request from a fork, or one whose fork was deleted, a step before the
action fails the `pull_request_target` run when any commit names a bot or the
maintainer in one of those three places. The step labels each such commit by
the first rule that matches and prints the advice for the labels that appear:

- **maintainer update** — the author's account or the git author name is the
  maintainer. An "Update branch" merge disappears when the contributor rebases
  onto `main`. Any other commit of the maintainer leaves the branch, and the
  contributor does not take its authorship: the maintainer carries the
  contributor's commits into a branch of this repository and adds the change
  there.
- **another author's commit** — the author's account is a person other than
  the pull request's author, and a bot or the maintainer is usually its
  committer. The contributor replays the commit without `--reset-author`: the
  replay makes the contributor its committer and keeps the author's name and
  `Signed-off-by`. That author signs the CLA from their own account.
- **your commit** — every other flagged commit. The work is the contributor's
  and the commit records another identity, so the contributor sets their git
  name and email and rewrites it with `--reset-author`. This is the only case
  for that flag.

The message also says what each command changes: an amend rewrites the newest
commit only, a rebase rewrites every commit it replays and makes the
contributor its committer, neither changes an author without `--reset-author`,
and either needs `git push --force-with-lease`. It points to the handoff in
`.github/CONTRIBUTING.md` §Pull requests. After the last signature the failed
run of the head is started again (the `rerun` step below), and it judges the
head again.
Signing is the exact comment "I have read the CLA Document and I hereby sign
the CLA" while authenticated to GitHub; on a text change we bump
`path-to-signatures` to `version2/…`, which forces re-signing while version1
stays in history as the record for the old text. The workflow, this step
included, never checks out PR code (zizmor accepted finding).
The action's post-close conversation lock is off
(`lock-pullrequest-aftermerge: "false"`) and the workflow does not subscribe to
`pull_request_target: closed`: the lock exists upstream to stop a signer from
deleting their signing comment, but here the record is the JSON on
`cla-signatures`, which a deleted comment does not touch — and the action locks
on ANY close, merged or not, which fenced the repo's own review bot out of a
close→reopen PR. The `closed` event had no other consumer: without the
lock it would only run the signature check against an already-closed PR. The
workflow does subscribe to `reopened`, beside `opened` and `synchronize`: of the
nine required checks `cla` was the only one whose workflow slept through a
reopen, so a head whose run never started kept no `cla` row until a new push. The reason `closed` left does not reach it — the action takes
its lock branch on `closed` alone and runs the same signature check on every
other event. The action's upstream is archived (2026-03) but Apache-2.0, tiny, and
frozen-functional; if it ever breaks, fork it into the org and repoint the pin.
`cla` joins the `main` ruleset's required status checks via a matchwire-infra
PR once the workflow is on `main` — it runs unfiltered on
every PR, so it cannot deadlock a docs-only PR the way a path-filtered
required check would.

The pinned action reads the first 100 commits of a pull request: it sends one
query for 100 commits and never asks for the next page. GitHub also lists at
most 250 commits of a pull request, through REST and through GraphQL alike, so
the step for forks cannot read every commit of a longer one either. Only the
number of commits on the pull request itself is complete. So a step of
the job, the 100-commit step, reads that number and fails every pull request with more than 100
commits, whether its head is in this repository or in a fork. It passes at 100,
and it fails when the number cannot be read. The action does not run in a
`pull_request_target` run after the step fails. A comment starts a run of its
own, in which the step does not run: the action may then record a signature
from a signer among the first 100 commits and start a failed run again by its
own rule (below), and the step fails that run again. Its message gives the number, says that the check
reads 100 commits and cannot tell who wrote the rest, and asks the author to
combine their own commits in an interactive rebase or to split the pull
request. A commit that another person wrote stays a commit of its own, which
keeps its author and `Signed-off-by`. The step goes when the action, a fork of
it or its replacement reads every commit of a pull request itself. Whoever
changes the `uses:` pin in `cla.yml` checks this. The number 100 is the page
size of the pinned query and changes only with that pin.

No test holds the step. It was verified once, with no signature entry. Its
shell ran against a stand-in for `gh`: it passed an answer of 100 and failed
101, 251, an empty answer and `null`. On the same stand-in the step for forks,
as it stood before this step, passed 101 commits whose last author had signed
nothing. The action's own query returned 100 commits and reported a next page
for a public pull request of another project with 198 commits. For one with
360 commits, both lists returned 250 and the pull request's own number was 360.
The advised rebase brought a scratch repository from 101 commits by two authors
to 92 and kept both authors. A pull request shows the step only once the
workflow is on the default branch. The first live reading therefore uses a pull
request of the maintainer's own with 101 empty commits, which the allowlist
covers.

**Who signs.** The author of each commit signs: the one identity that the
pinned action takes for a commit, as the part on the 30 comments below spells
out. The gate reads the `author` and the `committer` of a commit, as the
pinned action does, and it reads no `Co-authored-by` line. Such a line has no
effect on the gate, whoever it names.

The rule about rights does not change. The agreement binds "the individual who
Submits a Contribution", a Contribution is an "original work of authorship",
and the license of `CLA.md` Section 2 covers "Your Contribution" only. A
signer can grant rights in their own work. They cannot grant rights in a part
that another person wrote, so that person has to license their part too.
Their work therefore arrives as their own commit, with their name as its
author and their own sign-off, and the gate then asks them to sign.
`.github/CONTRIBUTING.md` says so. It also says that a line which names an AI
tool needs nothing, and that the reviewer asks for the part of a person who is
named on a line as a commit of that person's own.

The gate does not judge the people on `Co-authored-by` lines, for three
reasons.

- A check of the lines cannot tell a tool from a person. Coding tools write a
  line for themselves, each with an address of its own shape, and GitHub
  registers the accounts of some tools as ordinary users. Such a check asks a
  tool to sign, which nobody can do, unless it holds the tool's address.
- New tools keep appearing, and no list of their addresses is kept.
- Such a check finds only a co-author whom the committer named. A committer
  who leaves the line out passes it. In `CLA.md` Section 6(c) the signer
  already represents that each Contribution is their own original creation,
  and marks work that is not.

One cost stands. A person who is named only on a `Co-authored-by` line can
be merged without a signature when the reviewer overlooks the line. No check
catches that. The guide and the review are what is left: a person reviews
every pull request from a fork, because the automated review skips forks.
"Alternatives considered" holds the other answers that were weighed.

A draft scratch pull request showed what a check of the lines does. Its one
empty commit was the maintainer's own, and its message named three coding
tools by the addresses that they write, and one address under
`example.invalid`. A gate that judged the lines and passed one listed address
failed the `cla` row. It reported the three tools as people who had not
signed, each under the ordinary user account that GitHub had linked to the
address, and the fourth line as not tied to an account. The pull request was
closed unmerged, and nobody posted the signing sentence. `cla.yml` runs from
the default branch, so the first live reading of the gate as it is now uses
the same pull request after the merge: the row is green with the four lines,
and it is red again for a commit whose own author has not signed.

**The tool beside the action.** The pinned action reads one page of comments
and picks the run to start again by the name of the branch, as the two parts
below describe. `scripts/cla-gate.mjs` does what the action cannot. `cla.yml`
checks out the default branch's tree, never the pull request, sets up Node
without an install and runs the tool as four commands: `head`, `sign`, `rerun`
and `prompts`. The tool depends on no package and reads everything through the
API with the job's token. The token is named in the `env` of the steps that
call the API, never in the job's `env`. The setup is the repository's own
toolchain action, as in `merge-hold.yml`: it fetches the toolchain that
`mise.toml` pins and hands the job's token to the steps after it. On a
`pull_request_target` run the checkout and the setup are the first two steps
of the job, so those are every other step: the 100-commit step, the step for
forks, the tool's steps and the action, which hold the token anyway.

`head`, `sign` and `rerun` fail closed. The run is red when a read fails, when the
pull request reports more commits than the answer holds, and when the record
cannot be parsed. A record that does not exist holds no signer.
`scripts/cla-gate.test.mjs` holds the tool, with invented identities only.

**The action reads one page of 30 comments.** The pinned action lists the
comments of a pull request twice in a run: once to find its own prompt, the
comment that asks for a signature, and once to find signing comments. Both
times it asks for one page and names no size, and GitHub answers with the
first 30 comments, oldest first. Three things follow.

- The action records no signing comment that stands after the 30th comment.
  The signer's row stays red, and nothing tells them why.
- When the action's prompt is not among the first 30 comments and a committer
  has not signed, the action posts one more prompt in every run, and it reads
  no signing comment in that run.
- When the prompt is not among the first 30 and every committer has signed,
  the action leaves the prompt as it is. The prompt then still asks for a
  signature under a green row.

The prompt can stand after the 30th comment. The action posts it in the first
run in which it runs and a committer has not signed. On `pull_request_target`
the action does not run while the 100-commit step or the step for forks fails,
and people and bots comment meanwhile. A contributor's commit can also arrive
late on a pull request that started with commits of the maintainer or a bot.

So the tool does two more things.

The `sign` step records a committer. It runs before the action, on a comment
on a pull request whose body is the signing sentence. The tool reads the
identity of a commit by the action's own rule (`src/graphql.ts` at the pin):
the account that GitHub linked to the Git author, else the account linked to
the committer, else no account and the Git author's name. It asks for the two
fields of a commit that the action asks for, `author` and `committer`, and
for neither the message nor the list of authors. The tool judges that
identity by the action's allowlist (`src/checkAllowList.ts` at the pin): the
identity passes when its login, or its name when it has no account, is the
maintainer's login or holds `[bot]`, and when its account id is the one of
github-actions, which the action drops. An identity with no account cannot
sign. Every other identity has to sign unless its account id is in the record.
Like the action, the tool takes one identity for each name, the first among the
commits.
These two rules are the action's, and they change in the tool only with the
pin. The step takes the commenter from the comment event and reads no list of
comments, so the place of the comment in the conversation does not matter.
When the commenter is an unsigned committer of that pull request, it appends
one entry to the signature record. For any other commenter it writes nothing,
so a person who is the identity of no commit of the pull request cannot sign
there, which is the action's rule too. The record has two writers that write
one shape: the entry has the action's six keys in the action's order, the file
is written as the action writes it, and the commit message is the action's.
The tool commits with the blob id that it read and reads again after a
conflict, three times at most. The action then reads a record that already
holds the signer. When someone else has not signed, it fails as before. The
action runs after a `sign` step that failed, so its prompt and its own re-run
still follow.

The `prompts` step runs last: on a signing
comment or a `recheck` comment on a pull request, and on a
`pull_request_target` run whose 100-commit step passed. It runs also when a
step after that one failed. It reads every page of
the comments. A prompt of the action is a comment by `github-actions[bot]`
that ends as every comment of the action ends, with the line "Posted by the
CLA Assistant Lite bot" in the action's markup, and that is not the notice of
the `rerun` step. The review's summary comes from the same account and can
quote the action's words, so the words alone do not make a prompt. The step
applies two rules.

1. When there are several prompts, it deletes all but the one that was changed
   last. The action edits the prompt that it finds, and posts a new one only
   when it finds none, so the one changed last is the current one.
2. When the remaining prompt still holds the signing sentence, the step reads
   the commits and the record. When no committer is left unsigned or without
   an account, it deletes that prompt too. The action rewrites a prompt that it
   finds once everyone has signed, so a prompt that still asks is usually one
   that it could not find. Whatever the reason, such a prompt asks nobody.

The two rules need no knowledge of the number 30. The step is advice and
never changes the verdict: whatever it cannot read or delete, it prints a
warning and exits 0, and a failed read deletes nothing. It exits 2, as the
other commands do, when it is called without its inputs. It
deletes no comment of a person. In a `pull_request_target` run of the newest
commit of the pull request it also removes the notice of the `rerun` step, as
the part on the re-run below describes. A
deleted prompt holds no record: the record is the file on `cla-signatures`.

Two writers cannot record one signer twice between them, and this needs no new
mechanism. Each writer appends a person only to the blob in which it read that
person as unsigned, and GitHub refuses a write that names an older blob. The
tool then reads again and finds the person signed. The action fails that run
without a write. In a run for a signing comment the tool writes before the
action reads. The action alone can still write two entries for one person when
it reads two signing comments of a person whom it holds unsigned. The gate
matches an entry by account id, so a second entry changes no verdict, and the
`sign` step makes it rare: a signing comment is recorded at its own event,
before the action reads it.

Two things stay as the pin leaves them. While the prompt is not among the
first 30 comments and a committer has not signed, the action posts one more
prompt per run, and the `prompts` step deletes the one before it. The tool
reads no signing sentence that a person posted before a commit named them. The
action records a committer from such a sentence in a run in which the sentence
and its prompt are both among the first 30 comments. A committer for whom one
of the two stands later posts the sentence again.

The `sign` step and the `prompts` step go when the action, a fork of it or its
replacement reads every page of the comments. Whoever changes the `uses:` pin
in `cla.yml` checks this too.

`scripts/cla-gate.test.mjs` holds the rules of this part, with invented
identities only. The break and the repair were also read without a signature
entry for a real person. The built file of the pinned action ran against a
local stand-in for the GitHub API that answers a list of comments as GitHub
does, 30 a page unless the request names a size. With its prompt first and the
signing comment 30th, the action wrote the signer to the record. With one
comment more before the signing comment, it wrote nothing and failed. With its
prompt 31st, it posted a second prompt and read no signing comment. With the
signer already in the record, as after the `sign` step, it wrote nothing more
and looked for the failed run. With a write that GitHub refuses for an older
blob, it failed and the record stayed as it was. With two signing comments of
one signer, it
wrote two entries. On a draft scratch pull request whose one commit had
GitHub's placeholder account for deleted users, `ghost`, as its Git author,
GitHub linked the commit to that account and the action posted its prompt.
Run from a local checkout, `sign`, given a made-up event whose commenter was
`ghost` and a scratch copy of the record's branch, wrote one entry there and
logged a committer, and a second run wrote nothing. After that prompt was
deleted by hand and 30 comments were posted, each of two pushes made the
action post a prompt, so two stood. `prompts` deleted the older one and left
the newer one, and left it again on a second run. Against the scratch copy,
where the account had signed, `prompts` deleted that one too. The scratch pull
request was closed unmerged and both scratch branches were deleted. The blob
id of the record on `cla-signatures` was the same before and after. Nobody
posted the signing sentence. The local runs used a maintainer's token. A pull
request shows the steps only once the workflow is on the default branch, so
the first reading of the `prompts` step with the job's own token uses a
scratch pull request of the same kind after the merge. The first write by the
workflow itself for a committer is the first committer who signs.

**The action picks the run to start again by the branch name.** When the
pinned action finds no committer left to sign, it starts one failed run again,
so that the red `cla` row of the pull request turns green
(`src/pullRerunRunner.ts` at the pin). It does this in a run for a comment and
in a `pull_request_target` run alike. It reads the name of the pull request's
head branch, lists the `pull_request_target` runs of the workflow with that
branch name, reads the first run of the answer, which is the newest, and
starts it again when its conclusion is `failure`. It compares neither the head
commit nor the pull request.

GitHub lists the runs of a branch name whatever repository the branch is in.
On a public repository of another project, the `pull_request_target` runs of
one workflow with the branch name `patch-1` came from 11 forks. So two pull
requests from two forks whose head branches have the same name share one
list, and after the last signature the action can start the other pull
request's run, or none. The signer's row then stays red, and a `recheck`
comment takes the same path. This repository is private with forking off, so
two open pull requests from two forks cannot exist here yet. The break starts
with the first pull requests from forks.

The `rerun` step of the tool therefore starts the check of the pull request
on which the person commented. It runs on a signing comment or a `recheck`
comment on a pull request, after the `sign` step and before the action. It
does not run when an earlier step failed. When that was the `sign` step, its
message tells the person to post the comment again. It works in five steps.

1. **Whether anyone is left.** It reads the pull request, and does nothing
   unless the pull request is open. It reads the commits and the record and
   judges them by the tool's rules for committers. While a committer has not
   signed or a commit's identity has no account, it starts nothing and exits
   0, because a run that is started again would fail again.
2. **Which runs.** It reads the workflow from the run that it is part of,
   whose id the runner sets as `GITHUB_RUN_ID`. It lists the
   `pull_request_target` runs of that workflow with the pull request's head
   commit, every page, and refuses an answer that holds fewer runs than its
   count. The pages are read by the repository's one rule for such lists,
   `packages/harness/src/paged-read.mjs`. It keeps the runs whose head commit, head branch and head repository
   are the pull request's. When the head repository of the pull request was
   deleted, the commit and the branch select alone. A run does not name its
   pull request: the `pull_requests` list of a run follows the branch name and
   is empty for a fork, so the step never reads it. Two pull requests with the
   same head and different base branches share these runs, and each such run
   is started.
3. **A run that has not ended.** While a kept run has not ended, the step
   waits 10 seconds and lists again, 30 times at most. Such a run may have
   read the record before the signature was written.
4. **What it starts.** It starts again every kept run whose conclusion is not
   `success`. When GitHub refuses a start, the step reads that run once more,
   because GitHub's list can still show a run as ended just after it was
   started. A run that has not ended is running again, and that is no refusal.
5. **The result.** When it started every such run, or none was left to start,
   it logs the run ids, removes its notice if one stands and exits 0. When the
   head has no run, or GitHub refused a start, it keeps one notice on the pull
   request, prints an error line and exits 1. When a run has still not ended
   after the wait, it prints an error line that says to post `recheck` once
   the run has ended, and exits 1. It writes no notice then, because that run
   may still pass. A read that fails ends the step with exit 1, as in `sign`,
   and it exits 2 when it is called without its inputs.

The step stands before the action for this reason. The tool starts the run
first, and GitHub then shows that run as queued, with no conclusion. The
action reads the newest run of the branch name afterwards. In the usual case
that is the same run, so the action finds no `failure` and starts nothing, and
the run is not started twice. Before the action, a run that the tool finds
unfinished is one that something else started, so the wait costs nothing in
the usual case. After the `sign` step the record already holds the commenter.

The notice is a comment of the job's token that starts with a marker of its
own, `<!-- cla-rerun -->`. It says that everyone whom the check asks has
signed and that the check of this pull request could not be started again. It
gives the reason: the newest commit has no run of the check, or GitHub refused
to start a run, with the run's id and GitHub's answer in code style. It says
what starts the check: the author closes and reopens the pull request or
pushes a commit, and a maintainer can do the same. Each of the two starts a
new `pull_request_target` run. The tool edits the notice in place and posts no
second one. GitHub's answer is cleaned before it goes into the notice: the
tool takes out backticks, control characters, everything that can be an
address and the words by which the action finds its own comment, and cuts the
text to 200 characters. So the notice mentions nobody, holds no address and
never holds those words, and the action does not overwrite it.

The `prompts` step ends the notice, and only in a `pull_request_target` run
of the newest commit of the pull request, because only such a run is the
check that the notice asked for. While a notice stands, the step reads the
pull request and compares the commit of the run's event with the newest
commit. When both are the same commit, it removes the notice. It does so also
when the step for forks or the action failed in that run, and as soon as it
has read the comments, so that a later read that fails does not keep the
notice. In a run of an older commit it leaves the notice and logs one line
that names both commits. When it cannot read the pull request, or the event
names no commit, it leaves the notice and prints a warning. In each of these
cases it still clears the prompts and exits 0. The part on a run of an older
commit below says why the step compares. In a run for a comment it leaves the
notice, because the `rerun` step of that run may have just written it. It reads every
page of the comments once, for the prompts and for the notice, and tells the
two apart by the notice's marker. A notice that cannot be written or removed
prints a warning and changes no exit status. The switch `CLA_NOTICE=off` is
for a local run: the tool then neither writes nor removes a notice, so a local
`rerun` posts nothing from a person's account.

Four things stay as the pin and GitHub leave them.

- Whenever the action finds no committer left to sign, it still reads the
  newest run of the branch name and starts it again when it failed. The action
  has no input that stops this. That run can belong to another pull request.
  It then judges its own pull request again and changes nothing else. It can
  also be a run of an older commit of the same pull request. Such a run fails
  in the first `head` step and changes no comment, as the next part describes.
- The action can still record a committer in a run for a comment, from a
  signing sentence that the person posted before a commit named them. The
  `rerun` step of that run ran before the action and found the person
  unsigned, so it started nothing, and the action's own re-run by the branch
  name follows. A `recheck` comment then starts the run of the head.
- A signature on one pull request starts the check of that pull request only.
  On another open pull request of the same person, someone posts `recheck`.
- GitHub's documentation says that a run can be started again up to 30 days
  after its first run and at most 50 times. The `rerun` step starts a run only
  when nobody is left to sign, so `recheck` comments use up the 50 only on a
  pull request whose run fails for another reason, such as the step for
  forks. The notice then says what to do. A head has no run when its run was
  deleted.

The `rerun` step and its notice go when the action, a fork of it or its
replacement picks the run to start again by the head commit. Whoever changes
the `uses:` pin in `cla.yml` checks this too.

`scripts/cla-gate.test.mjs` holds the rules of this part, with invented
identities only. The break and the repair were also read without a signature
entry for a real person and without the signing sentence. The built file of
the pinned action ran against a local stand-in for the GitHub API, in which
two pull requests from two forks share the branch name `patch-1` and the only
committer of the first signs there. With no other run of that name, the action
started the failed run of the first pull request again. With a newer run of
the second pull request that had passed, it started nothing. With a newer run
of the second that had failed, it started that run again and left the run of
the first. On a draft scratch pull request in this repository whose commits
had GitHub's placeholder account for deleted users, `ghost`, as their Git
author, the `CLA` run failed. Run from a local checkout with the notice
turned off and a made-up `recheck` event, `rerun` started nothing while that
account had not signed. After `sign`, given a made-up event, had written the
account to a scratch copy of the record's branch, `rerun` against that copy
started the run again. A read of that run right after the start showed it as
queued with no conclusion, and GitHub answered a second start with "This
workflow is already running". A second `rerun` waited for the attempt in
progress and started the run a third time. Each new attempt failed, because
the workflow reads the real record. After a second commit was pushed, the
branch had a failed run for each of the two commits, and `rerun` started only
the run of the newer one, the head. After the pull request was closed and
reopened, the head had two runs, a cancelled one and a failed one, and `rerun`
started both. When the head's runs were deleted, `rerun` reported that the
newest commit has no run, exited 1 and left the run of the older commit as it
was. The scratch pull request was closed unmerged and both scratch branches
were deleted. The blob id of the record on `cla-signatures` was the same
before and after. The local
runs used a maintainer's token. A refusal for a run that is too old or has
been started 50 times was not tried: the only old runs belong to real pull
requests. A pull request shows the step only once the workflow is on the
default branch, so the first reading of the step and of its notice with the
job's own token uses a scratch pull request of the maintainer's own after the
merge, on which nobody has to sign: a cancelled run and a `recheck` comment
show the start, and deleted runs show the notice. Two open pull requests with
one branch name cannot be made here while forking is off, so that case is
read on the first pull request from a fork on which the last person signs.

**A run of an older commit does not pass and does not end the notice.** A
`CLA` run reads the pull request by its number. The 100-commit step, the step
for forks and the pinned action all judge the commits that the pull request
holds when they run. The `cla` row of the run lands on the commit of the
run's event. So a run whose commit is no longer the newest commit of its pull
request puts a verdict on the newest commits onto a commit that they may not
hold. A run is such a run in two cases: a push arrived before it started or
while it ran, or it is started again after a push. A run that is started
again keeps the event of its first attempt.

The break was read on a scratch pull request, 8454. Its branch had held an
empty commit whose Git author was GitHub's placeholder account for deleted
users, `ghost`, and the `CLA` run of that commit had failed. The branch was
pushed back to the maintainer's own commit, and the runs of that commit were
deleted. A `recheck` comment followed. The `rerun` step found no run of the
newest commit, posted its notice and exited 1. The action then started the
failed run of the `ghost` commit again, by the branch name. That run passed,
because the pull request no longer held the commit, and its `prompts` step
removed the notice. The `ghost` commit had a green `cla` row, the newest
commit had none, and no comment said why the required row was missing. A
second scratch pull request, 8463, repeated the reading with one read of the
comments each second: the notice was on the pull request for 30 seconds, from
the `rerun` step until the `prompts` step of the run that was started again.

The state needs no deleted run. A person pushes a commit, and its run fails
because they have not signed. They push again while GitHub starts no run, as
in an outage. They sign. The `rerun` step finds no run of the newest commit,
and the action starts the failed run of the older commit again. A first
attempt can also be a run of an older commit: of the 998 first attempts among
the 1,000 newest `CLA` runs for a pull request event, counted on 2026-12-26,
3 ended after the next push to their branch.

So the tool compares the two commits, in two places.

The `head` command is given a pull request event. It reads the pull request
and compares the commit of the event with the newest commit of the pull
request. It has three results.

1. Both are the same commit: it logs one line and exits 0.
2. They differ: it prints an error line and exits 1. The line names both
   commits. It says that a run reads the commits that the pull request holds
   now, so this run cannot judge the commit that its row belongs to. It says
   that the newest commit is judged by its own run, and that closing and
   reopening the pull request or pushing a commit starts that run when the
   newest commit has no `cla` row.
3. The pull request cannot be read, the answer holds no commit, or the event
   names no pull request or no commit: it prints an error line and exits 1,
   as `sign` and `rerun` do on a read that fails.

It writes nothing and reads no comment. `cla.yml` runs it twice on
`pull_request_target`. The first time is after the checkout and the setup and
before the 100-commit step, so a run of an older commit prints no advice
about commits that are not its own, and the action writes nothing in it. No
other step runs after that comparison failed. The second time is directly
after the action, when every step before it passed. A push can arrive between
the first comparison and the action's read of the commits, and the second
comparison fails such a run. The `prompts` step still runs after it.

The `prompts` step makes the same comparison before it removes the notice, as
the part on the re-run above describes. It does not rely on the `head` step.
A run that was made before the `head` step existed keeps the workflow of its
first attempt when it is started again, as GitHub's documentation says, and
that workflow has no `head` step. It checks out the tool from the default
branch by name, so it runs the `prompts` command as it is now.

Four things remain.

- A run that was made before the `head` step existed can still pass when it
  is started again as a run of an older commit, for the 30 days in which
  GitHub starts a run again. It no longer removes the notice. The first
  reading of this with the job's own token uses the second scratch pull
  request after the merge, on which such a run was left.
- The newest commit can change, and change back, between the action's read of
  the commits and the second comparison. The run then passes on commits that
  it did not read. Each of those pushes starts a run of its own.
- A run of a commit that a push has replaced is red where it was green
  before, about 3 in 1,000 by the count above. Nothing reads the row of a
  commit that is not the newest. Whether GitHub sends a mail for such a run
  was not read.
- Each comparison trusts one read of the pull request. Whether that read can
  still answer with the commit before a push in the seconds after it was not
  read. A run of the newest commit would then fail with the line for an older
  commit, and running the job again would pass it.

How GitHub reads a required check in the seconds between a push back to a
commit that has a green row and the row of the new run was not tested. The
decision does not depend on the answer: after it, a commit gets a green row
only from a run that was a run of the newest commit before and after the
action.

The two `head` steps go when the action, a fork of it or its replacement
judges the commits of the run's own commit. The comparison in `prompts` goes
with the notice. Whoever changes the `uses:` pin in `cla.yml` checks this
too.

`scripts/cla-gate.test.mjs` holds the rules of this part, with invented
identities only. On the second scratch pull request the break was read once
more before the repair, as above: after the `recheck` comment, the `ghost`
commit had a green `cla` row from the second attempt of its run, the
maintainer's commit had none, and the notice was gone. The pull request was
then closed and reopened, a second `ghost` commit was pushed and taken off the
branch again, and its failed run was left for the reading after the merge.
Nobody posted the signing sentence, and the blob id of the record on
`cla-signatures` was the same before and after. `cla.yml` runs from the
default branch, so a pull request cannot show its own change to it. The first
reading of the two `head` steps uses the same scratch pull request after the
merge: a run that is made after the merge and started again by a `recheck`
comment fails in the first `head` step, and the notice stays until the pull request
is closed and reopened.

**Sequencing**: the gate is on now (it is inert friction-wise while every
PR author is the maintainer or a bot), but the CLA text gets lawyer review before
external contributions are accepted — that review is a condition of opening
the repository. This rollout can proceed because re-signing is a
designed operation (`version2` bump), and there are no external signatures to
invalidate yet.

## Alternatives considered

- **Hosted cla-assistant.io** — cannot list private
  repos (wontfix); unmaintained with 2026 outage reports; signature data held
  by SAP with CSV-only export. Rejected on all three; revisiting it after the
  repo goes public would add an external service to the merge path for no
  gain over the in-repo action.
- **EasyCLA (Linux Foundation)** — the only tool with real corporate-CLA
  workflows, but onboarding is LF-program-scale (LF SSO, DocuSign, CLA
  managers). Foundation-grade overhead for a solo project.
- **Gist-hosted CLA text** — the hosted service requires it; a Gist is
  mutable outside PR review and invisible to the repo's docs gates. In-repo
  Markdown wins on auditability regardless of gate choice.
- **No CLA / DCO only** — already rejected at the policy level (ADR-0005):
  the DCO attests provenance but grants no sublicensing or patent rights, so
  it cannot support the commercial edition carrying core contributions.
- **Copyright assignment instead of license-grant** — gives standing to sue
  in our own name, but maximizes contributor friction and is the posture the
  Documenso/Cal.com generation abandoned; also awkward under Japanese law
  (moral rights survive assignment anyway). Policy call already made in
  ADR-0005.
- **Omitting the promise-back / OSI floor** — maximizes future licensing
  freedom (Elastic-style SSPL move, Cal.com-style closure) but is exactly the
  signal that makes CLAs read as "will rug-pull eventually". The project's
  bet is open-core AGPL; binding the core to OSI terms costs nothing we
  intend to keep.
- **Forking the archived action now** — one more repo to own before it's
  needed. The SHA pin is equivalent protection until the action actually
  breaks against the GitHub API. The step that refuses a bot or maintainer
  identity on a pull request from a fork stands in for the identity rules the
  pin freezes;
  it goes when a fork of the action, or whatever replaces it, handles that
  case itself.
- **Narrow the allowlist to a fixed list of bot logins** — rejected: a commit
  that writes a listed bot's noreply address resolves to that bot's account, a
  git author name that spells a listed bot's login still matches, and the
  action drops github-actions by account id whatever the allowlist says.
- **Require a verified signature on a bot commit** — rejected: the pinned
  action has no input that reads the verification, and a self-made app's API
  commits are verified anyway.
- **Switch the allowlist to the maintainer alone on a pull request from a
  fork** — rejected: it closes the noreply and name paths, but the action still
  drops github-actions by account id before it reads the allowlist.
- **Switch the allowlist to `*[bot]` alone on a pull request from a fork** —
  rejected: the action then asks the maintainer to sign, so the contributor
  cannot tell what to fix, and a signature from the maintainer contradicts the
  reason he is on the allowlist.
- **Look for the maintainer only in the author's account and the git author
  name** — rejected: a commit whose author email links to no account and whose
  committer email is the maintainer's still resolves to the maintainer, and an
  "Update branch" merge commit names him as its author anyway.
- **Mirror the action's order and fail only when the resolved identity is the
  maintainer** — rejected: it would pass a contributor's commit that the
  maintainer rebased and pushed, but it gives the maintainer a different rule
  from the bots inside one step.
- **Leave the maintainer on the allowlist for forks and read contributors'
  commits by hand at launch** — rejected: a green `cla` row would then mean
  signed only as far as a reader looked.
- **Fork the action and page its query past 100 commits** — rejected: GitHub
  lists at most 250 commits of a pull request, so the fork would still miss
  commits and would need the failing step anyway, and it adds a repository, a
  build and a pin to maintain.
- **Let the 100-commit step check the signature of every commit itself** —
  rejected: it repeats the action's identity and signature rules in shell
  inside a `pull_request_target` workflow, and the list of commits still stops
  at 250. The tool beside the action does not do this either. It records a
  signature and starts the check again, and the action still judges every
  commit's own identity.
- **Document the 100-commit limit and change nothing** — rejected: a green
  `cla` row would then mean signed only for the first 100 commits.
- **Apply the 100-commit limit to forks only** — rejected: the action's limit
  does not depend on where the head is, and a branch of this repository that
  carries a contributor's commits can pass 100 too.
- **Judge the people on `Co-authored-by` lines, and pass a list of the
  addresses that tools write** — rejected: with a short list the check asks
  most coding tools to sign, which nobody can do. A longer list does not end:
  new tools keep appearing, and the maintainer keeps no such list.
- **Pass every `Co-authored-by` line that GitHub ties to no account** —
  rejected: some tools have ordinary user accounts and would still fail, while
  a person who writes an address that GitHub links to nobody would pass.
- **Comment on the pull request about the lines without failing the check** —
  rejected: the comment would still ask tools to sign.
- **Refuse a `Co-authored-by` line that names a person** — rejected: it needs
  the same distinction between a person and a tool.
- **Learn who signed from the comments of the pull request** — rejected: the
  record is the evidence, a comment can be deleted, and a signature given on
  another pull request would not count.
- **Do the tool's work in shell steps, or in a tool of the harness package** —
  rejected: the logic has several rules and one write to a legal record, which
  ADR-0220 asks to keep in a tested script, and the harness ships to
  repositories that have no CLA.
- **Fork the action and make it read every page of comments** — rejected for
  now: it repairs the cause in one place, but it needs a repository in the
  organization, a build and a pin to maintain, as the other forks above do. It
  stays the exit, and the end condition of the `prompts` step names it.
- **Let the tool read every page of comments in each run and record the
  signing sentences it finds** — rejected: it gives the record a second way in
  on every run, for a case that one more comment settles. A person whose
  earlier sentence was not read posts it again. The tool records from the
  comment event alone.
- **Retire the action and let the tool judge committers, prompt and re-run** —
  rejected here: it changes the gate that this record names in its title for
  one defect. After this change the tool holds the action's identity rule and
  writes every signature that arrives as a comment, so the option is nearer
  than it was.
- **Tell a signer to sign on another pull request of theirs** — rejected: it
  works, nobody is told, and a person with one pull request has no other.
- **Leave the action's extra prompts** — rejected: the pull request collects
  one prompt per run and keeps asking for a signature under a green row.
- **Edit a prompt that still asks to the action's "all signed" text** —
  rejected: the tool would hold the action's whole text and write as if it
  were the action. It holds the action's closing line only, to tell a prompt
  from another comment of the same account.
- **Take every comment of `github-actions[bot]` that holds the action's words
  for a prompt** — rejected: the review's summary is a comment of that account
  and can quote those words, and the step would delete it.
- **Skip the action when its prompt is out of reach and let the tool judge the
  committers in that run** — rejected: it is the replacement of the action,
  written in full and run only in a rare state.
- **Post a comment with the action's words on every pull request when it
  opens, so that the action always finds a prompt** — rejected: every pull
  request would carry a CLA comment to repair a rare case.
- **Put the `cla` job in a concurrency group so that two writers never
  overlap** — rejected: a group keeps one waiting run and cancels an older
  waiting one, so a run for a signing comment could be dropped, and the blob
  id on each write already keeps a signer from being recorded twice by two
  writers.
- **Select the run by the pull request's number as well as by its head** —
  rejected: a run does not carry the number. Its `pull_requests` list is empty
  for a fork and follows the branch name elsewhere. A `run-name:` line could
  put the number into the run's title, which changes the title of every `CLA`
  run and makes the tool parse a title, and it would only tell apart two pull
  requests with one head and different base branches, whose runs may both be
  started.
- **Read the `cla` check of the head commit and start its job again** —
  rejected: it selects the same runs through another API, and the job would
  need one more permission, `checks: read`.
- **Fork the action and make it list the runs by the head commit** — rejected
  for now: it repairs the cause in one place, but it needs a repository in the
  organization, a build and a pin to maintain, as the other forks above do. It
  stays the exit, and the end condition of the `rerun` step names it.
- **Take `actions: write` from the job so that the action can start no run,
  and start the run from a second job** — rejected: the action would print an
  error in every run after a last signature, and every pull request would get
  one more row.
- **Tell the person to post `recheck`** — rejected: it takes the same path and
  picks the same run.
- **Start the failed run on every signing or `recheck` comment, whoever is
  left** — rejected: GitHub allows 50 starts of one run, so anyone could use
  them up with comments, and a run that must fail again would be started.
- **Put the `rerun` step after the action** — rejected: in the usual case the
  tool would then find the run that the action has just started unfinished,
  and it would wait for it every time.
- **Leave a run of the head that has not ended** — rejected: a run that read
  the record before the signature was written ends red, and nothing starts it
  again until someone posts `recheck`.
- **Report a missing run or a refused start in the job's log only** —
  rejected: nobody who reads the pull request sees it, and the pull request
  would say that everyone has signed under a red row.
- **Let the tool close and reopen the pull request** — rejected: GitHub starts
  no `pull_request_target` run for an event that the job's own token causes.
- **Close and reopen with the token of an App** — rejected: it needs a secret
  in a job that any commenter can start, for a rare case
  (`docs/rules/workflow-fetches.md`).
- **Let the tool write the `cla` status itself** — rejected: the row would
  come from a run that ran neither the 100-commit step nor the step for forks
  nor the action.
- **A `workflow_dispatch` trigger for the check** — rejected: its run belongs
  to the default branch's commit, so the row of the pull request would not
  change.
- **Verify the answer with a signature from a second real account** —
  rejected: it adds an entry for a real person to the record.
- **End the notice when the newest commit has a `cla` check, read through the
  checks API** — rejected: it needs one more permission, and it cannot tell a
  run that GitHub refused to start from a new one.
- **End the notice only when `rerun` removes it** — rejected: after a push the
  notice would stay although the check of the newest commit runs.
- **Leave the green row of an older commit, because the required check is
  read on the newest commit** — rejected: the row can be read in the seconds
  after that commit is pushed again, and a first attempt that starts after
  the next push puts the same row there.
- **Compare the commits in a few lines of shell in the 100-commit step** —
  rejected: the comparison changes the verdict and fails closed, and only the
  script has tests. The cost is a checkout and a Node setup at the top of
  every run for a pull request event.
- **Compare only before the 100-commit step, or only after the action** —
  rejected: only the comparison after the action covers a push during the
  run, and only the one before it keeps a run of an older commit from
  printing advice about commits that are not its own and from letting the
  action write.
- **Let a run of an older commit cancel itself** — rejected: a red row with
  one line of reason says more than a cancelled one, and it needs no call that
  can fail.
- **Delete the failed runs of older commits on open pull requests once** —
  rejected: no open pull request had such a run, and after 30 days GitHub
  starts none of them again.
- **A concurrency group for each pull request** — rejected: it cancels a run
  that a push has replaced and does nothing for a run that is started again
  later, and a run for a signing comment could be dropped.
- **Post the notice from the `head` step when the newest commit has no run**
  — rejected: the notice says that everyone has signed, which that step does
  not know.

## Consequences

- Contributor rights are collected from the first external PR: multi-tier
  sublicensable copyright + patent grants that keep the commercial edition shippable
  over core contributions, with the signature record owned in-repo.
- Contributors get an enforceable promise: their contribution — and the core
  incorporating it — stays under AGPL-3.0-or-later or another OSI-approved
  license. A future full-proprietary pivot of the core is contractually off
  the table; the commercial edition is unaffected.
- The merge path gains no external service: the gate is GitHub Actions plus a
  frozen, pinned action; the failure mode is a visible red check, and the
  escape hatch (fork + repoint) is documented above.
- The CLA text is legal drafting produced without counsel; lawyer review is a
  required OSS-launch gate. Until then the text may change — which is cheap
  now (no external signatures) and a designed re-sign operation later.
- The Lite flow records the GitHub account, not a verified legal name — the
  hosted service's custom-fields form would have collected more. Accepted:
  the account-linked assent plus the CLA's own representations is the
  Discourse/Grafana posture, and identity strength can be revisited if a
  dispute-grade need appears.
- `issue_comment` starts a run for every comment. The job's own condition
  admits only the two magic strings on a pull request, so any other comment
  ends as a skipped job and takes no runner.
- The maintainer cannot push to the branch of a pull request from a fork,
  whether he presses "Update branch" or rebases and pushes by hand: the step
  reads the committer's account too, so his commit fails the pull request until
  it leaves the branch. He asks the contributor to rebase instead. When he
  moves the branch into this repository and opens it again, he does so only
  after the step passed the contributor's own commits, because the step does
  not run on a branch in this repository. His own pull requests never come from
  a fork, so they are unaffected.
- A pull request with more than 100 commits cannot merge until its author
  combines commits or splits it. This binds the maintainer's own pull requests
  too. No pull request has reached the limit so far.
- A `Co-authored-by` line changes nothing in the gate, whether it names a
  coding tool, a person or the maintainer. A person who is named only on such
  a line can be merged without a signature when the reviewer overlooks the
  line, and no check catches that.
- The signature record has two writers, the action and the tool.
  They write one shape, and the tool names the blob it read, so a write that
  lost a race is made again and never overwrites an entry.
- A person whom the gate asks to sign is recorded when they post the signing
  sentence on that pull request, wherever the comment stands in the
  conversation. After a run in which the `prompts` step could read and delete,
  a pull request shows at most one prompt of the action, and none that asks
  for a signature once every committer has signed.
- A comment of `github-actions[bot]` that ends with the action's closing line
  is taken for a prompt, whatever wrote it. The review's summary comes from the
  same account. If it ended with that line, the step would delete it as an
  older prompt, or delete the action's prompt as the older of the two. The red
  row would stay, and the action would write its prompt again on its next run.
- After the last signature on a pull request, the failed run of that pull
  request's own head is started again, whatever other pull requests exist and
  whatever their branches are called. When that is not possible, a notice on
  the pull request says so and says what starts the check. The step that
  stays with a person in that case is to close and reopen the pull request or
  to push a commit, and the author can do either.
- A `cla` row is green only on a commit that was the newest commit of its
  pull request before the 100-commit step and after the action. A run of an older
  commit is red with one line that names both commits, and the notice of the
  `rerun` step stays until a run of the newest commit starts.
- A run for a comment is red when the `rerun` step could not start the check
  or could not finish. That run belongs to the default branch and puts no row
  on the pull request.
- A run of the `cla` job in which the tool runs checks out the default branch,
  sets up Node and sends the tool's own reads of the record, of the pull
  request and of its comments, and at most a few deletes. A run for a pull
  request event reads the pull request twice for the two comparisons. On a signing comment
  or a `recheck` comment it also reads the runs of the head, waits up to five
  minutes for one that has not ended and starts each one that did not pass. The tool runs on a
  signing comment or a `recheck` comment on a pull request and on every
  `pull_request_target` run.
- Merged PRs stay unlocked. Should an external signer appear and a post-merge
  lock become worth having, add it as a separate step gated on
  `pull_request: closed` AND `merged == true` — never on close alone, which is
  the shape that locked a reopened PR.
