# 0142 — Mutual opens the chat: the mutual transition opens the pair's one chat — or re-topics the existing one — in the same transaction, the first voice belongs to whichever side speaks first, and no notification kind is added

Status: Accepted (2026-08-01, revised 2027-01-02)

## Context

ADR-0135 retired employer-initiated active outreach and ruled that mutual —
the candidate's Express interest and the employer's proposal, in either order — opens
the one chat between a candidate and a company, leaving the mechanics to
this decision. The messaging seam already held the seat — `openThreadCore`,
the tx-composable thread writer, documented as waiting for this ruling —
while the interest seam already owned the one atomic instant a relationship
forms: `recordInterestCore` detects the mutual TRANSITION under a per-pair
advisory lock, inside the writing transaction (ADR-0084). Without an opening
rule, a mutual pair had words but no chat: the designed next move
(`proposeScoutInterviewSlot`, the interview-slot proposal) requires the
pair's chat with the job as its topic and was unreachable, and the "mutual,
not yet met" band could only display the stall. ADR-0135 delegates that decision here.

## Decision

1. **The mutual transition opens the chat, automatically and in the same
   transaction.** `recordInterestCore` composes `openThreadCore` at the
   instant `!prior.mutual && state.mutual`, still under the pair's advisory
   lock, so a concurrent cross-side completion cannot double-open — the same
   composition pattern the interests seam already uses (ADR-0084). No human
   holds a thread-opening verb: the system opens the chat, people talk. The
   chat is ONE per candidate–company, and jobs are topics inside it: when the
   pair's open chat already exists (`findOpenThreadForPair`, the one resolver
   of a pair's chat) the thread write SKIPS (interest row and mutual outcome
   still commit) and the newly mutual job becomes that chat's current topic
   (`switchThreadTopicCore`: one `thread_topics` row, `threads.subject_*`
   moved in the same transaction), the earlier topics staying readable
   as “History”. A mutual on the job that is already the topic switches
   nothing. A candidacy claims no separate home: a pair with a candidacy has
   its chat, and a pair without one gets it on mutual. A mutual completed
   from a proposal made inside the chat re-topics by construction. The thread write also skips when the
   employer counterpart cannot be resolved as a distinct person (messaging
   bookkeeping must never kill the constitutional interest write).
   Participants: candidate = the pair's person; the employer row seats the
   staff member who made the proposal, the same resolution the mutual
   notification uses — a RECORD of how the chat opened, not of who may speak:
   the company's voice is the routing job's staff and the admins who can see
   it (ADR-0069), so the proposer speaks only when they are among
   them.
   **Interest shown again after a withdrawal does the same** (added
   2027-01-02). A person who withdraws from a selection on a job leaves the
   pair mutual, so their next `interested` completes nothing. Without a rule
   of its own it would open no chat and tell nobody, although the company is
   told to wait for it. `recordInterestCore` therefore treats it like the
   transition when the newest selection record on the job is `withdrawn`, none
   runs, and no later `mutual_interest` outcome answers that withdrawal. It
   writes a new outcome, re-topics or opens the chat, posts the note and opens
   what the person's settings open. What the person closed by hand stays
   closed. Only the staff member who made the proposal is notified, because the
   act is the person's own. The edition's stop on new relationships is not
   asked, and the pair-milestone hooks hear no first opening. Until a new
   selection record opens, the sharing clock, the person's engagement lists,
   page and suggestions, and the company's chat list and band read the job as a
   mutual job without a record (`listWithdrawnSelections`). The withdrawn record
   stays in the history and in the company's pipeline. An `interested` after the company passed is no renewal: a new
   interview proposal starts that selection again.
2. **The chat opens EMPTY and the first voice belongs to whichever side
   speaks first.** `messages.sender_person_id` is NOT NULL — there is no
   system speaker, so any scripted opener would be a false attribution to a
   human; and an opener drafted by matchwire's LLM would be matchwire
   inserting words into a chat it reads nothing of and adds nothing to. The
   mutual fact itself travels as the existing `mutual_interest` notification
   and as UI derivation from the chat + outcome, never as a message. Inside
   the chat both composers stand equal — the parties and their own connected
   AIs, in any mix, for any number of turns, terms included: the chat cannot
   exist without the candidate's own Express interest (mutuality's necessary
   condition), so an employer's words inside it are a match progressing, not
   unsolicited outreach.
