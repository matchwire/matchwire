# Notifications and usage

What was sent to a person on each channel, and the daily counts of what sending and model calls cost. 

```mermaid
---
config:
  er:
    entityPadding: 8
---
erDiagram
  direction LR
"notification_preferences" }o--|| "persons" : ""
"push_deliveries" }o--|| "push_subscriptions" : ""
"push_subscriptions" }o--|| "persons" : ""
"person_webhook_endpoints" }o--|| "persons" : ""
"person_webhook_deliveries" }o--|| "person_webhook_endpoints" : ""
"sms_spend_ledger" }o--|| "persons" : ""
"phone_verification_requests" }o--|| "persons" : ""
"sms_code_sends" }o--|| "persons" : ""
"email_deliveries" }o..o| "notification_deliveries" : ""
"push_deliveries" }o..o| "notification_deliveries" : ""
"notification_dedupe" }o..o| "persons" : ""
"notification_deliveries" }o..o| "persons" : ""
"person_webhook_deliveries" }o..o| "notification_deliveries" : ""
"sms_deliveries" }o..o| "notification_deliveries" : ""
"persons" {
}
"notification_preferences" {
  person_id persons FK
}
"email_deliveries" {
  notification_delivery_id notification_deliveries
}
"push_deliveries" {
  push_subscription_id push_subscriptions FK
  notification_delivery_id notification_deliveries
}
"push_subscriptions" {
  person_id persons FK
}
"notification_dedupe" {
  recipient_token persons PK
  kind text PK
  channel text PK
  dedupe_key text PK
}
"notification_deliveries" {
  occurred_at timestamptz PK
  recipient_token persons
  subject_ref by_subject_kind
  organization_id organizations FK
  job_id jobs
  seat_job_id jobs
  seat_agreement_id agreements
}
"email_suppressions" {
}
"person_webhook_endpoints" {
  person_id persons FK
  registered_client_id candidate_auth_oauth_clients
}
"person_webhook_deliveries" {
  endpoint_id person_webhook_endpoints FK
  notification_delivery_id notification_deliveries
}
"llm_spend_ledger" {
}
"sms_spend_ledger" {
  person_id persons FK
}
"phone_verification_requests" {
  person_id persons FK
}
"sms_deliveries" {
  notification_delivery_id notification_deliveries
}
"sms_code_sends" {
  person_id persons FK
}
```

