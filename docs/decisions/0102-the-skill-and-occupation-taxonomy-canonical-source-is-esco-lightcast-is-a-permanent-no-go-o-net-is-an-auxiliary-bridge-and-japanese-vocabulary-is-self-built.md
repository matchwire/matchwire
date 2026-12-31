# 0102 — The skill and occupation taxonomy canonical source is ESCO — Lightcast is a permanent no-go, O*NET is an auxiliary bridge, and Japanese vocabulary is self-built

Status: Accepted (2026-07-10), amended 2026-09-25 — this ADR chose vocabulary sources. A later specification took that choice to mean that only a human-reviewed vocabulary version could be canonical. ADR-0237 retired that interpretation. The license decisions here are unchanged.

## Context

Formal taxonomy resolution (ingesting a skill/occupation vocabulary, adding
URI-resolution columns, a resolution pipeline) is deferred (ADR-0023,
the schema review): raw verbatim skill and occupation
strings are canonical and never destroyed, so taxonomy codes stay layerable
later as additive annotations. That deferral is sound, but it left the
premise of the day it lifts — WHICH taxonomy becomes canonical — undecided in
the decision record, and the choice is license-constrained rather than
technical: the AGPL core is self-hostable, so any bundled vocabulary data is
redistributed, modified, and used commercially by every deployment. A source
whose terms do not grant all three is unusable regardless of quality.

The schema analysis verified the candidate licenses against primary texts (§4), and
the occupation decision in that analysis explicitly delegated the
binding occupation-scheme selection to this same license-verified decision.
The Japanese-vocabulary branch additionally depended on an unresolved
licensing question — whether IPA's iCD (the only comprehensive
Japanese-native IT skill dictionary) can be bundled — investigated with
dated primary citations in the schema analysis.

## Decision

- **Skill-taxonomy canonical source = ESCO.** When the ADR-0023 deferral is
  lifted, resolution targets ESCO (CC BY 4.0 — bundling, modification, and
  commercial use are all granted, including inside AGPL; the CC BY-SA
  Bertelsmann portion is one-way GPLv3-compatible; native SKOS; stable URIs).
  Resolution keeps the additive discipline: candidate-URI sets + confidence +
  taxonomy version annotate raw verbatims, preferring leaf concepts over
  group/hierarchy URIs (ESCO has renumbered group URIs across versions).
- **Lightcast Open Skills is a permanent no-go.** Its "open" is branding
  only: the license is proprietary — non-transferable, non-sublicensable,
  commercial use requires a contract, and redistribution "as your own
  deliverable" is forbidden. That is structurally incompatible with an AGPL,
  self-hostable distribution, not a negotiable gap; do not re-evaluate unless
  Lightcast itself relicenses.
- **O\*NET is auxiliary only** (CC BY 4.0 plus trademark/attribution
  obligations): its fixed ~35-item Skills list is not a skill graph, so its
  role is limited to occupation bridging (O*NET-SOC ↔ ISCO ↔ ESCO) and the
  Technology Skills supplement.
- **The occupation layer rides the same decision** (as requested in the
  schema analysis): canonical = **ESCO occupations**; **O\*NET-SOC** only as a
  projection bridge toward schema.org/Google Jobs surfaces; **JSOC** (Japan
  Standard Occupational Classification) as a JP-domestic auxiliary if a statutory/reporting consumer
  appears. The occupation-field DEFER itself (no occupation code in
  the contracts until a real structured consumer exists) is unchanged.
- **Japanese skill vocabulary is self-built — no third-party Japanese
  vocabulary is bundled.** The two candidate sources both lack an explicit
  grant of redistribution + modification + commercial use: iCD's distribution
  terms confine use to intra-organizational HR development and make reprints
  subject to IPA approval, while IPA has ended the programme and closed its
  inquiry channel; DSS (METI Digital Skill Standards) is published "All Rights
  Reserved" with no usage grant at all (investigation record with dated
  primary citations: the schema analysis). Japanese labels therefore come from
  machine-translating ESCO's own labels (CC BY 4.0 explicitly permits
  translation and redistribution) plus an in-house dictionary LLM-extracted
  from live data — there is no dedicated Japanese-IT vocabulary source.
  Bundling iCD (or DSS) reopens only if a rights holder grants
  AGPL-compatible terms — a human inquiry step toward the private successor
  body, tracked outside this ADR — followed by lawyer review (the schema analysis's
  standing posture: license readings here are engineering judgments, not
  legal advice). _2026-07-25: that inquiry step is cancelled by
  ruling; reopening is rights-holder-initiated only — re-evaluated, after
  lawyer review, solely if AGPL-compatible terms are offered unprompted._

## Alternatives considered

- **Lightcast Open Skills as canonical** — the only candidate with shipped
  Japanese labels and the largest graph, but the license forbids exactly what
  an open-source, self-hostable product does with bundled data. Lost on
  license, permanently.
- **iCD as the bundled Japanese IT vocabulary** — Japanese-native and
  comprehensive, but distributed under HR-development-only terms with an
  approval requirement whose approver (IPA) no longer answers; the private
  successor's right to sublicense IPA's work is unverified. Lost on license.
- **DSS as the fallback Japanese IT vocabulary** — actively revised by its
  publisher, but "All Rights Reserved" with no grant of modification or
  redistribution. Lost on license.
- **JSOC as the canonical occupation scheme** — the one cleanly
  redistributable Japanese option (Government Standard Terms of Use 2.0, CC BY-compatible),
  but a stale occupation classification with coarse IT granularity, not a
  skill dictionary. Kept as JP-domestic auxiliary only.
- **No ADR — record in the schema analysis + greppable comments only** (as
  in earlier decisions to defer adding fields for occupations and AI
  proficiency). Here the product commits to a vocabulary base,
  including a permanent license exclusion. The durable "why" of an adoption
  belongs in the decision record.

## Consequences

- Lifting the ADR-0023 deferral no longer reopens source selection: ingestion
  work starts directly at ESCO's SKOS artifacts, and occupation codes ride
  the same pipeline (the conditions for revisiting the field remain unchanged).
- No Lightcast-derived data may enter the repository or any deploy artifact.
- O*NET usage must carry its attribution and trademark obligations.
- Japanese labels require our own translation + curation pipeline — more
  work than adopting a ready-made dictionary, but license-clean for every
  self-hosted deployment.
- ESCO ships no Japanese labels, so Japanese vocabulary quality depends on
  our translation/extraction quality; the in-house dictionary is the
  correction layer.
