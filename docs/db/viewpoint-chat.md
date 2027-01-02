# Chat

The one chat between a candidate and a company, its topics, and the drafts made for its reader. 

```mermaid
---
config:
  er:
    entityPadding: 8
---
erDiagram
  direction LR
"messages" }o--|| "threads" : ""
"thread_participants" }o--|| "threads" : ""
"thread_workstates" }o--|| "threads" : ""
"thread_topics" }o--|| "threads" : ""
"proposal_requests" }o--|| "threads" : ""
"conversation_reply_drafts" }o--|| "messages" : ""
"conversation_reply_drafts" }o--|| "threads" : ""
"conversation_asked_facts" }o--|| "messages" : ""
"conversation_asked_facts" }o--|| "threads" : ""
"messages" {
  organization_id organizations FK
  thread_id threads FK
  sender_person_id persons FK
}
"thread_participants" {
  organization_id organizations FK
  thread_id threads FK
  person_id persons FK
}
"threads" {
  organization_id organizations FK
  subject_ref by_subject_kind
}
"thread_workstates" {
  organization_id organizations FK
  thread_id threads FK
  assignee_person_id persons FK
}
"thread_topics" {
  organization_id organizations FK
  thread_id threads FK
  ref jobs_or_agreements
}
"proposal_requests" {
  organization_id organizations FK
  person_id persons FK
  thread_id threads FK
}
"conversation_reply_drafts" {
  thread_id threads FK
  person_id persons FK
  message_id messages FK
}
"conversation_asked_facts" {
  thread_id threads FK
  person_id persons FK
  message_id messages FK
}
```

Solid line: foreign key. Dotted line, or a row that names a table without `FK`: a reference the database does not enforce.
[How to read the diagrams](README.md) · [All diagrams](README.md#diagrams)

## Tables

| Name | Columns | Comment | Type |
| ---- | ------- | ------- | ---- |
| [public.messages](public.messages.md) | 7 | A message. `body` is the author's own content — PII-bearing free text — so `sender_person_id` is a CASCADE FK: erasure deletes the author's messages (there is no canonical source to re-render a chat message from, unlike `notification_deliveries`). Total order = `(created_at, id)` ascending. Written only through the `postMessage` choke point. | BASE TABLE |
| [public.thread_participants](public.thread_participants.md) | 6 | A person's membership of a thread. `person_id` is a real FK ON DELETE CASCADE: a participant row must die with its person — tokens survive erasure by design, which is exactly wrong for the erasable content class. | BASE TABLE |
| [public.threads](public.threads.md) | 7 | The ONE chat between a candidate and a company. A job is a topic inside it: every mutual interest between the pair changes the topic, and the earlier topics stay readable as history in `thread_topics`. `subject_kind` / `subject_ref` are the COPY of the current topic — the `thread_topics` row with the greatest `(opened_at, id)` — kept so every reader of "the job this chat is about" reads one column pair; the messaging seam is the only writer of both, in one transaction. A subjectless thread is a free-standing conversation (both NULL, the CHECK below). Single-organization in Stage1 (internal marketplace); cross-organization scouts (Stage2) ride the disclosure gate seam without a shape change. | BASE TABLE |
| [public.thread_workstates](public.thread_workstates.md) | 7 | The employer team's shared working state on a thread contains a status (unhandled / in progress / done — `THREAD_WORK_STATUSES`, a plain latest-wins enum, NOT an ADR-0066 machine) and an optional assignee. Keyed by THREAD, not (thread, person): team-shared queue state, never personal read markers — absent row ⇔ `open` + unassigned (zero-fill in reads). MUTABLE, ERASABLE operational preference, deliberately NOT capture (ADR-0064): the thread CASCADE sweeps the row with its conversation, and erasing the assignee SET NULLs the assignment while the status survives. Written ONLY by `saveThreadWorkstate`; candidates never read it because the candidate inbox has no join to this table. | BASE TABLE |
| [public.thread_topics](public.thread_topics.md) | 7 | The topics of a chat, in the order they were opened. A chat is one per candidate–company pair; a job is a topic inside it. Every mutual interest between the pair adds one row here (`opened_at` = the clock of the write that completed the mutual) and the earlier rows form the topic history the product canon preserves. `threads.subject_*` is the copy of the current topic (the row with the greatest `(opened_at, id)`); the messaging seam writes both in one transaction and is the only writer of this table (ADR-0069). `ref` is a reference, never an FK, exactly like `threads.subject_ref`: a job that is later deleted leaves the record of having been a topic. Rows die with their thread (CASCADE) and carry no person data. `kind` carries a CHECK because two writers sit on either side of the SQL boundary — the seam and the fold migration that seeded the history from the pre-topic threads. | BASE TABLE |
| [public.proposal_requests](public.proposal_requests.md) | 6 | A proposal request: the candidate's "please propose another job", made from the pair's open chat (product canon §3 6., ADR-0231). The row holds the fact only — who asked (the candidate), in which chat, when. It has NO answer column and NO closed mark: the request is OPEN while the chat is open and the company has made no proposal (jobs or terms, `proposeJobs`) at or after `requested_at`, and the company's next proposal is what closes it — read through the one predicate `openProposalRequestSql`, never written, and read per reader: the candidate's side counts every request and every proposal the company wrote to them, a staff reader the request lines and the proposal rows of their own page of the chat (ADR-0149). Append-only by its choke — `requestProposal` only inserts, history keeps every request, closed ones included — and NOT by a `forbid_mutation` trigger, which would refuse the erasure CASCADE: the row dies with the candidate (`person_id` CASCADE), so the table stays outside the append-only registry. Written only by the `proposal-requests.ts` choke. `requested_at` is the caller's clock, the same axis as `interests.occurred_at` / `agreements.recorded_at` it is compared against. | BASE TABLE |
| [public.conversation_reply_drafts](public.conversation_reply_drafts.md) | 6 | matchwire's draft of the person's next reply in a chat — one row per (chat, person), overwritten by every preparation. The row names the company-side message it answers (`message_id`), and a draft STANDS only while that message is still the chat's newest and the chat is open: the person's (or their agent's) reply, or a further company message, makes it unreadable with no delete — the next preparation overwrites it. MUTABLE, ERASABLE content, deliberately NOT capture (the `messages` posture): the body is derived from both sides' own words, so it dies with its chat, with its owner, and with the message it answers — a company sender's erasure CASCADEs through `messages` into this row, so no text derived from an erased person's words survives them. Only its owner reads it, through their own candidate-side participation in the chat; no company read ever joins this table. Person-owned: no organization column. Written ONLY by `setConversationReplyDraft` (`conversation-reply-drafts.ts`, ADR-0101). | BASE TABLE |
| [public.conversation_asked_facts](public.conversation_asked_facts.md) | 6 | A fact the company asked the person for in a chat — one row per (person, message, profile section): "this company-side message asks for the fact this section holds". The row carries ids and a section, NEVER the question's words (bodies are erasable content and are never copied out of `messages`). Whether the ask STANDS is decided at read time, never stored: it stands only while the person's side has sent nothing after that message, the chat is open, the person has not passed on the chat's topic and has not refused the company — so no delete ever runs, and a company's further messages change nothing. Additive (a re-read never drops an earlier ask) yet deliberately NOT capture: it is derived from the company's words, so it dies with its chat, with its owner, and with the message it names — a company sender's erasure CASCADEs through `messages` into this row. Only the person's own suggestion read joins it; no company read ever does. Person-owned: no organization column. Written ONLY by `recordConversationAskedFacts` (`conversation-asked-facts.ts`, ADR-0101). | BASE TABLE |

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
