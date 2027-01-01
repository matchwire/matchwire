# 0242 — Skills are a search-band-only condition: chosen from the words public jobs list, read from a marker phrase in natural language, narrowing the list and its count together, never saved and never a frame arm, merging in five layers

Status: Accepted (2026-09-23)

## Context

A candidate who has saved their conditions opens Search on a day they feel
like looking for themselves. The list shows the public jobs inside their
conditions, newest first. Reading down, they notice that among the SRE jobs
some are written in Go and some in Python, and they want to see only the jobs
that use Go. Before this decision the only thing they could do was type "Go"
into the keyword field. That changed the list from newest-first to relevance
order, the rail switched to "showing the top N for the keyword", and the two
letters matched any posting whose text contained them — a posting that
mentioned Google, or said "interest in Go is a plus". The word did not become a
chip in the condition row, could not be removed with ×, and "Go Kubernetes"
was just two keywords. A sentence like “Go backend development in Osaka paying at least JPY 6,000,000 a year” turned the location, the salary and the occupation into chips and left
Go behind in the keyword field. The maintainer's instruction was that skills
should be selectable as a condition and readable from natural language.

What the system already knows: every job posting carries its skills in two
structured places — a flat list, and the requirement entries the job editor's
Required skills and Preferred skills chip lanes write (a company-site import fills the same
lanes). The company side already filters candidates by skill with an all-of,
normalized-exact predicate, and the same normalization has a SQL twin. The
candidate's own skills are a profile attribute that ranking and the fit
assessment already read. What the system cannot know is which skill's jobs
this person wants to see today; only they can say.

Two rulings hold this design in place. The product canon names the axes that
decide visibility — occupation, location, salary, employment type, office
frequency — and a skill is not one of them; it is profile material. And
matching is passive while search is active, the two are not related, and
matching never reads a search (ADR-0235 §3, ADR-0241). A saved skill
condition would become a sixth frame arm and move the report, the home count,
the representative AI's counts and the matching supply at once — the question
ADR-0241 answered by keeping the frame person-less.

## Decision

**A skill is a condition that lives only in the search band.** It is never
saved as a preference, never an arm of the job frame, and never a default
derived from the profile (ADR-0232: browsing defaults come only from saved
values, and a skill has no saved value, so the default is empty). With nothing
chosen, the list, the rail count, the home count, the report and matching are
exactly what they are today. The band's skills are the sibling of the
side-job lens on the frame's list input: a band-only axis, not a frame axis.

**The band gains a skills group directly under the occupations group.** Both
are "type and pick from suggestions" fields, and both say what kind of work.
On a wide screen the left column reads occupations → skills → office
frequency, the right column stays locations → salary, and the employment
chip row stays at the bottom; on a narrow screen the groups stack in DOM order
with skills second. The group has the heading “Skills”, the chosen skills as
removable chips, and a search field. With nothing chosen the chip seat says
“Any skill”, the same shape as the occupations group. No help text.

**The suggestions are the words public jobs list, and only those words become
chips.** The vocabulary is harvested from the skills and requirement names of
the public postings, not from the candidate profiles the profile editor's
skill picker harvests. The harvest is recounted in the same transaction as a
posting's publication, unpublication and in-publication edit, so a word only
one now-unpublished job listed leaves the suggestions. A word is offered only
while at least one public job that recruits lists it, because the person
searches those jobs alone: a job on hold, filled or closed leaves the search
(ADR-0234). Its words keep their counts, and the two reads of the vocabulary
check the jobs at read time. So the words only that job listed leave the
suggestions when it stops and return when it reopens. The counts order the
suggestions and are never shown. They include jobs that stopped, so a word can
stand a little higher than its recruiting jobs alone would put it. A typed
word that no such job lists is not offered as a chip and cannot be forced
into one: the maintainer ruled that filtering by such a word can only produce
zero results, so the word stays what it was — a keyword in the keyword field.
When the search settles at zero hits the listbox shows one quiet non-option
line, “No matching skills”, the same contract the shared term picker
already has.

