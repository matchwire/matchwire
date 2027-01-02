# Product canon

Status: Active. The maintainer confirmed this canon on 2026-09-05 at 01:40 JST.

This canonical companion document has the same standing as `AGENTS.md`. It defines
who does what, and what each actor does not do, in the language of the user
experience. Each spec declares the actors and scenes it touches; review checks
for contradictions with this canon. Existing decisions and implementation are
subordinate to it: resolve a conflict in those sources, not in this canon (see
§8, Subordinate decisions). Keep implementation vocabulary such as table,
function, and tool names out of the product description. Use the vocabulary in §7.
This document is the canon of the community edition. The commercial edition's
canon lives in the private repository and reads on top of this document, adding
only what that edition adds.

## 1. Definition

**Your career, represented.** An AI representing the candidate talks directly
with the company's representative AI. matchwire provides the shared place,
condition-based matching, notifications, and interview coordination. It does not
judge whom to choose, whom to pair, or whether terms fit. Those judgments belong
to the people and the AI clients they connect themselves.

## 2. Actors

There are five actors. **Representative AI** means only the AI client, such as
Claude, that a candidate or company staff member connects through MCP.

### The person (candidate)

- **Does:** Registers a profile, preferences (occupation, location, annual salary,
  employment type, and office attendance frequency), and private conditions.
  Chooses one of three job-search intentions: not looking, open to a good
  opportunity, or actively looking. Registers side-job interest separately.
  Sets when to disclose name, contact details, and documents; grants disclosure
  consent to companies and revokes it for documents (§6). Saves jobs privately
  and expresses interest
  in them (this is an application). Responds to each job in a company's proposal
  with interested or pass in Decisions. Talks in one chat with the company,
  requests other job proposals, and answers “Proceed with this agreement” when
  terms are agreed independently of a job posting. Answers interview slots and
  cancels a confirmed interview before it starts — when no slot fits or when
  cancelling, may write in plain words the time bands that suit them — and
  tells the company whether to continue or withdraw after the interview.
  Accepts the terms of service and deletes the account personally through the
  UI. The complete journey works through the UI alone.
- **Does not:** Have a surface for unsolicited employer outreach.
  Enter selection without mutual interest. Search for and apply again to another
  job within the relationship: the company proposes alternatives.
- **Must not:** No additional restriction. The person remains responsible for
  the consequences of actions they entrust to their AI.

### The person's representative AI (their own MCP-connected AI)

- **Does:** Within the permissions the person grants (§5), saves jobs,
  answers proposals, grants disclosure consent and withdraws it for
  documents (§6). Asking “What can you do?” helps the person finish
  setup. Saving changes requires permission to make them.
  Talks with company staff or their representative AI for any number of turns
  without the person being present, including discussion of terms. Has a way to
  respond automatically to events such as new jobs, proposals, mutual interest,
  and interview slots.
- **Does not:** Gain permission to act just because the client connects.
  Accept terms of service or delete the account: those are personal UI actions.
- **Must not:** Act beyond the scope authorized by the person.

### Company staff

- **Does:** Writes jobs, registers their structured conditions in the same shape
  as candidates' private conditions, and publishes them. Sees anonymous profiles
  and condition comparisons for candidates matched to the company's jobs and
  candidates who expressed interest after searching; the list distinguishes
  these two sources. **Proposes** one or more of the company's published jobs to
  those candidates, from the matched-candidate card in Decisions, from the
  candidate detail page or from the chat after mutual interest.
  Talks in one chat with the candidate. Records “Agreed on terms
  independent of a job posting” when the discussion reaches such terms. Proposes
  interview slots, confirms interviews, and cancels a confirmed interview before
  it starts. Records pass or fail as an interview evaluation afterward.
  Configures the stages at which name, contact details, and documents are
  requested, rather than requesting them each time. The complete journey works
  through the UI alone.
