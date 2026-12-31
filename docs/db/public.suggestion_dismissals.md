# public.suggestion_dismissals

## Description

Candidate suggestion responses: "No" and "Later" records stop the suggestion engine from re-showing the same ask, and "written" records that the fact was written (the answers' history, read by the decision log). The posture shared with `frame_consultation_dismissals` and `candidate_refusal_suggestion_dismissals`: only the person's answer lands (the suggestions themselves are never persisted — read-time evaluation); a MUTABLE, ERASABLE preference, deliberately NOT capture (no append-only trigger); dying with its person (`person_id` CASCADEs — the `subscriptions` posture, ADR-0068 reasoning). What is this table's own: the key is (person, rule_key, source_ref, kind) with no unique, so rows accumulate — one per answer, a re-answer to the same ask included. Every suggestion is one FACT the person can add, and `source_ref` is that fact's own identifier — the empty section's id or `proficiency:<normalized skill>` — never the assessment's time, posting or chat message, so the reader takes the person's whole history in (dismissed_at, id) order and folds it latest per `source_ref`: `kind='none'` suppresses that fact for good, however many postings record it or companies ask for it again (a NEW fact — another skill, another section — surfaces on its own), `kind='later'` snoozes it for `SUGGESTION_SNOOZE_DAYS` from `dismissed_at`, which is the snooze's origin and has readers here and on the MCP surface. Rows keyed on a shape no live fact spells (a retired rule, an older key grammar) match nothing and stay as dead data. The un-LIMITed read is bound by the number of answers the person has given: the web action's form carries the `ruleKey` and `sourceRef` of the card it was shown, and `dismiss_suggestion` asks the client for the pair `list_candidate_suggestions` returned (shape-validated, not cross-checked against the listing), so growth is bounded by card showings on the web and by the client's dismiss calls on the MCP surface — and a LIMIT would be unsafe, because cutting to the newest N drops an older fact's `none` answer out of the fold and re-surfaces it. Written ONLY by the `candidate-suggestions.ts` choke point (ADR-0101 registry).

## Columns

| Name | Type | Default | Nullable | Children | Parents | Comment |
| ---- | ---- | ------- | -------- | -------- | ------- | ------- |
| id | uuid | gen_random_uuid() | false |  |  |  |
| person_id | uuid |  | false |  | [public.persons](public.persons.md) |  |
| rule_key | text |  | false |  |  | The kind of fact the suggestion asked for (`suggestionRuleKeySchema` at the choke point; text, never a PG enum). Derivable from `source_ref`'s shape; kept as the card's own spelling. |
| source_ref | text |  | false |  |  | The suggestion's dismissal match key: the fact's own identifier — a section id (`work`, `skills`, `desiredSalary`, `desiredLocations`, `basics`, `languages`, `education`, `certificates`) or `proficiency:\<normalized skill\>`. A row keyed on a grammar no live fact spells any more (a `question:\<messageId\>` key of the per-message era among them) matches nothing and is dead data. |
| kind | text |  | false |  |  | `"none"` = no (permanent for the fact) / `"later"` = later (snooze) — the person's two answers; `"written"` = the coordinator's record that the fact was written: appended by the profile save — the seat's inline line rides the same save — when a standing fact settles. `written` is TRANSPARENT to the read's latest-per-`source_ref` fold: it never suppresses the fact — the section's own emptiness decides — and never displaces the answer under it, so a `none` answer stays permanent even after the fact was written and the section blanked again. Every row is one line of the person's decision history (the `fact` arm of `listDecidedRecordsPage`). |
| dismissed_at | timestamp with time zone | now() | false |  |  |  |

## Constraints

| Name | Type | Definition |
| ---- | ---- | ---------- |
| suggestion_dismissals_person_id_persons_id_fk | FOREIGN KEY | FOREIGN KEY (person_id) REFERENCES persons(id) ON DELETE CASCADE |
| suggestion_dismissals_pkey | PRIMARY KEY | PRIMARY KEY (id) |

## Indexes

| Name | Definition |
| ---- | ---------- |
| suggestion_dismissals_pkey | CREATE UNIQUE INDEX suggestion_dismissals_pkey ON public.suggestion_dismissals USING btree (id) |
| suggestion_dismissals_person_idx | CREATE INDEX suggestion_dismissals_person_idx ON public.suggestion_dismissals USING btree (person_id) |

## Relations

```mermaid
erDiagram

"public.suggestion_dismissals" }o--|| "public.persons" : ""

"public.suggestion_dismissals" {
  uuid id
  uuid person_id FK
  text rule_key
  text source_ref
  text kind
  timestamp_with_time_zone dismissed_at
}
"public.persons" {
  uuid id
  uuid subject_token
  text name
  text email
  jsonb resume
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  text time_zone
  timestamp_with_time_zone onboarded_at
  text locale
  text avatar_ref
  text avatar_display_ref
  integer interview_lead_time_value
  text interview_lead_time_unit
  text phone
  boolean phone_contact_use
}
```

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
