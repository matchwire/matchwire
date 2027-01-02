# 0226 — Copy guards judge the subject of a terms claim, and a shrink-only ledger names the subject where the machine cannot read it

Status: Accepted (2026-09-06, revised 2026-12-01 — two retired words read on the docs pages)

## Context

The product canon's subject rule (`docs/product-canon.md` §7) allows a claim
that terms are negotiated or brought into line only when the subject of the
claim is a person or a representative AI — never matchwire, never the
AI coordinator. A representative AI negotiating with the other side's AI is the
product; a matchwire feature that "proceeds as far as aligning terms" is the
founding pitch the canon retired. The canon's §8 table then rules that the
product-entry copy guards must judge the subject rather than the presence of an
isolated word — and stops there. How a deterministic guard reads a subject,
what it does with a sentence whose subject it cannot read, and whether the
mechanism that keeps such sentences green may also shelter a debt, are not
decided by the canon; the opposite choices on each would still be consistent
with it.

The guards this decision replaces banned words. One banned the negotiation stem
and four of its translations at the front door, so a canon-compliant lead
("your AI negotiates, you decide") was red and the fifth translation was
silently absent; one banned a list of English founding phrases in the product
documents; one banned a single Japanese phrase across every source file, a
phrase that is ordinary Japanese when a company or a person is its subject.
Three guards, three normalisations, and a scan set that reached neither the
product's interior copy nor the first sentences a representative AI reads (the
MCP server instructions and the committed tool contracts) — measured by
planting claims in both and watching all three stay green.

## Decision

**The guard reads a subject from marker tables, deterministically.** A sentence
is a claim when it carries one of the spellings of the claim in any of the
shipped languages; the guard then looks for a matchwire-side subject marker
(matchwire, the AI coordinator, the platform, and the names of matchwire's own
features) and, failing that, a party-side marker (the person, the company and
its staff, either side's representative AI). A matchwire-side marker is red
and nothing saves it; a party-side marker is green; a matchwire-side marker
wins when both are present. No language model and no morphological analysis:
the check runs inside the PR gate, which reads no remote state and must give
the same verdict on every machine.

**A sentence the machine cannot read is frozen by a human, in a ledger that
names the subject.** Japanese and Chinese drop their subjects, and a heading is
a noun phrase; the marker tables read none of these. Such a sentence stays
green only through a ledger row that carries the sentence's identity (its
carrier, its key, the spelling it fired on, and a digest of the sentence) and
the subject a human read into it, with a reason. The ledger is shrink-only in
four directions — a new unreadable sentence cannot be added by the guard, a
row's digest cannot drift to a rewritten sentence, a row whose sentence no
longer fires is dead and must be deleted, and a row whose subject is
matchwire-side is refused — so it cannot become a lane for the debt the canon
retired. A row is a reviewer's cue in the diff, not a verdict the test can
check for honesty.

**The scan set is the canon's scope, walked and pinned.** Every string leaf of
every locale catalog, the front-door code carriers, the MCP server
instructions, every committed tool contract, the hand-authored product
documents, and every docs page — each walk enumerated from the file system
and pinned non-empty with sentinels before any empty-verdict assertion is
allowed to stand. Not scanned: the homes of the rule and its decisions (a rule
spelled out carries the words it rules on), frozen history, disposable planning
prose, the untracked loop ledger, generated outputs whose inputs are already in
the set, and developer comments in source — a note to a maintainer is neither
product copy nor a sentence an AI reads first.

**Spelling detection buys its false positives openly.** Whitespace is stripped
before matching so a claim wrapped across a line break is still read; that
same stripping fuses two innocent Japanese words into a Chinese spelling of the
claim, and the self-test pins the fusion rather than narrowing the
normalisation to avoid it. The English align claim is matched as a verb–object
pair, because the stem alone is live in condition comparison and in the
standards note of every contract.

**Two retired words are read on the docs pages as words** (revised in place
2026-12-01). The canon's §7 also retires Room and the employer-first
outreach word from documents. Neither carries a subject to judge, so the same
check reads them as words, on every docs page and nowhere else: Room anywhere,
the outreach word anywhere but, on a FAQ page, the one h2 section whose
heading names it — the question that explains why there is none. Until then each docs page kept
its own list of forbidden words, and a list existed only where someone had
rewritten the page; the connection pages, which no list reached, carried Room
for three months after the canon retired it. The per-page claims those lists
also held (billing per interview, a promise that shared contact details come
back, an edition's qualifier) are correct sentences on other pages, so they are
not read and stay with review.

## Alternatives considered

- **Widen the word-banning guards in place** (add the missing translation,
  add the instructions and the contracts to the scan set). Keeps three
  normalisations and keeps a canon-compliant sentence red; the guard would
  contradict the canon it enforces. Rejected.
- **Judge the subject with a language model.** Accurate on dropped subjects,
  but the PR gate is deterministic and offline by standing decision; a verdict
  that differs between two runs is not a gate. Rejected.
- **Let the ledger carry debt** — freeze matchwire-subject sentences too, as
  the marketing site's ratchet did when it merged onto a red tree. The product
  tree was green when it merged, so nothing needed freezing, and a ledger that
  admits the retired claim is the retired claim with a signature. Rejected.
- **Walk every source file** (the scope of the retired Japanese-phrase guard).
  Developer comments describe what the code stores and would need either a
  debt-carrying ledger or a red gate until they are rewritten; they are outside
  the canon's "screens, copy, and documents". Rejected in favour of the
  contract and schema descriptions being rewritten by their own unit.
- **Match the align stem alone.** Fires on condition comparison headings and on
  the standards note in every contract, filling the ledger with non-claims.
  Rejected.
- **Read the per-page forbidden lists on every docs page** (2026-12-01). Merged
  and walked over all pages, they fired on eleven correct sentences ("at any
  time", "search engines", …), so an exception list would replace the per-page
  lists one for one. Rejected in favour of reading the two canon words only.

## Consequences

- A sentence in which the person or their AI negotiates is green everywhere;
  a sentence that names matchwire, its first-person voice, the AI coordinator or
  one of its features as the one negotiating is red everywhere, and the same
  rule, normalisation and scan set apply to product copy, the MCP first voice,
  and the product documents. The reading is by marker presence, not by parse:
  a pronoun subject beside a party in object position ("it negotiates terms
  for you") is a declared limit, closed for the first-person voice and left
  open for `it`, on which every party sentence would otherwise turn red.
- The ledger names, in one place, every sentence a human had to read for the
  machine, with the subject they read into it; each row dies with its sentence.
- The marker tables are exported constants pinned by identity: adding a marker
  is an ordinary change, removing one fails the self-test.
- The false-positive classes are declared rather than tuned away: a feature
  name and a party in one sentence is red until the sentence is split; the
  two-word Japanese fusion is red until the words are separated by anything
  but whitespace or an invisible format character.
- A docs page that uses "room" or the outreach word in an unrelated sense is
  red until the sentence is reworded: the words are read as substrings, the
  noisy side.
- The subject rule's other retired structure — a representative AI as the
  subject of a matchwire feature — is not this guard's; the preferences page
  guard holds it for its own namespace.
