# 0235 — Matches arrive on both sides as one kind of decision — in rounds of twenty on tabs by kind, standing on both sides from the start, answered with interest and a drafted note or with a proposal, and gone from both when either passes

Status: Accepted (proposed 2026-09-16, approved with ten design rulings 2026-09-17, revised 2026-09-25 to evaluate fit before delivering interest to a company in sections 5 and 7).

## Context

matchwire matches candidates and jobs by comparing the conditions both sides
registered, and its product canon says it "notifies them of new matches". On
the day this design was opened, nothing did. A candidate learned that jobs
matched only by opening Search (which lists public jobs inside their
conditions) or by reading a count on Home and in the weekly report. A company
learned who matched only by opening one job's room, where the top five of a
saved ranking were shown. Neither side had a moment where a match arrived as
something addressed to them and answerable where it stood.

The maintainer's ruling that frames this design: matching is passive, search
is active, and the two must be kept apart — "Matching and search are independent". A
person who registered conditions and set their intent to "if a good one comes
along" is waiting to be found; what finds them must come to them. A person
who feels like browsing must be able to browse, and browsing must not depend
on whether anything matched.

Two shapes were already ruled out before this design and constrain it. A
recommendation shelf on Search ("today's picks") was retired because a job
board's shelf is not this service's grammar (design ruling D-030); a strip of
suggestions above the empty state on Home was retired for the same reason the
day this gate opened (D-086). What survives both rulings is the one place a
person already comes to answer things addressed to them: Decisions.

Three facts about the machinery hold the design in place. The engine already
writes, per candidate, a ledger of jobs whose registered conditions fit the
candidate's registered conditions, and already keeps a ranking of content
proximity for each side. A company's proposal is its only outward hand and it
carries no note (D-058); the candidate's interest is the candidate's hand and
never the company's (canon §7). And the candidate's private mark ("save",
Save privately) is invisible to the other party by definition (canon §7, D-055), so the
hand that reaches the company is "interest" (Express interest). The maintainer, shown
the two side by side, kept both and ruled that the private mark must look like
a private mark: a star with its word — “☆ Save privately” when unset, “★ Undo”
when set — at the right end of the row that holds the job's name, never a
text-only button beside the primary hand — "For private saves, use a yellow star
as a visual cue. The UI needs a clearer explanation".

The maintainer walked the first mocks on 2026-09-17 and ruled on what they
showed. The first display — a reserve of fifty and a display of twenty where
answering one card moved the next one up, so the number never fell — was
rejected as unpleasant ("The count should fall after each action"), and the
constraint behind the twenty was named: a company cannot interview beyond its
quota, so it cannot match beyond it, and a candidate side that hoards matches
squeezes the company. Yet twenty a day is a poor experience, since matching is
mechanical and only a few percent will interest anyone. Mixing every kind of
decision in one queue was rejected too ("Home already separates them"), with tabs by
kind as the answer. The idea of holding the company's card back until the
candidate showed interest was rejected outright — "Show it from the start.
Do not keep candidates waiting. Do not let implementation details
hurt the experience" — and so was clearing the cards when conditions change:
"The match still happened, so leave it in place". Four smaller rulings
followed: the draft is an input box on the card, the fit verdicts must stand
out, the draft gets the profile's "Prepare" button, and the match's own page is
the job page. This design is the shape after those rulings.

The maintainer also rejected, the day before, a freshly built consent face as
unacceptable in quality, naming the failure as not having relearned the
lessons of earlier design rounds. The team first described
the situation on both sides, then used the existing Decisions cards to show
what the engine actually did. Names and structure carried the meaning.
The team reserved amber for human decisions and walked each screen before
showing it. For current work, follow the [product canon](../product-canon.md)
§§2–3 and 6 for actors and disclosure, the [design guide](../design/README.md)
§§9 and 13–14 for colour and review, and [D-087 and D-088](../design/decisions.md)
for match cards.

## Decision

### 1. A match is a kind of decision — “Matched jobs” for the candidate

When the engine has written "this job's conditions fit your conditions" for a
job that is still open, whose company's interview quota is not exhausted, that
the person has not blocked, with which the person has no other match in
progress (one at a time per company), and which the person has neither
answered with interest nor passed, that job can become a card in the person's
Decisions under the kind “Matched jobs”.

