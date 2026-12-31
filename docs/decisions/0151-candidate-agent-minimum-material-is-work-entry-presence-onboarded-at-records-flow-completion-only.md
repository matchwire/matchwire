# 0151 — Matching readiness is one work-history or education entry; onboarded_at records flow completion only

Status: Accepted (2026-08-05; revised 2026-08-27, 2026-08-30 and 2026-09-13)

## Context

Whether a candidate takes part in matching turns on two axes: intent (job-change
or side-job intent) and minimum information (F-10) — is anything registered that matching
can stand on. F-10 was originally derived from `persons.onboarded_at`, because
the linear onboarding flow could not be passed without one work entry. A change to onboarding
removed that interlock and made `onboarded_at` mean only that the person walked
the flow to its end.

The first revision of this ADR restored a separate material gate as
`hasWorkEntry`. That kept the gate deterministic and free of any read at rest,
but made it narrower than the profile it protected. Headline, summary, skills,
languages, education, and certificates are all profile content an employer
reads once a match exists; absence of work history is a gap in that content,
explicitly not a stop. A new graduate with education, skills, and projects
therefore had a profile worth matching but was stopped before matching could
run.

One rule stays binding throughout: a genuinely empty profile does not enter
matching; once a profile is in, missing sections become requests for facts
rather than new stop interlocks.

The second revision (from the 2026-08-29 candidate-UI review) moved
the threshold again, from a shared "assessable" projection to STRUCTURED
section presence, and widened the gate's reach to every entry point of
matching. The projection gate admitted a headline- or self-introduction-only
profile: onboarding showed “Next”, yet the person's actual matching ran on no
structured content, and the employer→candidate direction had no content gate
at all — three surfaces (onboarding UI, the engine eligibility seam, chunk
coverage) each answered "is this profile usable" differently. Free text alone
gives matching nothing structured to stand on; the review's findings (c)(d)
are that split observed from the outside.

The third revision (from question 4a of the 2026-09-13 candidate onboarding
review) narrowed the vocabulary of that one function without touching
its shape. Five structured sections had made the /profile footer's “Next”,
the home and /ready empty states, and the agent's `no_material` all say
"work, skills, education, certificates or languages" — a sentence too long to
read at the footer and a threshold a skills-only profile could pass while the
matching walk still had no history or schooling to stand on. The maintainer
ruled to keep one function and one footnote condition and to make both read
"work history or education"; a footnote-only predicate distinct from the gate
was rejected.

## Decision

- F-10 minimum material is ONE entry in the work-history OR the education
  section — nothing else. The pure function
  `candidateProfileMatchReadiness(profile)` (`@matchwire/schema`) is the sole
  derivation, used by the onboarding UI, the job fan-out, and BOTH matching
  directions; its `ready` boolean is the one answer every surface reads, and
  `CANDIDATE_PROFILE_STRUCTURED_SECTION_IDS` is `["work", "education"]`.
  Skills, certificates, languages, headline and self-introduction remain
  profile content — the employer reads them after a match, the chunker still
  emits them, and the person-only summary draws on them — but they do not
  gate; `hasAssessableProfileMaterial` is retired.
- The three sentences that spell the vocabulary out for people
  (`onboarding:profileFooter.skipNote`, `home:candidate.noMaterialNote`,
  `onboarding:readyNoMaterial.note`, four locales each) are hand-written and
  pinned: an identity pin on the id list and full-text pins on the ja copy.
  They are not derived from the list — two sections are one phrase.
- The gate reaches matching's entry points, engine-internal and default-on:
  the eligibility seam (`matchEligibilitySql`) carries a SQL hand-mirror of
  the same predicate in both directions, with a `no_profile_material`
  exclusion-count arm on the employer side, and the person→jobs engine entry
  short-circuits on the TS function. TS is canonical, SQL is the mirror, and
  a real-database matrix test pins them equivalent.
- Identity and matching preferences are not evidence about capability. A name,
  current location, external-profile URL, mobility, desired occupation,
  desired location, salary, or office preference alone therefore does not
  satisfy F-10 — and neither does free text (headline / self-introduction)
  nor an accomplishment section (projects, awards, publications, volunteer)
  alone.
- intent outward × onboarded × (one work entry ∨ one education entry) is
  matched. intent outward × onboarded × neither is outside matching
  (`no_material`): no match row is written for such a profile in either
  direction, the employer's proposal picker reads it as not proposable, and
  no new-match notification is sent about it.
- Compatibility is read-time derivation ONLY: no stored flag, no migration,
  no edit lock. An existing profile with neither section stays viewable and
  editable, is simply absent from NEW matching in both directions, and flips
  the moment one work or education entry is saved. Existing chats and
  already-exposed matches are untouched.
- `persons.onboarded_at` continues to mean only "the person walked the
  onboarding flow to its end". It still gates the web shell and remains a
  necessary condition of matching readiness, but implies nothing about
  profile content.
- No completeness score or required-section list is introduced. Once one
  work or education entry exists, all missing sections — including work
  history for an education-only profile — remain gaps handled by the
  existing request rules.

## Alternatives considered

- **Keep one work entry as the threshold** — cheap and deterministic, but
  narrower than the profile content employers already read, and it
  structurally excludes new graduates.
- **One entry in ANY structured section (work, skills, education,
  certificates, languages)** — the second revision's decision. Kept one function for
  every surface, but the footnote that had to name five sections was too long
  to read at the /profile footer, and a skills-only profile passed a gate
  whose matching walk then stood on no history or schooling. Superseded by
  the third revision. The function stays and now names two sections.
- **A footnote-only predicate distinct from the gate** ("split") — would let
  the /profile footer say "work or education" while the gate kept five
  sections; two answers to "is this profile usable" is exactly what the second
  revision removed. The maintainer rejected this split in answer to
  question 4a of the onboarding review.
- **Match every onboarded profile** — removes false negatives but puts
  identity-only profiles with no content into both matching directions and
  fans notifications about them.
- **Introduce a weighted completeness score** — makes the threshold harder to
  explain and becomes the new stop interlock the binding rule forbids.
  (The second revision reconsidered and rejected the score.)
- **Keep the shared assessable projection as the gate** (the first revision's
  decision) — admits free-text-only profiles whose matching then runs on no
  structured content, and cannot be mirrored meaningfully into the engine's
  SQL seam. The second revision rejected it.
- **Gate at the write boundary instead** (require one structured entry to
  save) — breaks the empty-profile signup and the hand-over→see→fill loop;
  read-time derivation is the correct seat. Rejected.

## Consequences

- A new graduate with one education entry enters matching exactly as an
  experienced candidate does. Work absence is still visible as the
  `work_history` gap; a summary-, skills-, certificate-, language- or
  project-only profile does not enter matching and is told which two
  sections open it. The maintainer accepted the consequence that
  skills/certificates/languages-only candidates leave new matching in both
  directions and that their representative AI does not start
  (`no_material`).
- UI surfaces describe the accepted profile paths rather than claiming work
  history is mandatory. Onboarding remains skippable and a truly empty profile
  still receives an honest next step.
- Tests seed early-career evidence, an identity-only profile, a
  free-text-only profile AND skills / certificate / language-only profiles as
  negatives so future changes cannot collapse those states back together; a
  db matrix test holds the TS gate and its SQL mirror equivalent. Every
  fixture that must be "proposable" or served carries one work entry.