**The predicate is normalized-exact and all-of.** A job matches a chosen skill
when the normalized form of the chosen word equals the normalized form of one
of the job's listed skills or requirement names (required and preferred alike
— a person looking for Go work wants both). Substring matching is excluded on
purpose: "Go" not matching "Google" is the whole meaning of a condition that a
keyword cannot carry. Several chips mean the job lists all of them — each chip
is a condition, and this is the same reading the company side uses when it
filters candidates by skill. The SQL predicate is a pure function over the
posting applied through an expression index, ANDed onto the frame's own
predicates for both the list and the count; the keyword lane's facet fold gets
the same arm in TypeScript, and a test pins the two spellings to the same job
set.

**The list and the count narrow together.** Choosing a skill narrows the list
(still newest first) and the rail's "N with these conditions" and the
salary-band count by the same predicate. There is no second number of the
kind "M more with skills" — the list and the frame are one number (design
ruling D-120), and a band-only condition does not change that.

**The condition row speaks only when a skill is chosen.** The row grows a
“Skills: Go · Kubernetes” chip right after the occupations chip, removable with
×; with nothing chosen it says nothing, because a family with no saved default
has no "not limited" state, only absence. “Reset to preferences” clears skills too.
The URL carries the chosen words as an overlay family so a reload and a
shared link give the same list.

**Natural language reads a skill only when the sentence says it is one.** A
bare sequence of words — "Go Kubernetes", "SRE Payments" — is never interpreted;
it stays a keyword search, the no-regression fallback every other family also
respects. A word followed by a marker phrase that names it as a skill —
「〜を使う」 (using), 「〜が使える」 (can use), 「〜の経験」 (experience with), 「〜を活かせる」 (can put to use), 「〜のスキル」 (skills in) and their
kin — becomes a skills chip even when no other family fired: the marker is as
unambiguous as “Fully remote” is for office frequency. Inside a sentence that
another family already fired, a vocabulary word without a marker is read too,
the way occupations are. The model extracts the surface words; a choke point
resolves each against the public-job vocabulary by normalized-exact match and
returns an unresolved word to the residual keywords, so a word no public job
that recruits lists — or a hallucinated one — cannot become a chip, by structure. The
existing families and their golden cases are unchanged; the new family adds
its own, including the marker-only sentence, the four-family sentence, the
bare pair that must not fire, an English sentence, and an unknown word that
must stay residual.

**The representative AI gets the same condition.** The keyword-search tool's
facets gain an optional `skills` array with the same all-of, normalized-exact
reading; the frame-list tool gains a per-call `skills` narrowing beside its
existing per-call employment-type override, echoing the applied spellings
separately from the frame because the frame has no such arm; the frame-count
tool counts saved values only and does not change. Both are optional inputs,
so neither contract's major version moves.

**ADR-0235 §3 is read for its intent.** "Search does not change" means: no
row carries a mark of matching, matching never reads a search, and the rows,
their order and the bones of the list's predicate stay what they are. A
condition the person chooses in the band, which the list and its count obey
together, is search being active — the side D-087 keeps apart from matching —
not search changing in that sense. ADR-0235 §3 states the same reading.

**The change merges in five layers, in this order, and each layer is true on
its own** (`docs/design/README.md` §14 asks that the merge order be part of
the decision):

1. **The predicate and the facet.** The SQL function and index over a
   posting's skill names, the optional `skills` on the keyword lane's facets
   and on the frame's list and count reads, the alignment test that pins SQL
   and TypeScript to the same set, and the keyword-search tool's contract.
   Nothing on any screen changes yet.
2. **The vocabulary.** The public-job skill-term harvest, recounted in the
   posting's own transactions, and the suggestion endpoint the band will
   read. Still nothing on a screen.
3. **The band.** The skills group, the condition-row chip, the URL family,
   the list and count reads passing the chosen skills, the four locales, the
   browser tests for the band's geometry, and the design ledger's rulings on
   the band's column order and on this condition. This is the layer a person
   first sees.
