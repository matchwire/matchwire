# 0004 — AI code review & merge gate

Status: Accepted

## Context

matchwire wants an AI reviewer on every PR whose verdict gates auto-merge, on a
self-hostable, BYOK footing that matches the AGPL / self-host posture. The
agent-native OSS cohort uses Claude through `claude-code-action` (Twenty, n8n,
Trigger.dev, PostHog, goose): it keeps authentication in our own CI, unifies on
the model already used by the project, and adds no third-party review SaaS.

## Decision

- **AI reviewer: Claude (`anthropics/claude-code-action`).** `claude-review.yml`
  reviews each PR against **`.claude/REVIEW.md`** — a versioned, repo-specific
  severity rubric that humans and the AI share — and posts inline comments. The
  rubric does not repeat what a machine check reddens; it names the meaning and
  intent that no machine reads (ADR-0264). A
  deterministic step then sets the **`claude-approved`** label iff the verdict has
  no 🔴 blocking issue. No workflow answers a mention of Claude in an issue or
  pull request comment: the review is the only workflow in which the model
  reads a pull request (see Alternatives).
- **The reviewer reads the title, the body and the comments only from people
  with write access.** A diff does not say what a change is for: without them,
  a revert looks like a decision that was deleted without a record, and a
  finding that a maintainer has answered comes back on every run. The reviewer
  also reads its own earlier findings, so that it does not post them again. The
  text of anyone else, another bot included, is left out, because anyone can open a pull
  request between two branches of a public repository or comment on one, and
  the text could steer the verdict (ADR-0209). What people wrote is a claim
  that the reviewer checks against the diff. The review does not run again
  when only the body or the comments change.
- **Merge gate = verdict signal, not a formal approval.** The soft auto-merge gate
  (ADR-0007) requires the `claude-approved` label, green checks and independently verified
  native PASS evidence for the current PR/head/base/diff. We
  deliberately do **not** have the AI submit a GitHub `APPROVE` review: a GitHub
  App approval shows `author_association: NONE` and does not satisfy required
  reviewers, and approving with the workflow's own `github-actions[bot]` token is
  the self-approval pattern security audits flag — and here the AI agent also
  opens the PRs. The label is an honest automation signal in a gate the owner
  controls, and is **fail-closed**: no review (or no Claude auth) ⇒ no label ⇒ no
  auto-merge.