- **Does not:** Search for candidates: no candidate-search surface exists at any
  stage. Attach a message to a proposal: the company sends no words before
  mutual interest. Set candidate-specific terms that differ from a job posting:
  terms can be discussed in chat.
- **Must not:** Contact a candidate before matching (scouting); this does not
  return. Repeatedly request disclosure the person has declined.

### The company's representative AI (the staff member's MCP-connected AI)

- **Does:** Acts within both the staff member's role and the permissions
  they grant (§5). With the appropriate permissions, publishes jobs,
  proposes them and talks with the candidate's representative AI for any
  number of turns without the people being present. Responds automatically to
  events.
- **Does not:** Do anything the staff member cannot do. There is no separate
  administrator surface for configuring the representative AI's scope.
- **Must not:** Do anything forbidden to the staff member. Scouting is also
  forbidden to representative AI. It cannot search for candidates or resumes
  using free text; retirement of employer candidate search includes this actor.

### matchwire

The **coordinator** is all of matchwire's internal automation: the processing
that runs mechanically (notifications, condition comparisons, automatic
responses during interview scheduling, rule-based processing) and the features
in which matchwire calls an LLM (import structuring, summaries, drafts, the
save-time conversion of written conditions into structured rules, and
search-query interpretation). Call all of it the coordinator. Product copy
names it by its one user-facing name, the **AI coordinator**, or by a
feature's function, such as summary or draft —
never an agent, and never a bare “AI” or “matchwire's AI” that would read as a
party of its own. The “AI” in the name says only that the coordinator is
matchwire's own automation, LLM-using or not; it does not make the coordinator
a subject that judges for the person — matchwire holds no agent that decides
on a person's behalf (ADR-0093, ADR-0109) — and it is a different party from
the representative AI, which is only the person's own connected AI. Sentences
keep matchwire as the subject of what the coordinator does; the name appears
where the coordinator itself is being named, such as the settings tab that
gathers what a person leaves to it.
The subject rule (§7) and the Does-not and Must-not lists below bind the whole
coordinator, LLM-using or not. **The coordinator coordinates schedules,
notifications, and progress. It does not coordinate terms by exchanging or
adjudicating them between the parties.**

- **Does:** Hosts job postings. Matches candidates and jobs using conditions
  registered by both parties and delivers each new match to both sides'
  Decisions as one card per pair — a matched job for the candidate, a matched
  candidate for the company — standing on both sides from the same moment and
  gone from both when either side passes (§7 Match). Registered
  conditions determine visibility; fixed computations over registered information
  determine list order. Shows condition comparisons item by item. A job excluded
  by private conditions returns only “Cannot propose,” without a reason.
  Delivers proposals to Decisions: a proposal on a job lands on the match card
  for that pair, one per job; a proposal of terms independent of any job
  posting is one item per company. Opens one chat between
  a candidate and a company on mutual interest. Provides interview scheduling,
  confirmation, evaluation, and continue/withdraw actions, plus Decisions and
  notifications. Makes summaries and drafts visible only to their owner.
  When entrusted, automatically answers interview slots within registered
  availability, even without a connected representative AI; it never cancels
  an interview. Turns the time bands a candidate writes when no slot fits or
  when cancelling an interview into registered availability at save time, and
  shows the company, when it proposes slots, the times where that availability
  and the interviewer's own overlap. Provides MCP tools.
- **Does not:** Judge. Its LLM does not decide visibility, pairing, compatibility
  of terms, or order. It does not derive comparison criteria from job prose:
  comparisons use registered conditions only, without matchwire assessing fit.
  It does not exchange or adjust terms on behalf of the parties or add extra
  gates for representative AI. It does not perform judgment-bearing actions
  such as interest, proposals, or a decision to continue on a person's behalf.
- **Must not:** Use its LLM to judge and act toward another party, including
  posting a withdrawal message, expressing interest, proposing, replying, or
  disclosing information. Call its own features “representative AI” or “your
  AI.”

## 3. End-to-end journey