On Home the kind is a section like every other kind: heading “Matched jobs”
with the count, the first three cards, then “{n} more — See all”.

Decisions is tabbed by kind. The tabs carry the same names in the same order
as Home's sections, each with its own count, and only the kinds that actually
stand in today's product: Proposal, Agreement, Choose a time, Continue selection?, Sharing request,
Matched jobs, Review preferences?, Complete profile?, then history. “Meet?” is not
among them: it was a leftover from the days when companies could scout, and
nothing in the product could produce it. The kind itself is gone from the
candidate's decision vocabulary: `candidateMeetDecisionSchema` is
retired, `RETIRED_DECISION_KINDS` is retired, `MeetActions` is retired,
`MeetContextSection` is retired and `triageConversation` is retired. The
person's own interest records stay in history under their own name
(`recordType: "interest"`). Each section's “See all” on Home lands on its
tab. Counts appear only on the tabs; the page has no “N decisions pending”
line, and there is no queue that mixes every kind in arrival order. Inside a
tab the cards stand in arrival order without a kind chip, because the tab's
name already says the kind. An empty tab is not shown, as an empty section on
Home is not shown; the one exception is the tab the person has just emptied
by answering, which stays until they leave it so the ground does not move
under their hand. There is no strip, shelf or band; a match is answered
exactly where a slot or a share request is answered. When there are no match
cards the section and the tab are absent, and when nothing at all waits the
existing empty state speaks (“Nothing to decide now.” “New decisions will
appear here.”).

**Rounds of twenty, and the company's quota.** Of the eligible jobs, ordered
by the saved ranking's strength, the first fifty are the reserve and the first
twenty of the reserve are one round: the cards actually standing on the tab.
A standing card holds one place in that company's interview-confirmation
quota (ADR-0132, ADR-0133); a job in the reserve holds nothing. Answering a
card, with interest or by passing, removes it and the tab's count drops: 20,
19, 18. Nothing moves up while an unanswered card remains. Only when the
person answers the last card of the round does the next round appear: one
line, “20 answered. Next 20 shown.”, and under it the next twenty
from the reserve (fewer when the reserve holds fewer; “13 answered. Currently
no more matches.” when it is empty). The count moves inside this tab only.
Only the standing cards are recorded as shown (exposure is what was drawn,
never what was held back — ADR-0072). At most one job per company stands in
the reserve; the company's other jobs reach the person as that company's
proposal on the same card (§5).

**A card left standing.** A card the person has not answered in seven days
leaves the round on its own and returns the company's place. It leaves no
history line, and the job may enter a later round again.

**A job that stops recruiting.** While a job is on hold, filled or closed, its
unanswered card stands on neither side, and an unanswered proposal of it does
not stand with the person: nobody is asked about a job that cannot take the
answer. Nothing is written, so when the job reopens the card stands again until
seven days after its draw, and the proposal until it is answered. A round whose
only cards are hidden this way counts as empty, so the next round can be drawn,
and a card that returns stands beside it. A person who had already said
interested stays with the company, which can pass on them or propose another
job. Closing the cards for good was rejected, because a short hold would destroy
matches that the company can still want.

**Nothing is cleared when conditions change.** Saving one's conditions or
profile does not touch the cards that already arrived: a match is a fact, and
the fact does not go away because the person edited a form. If the new
conditions fit more jobs, new cards join the reserve on the next scan; if they
fit fewer, the standing cards stand until answered or left for seven days.
The conditions page says nothing about matches after a save. This paragraph is
about the conditions and the profile. The two intentions follow the next one.

**Intent gate.** The draw follows the two intentions (ADR-0165, ADR-0241).
While the person is not looking and is not open to side work, or has chosen
no intention yet, no round is drawn and no reserve is derived, exactly as the
count line on Home is silent. A person who is not looking and is open to side
work draws only from the jobs that accept side work at the draw; a job
recorded while the person was looking, or one that has stopped accepting side
work, stays out. A person who is open to a good opportunity or actively
looking draws from the whole reserve.