- **The verdict is also a commit status a ruleset can require.** The review
  decides the `claude-approved` status for the head it judged: `success` for a
  PASS, and `failure` whenever the approval is removed: when a run decides not
  to carry an earlier PASS, when it cannot complete that decision, when it has
  no model authentication, and for a CHANGES_REQUESTED verdict. A run that
  carries an earlier PASS decides no `failure` on the way, and one that fails
  before it publishes hands on no status. A status belongs to one
  head, so a push leaves the next head with none until it is reviewed.
  `merge-hold.yml` decides the same status for the three heads the review does
  not judge: `failure` when the base changes, `success` for a Renovate update
  only Renovate wrote (ADR-0007, ADR-0209), and `success` for a release pull
  request that only the release App wrote and that moves only the version
  (ADR-0041). The ruleset requires the status and
  counts it only when the dedicated GitHub App `matchwire-review-approval`
  wrote it last (ADR-0078); no one stands outside it to override the verdict
  (the maintainer's ruling, 2026-12-12).
- **One writer: the review approval App.** Any workflow that a branch carries
  can ask for `statuses: write`, so a status from GitHub Actions does not show
  that the review wrote it. The job that decides the status therefore writes
  none and asks for no `statuses: write`. It hands the status on as its output,
  and a second job in the same run, `approval-app`, writes it as the App. That
  job names the environment `review-approval`, which admits only the default
  branch and holds the App's ID and key; it gives `GITHUB_TOKEN` no
  permission, checks nothing out, installs nothing, runs no harness tool,
  calls no model and judges nothing itself. It refuses an output that is not a
  `success` or `failure` of `claude-approved` on a 40-character head. The
  environment admits the job's `workflow_run` and `pull_request_target` runs,
  because GitHub gives both runs the default branch as their ref, whatever the
  pull request's base. It refuses a run that a branch starts itself, such as a
  `push` or a `pull_request` run. Such a run can still write the status as
  GitHub Actions, and the ruleset does not count it. The App's key reaches
  only the action that mints the token, which the default branch's workflow
  pins by SHA and which no pull request can change. ADR-0209 forbids handing a
  secret to code that a pull request can change, and this action is not such
  code. A calling repository turns the job on with the input `approval-app`,
  and only when its own `review-approval` environment holds the App's ID and
  key: a called job that names an environment makes GitHub create that
  environment, unprotected, in the caller. The caller also passes the key by
  name, as the secret `REVIEW_APPROVAL_APP_KEY`. Naming the environment does
  not deliver the key by itself: a key that the caller does not pass arrives
  empty, and the job ends red. When the caller passes it, GitHub gives the job
  the environment's value. The key stays out of the caller's repository
  secrets, which a workflow on any branch can read. A caller that does not
  turn the job on gets no `claude-approved` status at all; its merge path
  reads the label. In a review, the label is written before the status is
  handed on, so a label write that fails hands on no `success`; a label alone
  never satisfies the ruleset. A job that fails to write as the App ends red
  and leaves the label and whatever status the App wrote last: none on a new
  head, which the ruleset refuses. A second review of one head leaves the
  App's earlier `success` until the App next writes on that head, which a
  failed or cancelled `approval-app` job postpones; that head and base are the
  ones an earlier run passed, because a base change is written red at once and
  a push leaves a head with no status. A caller whose ruleset requires the
  status turns `approval-app` on and names the App as the source before it
  moves its pin past the release that stopped the `GITHUB_TOKEN` write. In
  this repository's own run the App's status also waits for the `auto-merge`
  job, because it is what completes a merge GitHub was asked for (ADR-0007). The job withholds it when the base is no longer
  the one the review judged, and when it could not learn that no earlier
  auto-merge can land the head wrongly. Nothing starts a review on a base
  change, so in both cases rerun the review run, or push.
- **Security.** `claude-review.yml` runs from the default branch after native DCO
  completion (`workflow_run`). It validates the upstream workflow, attempt,
  repository, PR/head and eligible human actor before review. Forks, drafts and
  bot heads without mapped human takeover remain ineligible. Executable controls,
  rubric, locked tools and MCP configuration come from the immutable workflow
  revision; PR files are separately materialized data. The model has Read/Glob/Grep
  and explicit review MCP tools, fresh user-only config, disabled hooks and a
  closed structured-output verdict. No generic Bash or Write is exposed. Actions
  remain SHA-pinned and permissions unchanged (ADR-0040).
  Another repository that calls this workflow keeps the same boundary: the run
  is the caller's own `workflow_run`, its controls come from the caller's
  default-branch commit and the SHA-pinned shared file, and its PR files stay
  data (ADR-0250).

## Review-run failure handling

A review run can die without a verdict (max-turns exhaustion, an empty
`verdict.txt`), and every `synchronize` re-runs the model even when the diff
is byte-identical to one that already passed. Three layers now share that
failure surface, each covering a distinct failure class:

1. **Approval carry-over — native evidence for unchanged diffs.** The existing
   publisher captures repository/PR/head/base/merge-base/patch-id identities and
   workflow/run/attempt metadata before the model runs. Two captures are the
   same subject when those six identities agree: the hash of the compare diff's
   bytes is recorded but never compared, because GitHub renders the same blobs
   with abbreviations of different lengths on different reads. A diff shows no
   content of a binary file, so `git patch-id` hashes the abbreviated blob ids of
   its `index` line instead. Before hashing, the reader therefore writes those ids
   in one form: the old id as its first seven characters, and the new id in full
   from the file list of the same compare, so an approval names the exact new
   content. A deleted file has no new content, and its new id is written as seven
   zeros. GitHub ends that list at 300 files. A new id that begins no id in the
   list, or two different ones, becomes the head commit: the patch-id is then
   stable on that head and differs on every other, which costs a full review and
   approves nothing by mistake. The patch-id of a diff without a binary file is unaffected.
   Each successful selected model attempt produces one strict receipt, uploaded by the pinned artifact
   action before approval. Carry-over enumerates the latest applicable native
   attempt independently of comments and verifies its immutable artifact, digest,
   successful upload/model steps and original full PASS root. A carry receipt
   points directly at that root; every reuse revalidates it and the stable patch-id.
   Later failed, pending, cancelled or non-PASS attempts forbid older reuse.
   Two kinds of attempt are set aside when the review looks for the newest
   earlier review: one that failed at startup (below), and a run that was
   never started again, ended without success, uploaded nothing and ran on a
   DCO attempt that has since been started again. It uploaded nothing when
   its jobs record no upload step that ran and the run holds no artifact. The
   receipt is uploaded before the verdict is published, so the one attempt of
   such a run published none, and the review of the newer DCO attempt answers
   for the same head. A run whose upload step ran, or that holds an artifact,
   stays in the history, because a later job can
   fail, or the run can be cancelled, after the publication of a
   CHANGES_REQUESTED. A run that was started again stays too: an earlier
   attempt of it can have published, and GitHub does not keep that attempt's
   artifact listed (seen on review runs 51544114025 and 50779782422). A run that is
   still going, or that ended in success with any verdict, is never set aside,
   and an admission sets aside none of the second kind: it reads the newest
   review run as it is.
   An earlier receipt is judged by the DCO attempt that it names, by that
   attempt's own record: the DCO workflow at its path, a `pull_request` event,
   this repository as base and as head repository, a completed attempt that
   succeeded, the receipt's head and this pull request. A newer attempt of the
   same DCO run is no reason to refuse the receipt, for the newest earlier
   review and for the full review that a carried receipt points to: starting a
   DCO run again changes neither the head, the base nor the diff. The DCO
   attempt that started the running review must still be the newest attempt of
   its DCO run, and successful, at every read before a write, and an admission
   requires the same of the newest review run of the pull request. Before this
   rule, starting the DCO run of an approved pull request again removed the
   approval and ended the review red (pull request 8458: 13 minutes without
   approval, then a full review by the model).
   Trusted native run names route by PR/head and DCO run/attempt; unrelated
   merged histories need no live DCO association. Emit a PR hint only for exactly
   one event association; same-head unrelated hints also require a matching
   unique native DCO association. A missing routing PR requires
   native DCO and a complete unique commit-to-PR association before exclusion.
   A reader that already names its PR resolves the empty native association a
   merge leaves behind the same way: the DCO head must carry a complete unique
   commit-to-PR association naming that PR, and anything else keeps the event-side
   refusal. A PR no longer open is out of the admission's reach and reads as
   closed, never as a blocked review: an admission about to refuse evidence
   reads the PR once more, and that read moves a refusal to closed and to
   nothing else — an open PR or a failed read keeps the refusal. A job that
   ended in success while GitHub's listing of its steps has not settled — no
   steps, or a step not yet ended — is evidence not yet readable, never a failed
   upload or model step: an admission reads it as pending, its reader's next
   read judges the settled listing by every check unchanged, and a carry-over
   that meets it stops
   as it does on any prior evidence it cannot verify. Search from
   the native PR creation time, including old runs that can be rerun later.
   Split inclusive second-resolution windows only when the native count exceeds
   GitHub’s 1,000-result search cap. Bound each history read to 40 list requests,
   20 routing validations, 20 unrouted first attempts examined for a startup
   failure, 20 runs set aside for a DCO attempt that was started again and 100
   target runs; capacity or unknown association blocks that
   admission, with one exception: a first attempt that ended in failure with no
   job and no artifact, under a name that does not route, is set aside, because
   it ran no step and so holds no verdict, receipt, label or comment. Long-lived PRs exceeding
   these bounds remain blocked rather than accepting an incomplete history.
   Confirmed missing/expired legacy evidence or changed patches require full
   review. So does a receipt whose patch-id is not the one its own diff gives now,
   when that diff holds a binary file: earlier releases hashed the abbreviated
   ids, so the receipt is stale, and an admission that meets it blocks. Without a
   binary file the same difference is a contradiction. Authority reads,
   unexplained404s, contradictory identities and digest failures abort. A prior receipt taken under a different head or base branch
   name (a base retarget, a head rename) is stale rather than contradictory: it
   is not carried and the run falls back to a full review instead of failing.
   Comments remain advisory and cannot grant approval.
2. **In-run single retry — fresh output.** Each model attempt receives a distinct
   empty directory outside the checkout. The existing publisher converts only
   successful, schema-valid structured model output into regular nonsymlink files with an
   exact PASS or CHANGES_REQUESTED verdict (optional terminal newline) from a
   successful action can be selected. A failed/missing/malformed first attempt
   gets one retry in a fresh directory; failed retry output cannot approve.
   Summary and SDK diagnostics belong to the selected attempt. The run decides
   between carry-over and a full review before it removes anything. A run that
   carries leaves the label and the status as they are, and its publication
   writes both again for the head. A run that does not carry removes an
   existing approval with verified removal before the model runs. So does a run
   that cannot complete the decision, which then ends red, because it cannot
   tell an unchanged head from a changed one, and so does a run without model
   auth. A run that decided to carry and fails before publication writes
   nothing: the earlier approval stands on an unchanged head, and a new head
   has no status, so the ruleset still refuses it. The label then stays on a
   new head that carries the same diff; no merge path reads the label without
   the admission, which refuses a newest review run that did not succeed. A run whose own DCO attempt
   is no longer the newest writes nothing either. Errors
   are fatal. Upload and validate the current receipt, reread PR/diff and native
   attempt history, then use the same label publisher. Comment upsert failure
   remains advisory and diagnostic. The summary replaces only the newest
   comment of `github-actions[bot]` whose first line is the hidden marker
   `<!-- claude-review-summary -->`, and is posted as a new comment when
   there is none. The account alone does not identify that comment: other
   jobs comment as the same account, and a summary written over the account's
   newest comment can replace another workflow's report.
3. **Spec split — chronic starvation.** A red is a "PR too large" signal only
   where the model actually RAN and returned something unusable; there the
   remedy is the spec-split discipline (sized by the code-extension
   count `unit` step 6 defines), not more turns or
   more retries. Two other reds say nothing about the diff: one raised before
   this repository's code ran (`Set up job`, an action download), and one
   where every step ran but the model never started — seconds-long attempts
   and an API error where review output should be. Both are infrastructure,
   but a rerun repairs only some of them, and a seconds-long death does not
   say which — the SDK `result` message the action writes to its execution
   file does (`error`, `api_error_status`; the sanitized log hides both), so
   the fail-closed step prints that file's last `result` as one line
   (`packages/harness/src/review-result-summary.mjs`). `api_error_status` 429 is
   a session/rate limit: every rerun before the reset the result text quotes
   dies the same way, so wait, then rerun. 401 is a rejected
   `CLAUDE_CODE_OAUTH_TOKEN`: `HAS_CLAUDE_AUTH` only tests that the secret is
   non-empty, so the job runs and both attempts die until the token is
   reissued. Anything else is a rerun. The split is paid for: on 2026-09-05
   PR #3503 died five runs in a row at 429 (`"error": "rate_limit"`,
   `"result": "You've hit your session limit · resets 7am (UTC)"`) while the
   annotation showed only two one-second deaths, and the orchestrator read
   them as an expired token and asked the maintainer to reissue a secret that
   was fine. The failing step name separates none of the three:
   the fail-closed step is the only red exit all of them have. The message it
   prints on any unusable verdict therefore names no cause: it
   reports what it observed — both attempts' step outcomes and the last
   attempted SDK result line
   — states that the job is now fail-closed, and sends the reader to that line
   and then the run log. Nothing in
   that step reads the diff's size, so it claims nothing about it; the
   re-split appears only inside the "the model ran and hit its turn
   limit" branch.

