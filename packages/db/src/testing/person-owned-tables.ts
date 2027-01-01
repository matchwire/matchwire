/**
 * The tenancy ruling as a map: PERSON-OWNED tables carry NO organization
 * axis at all — a candidate belongs to the shared marketplace, not to a
 * hiring organization. Every other app table must carry a NOT NULL
 * organizations(id) FK, but for the exemptions that the real-database sweep
 * (`capture-layer.integration.test.ts`) names; a new table with no such FK
 * that is neither listed here nor exempt fails that sweep. Keys take the
 * `listSchemaTables()` form (ADR-0225): `public` bare, other schemas
 * `schema.table`; the DB-free fixed-point pin in `schema-tables.test.ts`
 * keeps the spelling from drifting.
 */
export const PERSON_OWNED_TABLES: readonly string[] = [
  "persons",
  "profile_versions",
  "chunks",
  // Pre-account signup ledger (ADR-0120): keyed by the applicant's email —
  // a person-axis handle — and deliberately org-less: no organization
  // exists before the token is consumed (verification precedes
  // persistence), so an organization_id cannot exist by construction.
  "org_signup_requests",
  // In-flight phone verification: keyed by person_id, one active
  // request per person — a candidate-side setting flow with no organization
  // axis by construction.
  "phone_verification_requests",
  "availability_slots",
  // The candidate's calendar connections are personal assets (ADR-0169):
  // person-scoped by design, no organization axis exists for them.
  "person_calendar_connections",
  "candidate_standing_delegations",
  "reply_assist_consents",
  "candidate_private_conditions",
  "condition_compile_residues",
  "suggestion_dismissals",
  "frame_consultation_dismissals",
  "profile_import_sources",
  "candidate_refusals",
  // The person's rejection of an employer exclusion suggestion: the
  // declined org rides `dismissed_org_id` — a person-owned preference, no
  // organization axis.
  "candidate_refusal_suggestion_dismissals",
  "restricted.protected_attributes",
  "candidate_auth_users",
  "notification_preferences",
  // The person's own drafting instruction per moment: keyed by
  // person only — a candidate-side setting with no organization axis.
  "drafting_instructions",
  // matchwire's draft of the person's next reply in a chat: the
  // owner's alone, keyed chat × person — the chat names its company, the row
  // carries no organization axis and no company read joins it.
  "conversation_reply_drafts",
  // matchwire's draft of the person's note for a job they found themselves: the owner's alone,
  // keyed person × job — the job names its
  // company, the row carries no organization axis and no company read joins it.
  "interest_note_drafts",
  // The facts a company asked the person for in a chat: the owner's alone,
  // keyed person × message × section — the chat names its company, the row
  // carries no organization axis and no company read joins it.
  "conversation_asked_facts",
  // The per-person daily SMS attempt counter (ADR-0213): keyed (day, person)
  // only — no organization axis exists for the row.
  "sms_spend_ledger",
  // The per-send receipt of a verification / two-factor code SMS:
  // keyed by person only — no organization axis exists for the row.
  "sms_code_sends",
  "push_subscriptions",
  "push_deliveries",
  // The person-axis webhook endpoint is the person's OWN egress
  // configuration (the push_subscriptions posture): person-scoped by
  // design, no organization axis exists for it.
  "person_webhook_endpoints",
  // Its attempt log follows (the push_deliveries shape): endpoint/delivery
  // refs only, keyed by the endpoint's person — no organization axis.
  "person_webhook_deliveries",
  "email_deliveries",
  // The SMS attempt log follows (the email_deliveries shape): a delivery
  // ref and transport metadata only, keyed by the referenced capture row's
  // person — no organization axis.
  "sms_deliveries",
  // The delivery row belongs to the organization for employer reads. Deduplication still
  // locks at person scope across organizations (ADR-0068).
  "notification_dedupe",
  "availability_signals",
  "verification_annotations",
  "consent_records",
  "disclosure_events",
  "material_consent_records",
  // The person-level disclosure-policy stream: the person is the
  // only axis — a policy answers every future counterpart, so no
  // organization exists for the row (the consent_records posture).
  "disclosure_policy_records",
  // The contact-share ledger: person-owned like consent_records —
  // the grantee organization is the row's OBJECT (an FK column), not an
  // owning organization axis.
  "contact_share_records",
  // Legal-document acceptance capture: the accepting person is the
  // only axis; the documents are deployment-wide, so no organization exists
  // for the row (the consent_records posture).
  "legal_acceptances",
];