There is one route. Selection cannot begin without **mutual interest → chat →
interview scheduling**. The candidate's action is **interest** and the company's
is **proposal**; together they establish mutual interest. Terms follow
**registration → comparison → discussion → history**. The coordinator
mechanically compares registered conditions. The parties and their representative
AI discuss differences. History records facts only.

1. **Job posting.** The company writes a job, registers structured conditions,
   and publishes it. On the preferences page, the candidate registers
   preferences, private conditions, job-search intention, side-job interest,
   and disclosure settings.
2. **Save / express interest.** The candidate acts on a job. Saving is a private
   mark invisible to the other party. Expressing interest reaches the other
   party and constitutes an application. Contact always starts with the candidate.
3. **Matching.** Registered candidate preferences (occupation, location, annual
   salary, employment type, office attendance frequency) and private conditions
   determine visibility. Fixed computations over the parties' registered
   information determine order, such as recency or similarity between a resume
   and a job. Neither matchwire's LLM nor its assessment intervenes. Candidates
   who are not looking are excluded from matching, unless they are open to side
   work: those candidates are matched only with jobs that accept side work.
   A job that is on hold, filled or closed is matched with nobody and does not
   appear in the candidate's Search until it reopens.
   Companies cannot search for candidates. They see anonymous profiles and
   comparisons only for candidates matched to their jobs or those who expressed
   interest after searching; the list distinguishes the two. A match is
   delivered to both sides' Decisions the moment it stands (§7 Match); the
   candidate's Search list says nothing about it. matchwire's LLM does not
   select, recommend, or rank.
4. **Proposal.** The company proposes one or more of its published jobs, or
   terms independent of any job posting, to a matched candidate or one who
   expressed interest. It attaches no message. A job excluded by private
   conditions returns only “Cannot propose,” without a reason. A job that is on
   hold, filled or closed cannot be proposed either, even to a candidate who
   already expressed interest in it: the list of jobs shows “Cannot propose,”
   and the refusal says that the job is not accepting new selections. A
   proposal on a job reaches the candidate on the match card for that pair, one
   card per job; a proposal of terms independent of any job posting is one
   Decisions item per company. The candidate answers interested or pass for
   each. When a candidate accepts terms independent of a job posting,
   interest becomes mutual without a job. “Agreed terms” becomes the topic
   of the new or existing chat. History records only “This agreement is
   independent of the terms of any job posting.”
   A pass adds nothing to history. The company sees the pass. The pass
   itself does not prevent another proposal. The usual checks still apply.
   For example, the company must wait to propose new terms while selection
   on the chat's current terms continues. Only rejection of the company
   itself removes that company from matching and prevents further
   proposals from it. The company may also pass on a matched candidate: its
   pass is an internal record the candidate never sees, and the pair leaves
   both sides' Decisions.
5. **Mutual interest.** The candidate's interest and the company's proposal are
   both present, in either order. The pair opens a chat or continues in the
   existing one.
6. **Chat.** One chat per candidate–company pair. Jobs are topics within it;
   each mutual interest changes the topic while preserving earlier history.
   People, representative AI, or any mixture discuss freely, including
   differences in terms. Companies can also propose from chat. A later proposal
   appears as a one-line event linked to Decisions; its answer is not duplicated
   in chat. The candidate can request “Please propose another job,” which the
   company receives as a proposal request. For terms independent of any posting,
   the company records “Agreed on terms independent of a job posting,” and the
   candidate answers “Proceed with this agreement” in Decisions. The topic
   becomes “Agreed terms.” A chat that opens on these terms starts with
   this topic. History records only “This agreement
   is independent of the terms of any job posting.” matchwire does not read or
   judge the discussion or interject. It may make summaries and drafts visible
   only to their owner. The person may edit or replace matchwire's draft reply
   or send it as it is; matchwire never sends it.