The cards already drawn follow the same gate. While the person is outside
matching, an unanswered card stands on neither side and holds no place in the
company's quota, because the preferences page tells the person that nothing is
shared with companies. Nothing is written, as with a job that stops recruiting.
If the person comes back to either intention within seven days of the draw, the
same card stands again in its place, and the days run on while it is hidden. If
other people took the places in the meantime, the job can stand over its quota
by the number of cards that return, until cards are answered or lapse. A person
who turns to side work alone stays in matching and keeps the cards already
drawn. An unanswered proposal stays with the person, also when the card that
carried it is hidden, and a person who had already said interested stays with
the company. The company is told no reason, because the reason would disclose
an intention that the person has not shown it. Closing the cards for good was
rejected, because a switch made by mistake would destroy the person's matches.

Without profile material or a work location the scan does not run, so there are
no cards; the existing empty states for those two cases stay.

The values this design fixes, for the maintainer to move as one line each:

| Value                                    | Default                    | Why this number                                                                                                                                               |
| ---------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cards in one round                       | 20                         | The maintainer's ceiling, "10 to 20": enough to read in one sitting, few enough not to squeeze the company's quota                                            |
| Reserve                                  | 50                         | The maintainer's example; the next rounds are drawn from here without a new scan                                                                              |
| Days a card may stand unanswered         | 7                          | Long enough for a weekly visit, short enough that an abandoned card does not hold a company's place                                                           |
| Colour of the private mark's star figure | `--star` #d9a400 / #f2c94c | `tokens.css` has no yellow and amber is reserved for the human decision (design README §9); the star needs its own token, added to `tokens.css` with the kind |

They are constants the operator moves, not settings the person sees.

### 2. Answering on the card — the draft is the input box

The card shows the company, the job (its name opens the job page), the star
button of the private mark at the heading row's right end, the condition line, the fit line, and then the note as
an input box already holding matchwire's draft (or empty if no draft has been
prepared yet). The fit line says Occupation · work location · Annual pay · Office attendance as chips: “Fits” in the
existing green chip, “Close” and “Outside” outlined in the person's own text
colour, so the verdict reads at a glance. Under the box stand the profile's
“✦ Prepare” (the same component and words as the work-history summary, with the
same toast and undo) and “Rewrite”. The hands are “Express interest” in amber and “Pass”, with
“Details” opening the job's posting body in a panel over the list (the
shared `SlideOver`, `?panel=match:<jobId>`), whose “Broaden” opens the job page.
The person may edit the draft, delete it, polish it, rewrite it, or send it
as it is.

Sending records interest plus the note, folds the card, drops the tab's count
by one, and leaves one history line: “{company name} interest sent”. A toast
offers undo for a few seconds — interest in a job is in the undo family of
ADR-0138's table — until the pair becomes mutual, after which nothing is
undone. Without an open proposal, “Pass” closes only the card. The company
sees nothing. The candidate can undo the pass from the toast and the card
returns to its original position. With an open proposal on the job (§5),
“Pass” records `passed` in `interests`. The company sees that it can propose
again. The candidate cannot undo that answer (D-059), but can express
interest later on the job page. Neither pass adds a line to decision history
or sends a notification.

**The private mark is a star with its word.** “Save privately” remains the person's
own bookmark, invisible to the company (D-055). On the card, the list row and
the job page's title row it is one button at the right end of the row that
holds the job's name: ☆ Save privately when unset, ★ Undo (the star in yellow)
when set, with the one-line tooltip “Private mark. The other party cannot see it”. The
button names the next operation rather than toggling a fixed name, so the
word and the fill say the state. It never stands in the row of hands.

**The job page is the match's own page.** The job's name and the panel's
“Broaden” open the job page (`/search/:jobId`), which is also where a match is
read in full. “Details” opens the same body as a panel over the list the
card stands in — on the home over the home (`/?panel=match:<jobId>`), on the
match tab over the tab — with no hands of its own: the job's name and the
company in the header, the posting body beneath, and the card under the
panel keeps the box and the two hands. The page's “Take action” box holds the same
input box, “Prepare”, “Rewrite”, and the same two hands, and the page's
“Compared with your preferences” table shows the same chips in its verdict column. When
the job stands as a match card the page's headline carries the chip
“Matched jobs” and the primary hand is amber; when the person found the job
themselves the hand keeps its outline and there is no “Pass”, because
nothing arrived to be passed (D-055's line: amber marks answering something
that came to the person). There is no separate seat under Decisions.

