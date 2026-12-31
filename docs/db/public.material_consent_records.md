# public.material_consent_records

## Description

Append-only material consent event stream (ADR-0159) — the per-material counterpart of `consent_records`, same capture discipline (append-only trigger, PII-free, tokens not FKs, organization FK ON DELETE no action) and the same fold grammar: the current state is the pure fold `resolveMaterialConsentState`, latest event per axis wins. Deliberately its OWN stream — the whole-profile `consent_records` grammar stays untouched (ADR-0067 vocabulary is irreversible), and the two folds never mix. Written ONLY by the `material-disclosure.ts` choke verbs (ADR-0101).

## Columns

| Name | Type | Default | Nullable | Children | Parents | Comment |
| ---- | ---- | ------- | -------- | -------- | ------- | ------- |
| id | uuid | gen_random_uuid() | false |  |  |  |
| provenance | text |  | false |  |  | How the event entered the system (`observed` / `provided` / `inferred`). Typed with `@matchwire/schema`'s capture enum so the column and the Zod gate cannot drift. A contract column of the capture layer (ADR-0064): the record of origin is kept even where no reader exists today — it is never dropped as a zero-reader column. |
| occurred_at | timestamp with time zone |  | false |  |  | When the event happened (vs `createdAt` = when it was recorded). |
| created_at | timestamp with time zone | now() | false |  |  |  |
| person_token | uuid |  | false |  |  |  |
| material_id | uuid |  | false |  |  | The material (`profile_import_sources.id`) — deliberately NO FK: the consent history is capture and must survive the material's deletion (and its person's erasure) as a pseudonymous record; a dangling id is the designed post-deletion state, never an error. |
| kind | text |  | false |  |  |  |
| policy | text |  | true |  |  | The set policy (`materialDisclosurePolicySchema`); present iff kind is `policy_set`. |
| grantee_organization_id | uuid |  | true |  | [public.organizations](public.organizations.md) | The granted/withdrawn organization; present iff kind is `company_granted`/`company_withdrawn`. |
| grant_trigger | text |  | true |  |  | WHY the milestone seam's material arm (or the request answer arm) wrote a `company_granted` row (MaterialGrantTrigger). NULL on the person's own shelf grants, withdrawals, policy sets, and continuity-migration rows; never an input to the fold — recorded so every automatic opening carries its reason for the consent-history reads. |
| end_trigger | text |  | true |  |  | WHY a seam-written withdrawal fired (`sharingEndTriggerSchema`): the sharing-end clock closed the pair's material shares. NULL on the person's own explicit acts; never an input to the fold. |

## Constraints

| Name | Type | Definition |
| ---- | ---- | ---------- |
| material_consent_records_end_trigger_check | CHECK | CHECK (((end_trigger IS NULL) OR ((kind = 'company_withdrawn'::text) AND (end_trigger = 'engagement_ended'::text)))) |
| material_consent_records_grant_trigger_check | CHECK | CHECK (((grant_trigger IS NULL) OR ((kind = 'company_granted'::text) AND (grant_trigger = ANY (ARRAY['application'::text, 'mutual_interest'::text, 'scheduling'::text, 'interview_passed'::text, 'request'::text]))))) |
| material_consent_records_grantee_presence_check | CHECK | CHECK (((kind <> 'policy_set'::text) = (grantee_organization_id IS NOT NULL))) |
| material_consent_records_kind_check | CHECK | CHECK ((kind = ANY (ARRAY['policy_set'::text, 'company_granted'::text, 'company_withdrawn'::text]))) |
| material_consent_records_policy_check | CHECK | CHECK (((policy IS NULL) OR (policy = ANY (ARRAY['private'::text, 'on_match'::text, 'on_scheduling'::text, 'on_interview_passed'::text])))) |
| material_consent_records_policy_presence_check | CHECK | CHECK (((kind = 'policy_set'::text) = (policy IS NOT NULL))) |
| material_consent_records_grantee_organization_id_organizations_ | FOREIGN KEY | FOREIGN KEY (grantee_organization_id) REFERENCES organizations(id) |
| material_consent_records_pkey | PRIMARY KEY | PRIMARY KEY (id) |

## Indexes

| Name | Definition |
| ---- | ---------- |
| material_consent_records_pkey | CREATE UNIQUE INDEX material_consent_records_pkey ON public.material_consent_records USING btree (id) |
| material_consent_records_person_token_idx | CREATE INDEX material_consent_records_person_token_idx ON public.material_consent_records USING btree (person_token) |

## Triggers

| Name | Definition |
| ---- | ---------- |
| material_consent_records_forbid_mutation | CREATE TRIGGER material_consent_records_forbid_mutation BEFORE DELETE OR UPDATE ON public.material_consent_records FOR EACH ROW EXECUTE FUNCTION forbid_mutation() |

## Relations

```mermaid
erDiagram

"public.material_consent_records" }o--o| "public.organizations" : ""

"public.material_consent_records" {
  uuid id
  text provenance
  timestamp_with_time_zone occurred_at
  timestamp_with_time_zone created_at
  uuid person_token
  uuid material_id
  text kind
  text policy
  uuid grantee_organization_id FK
  text grant_trigger
  text end_trigger
}
"public.organizations" {
  uuid id
  text name
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  boolean require_staff_two_factor
  timestamp_with_time_zone first_publication_at
  uuid first_publication_job_id
  boolean publication_history_known
  text name_request_stage
  text contact_request_stage
}
```

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