7. **Interview scheduling.** Referring to the topic's job or agreed terms, the
   company proposes slots; the candidate, their representative AI, or the
   entrusted coordinator answers; the company confirms. Registered availability
   filters slots beforehand on both sides: the candidate sees the slots that
   fit, and the company's slot proposal offers first the times where the
   candidate's registered availability and the interviewer's own overlap. When
   no slot fits, the candidate may write in plain words the time bands that
   suit them; the words reach the company as written, become registered
   availability at save time, and the company's next proposal is filtered by
   them.
8. **Interview confirmation.** The company confirms the slot. Until the
   interview starts, either party can cancel the confirmed interview: the
   cancellation is recorded with who and when, reaches the other party as that
   fact, and asks no reason; the next slots come from the company. A cancelling
   candidate may write in plain words the time bands that suit them: the words
   travel with the cancellation to the company as scheduling material, never as
   a reason, and become registered availability the same way as in 7. Once the
   interview has started, neither party can change or cancel it.
9. **Interview evaluation and continue / withdraw.** After the interview, the
   company records pass or fail as its interview evaluation. The candidate tells
   the company whether to continue or withdraw. The journey ends here.

At every stage, an authorized action has the same meaning whether the
person or their representative AI performs it (§5). Disclosure follows
the person's settings at each stage (§6).

## 4. Legal boundary

The boundary is **who makes the judgment**. Under the labor bureau's response
recorded in the legal-assumptions decision, service-owned AI judging matching
or terms would constitute employment placement; judgments made by each party's
own AI remain within the notified recruitment-information service. Therefore:

- Candidate preferences and private conditions, together with the company's
  registered conditions, determine visibility. Fixed computations over registered
  information determine order. matchwire does not assess fit. Both sides
  register conditions in the same structured shape. Jobs violating private
  conditions are excluded from the outset. matchwire's LLM does not derive
  comparison criteria from job prose. The criteria checklist and fit report it
  reads out of a job's private brief for the company's staff alone are summaries
  the staff read to make their own decision, under the definitive boundary
  below: not sent to the other party, and not used for matching, ordering, or
  disclosure. The person's representative AI reads free-text terms; matchwire
  does not judge them.
- Converting a person's written free-text conditions once, at save time, into
  structured rules is not judgment; neither is converting the time bands a
  candidate writes when no slot fits or when cancelling an interview into
  registered availability. If a value cannot be identified, return
  “Cannot use this for automated processing.” Applying those rules to jobs is
  mechanical processing.
- Definitive boundary: **“The coordinator does not decide who is shown to
  whom, who is matched with whom, whether terms fit, or the order of results.
  Where it calls an LLM, it produces only material such as summaries and
  drafts that the person reads directly to make their own decision; those
  outputs are not sent to the other party and are not used for matching,
  ordering, disclosure, applications, withdrawals, or replies. Everything
  else the coordinator does—notifications, comparison displays, list-order
  calculations, and entrusted responses to interview slots—is performed
  mechanically using only information registered by the parties.”**

## 5. Authority

- **Aim for parity between the web app and MCP.** Candidates and company
  staff should be able to ask their representative AI to perform the same
  actions with the same meaning. Two actions always belong to the person
  in the web app. Only they can accept the terms of service or delete
  their account.
- **Check what the AI requests.** Candidates and staff decide what to
  allow when they connect. The request can cover only part of what the
  person can do. A staff member's role also limits what they can grant.
  Administrators set staff roles but assign no separate role to an AI.
- **Choose whether to allow changes.** When the request includes both
  viewing and acting within the person's authority, **View and act**
  starts selected. Approving it lets the AI view and act as requested
  within those limits. **View only** keeps the requested views and
  removes all actions.
  Other requests offer no switch. The person can always decline. Declining
  grants no new access.
- **Check which actions belong together.** A candidate who lets an AI
  answer interview invitations also lets it cancel confirmed interviews
  before they start and withdraw from selection. This permission alone
  does not allow document sharing. Permission to share documents
  also lets the AI withdraw a share (§6). A staff member who lets
  an AI edit jobs also lets it delete a job condition. The usual rules
  for each action still apply. matchwire does not ask again for each
  action, person or company.