**The pair has one state.** The same job appears in Search results and on its
job page; sending interest from the job page folds the card, and answering
the card is what the job page shows afterwards. When the company has proposed
this job the card and the page carry the line “You received a proposal from a company · {date}”;
sending interest then makes the pair mutual, the card folds, the history line
reads “{company name} mutual interest” and the chat opens with the note as the first
bubble (§5).

**Where the note goes.** The company reads it before mutual interest: on the
candidate page and on the company's card, quoted after “From a candidate:”. When
mutual interest opens the chat, the note is the candidate's first bubble at
the top. The draft never contains the person's name, contact details or
private conditions; disclosure remains the person's own setting (canon §6).
This is the one canon revision this design asks for and it is written in the
canon only after agreement.

**Over MCP** the AI reads the same cards, including the kind, fit and draft.
It uses `express_interest` to apply with an optional note. It uses
`pass_match_card` to pass. If the company has an open proposal for the job,
the tool answers that proposal. Otherwise it closes only the card.
Removing a private mark leaves the card open. The web and MCP use the
same writers (ADR-0108).

### 3. Search does not change for matching's sake

Search's list keeps its rows, its order and the bones of its predicate whether
or not anything matched. No chip, mark or line on a row says that a job
stands as a match — matching and search are not related, matching never
reads a search, and the list must not hint otherwise. Search stays the active
side: a condition the person chooses in the override band narrows the list
and its count together (the band's own skills condition, ADR-0242), and that
is the person searching, not matching reaching into search. What matching
changes is only the job page's “Take action” box, as §2 describes, and the tone
of its draft: the voice of someone taking a step when the job was found by
searching, the voice of someone who read a job that arrived when it stands as
a match.

### 4. Two tones of draft, and instructions the person owns

Drafts are prepared in two tones and the person edits the instructions that
produce them, in Settings, on the “AI Coordinator” tab under the heading
“Drafting instructions”, with two fields: “When answering a match” and “When initiating contact”,
each with matchwire's default text and a “Restore defaults” hand.

| Moment                     | Default tone the person can rewrite                                                                                                                             | When a draft is prepared                                                         |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Interest from a match card | The voice of someone who read a job that arrived: one point where the career fits, one thing to confirm, short. The company did not find this person; no pitch. | When the card enters a round; “Rewrite” regenerates from the current instruction |
| Interest from a job page   | The voice of someone taking a step: why this job caught the eye first, then one point where the career fits.                                                    | When the job page opens the box; “Rewrite” regenerates                           |

“Prepare” does not generate: it polishes the text in the box, like the profile's
button, and can be undone. Generation happens only on the person's action
(“Rewrite”) and when a card enters a round. Looking at a job page generates
nothing (D-052). A card whose draft is not ready yet opens with an empty box.
Prepared drafts are saved and visible only to their owner; the representative
AI can read them over MCP and may write its own text instead — that is its own
ability and matchwire adds nothing to it.

### 5. The same pair stands on both sides from the start — “Matched candidates”

A match is one fact about one pair, and it stands on both sides at the same
moment: the day the candidate's card enters a round, the company's Decisions
gains the card “Matched candidates” for the same pair. Nothing is held back until
the candidate answers; the company is not made to wait for the system's
convenience. The company's cards for a job are exactly the pairs standing in
candidates' rounds for that job, strongest fit first; a staff member owning
several jobs sees them alternated by job. There is no separate reserve,
display or per-viewer cap on the company side — the volume is bounded by the
company's quota (a standing pair holds one place) and by each candidate's
round of twenty. The job room's band “Other party for this job” (D-066) reads this same
set, replacing today's top five, so the band and the Home cards never say
different numbers. Inside the room, a matched candidate is a row of that band,
not also a card in the room's decision zone — one fact, one face.

Two origins stand as the same card, told apart by the chip: “Matching · {date}”
for the engine's match and “Interest from search · {date}” for a candidate who
expressed interest themselves from a job page (D-066's words, unchanged). The
card shows the job (a reference chip), the anonymous candidate as the consent
stage allows, the origin chip, the fit line in the same chips as the
candidate's, the candidate's note if any, and — when the job has several
owners — the addressees.

**Gone from both when either passes.** When the candidate passes, the company's
card disappears; when the company passes, the candidate's card disappears —
and on the screen the other side happens to have open, the card fades out
the moment the answer lands. The company's pass is an internal record the
candidate never sees (ADR-0137) that removes the person from this job's match
candidates until released on the candidate page.

**The candidate's interest lands on the card, after its fit report.** When
the candidate sends interest, the pair's fit report is written first, and
the company's card then gains the line “Interest received · {date}” and the
note quoted under it — on the next read after the report row exists, and at
the latest ten minutes after the interest (`INTEREST_DELIVERY_HOLD_MS`) when
no report comes: a dead judge, a candidate with nothing to judge, a congested
worker. The date on the line is the interest's own moment, never the
delivery's. While the report is being written the company's card stays the
open card it was, in its place, with nothing on it — it never vanishes for a
few minutes and returns — and a candidate who withdraws inside that window
was never seen. A job with no brief has no report to wait for and delivers
at once; a pair judged earlier (an exposure, say) delivers at once; a
proposal the candidate answers is mutual and is never held. Interest sent
from a job page the candidate found themselves arrives in the same form
with the other origin chip, after the same report. This is the maintainer's
2026-09-25 ruling on the question ("Should the company receive interest only after evaluation?")
over the earlier "on the spot"; the interest itself, the candidate's side
and the ledger the candidate page and the representative AI read
(`list_job_interests`) are unchanged — only the moment the company's
matched-candidates faces show the line moves.

**The company's hands.** The card's primary hand is “Propose”, which opens the
existing picker of the company's public jobs with this job already checked
and “on terms independent of a posting” as the last row (D-058, D-062); the other hand is
“Pass”. What the picker holds when it is sent decides what happens, in the
maintainer's words: "Withdraw the current posting and propose another, or propose another concurrently
as a second option. The former replaces the old job in the queue.
The latter simply adds the new one".

| The picker when sent                    | What the company did                   | What the candidate sees                                                                                      |
| --------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| This job only                           | Proposed this job — wants to meet      | The same card gains “You received a proposal from a company · {date}”; interest then makes the pair mutual   |
| This job unchecked, another job checked | Withdrew this job and proposed another | This job's card disappears; a card for the other job joins the tab with the line “Company proposal · {date}” |
| This job and other jobs                 | Kept this job and proposed more        | This card gains the line above, and a card for each other job joins the tab                                  |
| “Pass”                                  | Passed                                 | The card disappears                                                                                          |

A card that gains the proposal keeps its place in the round, and keeps
holding its place in the company's quota until the person answers it or its
seven days end. A card for another job — any proposed job with no standing
card in the person's round, whether the proposal came from this picker, from
a candidate found in search, from the candidate detail page or from the
company's agent — stands ahead of the round on the candidate's tab, oldest
proposal first, because a company is now waiting on the person. It is read
from the open proposal, never drawn: it does not count against the round of
twenty or the line that closes a round, it is not recorded as shown, it
holds no place in the quota, it stands for a person whose intent is
“Not looking now” too, and it does not leave after seven days — it stands
while the proposal is open. A round card that leaves its round with the
proposal still open stands on in this form. There is no separate “Proposal” card on the
company's side: the company answers on this card. On the candidate's side the
kind “Proposal” keeps only what it holds today, the proposal on no particular job
(“on terms independent of a posting”); a proposal on a job arrives on the “Matched jobs”
card for that pair.

**Mutual.** Interest from the candidate plus a proposal that includes the job,
in either order, makes the pair mutual: both cards fold, the candidate's
history reads “{company name} mutual interest”, the person leaves the band “Other party for this job” for the selection tab's band (D-066: nobody stands in two bands), and
the chat opens with the candidate's note as its first bubble (existing
behaviour from here on). Mutual interest is recorded as a fixed fact and
cannot be undone; the interest's undo toast lasts only until the pair is
mutual (D-059's append-only line).

The card is addressed to the job's owners; when several, all of them see it
and the first answer folds it for everyone, recording who answered. When a
job's interview quota is exhausted and new matching is paused, the engine's
cards stop growing and the band shows the pause sentence, while cards for
candidates who came on their own remain (ADR-0133, D-066). Exposure is
recorded only when an engine card is drawn, never for an interest card.

The company's representative AI gets a read of each job's matched candidates
with origin, fit and note, the existing propose tool, and a pass tool with
the same meaning.

### 6. Saving a profile rewrites the company-facing fit immediately

Today a profile save queues the index update, the ranking recompute and the
person's own reaction cycle. It now also queues the rewrite of the
company-facing fit reports on the reaction lane, in this order: jobs whose
company has proposed to this person first, then jobs the person expressed
interest in, then the engine's matches by strength. A company that proposed
is waiting on this person's answer, so its view is the first to be current.
A pair the company is already screening (a live candidacy) sits in that
first group for the same reason. Only a save that changes what the fit
report reads — headline, self-introduction, work history, the skills with
the tier the person declared for each, languages, education, certificates
and the other listed sections — queues the rewrite: the report's digest
carries the profile version, so a save of the name, the desired conditions
or the intent would otherwise re-judge every pair to write the same
sentences. The tier is written as the same five-tier label the
profile editor shows, so the company reads the label the person chose.
The daily floor stays as the catch-up. The person's own match cards are not
touched by the save (§1).

### 7. Load without a stop switch

There is no stop switch (ADR-0199). Load is reasoned about as per-person
stride plus observation.

| Work                                | Judgement | Stride today                                                                                                                                   | What this design adds                                                                                                                                                       |
| ----------------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scan and ranking (the match itself) | none      | 500 per person and organization, page 100, 20 cycles per publication                                                                           | Nothing; the reserve and the round are reads over the existing ledger and ranking                                                                                           |
| Deriving the reserve and the round  | none      | Read-time, keyset-paged reads                                                                                                                  | More reads; one write per drawn card (exposure); the same set read on the company side                                                                                      |
| Releasing cards left seven days     | none      | Daily floor                                                                                                                                    | One pass per day; returns the company's place, writes no history                                                                                                            |
| Assessment (reading the job)        | none      | 10 per person per run                                                                                                                          | Nothing                                                                                                                                                                     |
| Draft (the note)                    | reading   | 3 per person per run; raised so it keeps up with the round of twenty                                                                           | Up to the round size per person, plus each “Rewrite” and each job page opened with an empty box                                                                             |
| Company-facing fit rewrite          | reading   | 500 pairs per organization per day per leg — live candidacies, recent exposures, standing candidate interests; single-job re-judgement on lane | One rewrite per profile save over the person's pairs in progress, bounded by the ranking's spread of 100; one first judgement per interest the company has not yet answered |

The daily ledger shows counts per lane. When a lane exceeds what the operator
expected, the hand is to move that person-level stride constant, never to
stop the service.

### 8. Fit with the profile-completion decision

“Complete profile?” (the fact kind) and “Matched jobs” are both derived at
read time from the person's own records, both count, and both sit in the
"nobody is waiting" region — matches first, then revisit conditions, then
complete the profile. The same job may name a missing fact in one card and
stand as a match in another; the two ask different questions and get
different answers. The revisit-conditions card is at its most useful when the
reserve has run dry and the round is shrinking.

## Alternatives considered

- **A "today's matches" band or shelf on Home.** Retired twice already (D-030,
  D-086): a shelf is a permanent fixture outside Decisions that neither counts
  nor leaves history.
- **Marking matches in the Search list instead of delivering them, or beside
  delivering them.** Reaches only the person who goes looking, and ties the
  list to matching; the maintainer's ruling keeps the two unrelated. The first
  mock's row chip “See Decisions” was removed for this reason.
- **No display cap — every fitting job as a card.** Fourteen is fine; sixty
  turns Decisions into a job board. The maintainer's own example (fifty and
  twenty) avoids this.
- **Answer one, the next moves up — a display that never shrinks.** The first
  mock; the maintainer rejected it on sight: a count that does not fall after
  an answer feels wrong. A round shrinks as it is answered and refills only
  when it is empty.
- **Twenty a day.** Rejected by the same ruling: matching is mechanical and
  only a few percent will interest the person, so making them wait until
  tomorrow after twenty is a poor experience. The next round follows the last
  answer, not the calendar.
- **One mixed queue in Decisions, refilled while other kinds still wait.**
  Rejected: clearing the matches alone and seeing twenty appear at once while
  the page's total stays non-zero feels wrong, and Home already separates the
  kinds. Decisions takes the same tabs, and the number that moves is the match
  tab's own.
- **Clearing unanswered cards when conditions change.** The first mock refilled
  the cards on every save and said so on the conditions page. Rejected: by that
  logic every profile edit would be a reset, and the matched fact does not go
  away.
- **Holding the company's card until the candidate shows interest.** Rejected
  outright: it makes the company wait for the system's convenience.
- **A separate seat under Decisions for reading a match in full.** The first
  mock had `/decisions/match/{pair}`. Rejected: there is no reason to keep it
  apart from the job page, which already holds the job sheet and the fit
  table. A panel over the list is not such a seat: it has no page and no URL
  of its own beyond the list's `?panel=`, and what it draws is the job page's
  own body.
- **Two text-only buttons, “Save privately” and “Express interest”, side by side in the row
  of hands.** Confusing on sight. The private mark keeps its name and meaning
  but becomes a star with its word at the right end of the row that holds the
  job's name; the hand that reaches the company keeps its name and its row.
- **Recording the whole reserve as exposure.** Contradicts ADR-0072: a row
  the person never saw was not shown.
- **Delivering company-side matches as a count on the job board only.** Not an
  arrival. Of ADR-0134's three permitted lists, Decisions is the one that
  mirrors the candidate side.
- **An "interest" hand on the company's card.** The company's hand is the
  proposal (D-058, canon §3); interest is the candidate's word.
- **Generating the draft when the job page opens.** Contradicts D-052: viewing
  generates nothing.
- **One instruction, one tone.** Contradicts the ruling to separate the tones;
  the person who was found and the person stepping forward speak in different
  directions.
- **A history line for passing.** Neither pass appears in decision history.
  Only a pass without an open proposal offers undo (D-059).
- **Keeping only a proposal or research note.** Neither records a binding
  decision about the order of delivery. The design guide §14 puts that
  order in the design ADR, following ADR-0203.

## Consequences

- The team agreed on this delivery order.
  1. Start with the candidate kind, rounds of twenty on tabs by kind, the
     seven-day release, Home sections, Decisions tabs and MCP cards.
  2. Add the input box with a draft and “Prepare” to the card and job page.
     Send the note with interest and define where the note travels, the
     first chat bubble and the star.
  3. Add the two instruction fields with defaults, generation triggers and
     the ability to read drafts over MCP.
  4. Give the company its kind from the start for the same pair. Use the
     same set for the band and cover addressees, the picker's three outcomes,
     pass and disappearance on both sides.
  5. On profile save, rewrite fit in proposal-first order.
  6. Limit search changes to the job page's “Take action” box and the fit
     chips. Leave the Search list untouched.
  7. Give the job page a step-forward tone. The company-side origin chip
     already exists.
- The product canon describes delivery into both sides' Decisions (§3),
  the candidate's note that the company reads before mutual interest (§6)
  and the match as a decision card (§7). Four existing lines are revised by name, because this design moves
  them: canon §2 and §3-4's "one Decisions item per company" (a proposal on
  a job now lands on the match card for that pair, one per job); canon §7's
  "Pass", which gains the company's pass (invisible to the candidate); D-059's
  "one per company" and "no undo" (interest from a match card has a few
  seconds of undo until the pair is mutual; mutual interest itself is never
  undone); and D-066 is kept as it stands — a mutual person leaves the job's
  band for the selection tab — while the band's set becomes the same pairs as
  the candidate side's, uncapped.
- No notification kind fires on a match (the maintainer's ruling: no email or
  push for this). Existing notifications for mutual interest, proposals and
  slots are unchanged.
- Amber appears only on the candidate's “Express interest” (on the card, and on
  the job page when the job stands as a match) and on the recorded decision;
  the company's faces neither define nor reference the amber tokens. The
  star's yellow is a new token, named in §1's table.
- The design's mocks: candidate Home, Decisions, the job page and Settings;
  company Home and the job room. The candidate's Home and the company's Home
  share one planted pair (Mikumo Kanade and Aoba Instrumentation's SRE) so the
  disappearance and the arrival of interest can be walked with the two pages
  open side by side.