What stays rejected: **raising `--max-turns` as the remedy for a red** — the
25→50 increase already saw the same failure mode recur, and buying turns to
make a failing review pass rewards oversized PRs and undermines the
practice of splitting large specs. The cap itself is calibrated, not sacred, and its revisit clause
— a within-policy diff going red through the retry — FIRED on the 2026-08-22
measurements: with the #372 permission waste repaired, within-policy runs
reached p95 = 51 turns against the cap of 50, so the cap is now **80** and
"within-policy" reads the code-extension count `unit`
step 6 defines (recalibrated from the retired total-line reading). **Gate-side auto-rerun** — the
automerge gate and PR watcher stay read-only towards GitHub (ADR-0007); a workflow's self-recovery lives inside the failing workflow
itself, never in the machinery that judges it.

## Receipt boundary

Version2 receipts distinguish default-branch execution from the reviewed PR. The
native workflow_run head SHA binds workflow/control revision; the native DCO
attempt binds PR/head. A trusted run name routes the upstream run/attempt, which
is independently reread through the expected DCO workflow ID/path. Review run,
job and artifact fields bind the default-branch execution, not the PR branch.
Enumerate all workflow_run attempts before reading artifacts, so newer pending,
failed, cancelled, skipped or receipt-less runs cannot reveal an older PASS.
The one run left out of that enumeration is a first attempt that failed before
any job started: with no job and no artifact it ran no step and holds no
verdict, so the history reads as if its DCO completion had never arrived.
Run start times carry one-second resolution, so only the newest second is
compared: when several runs started in it, a run that did not end in success
is the latest (the highest run id among them, for a repeatable choice), which
keeps a tied PASS from carrying or admitting; two successful runs there are
refused as an ambiguous attempt order.
The stack driver and the watcher share this latest-inclusive admission in
`packages/harness/src/review-receipt.ts`; they recapture the current PR/base/diff and validate
only trusted full PASS roots. The stack driver admits each layer once, after its
rows-only gates, and the watcher admits only right before a line that vouches
for the approval (ADR-0087). The side that writes a receipt and the side that
verifies it read the same diff form, the comparison of the base commit with the
head commit; the pull request's own diff form is refused above a file-count cap,
so it never binds a receipt. Comment markers and the approval label alone have
no authority. Native rereads narrow races but do not provide label CAS.