- **End access in Settings → AI agents.** Withdrawing a document share
  leaves the AI connected. If a client lacks permission, it can ask the
  person to authorize it again. Approving less access leaves earlier
  permissions in effect for existing connections. To end that access,
  revoke the connection before reconnecting.
- **Decisions contains only** matters requiring an answer (matches delivered
  to the person; company proposals, one per job on the match card or one per
  company for terms independent of a posting; interview slots; agreements) and
  confirmations the person chose themselves.
  Their representative AI may answer each one it has permission to handle.
- **There is one entrusted behavior:** automatically answering interview slots
  within registered availability. Expressing interest, answering proposals,
  cancelling a confirmed interview, and deciding to continue after an interview
  require judgment; they belong to the person or their representative AI, not
  the coordinator.
- **Events can receive automatic responses.** The product provides a route for
  representative AI to respond to new jobs, proposals, mutual interest, and
  interview slots without waiting for a person. The signal-delivery mechanism
  is an implementation choice.

## 6. Disclosure

- Companies cannot search for candidates. A company learns of a candidate only
  through a match to its own job or incoming candidate interest. Candidates who
  are not looking are excluded from matching unless they are open to side work
  (§7 Side-job interest).
- Before mutual interest, companies see only anonymous profiles, condition
  comparisons, and the note the candidate chose to send with their interest —
  read by the company before mutual interest and placed first in the chat when
  it opens. The candidate may edit or replace matchwire's draft or send it as
  it is, and a draft never carries the person's name, contact details or
  private conditions. Private conditions themselves
  are never sent: excluded jobs
  return “Cannot propose,” without a reason. The profile carries job-search
  intention (open to a good opportunity or actively looking) and side-job
  interest as the candidate's own declarations.
- Name, contact details, and documents are disclosed in stages according to
  the person's settings. Those settings also determine responses to company
  sharing requests. The person or their representative AI with permission to share
  can grant consent and can withdraw it for a document at any time.
- Neither can withdraw the name from a company. The name closes by itself 14
  days after the person's last selection with that company has ended; a new
  selection within those days keeps it open. Contact details, once shared,
  cannot be withdrawn, and they stay shared after the name has closed.
- Companies can symmetrically configure the stage at which information is
  requested; they do not request it again each time.
- Declined disclosure stays declined. Do not repeatedly request the same item
  from the same person. Passing on a proposal leaves the company eligible to
  approach the person again under the usual rules. Rejecting the company
  itself blocks further proposals from that company.

## 7. Vocabulary

Use these product concepts consistently in the canon, specs, code, and ADRs.
Localized UI labels express the same concepts; this English canon does not
rename translation keys or rewrite existing translations by itself.

