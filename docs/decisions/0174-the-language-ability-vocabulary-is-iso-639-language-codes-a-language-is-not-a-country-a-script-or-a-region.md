# 0174 — The language-ability vocabulary is ISO 639 language codes — a language is not a country, a script, or a region

Status: Accepted (2026-08-15)

## Context

Language ability spans both sides of the match: candidates claim abilities
(with levels already closed to structured scales — common tier, CEFR, JLPT —
free-text levels rejected), and jobs state per-language minimum requirements
keyed by ISO 639-1 codes on an ordered level ladder. Candidate-side language
_names_, however, were free text — the one unstructured half of an otherwise
closed row, and an asymmetry against the job side's coded vocabulary. A survey
of major career services (LinkedIn, BizReach, Mynavi Tenshoku, Indeed and
others) found language names offered as selection everywhere a structured
language section exists; free-text names are not an industry pattern.

Closing the vocabulary forces the sensitive design question: what is "a
language" — specifically for Chinese. The product's locale vocabulary
(ADR-0099) offers Han-script projections (`zh-Hans`/`zh-Hant`), which are
writing-system choices, not languages. Speakers in Taiwan overwhelmingly
identify their spoken language as Chinese (華語/中文), while 台湾語
(Taiwanese Hokkien) and Cantonese are genuinely distinct, mutually
unintelligible languages. And region-qualified tags such as `zh-TW`/`zh-CN`
would let a "language requirement" function as a nationality/origin filter —
the same class of proxy discrimination the disclosure architecture spends
ADR-0117-style machinery to prevent.

## Decision

- **One closed vocabulary for both sides: ISO 639-1 codes plus a small,
  explicit ISO 639-3 allowlist.** The allowlist admits business-relevant
  languages that 639-1 cannot express — initially `yue` (Cantonese) and `nan`
  (Taiwanese Hokkien / 閩南語) — and grows one deliberate entry at a time
  (e.g. `hak` Hakka) when real demand appears, never wholesale. Candidate
  language names become a searchable select over this vocabulary; free-text
  names are rejected at the schema, the same closed-vocabulary discipline the
  level scales already enforce. This is the ADR-0102 pattern (occupations =
  ESCO, locations = ISO 3166) applied to the one remaining axis with a
  standard closed vocabulary: raw-verbatim preservation is for open
  vocabularies like skills, and languages are not one.
- **The axis is language — never country, script, or region.**
  Region-qualified codes (`zh-TW`, `zh-CN`, `zh-HK`) are forbidden in the
  language vocabulary: splitting one language by region turns an ability
  claim into an origin proxy and a requirement into a nationality filter.
  Scripts stay in the locale vocabulary (ADR-0099): script-literacy
  requirements (e.g. 繁体字 reading/writing for translation roles) ride the
  free-text detail supplement on job-side language requirements, not new
  vocabulary entries.
- **Chinese is one entry, `zh`.** Labeled 中国語/Chinese/中文; speakers from
  Taiwan, the mainland, and elsewhere all select the same entry. Search
  aliases (Mandarin, 普通話, 華語, 北京語, 繁体字, 簡体字, Taiwan, 台湾…)
  resolve to `zh` so no query strands the user. Taiwanese Hokkien exists as
  its own entry `nan`, labeled with the 閩南語 parenthetical (zh-Hant: 台語
  (閩南語)) and never presented as a variant or sub-option of Chinese —
  present with a precise name in the searchable long tail, so genuine Hokkien
  speakers can claim it while nobody mistakes it for "the Chinese spoken in
  Taiwan". Cantonese `yue` is likewise its own entry.
- **The level axis is the common self-assessed ladder — frameworks and
  tests are not levels.** A language claim's level is one ordered
  self-assessment vocabulary, aligned rung-for-rung with the job-side
  requirement ladder so floor comparisons need no mapping (native and fluent
  both satisfy a "fluent" floor). CEFR grades and JLPT ranks leave the level
  axis: a JLPT rank on an English row was always nonsense, and the mixture
  conflated self-assessment with credentials. The claim-side `cefr`/`jlpt`
  fields first deprecated under the additive-only freeze (stored values read
  back projected onto the common ladder, new writes folded) and left the
  contract with candidate profile 3.0.0: `fluency` is the one
  level key, the migration folded the last stored values onto the highest
  projected rung, and only the write chokes, the CV-extraction sanitizer and
  the JSON Resume upcaster still read the framework values — as input to
  fold, never as a stored level.
- **Test ecosystems stay in certificates — the one home for language
  credentials.** JLPT maps to `ja`; HSK and TOCFL both map to `zh` — one
  language, plural test ecosystems — so passes and scores (JLPT, TOEIC,
  Eiken, IELTS, HSK, TOCFL…) are certificate claims, which already carry
  award date, expiry, credential id, and the requirement↔claim mirror. The
  language entry never grows its own credential slot: that would give one
  fact two homes and strand the copy outside certificate matching and
  verification.

## Alternatives considered

- Free-text language names (status quo) — asymmetric with the job side's
  coded requirements, unusable for faceting, and matched no surveyed
  competitor's structured language section.
- BCP 47 region subtags (`zh-TW`/`zh-CN`) — conflates language with
  region/nationality; a requirement keyed on them is a de-facto origin
  filter, structurally at odds with the product's anti-proxy-discrimination
  stance.
- Script-tagged entries (`zh-Hant`/`zh-Hans` as "languages") — scripts are
  literacy and rendering, not spoken ability; the locale vocabulary already
  owns them, and duplicating them here would force every Chinese speaker
  into a false choice.
- Full ISO 639-3 (~7,000 entries) — an enormous untranslated long tail with
  no consumer; the additive allowlist reaches the same languages on demand.
- A fixed privileged English row plus "other languages" (the common
  JP-service layout) — the product is multilingual by design; all languages
  are equal rows.
- A credential/score slot inside the language entry (the BizReach
  layout: TOEIC score in the language row) — one fact would gain two homes,
  and the in-row copy would sit outside certificate-requirement matching,
  expiry, and verification; certificates already model all of it.
- Keeping CEFR/JLPT as level choices — a framework grade is not a
  self-assessment tier, the mixture lets an English row claim a JLPT rank,
  and no surveyed competitor exposes CEFR as a profile level vocabulary.

## Consequences

- The shared language-code schema widens from strictly ISO 639-1 to 639-1
  plus the allowlist; both candidate and job sides move together. Existing
  free-text candidate names need a schema-version bump and a normalization
  migration; the bump ships as a MINOR (2.2.0) under the standing pre-launch
  exception to the additive-only rule (the ADR-0084 / ADR-0065 lineage) —
  the rule itself stands, and the cefr/jlpt field removal merged with the
  next major (3.0.0).
- Language × level becomes a mechanical matching item on both sides once
  names are coded, and name spelling variance stops leaking into the
  comparison. With the level ladders aligned rung-for-rung, a floor
  comparison is the AI coordinator's item comparison — an index comparison
  over one shared ladder, with no judgment anywhere in it.
- The common ladder grows the rungs the requirement side already has
  (basic-conversation and fluent); the framework values' projection onto it
  serves the folds only now that 3.0.0 removed the fields, and the language
  form points test scores to certificates.
- Display labels and search aliases need per-locale curation; the zh-Hant
  label for `nan` in particular must keep the 閩南語 framing.
- Allowlist growth is a governance point: entries are added for demonstrated
  demand, with labels precise enough to prevent adjacent-language confusion.