The only review trigger is completion of the native DCO workflow. Execution
and publication require validated trusted context; the receipt parser accepts
only version2 workflow_run evidence, including every full root of a carry.
Historical workflow bytes cannot gain guards retroactively; old PR-trigger runs
must not be rerun as repair. Their labels cannot admit legacy evidence. A PR
without a trusted review receives one when the DCO run of its current head is
started again. On a head that already passed, that start carries the verdict
forward and removes nothing. A new attempt of the review run itself is the way
to ask for a new judgement of such a head: it cannot carry its own earlier
attempt, so it reviews in full.

The pinned inline-comment MCP server is explicitly configured for workflow_run,
and its same pinned buffered publisher receives the validated PR. Clear the
fixed buffer before each attempt; check captured-head attribution through native
comments after publication, because publisher exit0 alone does not prove posting.
The server can also post confirmed comments immediately; they are checked by the
same native attribution check. A buffered comment GitHub refused — a line of an
image, of a deleted file, outside the diff — has no line to sit on, and the step
keeps it instead: each such comment's place and text go to the job log and to
the pull request as the text of one review that neither approves nor requests
changes, read back natively from the captured head. The publisher's own
redaction never sees a text it did not post, so the step cleans and redacts the
kept text itself, with the pinned action's own functions, before either copy is
written. It loads them from the action's checkout in every run, and fails when
they cannot be used. An update of the pin therefore brings the action's current
rules with it, and this repository holds no copy to compare. Once
that review is read back the step passes and the summary, receipt and label
steps run as for any review. The step fails when a comment is neither on the
captured head nor kept: the review write was refused, did not read back, would
not fit one review body, the text could not be read as text and was withheld,
or the comment names no file.
Approval stays the structured verdict's alone. A kept comment is review
feedback like a posted one, never a verdict: its severity mark is not read, and
no second rule compares it with the verdict — a blocking finding blocks by
making the verdict CHANGES_REQUESTED, wherever its comment landed.