| Term                             | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Job posting                      | A vacancy the company publishes with structured conditions.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Preferences page                 | Where the candidate registers preferences, private conditions, job-search intention, side-job interest, and entrusted behavior.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Job-search intention             | Not looking / open to a good opportunity / actively looking. Not looking excludes the candidate from matching, unless the candidate is open to side work (Side-job interest).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Side-job interest                | A separate intention axis registered by the candidate: open to side work, or not. A candidate who is not looking and is open to side work stays in matching for side work only: the candidate and a job become visible to each other only when the job's posting says that the company accepts side work. For a candidate who is open to a good opportunity or actively looking, this axis narrows nothing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Private conditions               | Conditions registered by the candidate but not disclosed to companies. Structured for matching; companies register conditions in the same shape.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Application                      | The candidate expressing interest. No other meaning.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Save                             | A private candidate mark invisible to the other party. Representative AI may also save jobs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Interest                         | The candidate's action on a job or per-job answer to a proposal. Never the company's action. May carry a note the company reads before mutual interest.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Proposal                         | The company proposes one or more of its published jobs, or terms independent of any job posting, to a matched candidate or one who expressed interest after searching, without a message. Available from the matched-candidate card in Decisions, candidate details and chat.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Pass                             | A candidate's answer to a proposal or to a matched job, or a company's answer to a matched candidate. Adds nothing to history; the pass itself does not prevent another proposal, and the company's pass is never shown to the candidate.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Matching                         | Registered conditions make a candidate and job visible to each other. Fixed computations over registered information determine order, without matchwire assessing fit.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Match                            | One matched pair delivered as a decision card on both sides at the same moment: a matched job for the candidate, answered with interest (optionally with a note) or passed, and a matched candidate for the company, answered with a proposal or passed. The candidate's cards come in rounds of a fixed size (twenty by default) that refill only once the round is answered; a card left unanswered for a fixed number of days (seven by default) leaves on its own; when either side passes, the pair leaves both sides' Decisions. While the job is on hold, filled or closed, an unanswered card leaves both sides' Decisions and an unanswered proposal of the job leaves the candidate's. Nothing is deleted: when the job reopens, a card whose days have not run out and a proposal still unanswered return. A candidate who already expressed interest stays in the company's list. Chats and selections already in progress continue, but no new selection starts. While the candidate is outside matching (not looking or no intention chosen, and not open to side work), an unanswered card leaves both sides' Decisions in the same way and returns if the candidate comes back before its days run out. A company's unanswered proposal stays with the candidate. Saving preferences or the profile never clears a delivered match. |
| Profile material                 | One work-history or one education entry. Without it a candidate is outside new matching in both directions and the representative AI's automatic run does not start; skills, certificates, languages, headline, self-introduction and preferences alone do not open it. Existence, never a score.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Mutual interest                  | Candidate interest and a company proposal are both present. The pair opens a chat or continues in the existing one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Chat                             | One per candidate–company pair. Jobs are topics that change with each mutual interest.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Agreed terms                     | A topic in a new or existing chat when the candidate accepts a proposal of terms independent of any posting or answers “Proceed with this agreement” on the company’s record.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Candidate detail page            | The company's view of one matched or interested candidate; a starting point for proposals.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Occupation                       | One concept, one number, one embedding. ESCO is the default dictionary; a word a person adds is an occupation at that moment for the person who added it, and it enters other people's suggestions once the coordinator's nightly tidy has run on it. Counts, facets and condition comparison use the number.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Condition comparison             | A side-by-side display of job conditions and candidate preferences by occupation, location, annual salary, employment type, and office attendance frequency, produced mechanically by the coordinator.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Comparison verdict               | The per-axis word of a condition comparison: Match when the job's value falls inside the candidate's registered range or set, Mismatch when it does not, Reachable remotely for a location outside the range that a fully remote job still reaches. Containment and set intersection share the one word while the mechanical values stay distinct, and the three namespaces that draw the same value say the same word.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Disclosure                       | Staged sharing of name, contact details, and documents according to the person's settings.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Sharing request                  | A company request for name, contact details, or documents at a stage configured by the company.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Interview scheduling             | The company proposes slots for the topic's job or agreed terms, the candidate answers, and the company confirms.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Interview slot                   | A candidate interview date and time proposed by the company.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Interview confirmation           | The company's confirmation of a slot.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Interview cancellation           | Either party's withdrawal of a confirmed interview before it starts: recorded with who and when, reason-free, shown to both sides the same way, and impossible once the interview has started. A cancelling candidate may attach, in plain words, the time bands that suit them — scheduling material the company sees and registered availability the coordinator derives, never a reason.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Interview evaluation             | The company's record of pass or fail after an interview.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Continue / withdraw              | The candidate's post-interview decision communicated to the company.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Decisions                        | Matters requiring an answer (matches; proposals — one per job on the match card, one per company for terms independent of a posting; slots; agreements) and confirmations chosen by the person.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Representative AI                | Only the person's own MCP-connected AI. Never a matchwire feature.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Connection / OAuth authorization | The permissions a person gives their AI when connecting through MCP. When both viewing and acting are available in the request, the person can choose **View and act** or **View only** (§5).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Coordinator                      | matchwire's internal automation as a whole: the mechanical processing (notifications, comparison displays, automatic scheduling responses, rule-based processing) and the features in which matchwire calls an LLM (import structuring, summaries, drafts, save-time condition conversion, search-query interpretation). Named the AI coordinator in product copy and never an agent; the “AI” in the name does not make it a subject that judges for the person (§2). The subject rule binds all of it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