Solid line: foreign key. Dotted line, or a row that names a table without `FK`: a reference the database does not enforce.
[How to read the diagrams](README.md) · [All diagrams](README.md#diagrams)

## Tables

| Name | Columns | Comment | Type |
| ---- | ------- | ------- | ---- |
| [public.persons](public.persons.md) | 16 | A human. The single owner of PII (name/email/resume). `subjectToken` is the ONLY handle the append-only capture layer may use — deliberately distinct from `id` so erasing the person destroys the token↔person mapping and capture rows become unlinkable pseudonymous events (see `deletePerson`). | BASE TABLE |
| [public.notification_preferences](public.notification_preferences.md) | 6 | A person's kind×channel notification preference override uses one row per explicit departure from `NOTIFICATION_PREFERENCE_DEFAULTS` — absence of a row MEANS the default, so default changes take effect without a migration while explicit user choices survive them. `kind` can also be the key of a settings line that a loaded module added, and its default is on for email and push. MUTABLE preference, NOT capture (the `subscriptions` posture, ADR-0068): it dies with its owner (`person_id` ON DELETE CASCADE). `kind`/`channel` are text columns checked at the ONE write choke point `setNotificationPreference` (`notification-preferences.ts`, ADR-0101). | BASE TABLE |
| [public.email_deliveries](public.email_deliveries.md) | 9 | One notification-email delivery attempt log (ADR-0106 discipline): MUTABLE operational state, deliberately NOT capture — the exposure fact is the `notification_deliveries` row it references. Deliberately stores NO address and NO body (render-at-send, ADR-0068): the worker re-resolves the recipient's verified sign-in address at dispatch time. The UNIQUE `notification_delivery_id` is the idempotency anchor: re-publishes and the digest cron's re-scans collapse onto one attempt row per event. No feature reads `message_id` and `smtp_response`: an operator does, when an accepted mail did not arrive, and an erasure sets both to NULL (ADR-0092). | BASE TABLE |
| [public.push_deliveries](public.push_deliveries.md) | 8 | One Web Push delivery attempt log is mutable operational state, NOT capture (the `email_deliveries` posture). One row per subscription × notification event — the UNIQUE pair is the idempotency anchor. Dies with its subscription (CASCADE): a removed browser takes its attempt residue with it. | BASE TABLE |
| [public.push_subscriptions](public.push_subscriptions.md) | 10 | One browser's Web Push subscription is mutable, erasable device registration (the `subscriptions` posture, ADR-0068) — it dies with its person (CASCADE). `endpoint` is globally UNIQUE (one browser = one endpoint; re-registering upserts, never duplicates). `p256dh`/`auth` are the browser-minted encryption keys the Web Push protocol requires — they grant delivery-to-this-browser only, no inbound authority. `disabled_at` is the dead-subscription mark: set immediately on a protocol-definitive 410/404 (no counter — Web Push expiry is definitive, unlike ambiguous HTTP endpoints, ADR-0106) and cleared by re-registration. Written ONLY through `push-subscriptions.ts` + the delivery outcome module (`CHOKE_WRITE_PROTECTION`). | BASE TABLE |
| [public.notification_dedupe](public.notification_dedupe.md) | 5 | The notification dedupe lock ledger has one narrow row per `(recipient, kind, channel, dedupe_key)` — the composite PK is the global UNIQUE that `notification_deliveries` lost when it became a partitioned parent (a parent UNIQUE must include the partition key, which would weaken ADR-0068's "same key delivers once, regardless of time" to month scope). `publishNotification` INSERTs here `onConflictDoNothing` in the SAME transaction as the delivery row; a lost race rolls the whole publish back (`DeduplicatedError`). NOT capture (no occurred_at/provenance — a lock, not a domain event), but append-only via `forbid_mutation`: a deleted lock row would re-deliver a duplicate. | BASE TABLE |
| [public.notification_deliveries](public.notification_deliveries.md) | 15 | Append-only, PII-free delivery log — a kind of impression: one row per recipient × channel send decision, written by the single choke point `publishNotification` BEFORE the channel dispatches (row-first, at-least-once). Deliberately has NO payload/body column — the absence is the lock: refs and tokens only, content is rendered at read time through the disclosure gate, so consent withdrawal retro-hides content and rows survive `deletePerson` as unlinkable pseudonymous events. A sibling of `impressions`, never a replacement.<br /><br />Org-attributed capture: `organization_id` is the organization the notification BELONGS to (the employer side of the event — the same value the disclosure gate reads as the viewer), never the recipient's own membership, because a candidate recipient belongs to no organization. It is what an employer-face read narrows by; the recipient axis stays `recipient_token`. The dedupe ledger deliberately does NOT follow — its lock is service-global (ADR-0068). | BASE TABLE |
| [public.email_suppressions](public.email_suppressions.md) | 6 | Provider-reported delivery suppression ledger (ADR-0124): one row per (address-hash, reason), service-global like `email_deliveries`. Stores ONLY the SHA-256 hex of the normalized (lowercased+trimmed) address — never the raw email — so the row survives person erasure (`pseudonymous_survivor`) and keeps protecting sender reputation after the person is gone. `last_event_at` tracks the newest provider event; Svix-style at-least-once redelivery collapses onto the UNIQUE anchor. Written ONLY through `email-suppression.ts` (`CHOKE_WRITE_PROTECTION`). | BASE TABLE |
| [public.person_webhook_endpoints](public.person_webhook_endpoints.md) | 11 | A PERSON's outbound-webhook endpoint: mutable egress configuration (the `subscriptions` posture, NOT capture) owned by the candidate themselves — where to POST signed thin events about their OWN notifications. The person-axis mirror of `webhook_endpoints` (ADR-0106 discipline): the signing `secret` is server-generated (`mw_whsec_*`), stored RETRIEVABLE (HMAC signing needs the plaintext on every send; the secret grants NO inbound authority) and surfaced show-once by the create/rotate choke points only. The owner is the `person_id` FK itself (CASCADE — the endpoint dies with its person, the `push_subscriptions` shape; no pseudonymous creator column, unlike the job-axis table whose creator may be erased independently of the org-owned row). Identified by its URL within the person: the same URL on ANOTHER person is a different subscription and stays allowed. Written ONLY by `person-webhook-endpoints.ts` (CRUD) and `person-webhook-delivery.ts` (the breaker's `consecutive_failures` / `auto_disabled_at`) — the registry's two owners (`CHOKE_WRITE_PROTECTION`). | BASE TABLE |
| [public.person_webhook_deliveries](public.person_webhook_deliveries.md) | 10 | One PERSON-axis webhook delivery attempt log (ADR-0106 discipline): the `webhook_deliveries` mirror without the organization axis — a person's endpoints have no organization scope, and the worker loads context by the row's own unguessable id + joins. MUTABLE operational state, deliberately NOT capture — the exposure fact is the `notification_deliveries` row it references; this row tracks the at-least-once HTTP attempt lifecycle (status/attempts/last error). The UNIQUE `(endpoint_id, notification_delivery_id)` pair is the idempotency anchor: re-publishes and re-enqueues collapse onto one row per endpoint × event. Written ONLY through the fan-out channel and the worker-side outcome module (`CHOKE_WRITE_PROTECTION`). | BASE TABLE |
| [public.llm_spend_ledger](public.llm_spend_ledger.md) | 5 | The service-wide daily LLM spend ledger (ADR-0199): one row per (day × lane), counting measured LLM ATTEMPTS after the fact — successes and failures alike. Observation only: nothing reads it to stop a run; the `lane` axis attributes the spend. `day` is the day LABEL `llmBudgetDay` derives (07:00 JST boundary = 22:00 UTC), not the calendar date of the write instant.<br /><br />MUTABLE operational counter — never capture, and no person data anywhere: the ledger is an internal operating-cost counter, never a customer-facing quota (ADR-0133's billing boundary stays untouched). Consumed by atomic increment (`onConflictDoUpdate` on the pair — concurrent runs race here and both land on the same row; the truth lives in the constraint).<br /><br />Writes go ONLY through `packages/db/src/llm-spend-ledger.ts` (ADR-0101 registration). | BASE TABLE |
| [public.sms_spend_ledger](public.sms_spend_ledger.md) | 5 | The per-person daily SMS send-attempt ledger (ADR-0213): one row per (day × person), counting send ATTEMPTS — successes and failures alike, because a failed attempt still bills at the provider. `day` is the SAME day label the LLM spend ledger keys on (`llmBudgetDay`, 07:00 JST boundary = 22:00 UTC): one clock for every daily cost ledger. Deliberately free of destination numbers and message bodies — the (day, person) pair is the whole story, so the toll-fraud guardrail adds zero PII.<br /><br />MUTABLE operational counter — never capture. Person-owned: rows die with their person (`ON DELETE CASCADE`). Consumed by atomic increment (`onConflictDoUpdate` on the pair — concurrent sends race here and both land on the same row; the truth lives in the constraint).<br /><br />Writes go ONLY through `packages/db/src/sms-spend-ledger.ts` (ADR-0101 registration). | BASE TABLE |
| [public.phone_verification_requests](public.phone_verification_requests.md) | 11 | In-flight phone verification — the ONE place an unverified number may exist (`persons.phone` only ever holds verified values, D-008). One ACTIVE request per person (partial unique); a re-start replaces the pending row in place (new code, new expiry) instead of stacking. Codes are stored as sha256(`${id}:${code}`) only — the plaintext code never lands (ADR-0213: generation, expiry and attempt caps belong to this feature). Consumed/expired rows are transient pre-verification PII, deleted by the daily purge (`purgeExpiredPhoneVerifications`) — the ADR-0114 capture carve-out, same as `org_signup_requests`. | BASE TABLE |
| [public.sms_deliveries](public.sms_deliveries.md) | 11 | One notification-SMS delivery attempt log (ADR-0106 discipline, the `email_deliveries` posture verbatim): MUTABLE operational state, deliberately NOT capture — the exposure fact is the `notification_deliveries` row it references. Deliberately stores NO phone number and NO body (render-at-send; this layer never holds a number, ADR-0213): the worker re-resolves the recipient's verified contact-use number at dispatch time. The UNIQUE `notification_delivery_id` is the idempotency anchor: re-publishes collapse onto one attempt row per event. No feature reads `provider_status`, `provider_error_code` and `provider_status_at`: an operator does, when an accepted SMS did not arrive (ADR-0092). | BASE TABLE |
| [public.sms_code_sends](public.sms_code_sends.md) | 9 | One code-carrying SMS send — a phone-verification code or a two-factor code — keyed by the provider's message id so the delivery-status callback can leave the carrier's verdict beside the person and the purpose. These sends have no `sms_deliveries` row (no notification event stands behind them), and the rows that requested them are short-lived — the verification request is deleted on cancel, restart or purge, and better-auth rewrites its OTP row per send — so the receipt lives here and outlives the code it belonged to. MUTABLE operational state, never capture. Person-owned: rows die with their person (`ON DELETE CASCADE`); there is no time-based purge. Deliberately stores NO phone number, NO body and NO code (ADR-0213): (person, purpose, sid, verdict) is the whole row. Inserted only by `sms-code-sends.ts`, with the provider's message id; `provider_status`, `provider_error_code` and `provider_status_at` are written only by `sms-delivery.ts`'s `recordSmsProviderStatus`. The four provider columns carry the same names, types and meaning as on `sms_deliveries`, so the receiver's ONE write treats both ledgers alike. No feature reads `purpose` and the three status columns: an operator does, when an accepted code did not arrive, and `purpose` says which code the row is about (ADR-0092). | BASE TABLE |

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