4. **Natural language.** The `skills` family in the interpretation contract,
   the marker rule, the vocabulary choke, the prompt and its golden cases, and
   the web seam that writes the family into the URL.
5. **The representative AI's frame list.** The per-call `skills` narrowing on
   the frame-list tool and its contract.

Layer 3 needs layers 1 and 2; layer 4 needs layer 3; layer 5 needs layer 1.
The layers are filed as a chain in that order so one builder holds the shared
database migrations at a time.

## Alternatives considered

- **Save skills as a preference and make them a sixth frame arm.** Moves the
  report, the home count, the representative AI's counts and the matching
  supply at once, crosses the line ADR-0235 draws between matching and
  search, and answers the question ADR-0241 settled the other way. It also
  asks the person to enumerate, in advance, a thing that changes with the
  day's mood. Rejected.
- **Default the band's skills from the profile.** ADR-0232 draws defaults
  only from saved conditions. Thirty profile skills read all-of would empty
  the list; read any-of they would change today's "jobs inside your
  conditions" into something else. Rejected.
- **Any-of over several chips.** Widens the list with each chip, the way
  occupations and locations do. Lost to all-of because each chip is a
  condition, the company side already reads skills all-of, and 「GoとKubernetesを使う」 (using Go and Kubernetes) means both.
- **Suggest from the candidate-profile harvest the profile editor uses.** The
  same component and the least code, but it offers words no job lists and
  omits words only jobs list, and its threshold was sized for a population of
  people. Rejected.
- **Count only recruiting jobs, and recount when a job stops or reopens.**
  The read would stay a plain lookup and the order would ignore stopped jobs.
  But every stop and reopening would take the one lock all publishing shares,
  and a stop racing a save of the same job could leave a stale word unless it
  also locked the job. Rejected.
- **Let a typed word outside the vocabulary become a chip anyway.** Offered in
  the draft as the occupations group's "add as typed" gesture. The maintainer
  ruled it meaningless here — with an exact predicate it can only yield zero
  results — and the word already has a home, the keyword field. Dropped.
- **Fix the keyword side instead (weight the skills chunk, chunk the
  requirement names).** Keeps relevance order, no chip, no ×, and "Go" still
  matches "Go" in prose. A keyword cannot carry a condition's meaning.
  Rejected; that the requirement names are not chunked remains a separate
  observation.
- **Read skills from natural language only inside a sentence where another
  family fired.** Leaves 「Goが使える求人」 (jobs using Go) a keyword search. The marker phrase
  is unambiguous and the vocabulary choke is a second gate, so the marker
  alone fires.
- **A standing “Any skill” in the condition row.** Employment type
  has one because it has a saved default; skills have none, and the line
  would say nothing while moving the closed band's visual baselines.
  Rejected.
- **A design document under `docs/design/` instead of an ADR.** §14 and the
  precedents house a design that carries a merge order in an ADR.

## Consequences

- The search band is no longer a mirror of the conditions page arm for arm:
  it holds one family the conditions page does not. The band's shared frame
  module stays shared; the skills group is the search page's own.
- The public-job skill vocabulary is a second harvest beside the candidate
  one, recounted on publication events; a term the last public job stops
  listing disappears from suggestions on the same commit, and so does a term
  whose last recruiting job stops.
- Each suggestion read looks up the jobs of the words it returns and of any
  stopped words ranked above them. It checks the words in their order and ends
  once the limit is filled, because checking every matching word first took
  seconds for one letter while the skill index held a long pending list.
- The frame's list and count reads accept an optional band-only narrowing
  they AND onto the frame; every caller that passes nothing counts the bare
  frame, so the report, the home count and matching are untouched.
- A skill that is spelled differently by two postings is two vocabulary
  entries until the skill vocabulary is resolved (ADR-0102's deferral stands);
  normalization covers width, case, spacing and kana only.
- Adding a family to the interpretation contract, the band, the URL grammar
  and two MCP contracts touches every consumer of those shapes; the layer
  order above is what lets each merge alone.