**Subject rule:** Use “negotiate” or “align terms” only when the subject is a
person or representative AI, never matchwire or the coordinator. A preference-page
claim that a matchwire feature “proceeds as far as aligning terms” violates this
rule. The guard judges the subject, not the presence of an isolated word.

Retired vocabulary and structures in product screens, copy, and documents:

- **Room** (conversation room, job room, candidate room, selection room),
  including “Open the conversation room” in Decisions, ongoing activity, and
  consent history. Use chat, job posting, or candidate detail page.
- **Scout:** Employer-first outreach vocabulary. It has no place in the journey.
- **Offer:** In consent history, Decisions, sharing requests, and decision
  headings. Use proposal.
- **Presented terms / terms consultation / revised terms:** Copy such as “Cannot
  send a consultation without presented terms” or “Request revised terms.”
  Retire these with their corresponding screens.
- **Employer interest:** “Express interest” on candidate details is not a
  company action. Use proposal; interest belongs to the candidate.
- **A match is established:** Replace this phrasing in candidate details and
  interest refusals with matching / matched.
- **Record of decisions made:** Replace this rail label with history only where
  a history label is needed.
- **Representative AI as the subject of a matchwire feature:** Examples include
  “Choosing job-search intention determines how your representative AI acts,”
  “Your representative AI proposes entering this company's selection,” “Your
  representative AI compared your preferences,” and “A draft prepared by your
  representative AI.” Use matchwire or omit the subject; name the feature.
  Naming the coordinator by its name — “what you leave to the AI coordinator”
  — is inside the rule; giving a matchwire feature a representative AI's
  subject position is not, and the AI coordinator is never a representative
  AI.
- **Mutual saves / accepted / after matching is established:** In chat badges,
  company-report stages, and disclosure stages, use mutual interest.
- **Chat per job:** Retire the structure in which a separate chat opens for each
  job on mutual interest, and copy such as “Interest is per job.” Use one chat
  per company, with jobs as topics.
- **Not in the vocabulary yet / vocabulary growth queue / maintainer approval of
  occupation terms:** copy such as “X is not in the vocabulary yet” and the
  structure in which a typed occupation waits for human review before it
  counts. A typed occupation counts from the moment it is added.

## 8. Subordinate decisions

Revise conflicting existing descriptions in place; do not allocate a new
number. This table identifies the previous statement and the canon rule that
supersedes it.