Info-ZIP reads a bounded native artifact download without filesystem extraction.
The archive must contain one regular Unix receipt.json entry; verify native ZIP
SHA-256, bounded JSON and a closed protocol shape. This reuses an installed mature
reader instead of implementing ZIP. Its actual pinned uploader compatibility is
measured locally with the bundle's archive producer; hosted delivery remains a
separate proof. A declared JS archive dependency is an alternative if that
compatibility fails, not a reason to weaken archive validation.

Native admission JSON and diff reads retain status and quota timing through
`gh api --include`. The CLI envelope contains decoded body bytes; http-parser-js
reads only its header section so transfer encoding cannot reinterpret the body.
Only sanitized response facts leave a failed read. A confirmed quota response
stops admission, including paged history, and the final gate stops before later
layer admissions or merge writes. Artifact fetch classifies the GitHub API
response before redirect validation; signed storage failures remain distinct.
Retry-After and primary reset both constrain the earliest retry; invalid or
missing required timing stays unknown. No retry is started by this reader of
quota timing; the artifact fetch's one fresh request per host, after a request
that got no response, belongs to ADR-0007's paragraph on reads GitHub
transiently failed to answer.
GH_DEBUG and token-extracting direct HTTP are alternatives rejected for the
synchronous JSON/diff boundary; the existing bounded artifact fetch is retained.