3. **No new notification kind.** Opening is the same instant as the mutual
   transition; a dedicated kind would duplicate `mutual_interest` forever
   (additive-only vocabulary keeps dormant members permanently, ADR-0068).
   Instead, one branch is REMOVED: `publishMessageNotifications` classifies
   no chat's first message as `scout_received` — every message notifies as
   `message_received` with the chat as subject. `scout_received` stays a
   dormant vocabulary member with zero issuers, making ADR-0135's "zero
   issuers" true in code; historical deliveries keep their kind.
4. **Read models follow the arm, not the chat.** With a chat's existence
   implying nothing about its origin, the engagement ledger derives `via`
   from the arm: every candidacy-less row is a mutual pair and reads
   `"interest"` (its chat, when present, rides `threadId` as the door); the
   chat-origin label (wire value `"scout"`, a name only) marks a candidacy
   that came through a chat. The candidate detail page's mutual band
   re-defines "unmet" as "no voice yet": mutual ∧ no candidacy ∧ (no chat OR
   a chat with zero messages) — a pair leaves the band when anyone speaks or
   a candidacy starts, and pre-existing chatless mutuals keep their row.

## Alternatives considered

- **One-click opening by either side** — an employer verb would be exactly
  the thread-opening verb ADR-0135 abolished; a candidate verb duplicates the
  Express interest they already sent (mutual is double opt-in by construction).
- **Deferred opening (open on first message or slot proposal)** — until
  someone speaks there is no chat for notifications, the ledger, or the band
  to deep-link into, and every speak path (two web composers, two MCP reply
  tools, slot flows) would need an open-compose compound; the slot proposal
  itself requires the chat first.
- **A second chat for a later mutual** — a later mutual with the same pair
  would split one relationship across threads and leave staff meeting the
  same person in several places; the chat is one per candidate–company and
  the job is its topic, so a later mutual re-topics instead of opening. The
  threads that had been opened that way before the rule was enforced were
  folded into their pair's oldest chat by the `thread_topics` migration,
  message order preserved.
- **A scripted first message, or one drafted by matchwire's LLM** — no
  system sender exists (NOT NULL attribution), and matchwire's LLM never
  puts words in front of the counterpart; person-only drafts are the whole
  of what it may produce.
- **A new `conversation_opened` notification kind** — a permanent duplicate
  of the same instant `mutual_interest` already announces (ADR-0068
  additive-only cost with zero information gain).
- **A thread `origin` column (chat-origin | mutual)** — the ledger's mutual
  gate plus the arm-based `via` derivation already remove the
  misclassification; the notification choice needs only the branch removal.
  Schema growth stays available additively if a surface ever truly needs
  the distinction.

## Consequences

- A mutual pair always has a chat: `proposeScoutInterviewSlot`'s mutual ∧
  thread precondition is satisfiable, so the designed mutual → interview
  coordination path is live end to end.
- The candidate's chat page (`/scouts/:threadId`, `reply_to_scout` — route
  and tool names only) and the employer inbox (`/messages`,
  `reply_to_candidate`) carry the opened chat with no new surfaces; the
  employer side still holds no thread-opening verb.
- A later mutual with the same pair re-topics the existing chat rather than
  opening a second — the one-chat-per-candidate–company rule holds across
  jobs, and a proposal made inside the chat lands as a topic change, not a
  new thread. The same rule carries the agreed terms (ADR-0229): the
  candidate's "proceed with this agreement" re-topics the chat to the
  agreement record through the same topic writer, and a later mutual on
  another job turns it back to a job with the agreement kept under
  “History”.
- A chat's existence is no evidence of a historical scout. Read models and
  tests must not use "has a chat" as a chat-origin marker — the ledger's
  `via` and the band predicate above are the canonical derivations.
- A chatless mutual can still exist (history, or an unresolvable employer
  counterpart at transition time); read models keep serving it — the band's
  chatless leg and the ledger's interest-pair arm remain.
- The choke discipline is unchanged: thread/participant inserts stay inside
  `openThreadCore` (messaging.ts), `interests` writes stay inside
  `recordInterestCore`, and the composition is package-internal.