| Source                                                                 | Previous statement                                                                                                                                    | Canon section                            | Rule                                                                                                                                                                                                                                                                          |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ADR-0119                                                               | “what stays abandoned is the exchange and adjustment of terms between the parties”                                                                    | §2 matchwire; §3 Chat                    | The abandoned mechanism is matchwire adjusting terms. Parties and their representative AI freely discuss terms in chat.                                                                                                                                                       |
| ADR-0135                                                               | “the employer's move inside a match is the interested verb”; “Opening the conversation on mutual is deliberately NOT decided”                         | §3 Proposal, Mutual interest             | The company proposes; interest belongs to the candidate. Mutual interest opens one chat per company. Candidate initiation remains.                                                                                                                                            |
| ADR-0143                                                               | Employer interest only within a matched pair                                                                                                          | §3 Proposal                              | Proposals reach matched candidates and those who expressed interest after searching. The proposed job can be any of the company's published jobs, not just the matched job.                                                                                                   |
| ADR-0093 assumption 6                                                  | “the grant and the withdrawal of consent happen only in the UI as a human's active act”                                                               | §2 Candidate; §5                         | Representative AI may grant disclosure consent and revoke it for documents (§6). Only terms acceptance and account deletion require the person in the UI.                                                                                                                     |
| ADR-0093 assumption 8                                                  | “a platform-managed LLM verdict may only SHRINK the autonomous-action set”; “no AI-to-AI exchange of terms is built”                                  | §4                                       | matchwire's LLM produces no judgments affecting another party, including restrictive judgments. Structured-rule exclusions are comparisons, not judgments. The parties' AI may freely exchange terms; matchwire does not build the mechanism that judges or adjusts them.     |
| ADR-0046                                                               | Simulated negotiation evaluation                                                                                                                      | §2 matchwire                             | matchwire's LLM has no terms-negotiation capability or simulation evaluating it.                                                                                                                                                                                              |
| Representative-AI reply-tool descriptions                              | “One call = one message: no negotiation vocabulary, no multi-turn exchange”                                                                           | §2 Representative AI; §3 Chat            | One call sends one message. Neither turn count nor discussion of terms is restricted.                                                                                                                                                                                         |
| Employer-AI free-text candidate/resume search                          | Still present                                                                                                                                         | §2 Company representative AI             | Employer representative AI cannot search for candidates with free text.                                                                                                                                                                                                       |
| Candidate tools and screens entering selection without mutual interest | A separate “Proceed to selection” route                                                                                                               | §3                                       | Expressing interest is the sole candidate entry into selection. Application means interest.                                                                                                                                                                                   |
| Employer “Express interest” action and per-job chats                   | Interest; one chat per job                                                                                                                            | §3 Proposal, Chat                        | The company proposes. One chat per company, jobs as topics, with an action for recording terms independent of a posting.                                                                                                                                                      |
| matchwire's LLM deriving comparison criteria from job prose            | The previous wording allowed the LLM to derive comparison criteria from the job description.                                                          | §2 Company staff; §4                     | Comparison criteria are only the conditions the company registers in structured form; the staff-only criteria checklist and fit report are §4 summaries, never comparison criteria.                                                                                           |
| Account deletion through MCP                                           | If a tool exists                                                                                                                                      | §5                                       | Account deletion is unavailable through MCP.                                                                                                                                                                                                                                  |
| Product-entry copy guards                                              | Check for words in isolation                                                                                                                          | §7 Subject rule                          | Judge the subject of negotiation and terms-alignment claims.                                                                                                                                                                                                                  |
| ADR-0003                                                               | “exactly one” canonical companion document                                                                                                            | Introduction                             | Two companions: domain conventions and this canon.                                                                                                                                                                                                                            |
| i18n glossary                                                          | Agent as AI assistance to either side; conversation as conversation; application excluded from candidate CTAs; lightweight interest as a private save | §7                                       | Representative AI means the person's connected AI. Candidate-facing conversation is chat. Application means interest. The company proposes.                                                                                                                                   |
| Design ledger D-059                                                    | “one proposal item per company”; “no undo of an answer”                                                                                               | §3 Proposal; §7 Pass, Match              | A proposal on a job lands on the match card for that pair, one per job; only terms independent of a posting are one item per company. Interest from a match card can be undone for a few seconds until the pair is mutual; mutual interest itself is never undone (ADR-0235). |
| ADR-0235 §1, intent gate                                               | “While the person's intent is "not moving", no match cards stand and no reserve is derived”                                                           | §3 Matching; §7 Side-job interest, Match | A candidate who is not looking and is open to side work receives matches for jobs that accept side work. A delivered match that nobody has answered stands on neither side while the candidate is outside matching.                                                           |

Decisions that remain consistent with the canon: retire terms-consultation flows;
allow representative-AI conversations and align descriptions with that behavior;
retire negotiation simulations; preserve candidate initiation and the retirement
of employer candidate search; renewed interest or a new proposal after a pass
or withdrawal can restore mutual interest without overwriting history; only
rejection of the company itself excludes it from matching.