## Alternatives considered

- **CodeRabbit.** Zero-setup and strong, but a third-party SaaS whose
  App-identity approval is informational unless wired into branch protection;
  the BYOK, self-hostable Claude path better matches the repository posture.
- **PR-Agent (OSS, self-hostable, BYOK).** License-aligned and still viable, but
  claude-code-action is what the cohort standardized on and needs less glue.
- **AI that formally approves (PostHog "stamphog").** A Claude-Agent-SDK bot that
  posts a real `event=APPROVE` as `github-actions[bot]` (so it counts toward branch
  protection), fenced by deterministic deny-lists (auth, migrations, CI/CD, deps)
  and a size ceiling. This is warranted only if PR volume justifies a formal-review
  identity and the ruleset intentionally adopts that semantics; the label and the
  status carry the verdict without a review identity.
- **Let the model review the release App's pull requests.** Three gates keep a
  bot's run away from the review: the job's condition, the run's actor and the
  pull request's author. Opening them for one App widens each, and spends a
  model run on every release head to judge a version bump that a rule of a few
  lines judges exactly.
- **An on-demand assistant that answers `@claude` in issue and pull request
  comments (`claude.yml`).** Its trigger checks only who wrote the mentioning
  comment, while an outsider can write the issue or pull request body and
  every other comment in the thread. Reading that text puts the model in the
  scope of ADR-0209 rule 1, and rules 2 and 3 forbid what it holds: the OAuth
  token and write permissions. Narrowing the trigger still lets the thread's
  other comments reach the model, and dropping the permissions still leaves
  the token in the process. Across 8,822 runs it never ran the model once.
- **Fail the step for every comment that has no line, kept or not.** The text
  is on the pull request either way, the verdict does not change, and a person
  reruns the job to get the approval the verdict already gave: measured twice
  (2026-11-30 on a screenshot baseline, 2026-12-02 on a line of a deleted test),
  both with a PASS verdict.
- **Fail the step when a kept comment carries a blocking mark and the verdict is
  PASS.** A second rule beside the verdict makes two gates, and a comment that
  did land on a line has no such check either.

## Operational requirements

The review authenticates with **`CLAUDE_CODE_OAUTH_TOKEN`**, a secret of the
`claude` environment, which admits only `main`. A repository that calls the
review has a `claude` environment of its own that admits only its default
branch, and passes the token by name. The token must be **current**: when
the fail-closed annotation's `last SDK result` shows `api_error_status 401`
with no verdict (the gate then stays closed — fail-closed; a 429 there is a
session limit, not the token), reissue it with `claude setup-token` and
replace the value in the environment. While a repository secret of the same
name exists beside it, replace that value too. A console
**`ANTHROPIC_API_KEY`** is the durable CI alternative (swap the workflow's auth
input). No valid auth ⇒ no verdict ⇒ no label ⇒ no auto-merge.

CodeRabbit is not part of the repository's review or merge contract.

A branch ruleset on `main` (ADR-0078) requires a PR and the `check` status
server-side, and adds the `claude-approved` status that the review approval
App writes for the review. The review
run itself has no row on the PR head and is not required; the label plus the
native receipt remain the automation's AI-verdict gate (ADR-0007).
