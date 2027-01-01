# matchwire

## Viewpoints

| Name | Description |
| ---- | ----------- |
| [Identity and access](viewpoint-identity-and-access.md) | Who is signed in, which organization they act for, and what that lets them do. Two separate auth stacks (staff and candidate) plus the machine seam: API credentials carry the same organization + viewer identity.<br /> |
| [Organizations and jobs](viewpoint-organizations-and-jobs.md) | The employer side of the marketplace: the organization, the job it posts, the brief behind that job, and the in-organization feed.<br /> |
| [Candidate profile](viewpoint-candidate-profile.md) | The person and everything they own about themselves — versioned profile, declared availability, calendar connections, verified claims, and the restricted-schema table that holds protected attributes.<br /> |
| [Matching and candidacy](viewpoint-matching-and-candidacy.md) | From exposure to a decision: what was shown, what drew interest, and the candidacy that carries a person through a job's pipeline.<br /> |
| [Talent pools](viewpoint-conversation.md) | The pools an employer keeps. |
| [Evaluation and interviews](viewpoint-evaluation-and-interviews.md) | Asking a colleague to evaluate a candidate — against the job's own evaluation form — and the scheduling seam that turns availability into a confirmed interview.<br /> |
| [Messaging and notifications](viewpoint-messaging-and-notifications.md) | Threads people read, and every channel the system reaches them through.<br /> |
| [Consent, disclosure, delegation and ledgers](viewpoint-consent-and-delegation.md) | The governance spine: what a person consented to, what was disclosed to whom, what an agent did on its own, and the operating ledgers that bound what the system spends on its behalf.<br /> |
| [Search index and vocabulary](viewpoint-search-and-vocabulary.md) | Retrieval-side state: per-section embeddings and the shared vocabularies that typeaheads and normalization read.<br /> |

## Tables

| Name | Columns | Comment | Type |
| ---- | ------- | ------- | ---- |
| [public.organizations](public.organizations.md) | 10 | An employer organization — one hiring company in the shared marketplace, not an isolation boundary. | BASE TABLE |
| [public.jobs](public.jobs.md) | 10 | A company's job posting — the anchor the employer side hangs off: requisitions, briefs, staff assignments, target pools, assessments, fit reports and interview slots (through the candidacy) all key on it. `posting` holds the canonical advertised contract, snapshotted per edit into `job_versions` — the record an Employment Security Act accurate-representation dispute is settled against. Two orthogonal visibility axes and no status column: `published_at` decides whether the market sees the posting at all (ADR-0082) and `assignee_only` decides which staff do (ADR-0149), while hiring state belongs to the ADR-0066 requisition lifecycle. The organization's private side — the registered conditions matching runs on (`job_conditions`) and the brief its own agent talks from (`job_briefs`) — is physically elsewhere by construction; this row is the published face. Mutable, erasable business data, deliberately NOT capture; erasure posture `no_person_data`. | BASE TABLE |
| [public.chunks](public.chunks.md) | 10 | Per-section embeddings for retrieval. Polymorphic owner: `ownerId` points at a person or a job per `ownerType` (no FK — two possible targets). | BASE TABLE |
| [public.persons](public.persons.md) | 16 | A human. The single owner of PII (name/email/resume). `subjectToken` is the ONLY handle the append-only capture layer may use — deliberately distinct from `id` so erasing the person destroys the token↔person mapping and capture rows become unlinkable pseudonymous events (see `deletePerson`). | BASE TABLE |
| [public.profile_versions](public.profile_versions.md) | 5 | Full resume snapshots, one row per version. PII-bearing, so it lives under the person: append-only by write discipline (no `updatedAt`) but DELETABLE — erasure follows the person (ON DELETE CASCADE), unlike the capture layer. | BASE TABLE |
| [public.interests](public.interests.md) | 12 | Bidirectional intent, negatives first-class. `kind` values: interested / saved / not_interested / dismissed / withdrawn (seeker-initiated withdrawal) / declined (hirer-initiated decline). | BASE TABLE |
| [public.availability_signals](public.availability_signals.md) | 7 | Availability is distinct from interest. `kind` e.g. actively_looking / open_to_move / open_to_side_job / not_looking. | BASE TABLE |
| [public.match_outcomes](public.match_outcomes.md) | 10 | The reciprocal learning label: one row per outcome of an organization × job × pseudonymous person, `kind` e.g. mutual_interest / agreed / hired / withdrawn / declined, with the additive `detail` bag. Three writers — `interests.ts` (`mutual_interest`, once both sides have shown interest on a job), `agreements.ts` (`mutual_interest` on the agreement seat, when the person answers interested to terms independent of any posting) and the candidacy state machine in `candidacies.ts` (via `CANDIDACY_CAPTURE_MAP`) — and six readers: `interests.ts` itself (the existing-row check before it writes), analytics, the employer report, the material-disclosure gate, the RAG learned-train fold and, in EE, the credit ledger, all of which project only the label columns.<br /><br />The two utility columns were dropped together with the eval contract that named them: matchwire's LLM exchanges or adjusts no terms on behalf of the parties (ADR-0046), so there is no outcome to simulate or score (ADR-0064 Consequences). | BASE TABLE |
| [public.verification_annotations](public.verification_annotations.md) | 12 | Verification is orthogonal to provenance: 0..n annotations per claim. State transitions append rows rather than mutating prior annotations. `claimPath` points into the profile; the canonical schema owns its grammar. | BASE TABLE |
| [restricted.protected_attributes](restricted.protected_attributes.md) | 6 | The protected-attribute compartment (ADR-0064 boundary only): a dedicated Postgres schema so the isolation is structural — nothing in `public` joins it. Kept as the vessel the legal line needs (product canon §4), values still empty. The only intended WRITER is the person's own consent-backed self-declaration through one future choke function in this package (UI and MCP with the same scope; the person's connected AI is the person's means), each row citing the authorizing `consent_records.id` in `consent_ref`; the coordinator never infers or proxies a value. No row-level READER in `public` exists or ever will — protected attributes enter no matching, ordering, disclosure or summary; the only row readers are the person (view, correct, withdraw — the same choke function) and erasure (ON DELETE CASCADE from `persons`), and a fairness audit reads aggregates only, never a row. NOT append-only because the person may correct or withdraw. Collection is regulation-asymmetric per `kind`: in Japan gender and nationality are ordinary PII, while the APPI Art. 20(2) categories need explicit opt-in consent. | BASE TABLE |
| [public.consent_records](public.consent_records.md) | 10 | Append-only consent event stream (never a mutable flag): a grant or a withdrawal per `(person_token, grantee_organization_id)`; the current state is the pure fold `resolveConsentState` (GDPR Art. 7 demonstrable consent). `level` is required-iff-`granted` at the Zod boundary; the column stays loose. No FK to `persons` (erasure unlinkability, ADR-0064 posture). | BASE TABLE |
| [public.disclosure_events](public.disclosure_events.md) | 8 | Append-only record of every disclosure of one of the person's materials to a specific organization across the organization boundary (`material_id` + `material_action`: opened / viewed / downloaded — ADR-0159). This is not an impression: impressions capture per-item ranking exposure for learning; this captures a boundary crossing for the person's own accountability trail ("which company opened what, when"). Whole-profile crossings are gated by `canDisclose` over `consent_records` and write no row here — the consent stream is their record; same-organization reads are not logged. The grantee is the only party recorded: no accessor identity, no level/basis columns (every row is a `full`-level consent-based disclosure by construction). | BASE TABLE |
| [public.messages](public.messages.md) | 7 | A message. `body` is the author's own content — PII-bearing free text — so `sender_person_id` is a CASCADE FK: erasure deletes the author's messages (there is no canonical source to re-render a chat message from, unlike `notification_deliveries`). Total order = `(created_at, id)` ascending. Written only through the `postMessage` choke point. | BASE TABLE |
| [public.thread_participants](public.thread_participants.md) | 6 | A person's membership of a thread. `person_id` is a real FK ON DELETE CASCADE: a participant row must die with its person — tokens survive erasure by design, which is exactly wrong for the erasable content class. | BASE TABLE |
| [public.threads](public.threads.md) | 7 | The ONE chat between a candidate and a company. A job is a topic inside it: every mutual interest between the pair changes the topic, and the earlier topics stay readable as history in `thread_topics`. `subject_kind` / `subject_ref` are the COPY of the current topic — the `thread_topics` row with the greatest `(opened_at, id)` — kept so every reader of "the job this chat is about" reads one column pair; the messaging seam is the only writer of both, in one transaction. A subjectless thread is a free-standing conversation (both NULL, the CHECK below). Single-organization in Stage1 (internal marketplace); cross-organization scouts (Stage2) ride the disclosure gate seam without a shape change. | BASE TABLE |
| [public.job_versions](public.job_versions.md) | 6 | Full posting snapshots, one row per version: the append-only history of ADVERTISED working conditions — exactly the record that Employment Security Act accurate-representation disputes need — and the optimistic-concurrency token for saves. Mirrors `profile_versions`: append-only by write discipline (no `updatedAt`) but DELETABLE — erasure follows the job (ON DELETE CASCADE), unlike the capture layer. | BASE TABLE |
| [public.candidacies](public.candidacies.md) | 10 | One person's pursuit of one seat (ADR-0066 candidacy contract) — MUTABLE current-state written ONLY by the `ensureCandidacyCore`/`transitionCandidacy` choke points. Carries no PII itself; `person_id` is a real FK ON DELETE CASCADE so the candidacy joins the person-erasure sweep (its append-only history in `candidacy_transitions` survives, as capture must). | BASE TABLE |
| [public.requisitions](public.requisitions.md) | 7 | A seat lifecycle per job OR per agreement (ADR-0066 requisition contract): one IMPLICIT `open` seat per job or per agreed terms, auto-ensured by `ensureCandidacyCore` when the first record opens (ADR-0089, ADR-0229). The seat points at exactly one of the two (`requisitions_seat_check`); `UNIQUE(organization_id, job_id)` and the partial `(organization_id, agreement_id)` unique are the two locks, and the explicit lifecycle (`transitionRequisition`) moves `state` over the job seat's row. The seat carries no headcount and no visibility — the canon defines neither. | BASE TABLE |
| [public.interview_slots](public.interview_slots.md) | 24 | Interview scheduling state per candidacy — the ONE parent: the selection record the employer's first proposal on the mutual pair opened (ADR-0089). Employer-proposed slots plus at most ONE UNDECIDED confirmed slot per candidacy — past confirmed slots with a recorded employer verdict remain as the interviews' record (the partial unique). MUTABLE, ERASABLE operational state — deliberately NOT capture (no `forbid_mutation` trigger): scheduling is coordination, not fact-of-record; the funnel facts live in `candidacy_transitions`. The candidacy FK CASCADEs, so slots ride the person's erasure through it. Written ONLY by the registry's two owners: the `interview-slots.ts` choke points (propose / confirm / cancel / repropose) and `candidacies.ts` (the `passed` verdict stamp). | BASE TABLE |
| [public.thread_workstates](public.thread_workstates.md) | 7 | The employer team's shared working state on a thread contains a status (unhandled / in progress / done — `THREAD_WORK_STATUSES`, a plain latest-wins enum, NOT an ADR-0066 machine) and an optional assignee. Keyed by THREAD, not (thread, person): team-shared queue state, never personal read markers — absent row ⇔ `open` + unassigned (zero-fill in reads). MUTABLE, ERASABLE operational preference, deliberately NOT capture (ADR-0064): the thread CASCADE sweeps the row with its conversation, and erasing the assignee SET NULLs the assignment while the status survives. Written ONLY by `saveThreadWorkstate`; candidates never read it because the candidate inbox has no join to this table. | BASE TABLE |
| [public.org_memberships](public.org_memberships.md) | 7 | Org membership (ADR-0091): which persons form the organization's team, and with which role — `admin` / `member` / `evaluator`, the three values of `ORG_MEMBER_ROLES` in `packages/schema/src/org-membership.ts` (ADR-0091, ADR-0181; the Zod enum at the choke points is the only validator, no PG enum type). One membership per person (`UNIQUE(organization_id, person_id)`); role changes are in-place updates, removal is DELETE — mutable relation, deliberately NOT capture (the `subscriptions` reasoning, ADR-0068): the person FK CASCADE sweeps the membership on erasure, and role-change history is an EE audit concern. | BASE TABLE |
| [public.talent_pool_members](public.talent_pool_members.md) | 6 | A person's membership of a pool. `person_id` is a real foreign key with DELETE CASCADE because this is mutable working state, not capture: erasure removes the person from every pool structurally. `source` is the provenance seat (`manual` is the whole vocabulary today — additive-only, validated at the choke points); the organization-leading unique is the idempotency lock — a re-add is a no-op, never a duplicate. | BASE TABLE |
| [public.talent_pools](public.talent_pools.md) | 7 | A named, organization-scoped collection of the organization's candidates. `kind` is derived by the choke points (`talent-pools.ts`): `target` vs `pool` from whether a `job_id` is set, `watchlist` by its own arm — `talentPoolKindSchema` is the contract-side vocabulary (text column, never a PG enum — ADR-0091 posture). The CHECKs make the shape total: a `target` pool is exactly a job-anchored one, and the watchlist never carries an auto-add rule. At most ONE watchlist per organization (a partial unique index) — ★ always has exactly one destination. | BASE TABLE |
| [public.candidate_evaluations](public.candidate_evaluations.md) | 7 | Organization-level per-candidate evaluation: one grade axis (S/A/B) and one short note as mutable, erasable working state — the `talent_pools` posture, deliberately NOT capture. `person_id` is a real FK ON DELETE CASCADE: erasure removes the evaluation row structurally (comment free text must die with the person, ADR-0069). ONE evaluation per (organization, person) — person-level triage, never per-pool/per-job. The grade CHECK locks the stored rungs; the vocabulary itself stays a text column validated by Zod (ADR-0091 posture). | BASE TABLE |
| [public.employments](public.employments.md) | 12 | One row per tenure with an organization (ADR-0066). When staff record a hire, `transitionCandidacy` can end the previous tenure and insert the new one in a single transaction. The partial unique index permits only one active tenure per person and organization. Deleting the person erases their tenures. Transition history and the hired outcome record the event. | BASE TABLE |
| [public.trusted_issuers](public.trusted_issuers.md) | 6 | The organization-scoped issuer trust registry records which external VC issuers this organization trusts, and at which level. MUTABLE organization preference (the `subscriptions` posture, NOT capture), no person data. Deny-by-default: `verifyExternalCredential` promotes a credential ONLY when its issuer is listed here, and never fetches from an unregistered origin. Curated by the organization's `admin` (the role gate inside the two choke functions) on a future organization settings surface — web and its MCP mirror, the same scope for staff and their connected AI — which ships in the same change as the presentation tool for the person's AI, once the product canon names a scene for external credentials. Today neither surface exists: nothing in production registers an issuer or presents a credential, so no row can arrive and the feature is structurally off by design (ADR-0096). Written ONLY through `packages/db/src/trusted-issuers.ts` (upsert/remove, choke-write registered); any future surface, operator script included, goes through those two functions. | BASE TABLE |
| [public.candidate_auth_accounts](public.candidate_auth_accounts.md) | 13 | The sign-in methods of a candidate account: the password hash for the email/password provider, and the account id at each linked OAuth provider. Every write stores null in the token, expiry and scope columns, because the product never calls a sign-in provider again (ADR-0098). The columns stay because the auth library requires them. | BASE TABLE |
| [public.candidate_auth_sessions](public.candidate_auth_sessions.md) | 9 | Live candidate sign-in sessions — one row per issued session token. | BASE TABLE |
| [public.candidate_auth_users](public.candidate_auth_users.md) | 9 | The candidate realm's account row — one per signed-up candidate, linked to its `persons` anchor by `person_id`. Every other table in this block hangs off it. | BASE TABLE |
| [public.candidate_auth_verifications](public.candidate_auth_verifications.md) | 6 | Short-lived candidate verification tokens (email verification, password reset), addressed by `identifier` rather than by user — the row precedes, or outlives, the account it speaks for. | BASE TABLE |
| [public.org_staff_invitations](public.org_staff_invitations.md) | 11 | Staff-account invitations are one of the two account-issuance paths (plus `bootstrap-admin`); the other is JIT provisioning through a organization's verified IdP (`staff_auth_sso_providers`). `token_hash` is the sha256 the acceptance lookup matches; `token_sealed` keeps the same token sealed (AES-256-GCM under a key derived from the staff realm's secret, ADR-0245) so an admin can copy the SAME invitation URL for as long as the invitation is valid — NULL when the row was written without a sealer or once accepted. Acceptance resolves the person, grants the membership, and consumes the row. Writes go through the `@matchwire/db` choke points `createStaffInvitation` / `acceptStaffInvitation` — never insert directly. | BASE TABLE |
| [public.staff_auth_accounts](public.staff_auth_accounts.md) | 13 | The sign-in methods of a staff account: the password hash for the email/password provider, and the account id at each linked provider. The candidate table's shape verbatim, with the same null token columns — the two realms never share a row. | BASE TABLE |
| [public.staff_auth_passkeys](public.staff_auth_passkeys.md) | 11 | passkey plugin table (WebAuthn credentials; property names are the plugin's). | BASE TABLE |
| [public.staff_auth_sessions](public.staff_auth_sessions.md) | 10 | Live staff sign-in sessions — one row per issued session token. Sessions born of a tenant-IdP SSO callback are marked by `sso_provider_id` and satisfy the organization's two-factor gate on the IdP's behalf. | BASE TABLE |
| [public.staff_auth_two_factors](public.staff_auth_two_factors.md) | 7 | twoFactor plugin table (TOTP secret + encrypted backup codes + lockout). | BASE TABLE |
| [public.staff_auth_users](public.staff_auth_users.md) | 11 | The staff realm's account row — one per company user. Unlike its candidate twin it carries two anchors: the `persons` identity and the `organizations` seat the user acts for, so the organization is known from the session alone. | BASE TABLE |
| [public.staff_auth_verifications](public.staff_auth_verifications.md) | 6 | Short-lived staff verification tokens (email verification, password reset), addressed by `identifier` rather than by user — invitation acceptance mints one before any staff account exists to point at. | BASE TABLE |
| [public.evaluation_request_items](public.evaluation_request_items.md) | 9 | One requested candidate of an `evaluation_requests` row — the (request, person) pair the evaluator is being asked to grade, and THE home of that evaluation (the request's seat × evaluator × candidate): the overall grade, the seat's aspects as graded (a job's form, as text snapshots — the form's later edits never reach a saved row; the agreed terms declare none), the comment, and `evaluated_at` (first save). A request completes when every item carries `evaluated_at`; the organization-level `candidate_evaluations` row is a separate quick grade and never completes a request. Unique per pair, and the item dies with either its request or the candidate. | BASE TABLE |
| [public.evaluation_requests](public.evaluation_requests.md) | 13 | Evaluation request: requester → evaluator × candidate set × the request's seat (a job, or the agreed terms) — the BizReach Assist mode request workflow. MUTABLE, ERASABLE working state (the `candidate_evaluations` posture): every person axis is a real FK ON DELETE CASCADE — the request dies with its requester or evaluator, an item with its candidate — no append-only trigger, never capture. There is deliberately NO status column: status derives at read time from `canceled_at` plus the items' current evaluation state (`resolveEvaluationRequestStatus`), honest regardless of grading path. Writes go ONLY through `packages/db/src/evaluation-requests.ts` (ADR-0101 registration). | BASE TABLE |
| [public.occupations](public.occupations.md) | 14 | Record the model with each embedding. Similarity comparisons are meaningful only within one model's vector space. | BASE TABLE |
| [public.availability_slots](public.availability_slots.md) | 6 | The candidate's available times use real date-time availability slots. Organization-wide (one list per person, shared across every job/company), person-OWNED and erasable — deliberately NOT capture (no `forbid_mutation` trigger; rows are only ever added and hard-DELETEd, so no `updated_at`). Contents are NEVER disclosed to the counterpart: they are only the candidate side's response and filtering material. Written by the `availability-slots.ts` choke point (ADR-0101); `person_id` CASCADEs so the slots join the person-erasure sweep. The weekday×time recurring-pattern design is abolished — every row is a real instant interval. | BASE TABLE |
| [public.candidate_standing_delegations](public.candidate_standing_delegations.md) | 4 | A candidate can delegate slot answers to the coordinator. Keep one setting per person and verb. A connected agent acts through its own authorization (ADR-0109). | BASE TABLE |
| [public.delegation_consumptions](public.delegation_consumptions.md) | 10 | The coordinator can answer a slot without a tap from the candidate, so the answer must fail if the same transaction cannot record who acted. Keep identifying details out of the receipt. The slot records the actual answer (ADR-0109). | BASE TABLE |
| [public.agent_activity_events](public.agent_activity_events.md) | 8 | Agent activity event: the candidate-side job scan's pre-funnel activity — `considered` (entered consideration) / `frame_matched` (conditions matched) — feeding the candidate report's funnel head. CAPTURE (ADR-0064): append-only via the shared `forbid_mutation()` trigger (migration 0048), PII-free — the person appears only as an opaque `person_token`, deliberately with no persons FK. The choke point accepts `person_id` and resolves the token before writing. The only writer is `recordAgentActivityEventsIfNew` (`packages/db/src/agent-activity.ts`, ADR-0101-registered); the production writers are two paths — the daily scan (`candidate-agent-scan.ts`) and the job-publish fan-out (`candidate-agent-job-fan.ts`). | BASE TABLE |
| [public.profile_import_sources](public.profile_import_sources.md) | 14 | One registered source in the candidate's import tray: a file or a URL, growing a draft fragment asynchronously. MUTABLE working state owned by the person — the `draft` is read by the candidate alone (never on any disclosure path), review consumption is recorded in `draft.resolved`, and nothing here reaches the canonical document except through the human review's `saveCandidateProfile` writes. `person_id` CASCADEs (the subscriptions posture — erasable, deliberately NOT capture; no append-only trigger). `ref` is the stored-object key or the URL — never file contents and NEVER a credential; the pasted-text lane keeps that invariant by carrying its body in the dedicated `content` column with an empty `ref` (no storage dependency — paste works on S3-less installs). The kind CHECK keeps `'lapras'` so existing rows remain readable and deletable after that integration was removed; no new `'lapras'` rows are written. Written only by the `profile-import-sources.ts` choke point (ADR-0101). | BASE TABLE |
| [public.suggestion_dismissals](public.suggestion_dismissals.md) | 6 | Candidate suggestion responses: "No" and "Later" records stop the suggestion engine from re-showing the same ask, and "written" records that the fact was written (the answers' history, read by the decision log). The posture shared with `frame_consultation_dismissals` and `candidate_refusal_suggestion_dismissals`: only the person's answer lands (the suggestions themselves are never persisted — read-time evaluation); a MUTABLE, ERASABLE preference, deliberately NOT capture (no append-only trigger); dying with its person (`person_id` CASCADEs — the `subscriptions` posture, ADR-0068 reasoning). What is this table's own: the key is (person, rule_key, source_ref, kind) with no unique, so rows accumulate — one per answer, a re-answer to the same ask included. Every suggestion is one FACT the person can add, and `source_ref` is that fact's own identifier — the empty section's id or `proficiency:<normalized skill>` — never the assessment's time, posting or chat message, so the reader takes the person's whole history in (dismissed_at, id) order and folds it latest per `source_ref`: `kind='none'` suppresses that fact for good, however many postings record it or companies ask for it again (a NEW fact — another skill, another section — surfaces on its own), `kind='later'` snoozes it for `SUGGESTION_SNOOZE_DAYS` from `dismissed_at`, which is the snooze's origin and has readers here and on the MCP surface. Rows keyed on a shape no live fact spells (a retired rule, an older key grammar) match nothing and stay as dead data. The un-LIMITed read is bound by the number of answers the person has given: the web action's form carries the `ruleKey` and `sourceRef` of the card it was shown, and `dismiss_suggestion` asks the client for the pair `list_candidate_suggestions` returned (shape-validated, not cross-checked against the listing), so growth is bounded by card showings on the web and by the client's dismiss calls on the MCP surface — and a LIMIT would be unsafe, because cutting to the newest N drops an older fact's `none` answer out of the fold and re-surfaces it. Written ONLY by the `candidate-suggestions.ts` choke point (ADR-0101 registry). | BASE TABLE |
| [public.organization_profiles](public.organization_profiles.md) | 5 | Canonical company profile storage — intro / facts / links, ONE row per organization (`UNIQUE(organization_id)`), the jsonb contract pattern of `persons.resume` / `jobs.posting`. Written ONLY through `saveCompanyProfile` (`company-profile.ts`, CHOKE_WRITE_PROTECTION per ADR-0101). Mutable business data, deliberately NOT capture — no append-only trigger; no person-referencing columns (erasure posture `no_person_data`, the `organizations` stance). The organization's legal title stays on `organizations` and is never duplicated here. | BASE TABLE |
| [public.job_briefs](public.job_briefs.md) | 12 | Private per-job brief for the organization's agent: meet criteria, decline criteria, salary latitude, and job-specific talking points. ONE row per job (`UNIQUE(job_id)`, the upsert conflict target), with four nullable free-text columns (the `JOB_BRIEF_FIELDS` of `packages/schema/src/job-brief.ts`). The fields are deliberately unstructured because only the organization's agent reads them; they are never published, matched, shown to candidates, or projected into chunks. Written ONLY through `saveJobBrief` (`job-briefs.ts`, CHOKE_WRITE_PROTECTION per ADR-0101). Mutable business data, deliberately NOT capture — no append-only trigger and no person-referencing columns (erasure posture `no_person_data`). The row dies with its job (FK CASCADE). Keeping it physically separate from the public `jobs.posting` and `job_versions` contract IS the disclosure boundary. | BASE TABLE |
| [public.job_staff_assignments](public.job_staff_assignments.md) | 6 | Per-job staff assignments: owners (plural) and interviewers. One row per (person, role); the role is `text` + CHECK, with the Zod enum at the choke points as the only validator (the `org_memberships` regime, never a PG enum). Written ONLY through `saveJobPeople` (`job-staff.ts`, CHOKE_WRITE_PROTECTION per ADR-0101). An assignment is a routing hint, never a decision permission. ONE deliberate exception (ADR-0149): assignment is the staff-side VISIBILITY axis — `jobStaffVisibilitySql` derives from these rows for `assignee_only` jobs. Mutable relation, deliberately NOT capture (the `org_memberships` posture): the person FK CASCADE removes assignments on erasure (`erased_cascade`), and the job FK CASCADE removes them with the job. Assignments are not projected into chunks and never influence candidate search. | BASE TABLE |
| [public.organization_import_sources](public.organization_import_sources.md) | 13 | One registered source in the employer import tray: a URL or a PDF, growing a face-specific draft fragment asynchronously. The tray is ORG-OWNED working state — `job_id` is the face discriminator (NULL = company face `/company`, non-NULL = job face `/jobs/:jobId/brief`) and the row deliberately has NO person column (the `organization_profiles` posture: `no_person_data`, never on any erasure or disclosure path). Row lifecycle and failure vocabulary are shared with the candidate tray (`importSourceStatusSchema` / `importSourceErrorCodeSchema`); nothing here reaches `organization_profiles` or `jobs.posting` except through a human's three review operations (there is no automatic confirmation). `ref` is the stored-object key or the URL — never file contents, never a credential; the pasted-text lane keeps that invariant by carrying its body in the dedicated `content` column with an empty `ref` (no storage dependency — paste works on S3-less installs). Written ONLY by the `organization-import-sources.ts` choke point (ADR-0101). | BASE TABLE |
| [public.employer_ask_responses](public.employer_ask_responses.md) | 7 | Employer ask response: the organization's answer (Yes / No / Later / Viewed draft) to ONE derived employer ask. The asks themselves are never persisted (read-time evaluation over the report read model — the `suggestion_dismissals` posture, employer edition); only the response row exists, ONE per `(organization, job, rule, ref_key)` with latest-wins upsert (the conflict target). Mutable, erasable organization working state — deliberately NOT capture (no append-only trigger), structurally PRIVATE (the writer publishes no notification, no interest, no impression), and with no person columns (`no_person_data`). Dies with its job (FK CASCADE). `rule`/`response` are text validated at the seam (never a PG enum); written ONLY through `respondToAsk` (`employer-asks.ts`, ADR-0101). | BASE TABLE |
| [public.notification_preferences](public.notification_preferences.md) | 6 | A person's kind×channel notification preference override uses one row per explicit departure from `NOTIFICATION_PREFERENCE_DEFAULTS` — absence of a row MEANS the default, so default changes take effect without a migration while explicit user choices survive them. `kind` can also be the key of a settings line that a loaded module added, and its default is on for email and push. MUTABLE preference, NOT capture (the `subscriptions` posture, ADR-0068): it dies with its owner (`person_id` ON DELETE CASCADE). `kind`/`channel` are text columns checked at the ONE write choke point `setNotificationPreference` (`notification-preferences.ts`, ADR-0101). | BASE TABLE |
| [public.email_deliveries](public.email_deliveries.md) | 9 | One notification-email delivery attempt log (ADR-0106 discipline): MUTABLE operational state, deliberately NOT capture — the exposure fact is the `notification_deliveries` row it references. Deliberately stores NO address and NO body (render-at-send, ADR-0068): the worker re-resolves the recipient's verified sign-in address at dispatch time. The UNIQUE `notification_delivery_id` is the idempotency anchor: re-publishes and the digest cron's re-scans collapse onto one attempt row per event. No feature reads `message_id` and `smtp_response`: an operator does, when an accepted mail did not arrive, and an erasure sets both to NULL (ADR-0092). | BASE TABLE |
| [public.push_deliveries](public.push_deliveries.md) | 8 | One Web Push delivery attempt log is mutable operational state, NOT capture (the `email_deliveries` posture). One row per subscription × notification event — the UNIQUE pair is the idempotency anchor. Dies with its subscription (CASCADE): a removed browser takes its attempt residue with it. | BASE TABLE |
| [public.push_subscriptions](public.push_subscriptions.md) | 10 | One browser's Web Push subscription is mutable, erasable device registration (the `subscriptions` posture, ADR-0068) — it dies with its person (CASCADE). `endpoint` is globally UNIQUE (one browser = one endpoint; re-registering upserts, never duplicates). `p256dh`/`auth` are the browser-minted encryption keys the Web Push protocol requires — they grant delivery-to-this-browser only, no inbound authority. `disabled_at` is the dead-subscription mark: set immediately on a protocol-definitive 410/404 (no counter — Web Push expiry is definitive, unlike ambiguous HTTP endpoints, ADR-0106) and cleared by re-registration. Written ONLY through `push-subscriptions.ts` + the delivery outcome module (`CHOKE_WRITE_PROTECTION`). | BASE TABLE |
| [public.impressions](public.impressions.md) | 14 | Who was shown what, by which ranker. Exposure must be recorded when it happens because it cannot be reconstructed later. | BASE TABLE |
| [public.candidacy_transitions](public.candidacy_transitions.md) | 12 | Append-only funnel history — one row per candidacy state transition. Funnel events must be captured when they happen because they cannot be reconstructed later. `candidacy_id` is a deliberately FK-less opaque ref: history must survive candidacy erasure. Row shape = the locked `candidacyTransitionEventSchema` (from ≠ to enforced at the write seam) plus the capture axes (`subject_token`, `job_id`). | BASE TABLE |
| [public.notification_dedupe](public.notification_dedupe.md) | 5 | The notification dedupe lock ledger has one narrow row per `(recipient, kind, channel, dedupe_key)` — the composite PK is the global UNIQUE that `notification_deliveries` lost when it became a partitioned parent (a parent UNIQUE must include the partition key, which would weaken ADR-0068's "same key delivers once, regardless of time" to month scope). `publishNotification` INSERTs here `onConflictDoNothing` in the SAME transaction as the delivery row; a lost race rolls the whole publish back (`DeduplicatedError`). NOT capture (no occurred_at/provenance — a lock, not a domain event), but append-only via `forbid_mutation`: a deleted lock row would re-deliver a duplicate. | BASE TABLE |
| [public.notification_deliveries](public.notification_deliveries.md) | 15 | Append-only, PII-free delivery log — a kind of impression: one row per recipient × channel send decision, written by the single choke point `publishNotification` BEFORE the channel dispatches (row-first, at-least-once). Deliberately has NO payload/body column — the absence is the lock: refs and tokens only, content is rendered at read time through the disclosure gate, so consent withdrawal retro-hides content and rows survive `deletePerson` as unlinkable pseudonymous events. A sibling of `impressions`, never a replacement.<br /><br />Org-attributed capture: `organization_id` is the organization the notification BELONGS to (the employer side of the event — the same value the disclosure gate reads as the viewer), never the recipient's own membership, because a candidate recipient belongs to no organization. It is what an employer-face read narrows by; the recipient axis stays `recipient_token`. The dedupe ledger deliberately does NOT follow — its lock is service-global (ADR-0068). | BASE TABLE |
| [public.staff_auth_sso_providers](public.staff_auth_sso_providers.md) | 9 | sso plugin table (organization IdPs — OIDC or SAML, exactly one of `oidc_config`/`saml_config` per row). Property names are the plugin's. Rows are written only by the server-side admin registration path — the plugin's own management HTTP endpoints are disabled. `oidc_config` JSON carries the client secret: never index it, never surface it in list reads. | BASE TABLE |
| [public.org_signup_requests](public.org_signup_requests.md) | 10 | Pending self-serve org signups (ADR-0120): the verification-pending ledger the `/org/signup` application writes. DELIBERATELY holds no credential material and no FK — nothing exists yet: the organization, person, membership, and staff account are issued in ONE transaction only when the emailed token is consumed (`completeOrgSignup`). Tokens are handed out once in plaintext and stored sha256-only (the Bearer key posture). Rows are transient pre-account PII — mutable and time-limited, NOT capture: the daily `org:signup_purge` cron DELETEs expired-unconsumed and consumed rows, and the `deletePerson` sweep clears rows addressed to an erased person's email. | BASE TABLE |
| [public.email_suppressions](public.email_suppressions.md) | 6 | Provider-reported delivery suppression ledger (ADR-0124): one row per (address-hash, reason), service-global like `email_deliveries`. Stores ONLY the SHA-256 hex of the normalized (lowercased+trimmed) address — never the raw email — so the row survives person erasure (`pseudonymous_survivor`) and keeps protecting sender reputation after the person is gone. `last_event_at` tracks the newest provider event; Svix-style at-least-once redelivery collapses onto the UNIQUE anchor. Written ONLY through `email-suppression.ts` (`CHOKE_WRITE_PROTECTION`). | BASE TABLE |
| [public.candidate_job_assessments](public.candidate_job_assessments.md) | 8 | Each assessment records material gaps and unanswered facts for one organization, job and person. No model writes this row. The reader drops unknown keys from older payloads.<br /><br />MUTABLE, ERASABLE work product — never capture: the `interview_slots` posture, one row per pair (a pair-axis UNIQUE), every FK CASCADE, and NO `forbid_mutation` trigger. Materials change ⇒ the row is rebuilt (`onConflictDoUpdate` on the pair, short-circuited by `input_digest`); an audit trail this is not.<br /><br />Writes go ONLY through `packages/db/src/candidate-job-assessments.ts` (ADR-0101 registration). | BASE TABLE |
| [public.candidate_auth_oauth_access_tokens](public.candidate_auth_oauth_access_tokens.md) | 15 | Access tokens minted for one OAuth client acting for one candidate (the refresh tokens live in their own table since better-auth 1.7). Always person-bound: `user_id` is NOT NULL, so an unattributable token cannot exist by construction. | BASE TABLE |
| [public.candidate_auth_oauth_clients](public.candidate_auth_oauth_clients.md) | 36 | OAuth 2.1 clients of the candidate realm's MCP surface, in either of the two forms the authorization server accepts: RFC 7591 dynamic registration (`client_discovery_id` null) or a Client ID Metadata Document (`client_discovery_id = "cimd"`, `client_id` the document's HTTPS URL). `client_id` — not `id` — is what the tokens and consents below reference. | BASE TABLE |
| [public.candidate_auth_oauth_consents](public.candidate_auth_oauth_consents.md) | 9 | A candidate's standing consent to one client: the scopes granted on the consent screen (a denial writes no row). Dies with either the client or the candidate. | BASE TABLE |
| [public.interview_confirmations](public.interview_confirmations.md) | 8 | Append-only capture of a candidacy's interview reaching `confirmed` for the first time — the fact "this pair agreed to meet" must survive the erasable operational rows (`candidacies`/`interview_slots` CASCADE with the person; a month's count must not shrink retroactively). One row per candidacy for its lifetime: `UNIQUE(organization_id, candidacy_ref)` makes recording idempotent, so cancel → re-confirm on the same record appends nothing. `candidacy_ref` is a deliberately FK-less opaque ref (the `candidacy_transitions.candidacy_id` posture) — erasure must not cascade into the ledger. Written ONLY inside `confirmInterviewSlot`'s transaction (capture and product fact move together). The core reads it for the employer report and the job funnel only: the first confirmation reaches `interviewing`. It keeps no usage count over it (counts for billing and usage are the EE module's, ADR-0037); in EE, billing and the usage tab read it as the consumption before the instant its own env setting names and as the denominator of the integrity scan's mutual-to-confirmation ratio. No column names a person: the candidate's pseudonymous token was written here and never read, and the row is the confirmation rather than the candidate (product canon §3-8), so the ledger carries no person reference at all. | BASE TABLE |
| [public.job_brief_criteria](public.job_brief_criteria.md) | 8 | Evaluation criteria derived from ONE version of the job's brief: the structured face of the brief's free-text meet/decline fields, at most 8 one-sentence criteria (`jobBriefCriteriaPayloadSchema`). One row per (job, brief version) — old versions are retained so a stored fit report can always resolve the exact criteria text it judged.<br /><br />MUTABLE, ERASABLE work product — never capture: the `candidate_job_assessments` posture (no `forbid_mutation` trigger, not in the capture-partition universe); rebuilt when the derivation prompt or digest inputs change. No person-referencing columns (`no_person_data`). Brief-derived text NEVER leaves the employer realm — same disclosure boundary as `job_briefs`. Writes go ONLY through `packages/db/src/job-brief-criteria.ts` (ADR-0101 registration). | BASE TABLE |
| [public.job_brief_versions](public.job_brief_versions.md) | 5 | One row per version of a job's private brief. The row records when that version was saved and holds none of its text: `job_briefs` keeps the current brief, and a past version cannot be read back. The daily revision scan reads the current version's `created_at` as its anchor. Append-only by write discipline (no `updatedAt`, writes only through the real-change arms of `job-briefs.ts`) but DELETABLE — erasure follows the job (ON DELETE CASCADE), unlike the capture layer; deliberately NO `forbid_mutation` trigger, so this table is NOT in the capture-partition universe. Same disclosure boundary as `job_briefs`: never published, never matched, never shown to candidates, never projected into chunks. | BASE TABLE |
| [public.job_fit_reports](public.job_fit_reports.md) | 9 | The per-(person × job) criteria judgment report: one verdict per derived criterion with at most one seated profile-sourced evidence sentence each, plus the deterministic fold word (`jobFitReportPayloadSchema`). The payload's verdicts are statements about the STORED (brief version, profile version) pair — the inspection surface's version summary renders exactly that, so live drift stays visible.<br /><br />MUTABLE, ERASABLE work product — never capture: the `candidate_job_assessments` posture, one row per pair with the same UNIQUE shape, every FK CASCADE, NO `forbid_mutation` trigger. Real `person_id` FK (not a token): the evidence is candidate-derived free text and rides the person's erasure. Writes go ONLY through `packages/db/src/job-fit-reports.ts` (ADR-0101 registration). | BASE TABLE |
| [public.candidate_refusals](public.candidate_refusals.md) | 6 | An active refusal bound to a company blocks matching both ways and the candidate's own expression of interest. A name alone blocks nothing until a certain match. Preserve the candidate's words across renames and bind by ID so a rename cannot lift a refusal. Never expose refusals to employers, even through counts. An agent can add one. Only the person can revoke it because that widens exposure. Re-adding creates a new record (ADR-0137). | BASE TABLE |
| [public.match_declines](public.match_declines.md) | 14 | Reasoned employer declines — the org-internal suppression records behind the three reasons for declining (ADR-0137). One row per registration: the reason `kind` (closed 3-kind vocabulary from `@matchwire/schema`), optional free-text `note` (mandatory for `company_unfit` at the choke), the deciding staff person, and — for `timing_not_now` only — the chosen `resume_at` date evaluated at serve time (waiting is DB state, ADR-0080; the timestamp predicate cannot live in the partial unique, which must stay IMMUTABLE). A row suppresses while `released_at IS NULL AND lapsed_at IS NULL`: an explicit release stamps `released_at`/`released_by`, a write-time projection change stamps `lapsed_at`/`lapse_cause` (`requirements_unmet` only), and a later decline is a NEW row after the choke releases the old one (supersede). MUTABLE, ERASABLE, org-owned — never capture (`candidacy_transitions` is append-only, FK-less and free-text-averse by design; a suppression needs a releasable row). The reason NEVER crosses to the candidate side: no candidate-facing wire field, no MCP contract, no notification (ADR-0084 extended). Written ONLY by the `match-declines.ts` choke module. | BASE TABLE |
| [public.job_brief_revision_proposals](public.job_brief_revision_proposals.md) | 12 | Brief-revision proposals: the accumulated decline reasons and evaluation notes of ONE job, folded by the daily scan into a HUMAN-APPROVABLE edit proposal — never applied without approval. One work-product row per generation: the `brief_version` it presupposes, the seated `payload` (refs-only evidence — note text stays with its erasable source rows), the `input_digest` (brief version + evidence id/time series + locale — the same-grounds re-proposal stop), and the decision (`status`/`decided_at`). The partial unique keeps AT MOST ONE pending proposal per job ("propose in one batch", mechanized). MUTABLE, ERASABLE, org-owned — never capture. No person-referencing columns (`no_person_data`). The vocabulary never crosses to the candidate side: no candidate-facing wire field, no MCP contract, no notification. Written ONLY by the `job-brief-revision-proposals.ts` choke module; approval composes and saves through `saveJobBrief` in the SAME transaction, so the ADR-0146 lint and the version row stay on the one entry path. | BASE TABLE |
| [public.organization_brief_default_versions](public.organization_brief_default_versions.md) | 5 | Full org-defaults snapshots, one row per version, each with the whole org document, so pinned composition and the recheck diff can always resolve exactly what version {n} said. Append-only by write discipline (no `updatedAt`, writes only through `saveOrgBriefDefaults`'s real-change arm) but DELETABLE — the row dies with its organization (FK CASCADE); deliberately NO `forbid_mutation` trigger, so this table is NOT in the capture-partition universe. Erasure posture `no_person_data`. | BASE TABLE |
| [public.organization_brief_defaults](public.organization_brief_defaults.md) | 5 | Organization-wide brief defaults: ONE versioned row document per organization — the company's shared judgment principles every job brief inherits at its CONFIRMED version (`job_briefs.org_defaults_version`). Written ONLY through `saveOrgBriefDefaults` (`org-brief-defaults.ts`, CHOKE_WRITE_PROTECTION per ADR-0101) behind the same ADR-0146 lexicon as the brief itself. Mutable org configuration, deliberately NOT capture — no append-only trigger, no person-referencing columns (erasure posture `no_person_data`, the `organizations` stance). Same disclosure boundary as `job_briefs`: agent-only judgment material, never published, matched, shown to candidates, or projected into chunks. | BASE TABLE |
| [public.organization_source_connections](public.organization_source_connections.md) | 11 | Organization-scoped outbound OAuth connections to external import sources (Google Drive / Notion — ADR-0148). The connection is the ORGANIZATION's asset: one per (organization, provider), replaced on reconnect. It does not record who connected it, and it stays when a staff member leaves. A person's erasure deletes a Google Drive row whose account address is proved to be the person's. Tokens are stored plaintext (outbound tokens must be replayable — ADR-0148 records the posture); every read that reaches a UI goes through the token-free view projection in the one choke module (`organization-source-connections.ts`). `invalid_at` is the worker's refresh-death mark — reconnecting (upsert) clears it. | BASE TABLE |
| [public.skill_terms](public.skill_terms.md) | 3 | Harvested skill-term aggregate (ADR-0155): every distinct normalized skill name seen on candidate profiles, with how many persons currently state it. Global collector data — deliberately NO person/organization columns (the table stores the term and its census, never who typed it), no curation, no auto-promotion; the typeahead exposes a row only at `person_count >= TERM_SUGGESTION_MIN_PERSON_COUNT`. `display` keeps the FIRST observed verbatim spelling; `person_count` is a containment census over `persons_skill_names_idx`, recounted inside every write that adds the name to a profile or removes it, an erasure included. A name nobody states has no row. Writes go through the ONE choke point `recountPersonTerms` (`term-aggregates.ts`, choke-write registered). | BASE TABLE |
| [public.company_terms](public.company_terms.md) | 3 | Harvested company-name aggregate (ADR-0155): the `skill_terms` pattern over `work[].name` — same structure, same k-threshold, same fold (`mw_normalize_skill_term` by reference), censused against `persons_company_names_idx`. Writes go through the ONE choke point `recountPersonTerms` (`term-aggregates.ts`, choke-write registered). | BASE TABLE |
| [public.material_consent_records](public.material_consent_records.md) | 11 | Append-only material consent event stream (ADR-0159) — the per-material counterpart of `consent_records`, same capture discipline (append-only trigger, PII-free, tokens not FKs, organization FK ON DELETE no action) and the same fold grammar: the current state is the pure fold `resolveMaterialConsentState`, latest event per axis wins. Deliberately its OWN stream — the whole-profile `consent_records` grammar stays untouched (ADR-0067 vocabulary is irreversible), and the two folds never mix. Written ONLY by the `material-disclosure.ts` choke verbs (ADR-0101). | BASE TABLE |
| [public.candidate_auth_passkeys](public.candidate_auth_passkeys.md) | 11 | passkey plugin table for the CANDIDATE realm (WebAuthn credentials). | BASE TABLE |
| [public.candidate_auth_two_factors](public.candidate_auth_two_factors.md) | 7 | twoFactor plugin table for the CANDIDATE realm (TOTP secret + encrypted backup codes + lockout) — the staff table's shape verbatim; the two realms never share credential storage (ADR-0098). | BASE TABLE |
| [public.material_requests](public.material_requests.md) | 18 | A share request (ADR-0163) — one employer ask for one shareable on the (organization, job, person) pair axis (one axis covers every candidacy of the pair). The asked `kind` is a material kind OR a subject kind (`identity` — the person's name; one grammar for every shareable, D-038). Five origins share the object: `declaration` rows are generated from the job posting's declared submission materials at milestone reach, `adhoc` rows are filed by a staff member from the selection room, `offer` rows are the platform's own identity ask when a candidacy reaches `offered` while the name is still closed (the floor under acceptance, ADR-0200), `interview` rows are its contact asks at a confirmed interview, and `company_stage` rows are its asks for the name or a contact channel at the stage the organization set (`organizations.name_request_stage` / `contact_request_stage`). MUTABLE, ERASABLE working state, deliberately NOT capture (the `interview_slots` posture); a request is a TRANSACTION beside the consent streams — fulfilment lands as an ordinary grant on the asked subject's own stream (`company_granted` for a material, `consent_records` for the name), declining writes NO consent event (only this row's status). The `note` is a plain column, not a message ref: requests are filed from thread-less faces and the whole row CASCADEs with its person, so erasability holds without a spine. A new round is a NEW row; only the `open` partial unique constrains multiplicity. Written ONLY through the `src/material-requests.ts` choke points. | BASE TABLE |
| [public.candidate_private_conditions](public.candidate_private_conditions.md) | 9 | The candidate's PRIVATE conditions, ONE ROW PER CONDITION (legal line: ADR-0093 assumption 8; compile lane: ADR-0167): screening preferences the person writes for their own agent. Each row is classified once at save time into the closed vocabulary (`auto`/`protected`/`unsupported`/ `subjective`/`ambiguous`); an `auto` row carries the compiled deterministic rule, and execution afterwards is deterministic only — no LLM at scan/execute/scout time. Deliberately a separate table OUTSIDE `persons.resume` so it can never ride a company-facing projection — the counterpart never learns the text, its existence, or any rule derived from it. A MUTABLE, ERASABLE preference: `person_id` CASCADEs, at most `PRIVATE_CONDITION_ROWS_MAX` rows per person, written ONLY by the `private-conditions.ts` choke point (ADR-0101). | BASE TABLE |
| [public.condition_compile_residues](public.condition_compile_residues.md) | 7 | Compile residues (ADR-0167): the fragments the save-time classifier could NOT faithfully compile (`kind` = the non-`auto` classification), logged so the promotion pipeline can see which concepts people actually ask for (`concept_tags` frequency). Person-owned raw material — `person_id` CASCADEs; the counterpart never sees it. Append-only via upsert-ignore: `digest` (sha256 hex over the fragment, `assessment-digest` family) dedupes the same fragment per person. Written ONLY by the `private-conditions.ts` choke point (ADR-0101). | BASE TABLE |
| [public.person_calendar_connections](public.person_calendar_connections.md) | 12 | The candidate's own calendar connections (ADR-0169) — a PERSON-scoped outbound OAuth axis, deliberately distinct from the organization-scoped import connections above: a calendar is a personal asset, so rows CASCADE with the person and one person may hold several accounts (personal login + work calendar) under UNIQUE(person, provider, external account). The grant only ever covers free/busy — busy intervals are displayed on the availability grid and never persisted, and nothing here auto-writes `availability_slots`. Tokens are stored plaintext like ADR-0148 (outbound tokens must be replayable); every UI-bound read goes through the token-free view projection in the one choke module (`person-calendar-connections.ts`). `invalid_at` is the refresh-death mark — reconnecting (upsert) clears it. | BASE TABLE |
| [public.staff_auth_oauth_access_tokens](public.staff_auth_oauth_access_tokens.md) | 15 | Access tokens minted for one OAuth client acting for one staff member (the refresh tokens live in their own table since better-auth 1.7). Always person-bound: `user_id` is NOT NULL, so an unattributable token cannot exist by construction. | BASE TABLE |
| [public.staff_auth_oauth_clients](public.staff_auth_oauth_clients.md) | 36 | OAuth 2.1 clients of the staff realm's MCP surface, in either of the two forms the authorization server accepts: RFC 7591 dynamic registration (`client_discovery_id` null) or a Client ID Metadata Document (`client_discovery_id = "cimd"`, `client_id` the document's HTTPS URL). `client_id` — not `id` — is what the tokens and consents below reference. | BASE TABLE |
| [public.staff_auth_oauth_consents](public.staff_auth_oauth_consents.md) | 9 | A staff member's standing consent to one client: the scopes granted on the consent screen (a denial writes no row). Dies with either the client or the member. | BASE TABLE |
| [public.job_evaluation_forms](public.job_evaluation_forms.md) | 4 | Per-job evaluation form: the two-lane ASPECT document (`jobEvaluationFormSchema`) — a `doc` (document screening) and an `interview` (interview) lane, each an ordered array of typed aspects (choice/multi/text × required). A job-scoped operational setting — never joined into any candidate-facing projection, never part of the posting. One row per job, created lazily on the first aspect; an absent row reads as the empty form. No person-referencing columns (`no_person_data`). Writes go ONLY through `packages/db/src/job-evaluation-forms.ts` (ADR-0101 registration). | BASE TABLE |
| [public.match_rankings](public.match_rankings.md) | 16 | Precomputed match rankings (ADR-0072): the stored FORWARD ranking of one source — a person's top jobs (`person_to_job`) or a job's top persons (`job_to_person`) — exactly as the reciprocal content-RRF engine computed it, so serving reads a standing instead of retrieving. Derived MATERIAL, never a cache and never capture (ADR-0018's cache boundary): every shown row still goes through `recordImpressions`, and this table substitutes for no impression. One row per (direction, person, job); `direction` names whose ranking the row belongs to, so the SAME pair can hold one row per side. Writes go ONLY through `packages/db/src/match-rankings.ts`, as a whole-source replace inside one transaction (ADR-0101 registration).<br /><br />MUTABLE, ERASABLE work product — the `job_fit_reports` posture: every FK CASCADE, NO `forbid_mutation` trigger. Real `person_id` FK (not a token): the stored `sections` carry resume-derived snippets on the job→person side, so the rows ride the person's erasure. | BASE TABLE |
| [public.person_webhook_endpoints](public.person_webhook_endpoints.md) | 11 | A PERSON's outbound-webhook endpoint: mutable egress configuration (the `subscriptions` posture, NOT capture) owned by the candidate themselves — where to POST signed thin events about their OWN notifications. The person-axis mirror of `webhook_endpoints` (ADR-0106 discipline): the signing `secret` is server-generated (`mw_whsec_*`), stored RETRIEVABLE (HMAC signing needs the plaintext on every send; the secret grants NO inbound authority) and surfaced show-once by the create/rotate choke points only. The owner is the `person_id` FK itself (CASCADE — the endpoint dies with its person, the `push_subscriptions` shape; no pseudonymous creator column, unlike the job-axis table whose creator may be erased independently of the org-owned row). Identified by its URL within the person: the same URL on ANOTHER person is a different subscription and stays allowed. Written ONLY by `person-webhook-endpoints.ts` (CRUD) and `person-webhook-delivery.ts` (the breaker's `consecutive_failures` / `auto_disabled_at`) — the registry's two owners (`CHOKE_WRITE_PROTECTION`). | BASE TABLE |
| [public.person_webhook_deliveries](public.person_webhook_deliveries.md) | 10 | One PERSON-axis webhook delivery attempt log (ADR-0106 discipline): the `webhook_deliveries` mirror without the organization axis — a person's endpoints have no organization scope, and the worker loads context by the row's own unguessable id + joins. MUTABLE operational state, deliberately NOT capture — the exposure fact is the `notification_deliveries` row it references; this row tracks the at-least-once HTTP attempt lifecycle (status/attempts/last error). The UNIQUE `(endpoint_id, notification_delivery_id)` pair is the idempotency anchor: re-publishes and re-enqueues collapse onto one row per endpoint × event. Written ONLY through the fan-out channel and the worker-side outcome module (`CHOKE_WRITE_PROTECTION`). | BASE TABLE |
| [public.candidacy_decision_records](public.candidacy_decision_records.md) | 11 | Candidacy decision records — the append-only ledger of what a staff decision RECORDED: the stage's aspect answers as text snapshots (same jsonb shape as `evaluation_request_items.aspect_answers`) plus the two notes — deciding factor (`deciding_note`) and questions to clarify in the interview (`handoff_note`, the read seam the interview evaluation surface opens with). One decision writes at most ONE row, inside the deciding verb's own transaction, and an all-blank record writes none — "recorded" and "didn't" never blur, and the decision's own fact stays in `candidacy_transitions` (or the slot verdict). Append-only by CHOKE discipline — the DB layer carries NO `forbid_mutation` trigger, because `person_id` and `organization_id` CASCADE must run (the ledger dies with its person and its organization), so the two deciding chokes are the only writers and neither updates nor deletes: a re-decision after a decline release appends a NEW row, and readers take the latest. `stage` stays a text column validated by Zod at the choke (ADR-0091 posture). Org-internal, never candidate-visible; the candidate axis is a real FK ON DELETE CASCADE — the ledger dies with its person. Two stages share the home: `doc` rows ride `transitionCandidacy`, `interview` rows ride `recordInterviewVerdict` (deciding factor only: aspect answers stay in the evaluation items, handoff stays NULL). | BASE TABLE |
| [public.llm_spend_ledger](public.llm_spend_ledger.md) | 5 | The service-wide daily LLM spend ledger (ADR-0199): one row per (day × lane), counting measured LLM ATTEMPTS after the fact — successes and failures alike. Observation only: nothing reads it to stop a run; the `lane` axis attributes the spend. `day` is the day LABEL `llmBudgetDay` derives (07:00 JST boundary = 22:00 UTC), not the calendar date of the write instant.<br /><br />MUTABLE operational counter — never capture, and no person data anywhere: the ledger is an internal operating-cost counter, never a customer-facing quota (ADR-0133's billing boundary stays untouched). Consumed by atomic increment (`onConflictDoUpdate` on the pair — concurrent runs race here and both land on the same row; the truth lives in the constraint).<br /><br />Writes go ONLY through `packages/db/src/llm-spend-ledger.ts` (ADR-0101 registration). | BASE TABLE |
| [public.legal_acceptances](public.legal_acceptances.md) | 10 | Append-only legal-acceptance stream: one row per document a person explicitly accepted on the consent face of their first session (creation itself asks for nothing, ADR-0201) — who (`person_token`, FK-less, erasure-unlinkable), when (`occurred_at`, server-fixed), and WHICH document (`document_kind` + the opaque `document_version` identifier + the `document_url` shown at acceptance time, kept verbatim as evidence). Deliberately its OWN stream beside `consent_records` (disclosure consent, ADR-0067) — the two vocabularies never mix, which is why the name avoids the word "consent". Written ONLY by the `legal-acceptance.ts` choke (`recordLegalAcceptance`); no dedupe — a re-acceptance appends, and the pure fold `latestAcceptedVersions` (`@matchwire/schema`) makes the newest row win. "No row = not accepted" is the data guarantee the re-consent flow builds on. | BASE TABLE |
| [public.cert_terms](public.cert_terms.md) | 3 | Harvested certificate-name aggregate (ADR-0155): the `skill_terms` pattern over `certificates[].name` — same structure, same k-threshold, same fold (`mw_normalize_skill_term` by reference), censused against `persons_certificate_names_idx`. Writes go through the ONE choke point `recountPersonTerms` (`term-aggregates.ts`, choke-write registered). | BASE TABLE |
| [public.frame_consultation_dismissals](public.frame_consultation_dismissals.md) | 4 | Frame-consultation responses: the person's answer to ONE frame consultation card — "this axis of your search frame is hiding nearby jobs". The posture shared with `suggestion_dismissals` and `candidate_refusal_suggestion_dismissals`: only the person's answer lands (the card itself is read-time derived and never persisted); a MUTABLE, ERASABLE preference, deliberately NOT capture (no append-only trigger); dying with its person (`person_id` CASCADEs). What is this table's own: the key is (person, axis) with no unique, so rows accumulate — one per answer, and taking either exit of the card writes this same row, so an answered card never re-asks the next morning. The reader is not a latest-per-key fold but a cooldown predicate: an axis is in cooldown while ANY of its rows has `dismissed_at` younger than `FRAME_CONSULTATION_COOLDOWN_DAYS` at the clock, so the period cuts what the read returns; past the cooldown the card re-derives only while the threshold still holds. `dismissed_at` is the cooldown's origin and has that one reader. Rows are bounded like the sibling's — a card is answered only while shown. Written ONLY by the `frame-consultation.ts` choke point (ADR-0101 registry). | BASE TABLE |
| [public.sms_spend_ledger](public.sms_spend_ledger.md) | 5 | The per-person daily SMS send-attempt ledger (ADR-0213): one row per (day × person), counting send ATTEMPTS — successes and failures alike, because a failed attempt still bills at the provider. `day` is the SAME day label the LLM spend ledger keys on (`llmBudgetDay`, 07:00 JST boundary = 22:00 UTC): one clock for every daily cost ledger. Deliberately free of destination numbers and message bodies — the (day, person) pair is the whole story, so the toll-fraud guardrail adds zero PII.<br /><br />MUTABLE operational counter — never capture. Person-owned: rows die with their person (`ON DELETE CASCADE`). Consumed by atomic increment (`onConflictDoUpdate` on the pair — concurrent sends race here and both land on the same row; the truth lives in the constraint).<br /><br />Writes go ONLY through `packages/db/src/sms-spend-ledger.ts` (ADR-0101 registration). | BASE TABLE |
| [public.phone_verification_requests](public.phone_verification_requests.md) | 11 | In-flight phone verification — the ONE place an unverified number may exist (`persons.phone` only ever holds verified values, D-008). One ACTIVE request per person (partial unique); a re-start replaces the pending row in place (new code, new expiry) instead of stacking. Codes are stored as sha256(`${id}:${code}`) only — the plaintext code never lands (ADR-0213: generation, expiry and attempt caps belong to this feature). Consumed/expired rows are transient pre-verification PII, deleted by the daily purge (`purgeExpiredPhoneVerifications`) — the ADR-0114 capture carve-out, same as `org_signup_requests`. | BASE TABLE |
| [public.sms_deliveries](public.sms_deliveries.md) | 11 | One notification-SMS delivery attempt log (ADR-0106 discipline, the `email_deliveries` posture verbatim): MUTABLE operational state, deliberately NOT capture — the exposure fact is the `notification_deliveries` row it references. Deliberately stores NO phone number and NO body (render-at-send; this layer never holds a number, ADR-0213): the worker re-resolves the recipient's verified contact-use number at dispatch time. The UNIQUE `notification_delivery_id` is the idempotency anchor: re-publishes collapse onto one attempt row per event. No feature reads `provider_status`, `provider_error_code` and `provider_status_at`: an operator does, when an accepted SMS did not arrive (ADR-0092). | BASE TABLE |
| [public.disclosure_policy_records](public.disclosure_policy_records.md) | 7 | Keep policy events separate from recorded openings. A change in policy governs later milestones and must not rewrite the history of access (ADR-0200). | BASE TABLE |
| [public.contact_share_records](public.contact_share_records.md) | 8 | Append-only contact-share ledger: one grant row per `(person_token, grantee_organization_id, subject)` — the moment a contact channel was shared with a company, and why. Grant-only by design (D-010 — a delivered contact does not come back; there is no withdrawal verb), and value-free (D-006 — the granted thing is "reach me by this channel"; a rotated value flows as the same channel's current state, so readers always resolve the CURRENT value on `persons`). NOT a `consent_records` rider: that stream's rows speak the name = whole-profile vocabulary (`granted`/`full`) and its idempotence guard is pair-scoped — a shareable on a different axis gets its own ledger, the `material_consent_records` precedent. Written ONLY by `contact-share.ts` — two grant arms, the milestone seam arm `recordContactAutoOpens` and the person's own answer `recordContactGrantByAnswer` (`grant_trigger = 'request'`), and no withdrawal verb; policy loosening and later number registration write nothing here (non-retroactivity is structural). Same capture discipline as `consent_records` (append-only trigger, PII-free, person token not FK, organization FK ON DELETE no action). | BASE TABLE |
| [public.organization_known_names](public.organization_known_names.md) | 4 | Only `org-known-names.ts` may change these names. Adding or removing a name must not retroactively change existing refusals. Check declared names during registration and rename. Bind only certain results and keep suggestions separate (ADR-0203). | BASE TABLE |
| [public.candidate_refusal_suggestion_dismissals](public.candidate_refusal_suggestion_dismissals.md) | 4 | The person's rejection of a suggested company (ADR-0203 decision 3's less-than-certain remainder): the (person, organization) pair the person declined to bind a name-only refusal row to. The posture shared with `suggestion_dismissals` and `frame_consultation_dismissals`: only the person's answer lands (the suggestions themselves are derived at read time from the person's name-only rows — near registrations, same core with the legal form free to differ, or a lexical containment — and never stored); a MUTABLE, ERASABLE preference, deliberately NOT capture (no append-only trigger); dying with its person (`person_id` CASCADEs). What is this table's own: the key is the PAIR (person, dismissed_org_id) under a unique index, so there is ONE row per pair and the dismiss verb is idempotent (ON CONFLICT DO NOTHING) — keyed on the pair rather than the refusal row because the rejection of that company outlives a revoked-and-re-added row, a second spelling, and a rename. The reader is the pair's existence, never a fold or a period: consulted at two moments — the suggestion derivation skips the org, and the late certain match leaves a row name-only rather than bind the pair the person declined; the person's OWN add (a pick, a typed name's unique certain match) never consults it, and neither does the explicit confirmation. `dismissed_at` is an audit stamp with no reader: under the pair unique it is the time of the first rejection and a re-answer never advances it; the writer leaves it to the database clock unless a test injects `now` (the siblings default to the JS clock because their readers compare against the same JS `now`; with no reader here, the column sits on the database clock). The column is `dismissed_org_id`, never `organization_id`: a person-owned table carries no organization axis (the tenancy ruling). Written ONLY by the `candidate-refusals.ts` choke module (ADR-0137 registry). | BASE TABLE |
| [public.job_external_publications](public.job_external_publications.md) | 10 | Explicit external-publication permission, independent of market visibility. Absence means market-only/version 0; the migration backfills nothing, and only the grant/withdraw choke pair (`job-external-publication.ts`) changes a row. Original employer, first delivery, content delivery and expiry dates are independent facts. Org-owned business data survives person erasure and dies with its job; this is not capture (ADR-0082). | BASE TABLE |
| [public.job_external_publication_changes](public.job_external_publication_changes.md) | 12 | Deletable history of external-permission changes, unique per job/version: the grant/withdraw choke appends the row of each new permission version in the same transaction as the version bump (`job-external-publication.ts`). Attribution preserves only the authority callback's pseudonymous subject, kind and nonsecret internal references. No person, credential or client FK: staff erasure and credential cleanup do not rewrite history. The job's deletion cascades; this is business history, not capture (ADR-0082). | BASE TABLE |
| [public.job_conditions](public.job_conditions.md) | 10 | The organization's registered JOB conditions (product canon §2): one row per condition the staff wrote for ONE posting, in the candidate side's private-condition row shape — `text` exactly as written, a display `position`, the closed `classification`, the `enabled` switch and, exactly for `auto`, one compiled rule that rejects (`jobConditionRuleSchema`). The row is classified ONCE at save time (ADR-0167); matching runs only the deterministic rule, never the text. Organization-attributed business data about the seat (`organization_id` NOT NULL, dies with its job — FK CASCADE); no person axis (`no_person_data`). The rows live OUTSIDE `jobs.posting` by construction: no candidate-facing projection, no chunk and no public posting reaches them (the `job_briefs` disclosure boundary). Written ONLY through `packages/db/src/job-conditions.ts` (ADR-0101 registration). For staff comparisons, `listJobConditionRows` checks the organization and staff viewer before returning all rows in display order, including paused conditions and those without an automatic rule. When matching people to a published job, the engine uses `jobConditionRejectSql` in `match-eligibility.ts` to exclude a pair only when an enabled automatic rejection rule definitely applies. | BASE TABLE |
| [public.thread_topics](public.thread_topics.md) | 7 | The topics of a chat, in the order they were opened. A chat is one per candidate–company pair; a job is a topic inside it. Every mutual interest between the pair adds one row here (`opened_at` = the clock of the write that completed the mutual) and the earlier rows form the topic history the product canon preserves. `threads.subject_*` is the copy of the current topic (the row with the greatest `(opened_at, id)`); the messaging seam writes both in one transaction and is the only writer of this table (ADR-0069). `ref` is a reference, never an FK, exactly like `threads.subject_ref`: a job that is later deleted leaves the record of having been a topic. Rows die with their thread (CASCADE) and carry no person data. `kind` carries a CHECK because two writers sit on either side of the SQL boundary — the seam and the fold migration that seeded the history from the pre-topic threads. | BASE TABLE |
| [public.agreements](public.agreements.md) | 11 | An agreement: the fact that a candidate and a company agreed on terms independently of any job posting (product canon §3 6., ADR-0229). The company records it in the pair's chat; the person answers "proceed with this agreement" in Decisions, and the chat's topic becomes the agreement (`thread_topics.kind = 'agreement'`, `ref` = this row's id). The row holds NOTHING of the terms — matchwire does not read or judge the discussion — only who recorded it, when, and the person's answer: history keeps the one sentence that the agreement is independent of any posting. MUTABLE current-state (the `candidacies` posture, not capture: the answer is written once, in place). The candidate's erasure clears `person_id` (SET NULL) and leaves the row: the agreement seat's selection history (`candidacy_transitions`, `match_outcomes`) keeps the seat it was recorded on, read by the same staff as before the erasure (ADR-0149), and a person-less row names nobody — every candidate-facing read keys on `person_id`, so to the candidate side it is no record. Written only by the `agreements.ts` choke (`recordAgreement` / `answerAgreement` / the proposal cores / the sharing-end clock's `lapseAgreementsOfClosedChats`). `thread_id` is NULL while a proposal-born record (`origin = 'proposal'`, the jobless proposal) awaits the person's answer; the interested answer that opens (or re-topics) the pair's chat fills it. A chat-born record always names its chat. | BASE TABLE |
| [public.proposal_requests](public.proposal_requests.md) | 6 | A proposal request: the candidate's "please propose another job", made from the pair's open chat (product canon §3 6., ADR-0231). The row holds the fact only — who asked (the candidate), in which chat, when. It has NO answer column and NO closed mark: the request is OPEN while the chat is open and the company has made no proposal (jobs or terms, `proposeJobs`) at or after `requested_at`, and the company's next proposal is what closes it — read through the one predicate `openProposalRequestSql`, never written, and read per reader: the candidate's side counts every request and every proposal the company wrote to them, a staff reader the request lines and the proposal rows of their own page of the chat (ADR-0149). Append-only by its choke — `requestProposal` only inserts, history keeps every request, closed ones included — and NOT by a `forbid_mutation` trigger, which would refuse the erasure CASCADE: the row dies with the candidate (`person_id` CASCADE), so the table stays outside the append-only registry. Written only by the `proposal-requests.ts` choke. `requested_at` is the caller's clock, the same axis as `interests.occurred_at` / `agreements.recorded_at` it is compared against. | BASE TABLE |
| [public.job_publication_outbox](public.job_publication_outbox.md) | 6 | The versioned publication outbox — the job's public URL lifecycle as a per-job monotone event series for the delivery adapters (Google, IndexNow) to read. Every choke that changes an input of the ONE public judgement (`getPublicJobFace`) appends one row in its own transaction through `job-publication-outbox.ts`, the expiry sweep appends the reached deadlines, and the deletion tombstone trigger appends the last word after `jobs` loses a row. `kind` states what the URL IS at that instant (`updated` = public now, `removed` = not public now), never a state name. No FK to `jobs` on purpose: a deleted job's tombstone must survive it. The organization FK cascades like every org-attributed table's (the organization ruling admits no third category): an organization's deletion takes its URLs' history with it. No person, body, contact or attribution — ids, versions and instants only. `public_version` is the per-job order: the delivery side reads each job's newest version and reconciles it with `job_publication_deliveries`, so an older version is never a candidate. Global `id` orders the candidates (oldest first) and is never a cursor. | BASE TABLE |
| [public.match_cards](public.match_cards.md) | 12 | Both parties read the same drawn pair. Record the answer on that row so a decision on one side reaches the other. Leave unanswered cards eligible for the daily release (ADR-0235). Each draw derives the reserve from the `frame_matched` ledger and stored ranking. Never persist the reserve. Record exposure separately in `impressions` when drawing the card (ADR-0072). | BASE TABLE |
| [public.sms_code_sends](public.sms_code_sends.md) | 9 | One code-carrying SMS send — a phone-verification code or a two-factor code — keyed by the provider's message id so the delivery-status callback can leave the carrier's verdict beside the person and the purpose. These sends have no `sms_deliveries` row (no notification event stands behind them), and the rows that requested them are short-lived — the verification request is deleted on cancel, restart or purge, and better-auth rewrites its OTP row per send — so the receipt lives here and outlives the code it belonged to. MUTABLE operational state, never capture. Person-owned: rows die with their person (`ON DELETE CASCADE`); there is no time-based purge. Deliberately stores NO phone number, NO body and NO code (ADR-0213): (person, purpose, sid, verdict) is the whole row. Inserted only by `sms-code-sends.ts`, with the provider's message id; `provider_status`, `provider_error_code` and `provider_status_at` are written only by `sms-delivery.ts`'s `recordSmsProviderStatus`. The four provider columns carry the same names, types and meaning as on `sms_deliveries`, so the receiver's ONE write treats both ledgers alike. No feature reads `purpose` and the three status columns: an operator does, when an accepted code did not arrive, and `purpose` says which code the row is about (ADR-0092). | BASE TABLE |
| [public.drafting_instructions](public.drafting_instructions.md) | 5 | A person's own instruction for how matchwire drafts the note to a company in one MOMENT (`match` = answering a match card, `outreach` = reaching out to a job the person found; ADR-0235 §4, D-087). One row per explicit departure from `DEFAULT_DRAFTING_INSTRUCTIONS` — absence of a row MEANS the default, so a default rewrite reaches everyone who never rewrote it while a person's own text survives it; a save that equals the default deletes the row for the same reason. MUTABLE setting, NOT capture (the `notification_preferences` posture): it dies with its owner (`person_id` ON DELETE CASCADE). The person alone reads it — it is never disclosed to a company and leaves no trace on a company's reads. `moment` and the 1–1000 character `instruction` are gated by Zod at the ONE write choke point `setDraftingInstruction` (`drafting-instructions.ts`, ADR-0101) and by the checks below. | BASE TABLE |
| [public.conversation_reply_drafts](public.conversation_reply_drafts.md) | 6 | matchwire's draft of the person's next reply in a chat — one row per (chat, person), overwritten by every preparation. The row names the company-side message it answers (`message_id`), and a draft STANDS only while that message is still the chat's newest and the chat is open: the person's (or their agent's) reply, or a further company message, makes it unreadable with no delete — the next preparation overwrites it. MUTABLE, ERASABLE content, deliberately NOT capture (the `messages` posture): the body is derived from both sides' own words, so it dies with its chat, with its owner, and with the message it answers — a company sender's erasure CASCADEs through `messages` into this row, so no text derived from an erased person's words survives them. Only its owner reads it, through their own candidate-side participation in the chat; no company read ever joins this table. Person-owned: no organization column. Written ONLY by `setConversationReplyDraft` (`conversation-reply-drafts.ts`, ADR-0101). | BASE TABLE |
| [public.conversation_asked_facts](public.conversation_asked_facts.md) | 6 | A fact the company asked the person for in a chat — one row per (person, message, profile section): "this company-side message asks for the fact this section holds". The row carries ids and a section, NEVER the question's words (bodies are erasable content and are never copied out of `messages`). Whether the ask STANDS is decided at read time, never stored: it stands only while the person's side has sent nothing after that message, the chat is open, the person has not passed on the chat's topic and has not refused the company — so no delete ever runs, and a company's further messages change nothing. Additive (a re-read never drops an earlier ask) yet deliberately NOT capture: it is derived from the company's words, so it dies with its chat, with its owner, and with the message it names — a company sender's erasure CASCADEs through `messages` into this row. Only the person's own suggestion read joins it; no company read ever does. Person-owned: no organization column. Written ONLY by `recordConversationAskedFacts` (`conversation-asked-facts.ts`, ADR-0101). | BASE TABLE |
| [public.interest_note_drafts](public.interest_note_drafts.md) | 5 | matchwire's draft of the person's note to a company for a job the person FOUND THEMSELVES (ADR-0235 §4) — one row per (person, job), overwritten each time the person asks for a draft on the job page while no match card of the pair stands. A job that reached the person as a match keeps its draft on the card (`match_cards.draft`); a row here never makes a card, so the company never reads the person as a match because of it. MUTABLE, ERASABLE content, deliberately NOT capture (the `conversation_reply_drafts` posture): it dies with its owner and with its job, and nothing else deletes it — sending or withdrawing an interest, or a card arriving later, leaves the row where it is. Only its owner reads it (the job page's box and the candidate MCP read `get_interest_note_draft`); no company read ever joins this table. Person-owned: no organization column. Written ONLY by `setInterestNoteDraft` (`interest-note-drafts.ts`, ADR-0101). | BASE TABLE |
| [public.job_skill_terms](public.job_skill_terms.md) | 3 | Public-job skill vocabulary (ADR-0242): every distinct normalized skill name that a PUBLISHED posting (`jobs.published_at IS NOT NULL`, whether or not the job still recruits) lists in `skills` or `skillRequirements[].name`, with how many published postings list it now. The `skill_terms` shape over the job side — same fold (`mw_normalize_skill_term` by reference), no person/organization columns by structure — but NO k-threshold: public postings are public information, so one posting's term is already a candidate. `display` keeps the FIRST observed verbatim spelling; `job_count` is a containment census over `jobs_skill_names_idx`, recounted under the vocabulary's one advisory lock inside the publish, unpublish and published-save transactions (`recountJobSkillTerms`, one statement for every name the posting listed) and rebuilt from a full jobs walk under the same lock (`rebuildJobSkillTerms`) — both in `term-aggregates.ts`, choke-write registered. A term no published posting lists anymore is DELETED. The table holds every word the search band may offer, and the two reads leave out a word that only jobs on hold, filled or closed list. | BASE TABLE |
| [public.occupation_merges](public.occupation_merges.md) | 9 | The near-duplicate merge's ledger (ADR-0237 Decision 5): one row per fold the nightly judgement performed — which user-added row (`from_id`) folded into which older one (`into_id`), at what cosine similarity under which embedder, how many persons' desired occupations and postings' occupations were repointed, and the four display names the folded row had (`from_names`) — the minimum a maintainer needs to recreate the row and repoint the references back by hand; nobody approves a fold and nothing undoes one automatically. No foreign keys on purpose: `from_id` names a row the same transaction deleted, and `into_id` may later leave through the sweep or another fold — the ledger must still read then. No secondary index: the readers are a maintainer's ad hoc SQL over a table that grows by a few rows a night. Global collector data (no organization, no person); written only by `mergeOccupationPair` in `occupations.ts` (choke-write registered). | BASE TABLE |
| [public.candidate_auth_oauth_client_assertions](public.candidate_auth_oauth_client_assertions.md) | 2 | Single-use `private_key_jwt` client-assertion ids (better-auth 1.7 `oauthClientAssertion`): the plugin passes the id — a digest of the per-client `jti` — so the primary key is text, the one place the realm's uuid id generation is bypassed. The plugin uses the row to refuse a second use of the same assertion. ADR-0098 says why both realms accept the method and when the row is deleted. No person data. | BASE TABLE |
| [public.candidate_auth_oauth_client_resources](public.candidate_auth_oauth_client_resources.md) | 5 | The client ↔ resource link table (better-auth 1.7 `oauthClientResource`). Authoritative only under `enforcePerClientResources: true`, which both realms leave OFF (one resource per realm makes the link a tautology); the plugin still writes a row per dynamic registration. No person data. | BASE TABLE |
| [public.candidate_auth_oauth_refresh_tokens](public.candidate_auth_oauth_refresh_tokens.md) | 18 | Refresh tokens minted with `offline_access` for one OAuth client acting for one candidate (better-auth 1.7 `oauthRefreshToken`) — their own table now, one row per rotation. `token` is the SHA-256 of the issued secret. Person-bound like the access tokens: `user_id` is NOT NULL (better- auth models it required here too), so the erasure CASCADE and member removal reach every row through the one user FK. A refresh token outlives the session that issued it (`session_id` SET NULL), which is what keeps an MCP connection alive across sign-out and the staff realm's 12-hour absolute session. | BASE TABLE |
| [public.candidate_auth_oauth_resources](public.candidate_auth_oauth_resources.md) | 15 | Protected resources the candidate realm's authorization server issues tokens for (better-auth 1.7 `oauthResource`): exactly one row per realm — the canonical MCP URL — seeded by the plugin at init (`insertOnly`), never written by matchwire. No person data. | BASE TABLE |
| [public.staff_auth_oauth_client_assertions](public.staff_auth_oauth_client_assertions.md) | 2 | Single-use `private_key_jwt` client-assertion ids (better-auth 1.7 `oauthClientAssertion`): the plugin passes the id — a digest of the per-client `jti` — so the primary key is text, the one place the realm's uuid id generation is bypassed. The plugin uses the row to refuse a second use of the same assertion. ADR-0098 says why both realms accept the method and when the row is deleted. No person data. | BASE TABLE |
| [public.staff_auth_oauth_client_resources](public.staff_auth_oauth_client_resources.md) | 5 | The client ↔ resource link table (better-auth 1.7 `oauthClientResource`). Authoritative only under `enforcePerClientResources: true`, which both realms leave OFF (one resource per realm makes the link a tautology); the plugin still writes a row per dynamic registration. No person data. | BASE TABLE |
| [public.staff_auth_oauth_refresh_tokens](public.staff_auth_oauth_refresh_tokens.md) | 18 | Refresh tokens minted with `offline_access` for one OAuth client acting for one staff member (better-auth 1.7 `oauthRefreshToken`) — their own table now, one row per rotation. `token` is the SHA-256 of the issued secret. Person-bound like the access tokens: `user_id` is NOT NULL (better- auth models it required here too), so the erasure CASCADE and member removal reach every row through the one user FK. A refresh token outlives the session that issued it (`session_id` SET NULL), which is what keeps an MCP connection alive across sign-out and the staff realm's 12-hour absolute session. | BASE TABLE |
| [public.staff_auth_oauth_resources](public.staff_auth_oauth_resources.md) | 15 | Protected resources the staff member realm's authorization server issues tokens for (better-auth 1.7 `oauthResource`): exactly one row per realm — the canonical MCP URL — seeded by the plugin at init (`insertOnly`), never written by matchwire. No person data. | BASE TABLE |
| [public.job_publication_deliveries](public.job_publication_deliveries.md) | 12 | The delivery receipts — what one destination (Google's Indexing API, IndexNow) was told about one `public_version` of one job URL. One row per (destination, job, version), so each destination keeps its own record and neither reads the other's. `status` is where the receipt stands and `last_outcome` what the last attempt met; `accepted` means the destination took the notification, never that anything was indexed or removed. No FK to `jobs`, like the outbox it reconciles against: a receipt for a deleted job's tombstone must be writable. The organization FK cascades (the organization ruling). No URL, body, person, key, token or response body — ids, a version, vocabulary words, a count and instants only. Written ONLY through `job-publication-delivery.ts`; nothing in the product reads it. | BASE TABLE |
| [public.reply_assist_consents](public.reply_assist_consents.md) | 5 | A person's consent to reply assistance, which sends a company's messages in the person's chats to the model provider, to draft the person's reply and to find the profile sections those messages ask for (ADR-0281). A row stands while `withdrawn_at` is NULL, and it counts only for the notice version it names: a consent given to an earlier notice no longer counts. Stopping sets `withdrawn_at` once; consenting again appends a NEW row, so the times of each consent and each stop stay readable while the person lives. No row means the person never consented, which is every person's state until they consent. MUTABLE, ERASABLE, person-owned preference, deliberately NOT capture (the `candidate_standing_delegations` posture): the rows die with their person. Written ONLY by `reply-assist-consent.ts` (ADR-0101). | BASE TABLE |
| [public.erased_selection_counts](public.erased_selection_counts.md) | 6 | Openings lost from the activity and job counts on erasure (ADR-0092). The seat's creation time is the start of these counts. Each recent opening contributes one deadline, sorted without any link to the original record. | BASE TABLE |

## Stored procedures and functions

| Name | ReturnType | Arguments | Type |
| ---- | ------- | ------- | ---- |
| public.vector_in | vector | cstring, oid, integer | FUNCTION |
| public.vector_out | cstring | vector | FUNCTION |
| public.vector_typmod_in | int4 | cstring[] | FUNCTION |
| public.vector_recv | vector | internal, oid, integer | FUNCTION |
| public.vector_send | bytea | vector | FUNCTION |
| public.l2_distance | float8 | vector, vector | FUNCTION |
| public.inner_product | float8 | vector, vector | FUNCTION |
| public.cosine_distance | float8 | vector, vector | FUNCTION |
| public.l1_distance | float8 | vector, vector | FUNCTION |
| public.vector_dims | int4 | vector | FUNCTION |
| public.vector_norm | float8 | vector | FUNCTION |
| public.l2_normalize | vector | vector | FUNCTION |
| public.binary_quantize | bit | vector | FUNCTION |
| public.subvector | vector | vector, integer, integer | FUNCTION |
| public.vector_add | vector | vector, vector | FUNCTION |
| public.vector_sub | vector | vector, vector | FUNCTION |
| public.vector_mul | vector | vector, vector | FUNCTION |
| public.vector_concat | vector | vector, vector | FUNCTION |
| public.vector_lt | bool | vector, vector | FUNCTION |
| public.vector_le | bool | vector, vector | FUNCTION |
| public.vector_eq | bool | vector, vector | FUNCTION |
| public.vector_ne | bool | vector, vector | FUNCTION |
| public.vector_ge | bool | vector, vector | FUNCTION |
| public.vector_gt | bool | vector, vector | FUNCTION |
| public.vector_cmp | int4 | vector, vector | FUNCTION |
| public.vector_l2_squared_distance | float8 | vector, vector | FUNCTION |
| public.vector_negative_inner_product | float8 | vector, vector | FUNCTION |
| public.vector_spherical_distance | float8 | vector, vector | FUNCTION |
| public.vector_accum | _float8 | double precision[], vector | FUNCTION |
| public.vector_avg | vector | double precision[] | FUNCTION |
| public.vector_combine | _float8 | double precision[], double precision[] | FUNCTION |
| public.avg | vector | vector | a |
| public.sum | vector | vector | a |
| public.vector | vector | vector, integer, boolean | FUNCTION |
| public.array_to_vector | vector | integer[], integer, boolean | FUNCTION |
| public.array_to_vector | vector | real[], integer, boolean | FUNCTION |
| public.array_to_vector | vector | double precision[], integer, boolean | FUNCTION |
| public.array_to_vector | vector | numeric[], integer, boolean | FUNCTION |
| public.vector_to_float4 | _float4 | vector, integer, boolean | FUNCTION |
| public.ivfflathandler | index_am_handler | internal | FUNCTION |
| public.hnswhandler | index_am_handler | internal | FUNCTION |
| public.ivfflat_halfvec_support | internal | internal | FUNCTION |
| public.ivfflat_bit_support | internal | internal | FUNCTION |
| public.hnsw_halfvec_support | internal | internal | FUNCTION |
| public.hnsw_bit_support | internal | internal | FUNCTION |
| public.hnsw_sparsevec_support | internal | internal | FUNCTION |
| public.halfvec_in | halfvec | cstring, oid, integer | FUNCTION |
| public.halfvec_out | cstring | halfvec | FUNCTION |
| public.halfvec_typmod_in | int4 | cstring[] | FUNCTION |
| public.halfvec_recv | halfvec | internal, oid, integer | FUNCTION |
| public.halfvec_send | bytea | halfvec | FUNCTION |
| public.l2_distance | float8 | halfvec, halfvec | FUNCTION |
| public.inner_product | float8 | halfvec, halfvec | FUNCTION |
| public.cosine_distance | float8 | halfvec, halfvec | FUNCTION |
| public.l1_distance | float8 | halfvec, halfvec | FUNCTION |
| public.vector_dims | int4 | halfvec | FUNCTION |
| public.l2_norm | float8 | halfvec | FUNCTION |
| public.l2_normalize | halfvec | halfvec | FUNCTION |
| public.binary_quantize | bit | halfvec | FUNCTION |
| public.subvector | halfvec | halfvec, integer, integer | FUNCTION |
| public.halfvec_add | halfvec | halfvec, halfvec | FUNCTION |
| public.halfvec_sub | halfvec | halfvec, halfvec | FUNCTION |
| public.halfvec_mul | halfvec | halfvec, halfvec | FUNCTION |
| public.halfvec_concat | halfvec | halfvec, halfvec | FUNCTION |
| public.halfvec_lt | bool | halfvec, halfvec | FUNCTION |
| public.halfvec_le | bool | halfvec, halfvec | FUNCTION |
| public.halfvec_eq | bool | halfvec, halfvec | FUNCTION |
| public.halfvec_ne | bool | halfvec, halfvec | FUNCTION |
| public.halfvec_ge | bool | halfvec, halfvec | FUNCTION |
| public.halfvec_gt | bool | halfvec, halfvec | FUNCTION |
| public.halfvec_cmp | int4 | halfvec, halfvec | FUNCTION |
| public.halfvec_l2_squared_distance | float8 | halfvec, halfvec | FUNCTION |
| public.halfvec_negative_inner_product | float8 | halfvec, halfvec | FUNCTION |
| public.halfvec_spherical_distance | float8 | halfvec, halfvec | FUNCTION |
| public.halfvec_accum | _float8 | double precision[], halfvec | FUNCTION |
| public.halfvec_avg | halfvec | double precision[] | FUNCTION |
| public.halfvec_combine | _float8 | double precision[], double precision[] | FUNCTION |
| public.avg | halfvec | halfvec | a |
| public.sum | halfvec | halfvec | a |
| public.halfvec | halfvec | halfvec, integer, boolean | FUNCTION |
| public.halfvec_to_vector | vector | halfvec, integer, boolean | FUNCTION |
| public.vector_to_halfvec | halfvec | vector, integer, boolean | FUNCTION |
| public.array_to_halfvec | halfvec | integer[], integer, boolean | FUNCTION |
| public.array_to_halfvec | halfvec | real[], integer, boolean | FUNCTION |
| public.array_to_halfvec | halfvec | double precision[], integer, boolean | FUNCTION |
| public.array_to_halfvec | halfvec | numeric[], integer, boolean | FUNCTION |
| public.halfvec_to_float4 | _float4 | halfvec, integer, boolean | FUNCTION |
| public.hamming_distance | float8 | bit, bit | FUNCTION |
| public.jaccard_distance | float8 | bit, bit | FUNCTION |
| public.sparsevec_in | sparsevec | cstring, oid, integer | FUNCTION |
| public.sparsevec_out | cstring | sparsevec | FUNCTION |
| public.sparsevec_typmod_in | int4 | cstring[] | FUNCTION |
| public.sparsevec_recv | sparsevec | internal, oid, integer | FUNCTION |
| public.sparsevec_send | bytea | sparsevec | FUNCTION |
| public.l2_distance | float8 | sparsevec, sparsevec | FUNCTION |
| public.inner_product | float8 | sparsevec, sparsevec | FUNCTION |
| public.cosine_distance | float8 | sparsevec, sparsevec | FUNCTION |
| public.l1_distance | float8 | sparsevec, sparsevec | FUNCTION |
| public.l2_norm | float8 | sparsevec | FUNCTION |
| public.l2_normalize | sparsevec | sparsevec | FUNCTION |
| public.sparsevec_lt | bool | sparsevec, sparsevec | FUNCTION |
| public.sparsevec_le | bool | sparsevec, sparsevec | FUNCTION |
| public.sparsevec_eq | bool | sparsevec, sparsevec | FUNCTION |
| public.sparsevec_ne | bool | sparsevec, sparsevec | FUNCTION |
| public.sparsevec_ge | bool | sparsevec, sparsevec | FUNCTION |
| public.sparsevec_gt | bool | sparsevec, sparsevec | FUNCTION |
| public.sparsevec_cmp | int4 | sparsevec, sparsevec | FUNCTION |
| public.sparsevec_l2_squared_distance | float8 | sparsevec, sparsevec | FUNCTION |
| public.sparsevec_negative_inner_product | float8 | sparsevec, sparsevec | FUNCTION |
| public.sparsevec | sparsevec | sparsevec, integer, boolean | FUNCTION |
| public.vector_to_sparsevec | sparsevec | vector, integer, boolean | FUNCTION |
| public.sparsevec_to_vector | vector | sparsevec, integer, boolean | FUNCTION |
| public.halfvec_to_sparsevec | sparsevec | halfvec, integer, boolean | FUNCTION |
| public.sparsevec_to_halfvec | halfvec | sparsevec, integer, boolean | FUNCTION |
| public.array_to_sparsevec | sparsevec | integer[], integer, boolean | FUNCTION |
| public.array_to_sparsevec | sparsevec | real[], integer, boolean | FUNCTION |
| public.array_to_sparsevec | sparsevec | double precision[], integer, boolean | FUNCTION |
| public.array_to_sparsevec | sparsevec | numeric[], integer, boolean | FUNCTION |
| public._postgis_deprecate | void | oldname text, newname text, version text | FUNCTION |
| public.spheroid_in | spheroid | cstring | FUNCTION |
| public.spheroid_out | cstring | spheroid | FUNCTION |
| public.geometry_in | geometry | cstring | FUNCTION |
| public.geometry_out | cstring | geometry | FUNCTION |
| public.geometry_typmod_in | int4 | cstring[] | FUNCTION |
| public.geometry_typmod_out | cstring | integer | FUNCTION |
| public.geometry_analyze | bool | internal | FUNCTION |
| public.geometry_recv | geometry | internal | FUNCTION |
| public.geometry_send | bytea | geometry | FUNCTION |
| public.geometry | geometry | geometry, integer, boolean | FUNCTION |
| public.geometry | geometry | point | FUNCTION |
| public.point | point | geometry | FUNCTION |
| public.geometry | geometry | path | FUNCTION |
| public.path | path | geometry | FUNCTION |
| public.geometry | geometry | polygon | FUNCTION |
| public.polygon | polygon | geometry | FUNCTION |
| public.st_x | float8 | geometry | FUNCTION |
| public.st_y | float8 | geometry | FUNCTION |
| public.st_z | float8 | geometry | FUNCTION |
| public.st_m | float8 | geometry | FUNCTION |
| public.box3d_in | box3d | cstring | FUNCTION |
| public.box3d_out | cstring | box3d | FUNCTION |
| public.box2d_in | box2d | cstring | FUNCTION |
| public.box2d_out | cstring | box2d | FUNCTION |
| public.box2df_in | box2df | cstring | FUNCTION |
| public.box2df_out | cstring | box2df | FUNCTION |
| public.gidx_in | gidx | cstring | FUNCTION |
| public.gidx_out | cstring | gidx | FUNCTION |
| public.geometry_lt | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public.geometry_le | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public.geometry_gt | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public.geometry_ge | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public.geometry_eq | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public.geometry_neq | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public.geometry_cmp | int4 | geom1 geometry, geom2 geometry | FUNCTION |
| public.geometry_sortsupport | void | internal | FUNCTION |
| public.geometry_hash | int4 | geometry | FUNCTION |
| public.geometry_gist_distance_2d | float8 | internal, geometry, integer | FUNCTION |
| public.geometry_gist_consistent_2d | bool | internal, geometry, integer | FUNCTION |
| public.geometry_gist_compress_2d | internal | internal | FUNCTION |
| public.geometry_gist_penalty_2d | internal | internal, internal, internal | FUNCTION |
| public.geometry_gist_picksplit_2d | internal | internal, internal | FUNCTION |
| public.geometry_gist_union_2d | internal | bytea, internal | FUNCTION |
| public.geometry_gist_same_2d | internal | geom1 geometry, geom2 geometry, internal | FUNCTION |
| public.geometry_gist_decompress_2d | internal | internal | FUNCTION |
| public.geometry_gist_sortsupport_2d | void | internal | FUNCTION |
| public._postgis_selectivity | float8 | tbl regclass, att_name text, geom geometry, mode text DEFAULT '2'::text | FUNCTION |
| public._postgis_join_selectivity | float8 | regclass, text, regclass, text, text DEFAULT '2'::text | FUNCTION |
| public._postgis_stats | text | tbl regclass, att_name text, text DEFAULT '2'::text | FUNCTION |
| public._postgis_index_extent | box2d | tbl regclass, col text | FUNCTION |
| public.gserialized_gist_sel_2d | float8 | internal, oid, internal, integer | FUNCTION |
| public.gserialized_gist_sel_nd | float8 | internal, oid, internal, integer | FUNCTION |
| public.gserialized_gist_joinsel_2d | float8 | internal, oid, internal, smallint | FUNCTION |
| public.gserialized_gist_joinsel_nd | float8 | internal, oid, internal, smallint | FUNCTION |
| public.geometry_overlaps | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public.geometry_same | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public.geometry_distance_centroid | float8 | geom1 geometry, geom2 geometry | FUNCTION |
| public.geometry_distance_box | float8 | geom1 geometry, geom2 geometry | FUNCTION |
| public.geometry_contains | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public.geometry_within | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public.geometry_left | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public.geometry_overleft | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public.geometry_below | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public.geometry_overbelow | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public.geometry_overright | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public.geometry_right | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public.geometry_overabove | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public.geometry_above | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public.geometry_gist_consistent_nd | bool | internal, geometry, integer | FUNCTION |
| public.geometry_gist_compress_nd | internal | internal | FUNCTION |
| public.geometry_gist_penalty_nd | internal | internal, internal, internal | FUNCTION |
| public.geometry_gist_picksplit_nd | internal | internal, internal | FUNCTION |
| public.geometry_gist_union_nd | internal | bytea, internal | FUNCTION |
| public.geometry_gist_same_nd | internal | geometry, geometry, internal | FUNCTION |
| public.geometry_gist_decompress_nd | internal | internal | FUNCTION |
| public.geometry_overlaps_nd | bool | geometry, geometry | FUNCTION |
| public.geometry_contains_nd | bool | geometry, geometry | FUNCTION |
| public.geometry_within_nd | bool | geometry, geometry | FUNCTION |
| public.geometry_same_nd | bool | geometry, geometry | FUNCTION |
| public.geometry_distance_centroid_nd | float8 | geometry, geometry | FUNCTION |
| public.geometry_distance_cpa | float8 | geometry, geometry | FUNCTION |
| public.geometry_gist_distance_nd | float8 | internal, geometry, integer | FUNCTION |
| public.st_shiftlongitude | geometry | geometry | FUNCTION |
| public.st_wrapx | geometry | geom geometry, wrap double precision, move double precision | FUNCTION |
| public.st_xmin | float8 | box3d | FUNCTION |
| public.st_ymin | float8 | box3d | FUNCTION |
| public.st_zmin | float8 | box3d | FUNCTION |
| public.st_xmax | float8 | box3d | FUNCTION |
| public.st_ymax | float8 | box3d | FUNCTION |
| public.st_zmax | float8 | box3d | FUNCTION |
| public.st_expand | box2d | box2d, double precision | FUNCTION |
| public.st_expand | box2d | box box2d, dx double precision, dy double precision | FUNCTION |
| public.postgis_getbbox | box2d | geometry | FUNCTION |
| public.st_makebox2d | box2d | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_estimatedextent | box2d | text, text, text, boolean | FUNCTION |
| public.st_estimatedextent | box2d | text, text, text | FUNCTION |
| public.st_estimatedextent | box2d | text, text | FUNCTION |
| public.st_findextent | box2d | text, text, text | FUNCTION |
| public.st_findextent | box2d | text, text | FUNCTION |
| public.postgis_addbbox | geometry | geometry | FUNCTION |
| public.postgis_dropbbox | geometry | geometry | FUNCTION |
| public.postgis_hasbbox | bool | geometry | FUNCTION |
| public.st_quantizecoordinates | geometry | g geometry, prec_x integer, prec_y integer DEFAULT NULL::integer, prec_z integer DEFAULT NULL::integer, prec_m integer DEFAULT NULL::integer | FUNCTION |
| public.st_memsize | int4 | geometry | FUNCTION |
| public.st_summary | text | geometry | FUNCTION |
| public.st_npoints | int4 | geometry | FUNCTION |
| public.st_nrings | int4 | geometry | FUNCTION |
| public.st_3dlength | float8 | geometry | FUNCTION |
| public.st_length2d | float8 | geometry | FUNCTION |
| public.st_length | float8 | geometry | FUNCTION |
| public.st_lengthspheroid | float8 | geometry, spheroid | FUNCTION |
| public.st_length2dspheroid | float8 | geometry, spheroid | FUNCTION |
| public.st_3dperimeter | float8 | geometry | FUNCTION |
| public.st_perimeter2d | float8 | geometry | FUNCTION |
| public.st_perimeter | float8 | geometry | FUNCTION |
| public.st_area2d | float8 | geometry | FUNCTION |
| public.st_area | float8 | geometry | FUNCTION |
| public.st_ispolygoncw | bool | geometry | FUNCTION |
| public.st_ispolygonccw | bool | geometry | FUNCTION |
| public.st_distancespheroid | float8 | geom1 geometry, geom2 geometry, spheroid | FUNCTION |
| public.st_distancespheroid | float8 | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_distance | float8 | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_pointinsidecircle | bool | geometry, double precision, double precision, double precision | FUNCTION |
| public.st_azimuth | float8 | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_project | geometry | geom1 geometry, distance double precision, azimuth double precision | FUNCTION |
| public.st_project | geometry | geom1 geometry, geom2 geometry, distance double precision | FUNCTION |
| public.st_angle | float8 | pt1 geometry, pt2 geometry, pt3 geometry, pt4 geometry DEFAULT '0101000000000000000000F87F000000000000F87F'::geometry | FUNCTION |
| public.st_lineextend | geometry | geom geometry, distance_forward double precision, distance_backward double precision DEFAULT 0.0 | FUNCTION |
| public.st_force2d | geometry | geometry | FUNCTION |
| public.st_force3dz | geometry | geom geometry, zvalue double precision DEFAULT 0.0 | FUNCTION |
| public.st_force3d | geometry | geom geometry, zvalue double precision DEFAULT 0.0 | FUNCTION |
| public.st_force3dm | geometry | geom geometry, mvalue double precision DEFAULT 0.0 | FUNCTION |
| public.st_force4d | geometry | geom geometry, zvalue double precision DEFAULT 0.0, mvalue double precision DEFAULT 0.0 | FUNCTION |
| public.st_forcecollection | geometry | geometry | FUNCTION |
| public.st_collectionextract | geometry | geometry, integer | FUNCTION |
| public.st_collectionextract | geometry | geometry | FUNCTION |
| public.st_collectionhomogenize | geometry | geometry | FUNCTION |
| public.st_multi | geometry | geometry | FUNCTION |
| public.st_forcecurve | geometry | geometry | FUNCTION |
| public.st_forcesfs | geometry | geometry | FUNCTION |
| public.st_forcesfs | geometry | geometry, version text | FUNCTION |
| public.st_expand | box3d | box3d, double precision | FUNCTION |
| public.st_expand | box3d | box box3d, dx double precision, dy double precision, dz double precision DEFAULT 0 | FUNCTION |
| public.st_expand | geometry | geometry, double precision | FUNCTION |
| public.st_expand | geometry | geom geometry, dx double precision, dy double precision, dz double precision DEFAULT 0, dm double precision DEFAULT 0 | FUNCTION |
| public.st_envelope | geometry | geometry | FUNCTION |
| public.st_boundingdiagonal | geometry | geom geometry, fits boolean DEFAULT false | FUNCTION |
| public.st_reverse | geometry | geometry | FUNCTION |
| public.st_scroll | geometry | geometry, geometry | FUNCTION |
| public.postgis_noop | geometry | geometry | FUNCTION |
| public.postgis_geos_noop | geometry | geometry | FUNCTION |
| public.st_normalize | geometry | geom geometry | FUNCTION |
| public.st_zmflag | int2 | geometry | FUNCTION |
| public.st_ndims | int2 | geometry | FUNCTION |
| public.st_hasz | bool | geometry | FUNCTION |
| public.st_hasm | bool | geometry | FUNCTION |
| public.st_asewkt | text | geometry | FUNCTION |
| public.st_asewkt | text | geometry, integer | FUNCTION |
| public.st_astwkb | bytea | geom geometry, prec integer DEFAULT NULL::integer, prec_z integer DEFAULT NULL::integer, prec_m integer DEFAULT NULL::integer, with_sizes boolean DEFAULT NULL::boolean, with_boxes boolean DEFAULT NULL::boolean | FUNCTION |
| public.st_astwkb | bytea | geom geometry[], ids bigint[], prec integer DEFAULT NULL::integer, prec_z integer DEFAULT NULL::integer, prec_m integer DEFAULT NULL::integer, with_sizes boolean DEFAULT NULL::boolean, with_boxes boolean DEFAULT NULL::boolean | FUNCTION |
| public.st_asewkb | bytea | geometry | FUNCTION |
| public.st_ashexewkb | text | geometry | FUNCTION |
| public.st_ashexewkb | text | geometry, text | FUNCTION |
| public.st_asewkb | bytea | geometry, text | FUNCTION |
| public.st_aslatlontext | text | geom geometry, tmpl text DEFAULT ''::text | FUNCTION |
| public.geomfromewkb | geometry | bytea | FUNCTION |
| public.st_geomfromewkb | geometry | bytea | FUNCTION |
| public.st_geomfromtwkb | geometry | bytea | FUNCTION |
| public.geomfromewkt | geometry | text | FUNCTION |
| public.st_geomfromewkt | geometry | text | FUNCTION |
| public.postgis_cache_bbox | trigger |  | FUNCTION |
| public.st_makepoint | geometry | double precision, double precision | FUNCTION |
| public.st_makepoint | geometry | double precision, double precision, double precision | FUNCTION |
| public.st_makepoint | geometry | double precision, double precision, double precision, double precision | FUNCTION |
| public.st_makepointm | geometry | double precision, double precision, double precision | FUNCTION |
| public.st_3dmakebox | box3d | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_makeline | geometry | geometry[] | FUNCTION |
| public.st_linefrommultipoint | geometry | geometry | FUNCTION |
| public.st_makeline | geometry | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_addpoint | geometry | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_addpoint | geometry | geom1 geometry, geom2 geometry, integer | FUNCTION |
| public.st_removepoint | geometry | geometry, integer | FUNCTION |
| public.st_setpoint | geometry | geometry, integer, geometry | FUNCTION |
| public.st_makeenvelope | geometry | double precision, double precision, double precision, double precision, integer DEFAULT 0 | FUNCTION |
| public.st_tileenvelope | geometry | zoom integer, x integer, y integer, bounds geometry DEFAULT '0102000020110F00000200000093107C45F81B73C193107C45F81B73C193107C45F81B734193107C45F81B7341'::geometry, margin double precision DEFAULT 0.0 | FUNCTION |
| public.st_makepolygon | geometry | geometry, geometry[] | FUNCTION |
| public.st_makepolygon | geometry | geometry | FUNCTION |
| public.st_buildarea | geometry | geometry | FUNCTION |
| public.st_polygonize | geometry | geometry[] | FUNCTION |
| public.st_clusterintersecting | _geometry | geometry[] | FUNCTION |
| public.st_clusterwithin | _geometry | geometry[], double precision | FUNCTION |
| public.st_clusterdbscan | int4 | geometry, eps double precision, minpoints integer | w |
| public.st_clusterwithinwin | int4 | geometry, distance double precision | w |
| public.st_clusterintersectingwin | int4 | geometry | w |
| public.st_linemerge | geometry | geometry | FUNCTION |
| public.st_linemerge | geometry | geometry, boolean | FUNCTION |
| public.st_affine | geometry | geometry, double precision, double precision, double precision, double precision, double precision, double precision, double precision, double precision, double precision, double precision, double precision, double precision | FUNCTION |
| public.st_affine | geometry | geometry, double precision, double precision, double precision, double precision, double precision, double precision | FUNCTION |
| public.st_rotate | geometry | geometry, double precision | FUNCTION |
| public.st_rotate | geometry | geometry, double precision, double precision, double precision | FUNCTION |
| public.st_rotate | geometry | geometry, double precision, geometry | FUNCTION |
| public.st_rotatez | geometry | geometry, double precision | FUNCTION |
| public.st_rotatex | geometry | geometry, double precision | FUNCTION |
| public.st_rotatey | geometry | geometry, double precision | FUNCTION |
| public.st_translate | geometry | geometry, double precision, double precision, double precision | FUNCTION |
| public.st_translate | geometry | geometry, double precision, double precision | FUNCTION |
| public.st_scale | geometry | geometry, geometry | FUNCTION |
| public.st_scale | geometry | geometry, geometry, origin geometry | FUNCTION |
| public.st_scale | geometry | geometry, double precision, double precision, double precision | FUNCTION |
| public.st_scale | geometry | geometry, double precision, double precision | FUNCTION |
| public.st_transscale | geometry | geometry, double precision, double precision, double precision, double precision | FUNCTION |
| public.st_dump | geometry_dump | geometry | FUNCTION |
| public.st_dumprings | geometry_dump | geometry | FUNCTION |
| public.st_dumppoints | geometry_dump | geometry | FUNCTION |
| public.st_dumpsegments | geometry_dump | geometry | FUNCTION |
| public.populate_geometry_columns | text | use_typmod boolean DEFAULT true | FUNCTION |
| public.populate_geometry_columns | int4 | tbl_oid oid, use_typmod boolean DEFAULT true | FUNCTION |
| public.addgeometrycolumn | text | catalog_name character varying, schema_name character varying, table_name character varying, column_name character varying, new_srid_in integer, new_type character varying, new_dim integer, use_typmod boolean DEFAULT true | FUNCTION |
| public.addgeometrycolumn | text | schema_name character varying, table_name character varying, column_name character varying, new_srid integer, new_type character varying, new_dim integer, use_typmod boolean DEFAULT true | FUNCTION |
| public.addgeometrycolumn | text | table_name character varying, column_name character varying, new_srid integer, new_type character varying, new_dim integer, use_typmod boolean DEFAULT true | FUNCTION |
| public.dropgeometrycolumn | text | catalog_name character varying, schema_name character varying, table_name character varying, column_name character varying | FUNCTION |
| public.dropgeometrycolumn | text | schema_name character varying, table_name character varying, column_name character varying | FUNCTION |
| public.dropgeometrycolumn | text | table_name character varying, column_name character varying | FUNCTION |
| public.dropgeometrytable | text | catalog_name character varying, schema_name character varying, table_name character varying | FUNCTION |
| public.dropgeometrytable | text | schema_name character varying, table_name character varying | FUNCTION |
| public.dropgeometrytable | text | table_name character varying | FUNCTION |
| public.updategeometrysrid | text | catalogn_name character varying, schema_name character varying, table_name character varying, column_name character varying, new_srid_in integer | FUNCTION |
| public.updategeometrysrid | text | character varying, character varying, character varying, integer | FUNCTION |
| public.updategeometrysrid | text | character varying, character varying, integer | FUNCTION |
| public.find_srid | int4 | character varying, character varying, character varying | FUNCTION |
| public.get_proj4_from_srid | text | integer | FUNCTION |
| public.st_setsrid | geometry | geom geometry, srid integer | FUNCTION |
| public.st_srid | int4 | geom geometry | FUNCTION |
| public.postgis_transform_geometry | geometry | geom geometry, text, text, integer | FUNCTION |
| public.postgis_srs_codes | text | auth_name text | FUNCTION |
| public.postgis_srs | record | auth_name text, auth_srid text | FUNCTION |
| public.postgis_srs_all | record |  | FUNCTION |
| public.postgis_srs_search | record | bounds geometry, authname text DEFAULT 'EPSG'::text | FUNCTION |
| public.st_transform | geometry | geometry, integer | FUNCTION |
| public.st_transform | geometry | geom geometry, to_proj text | FUNCTION |
| public.st_transform | geometry | geom geometry, from_proj text, to_proj text | FUNCTION |
| public.st_transform | geometry | geom geometry, from_proj text, to_srid integer | FUNCTION |
| public.postgis_transform_pipeline_geometry | geometry | geom geometry, pipeline text, forward boolean, to_srid integer | FUNCTION |
| public.st_transformpipeline | geometry | geom geometry, pipeline text, to_srid integer DEFAULT 0 | FUNCTION |
| public.st_inversetransformpipeline | geometry | geom geometry, pipeline text, to_srid integer DEFAULT 0 | FUNCTION |
| public.postgis_version | text |  | FUNCTION |
| public.postgis_liblwgeom_version | text |  | FUNCTION |
| public.postgis_proj_version | text |  | FUNCTION |
| public.postgis_proj_compiled_version | text |  | FUNCTION |
| public.postgis_wagyu_version | text |  | FUNCTION |
| public.postgis_scripts_installed | text |  | FUNCTION |
| public.postgis_lib_version | text |  | FUNCTION |
| public.postgis_scripts_released | text |  | FUNCTION |
| public.postgis_geos_version | text |  | FUNCTION |
| public.postgis_geos_compiled_version | text |  | FUNCTION |
| public.postgis_lib_revision | text |  | FUNCTION |
| public.postgis_svn_version | text |  | FUNCTION |
| public.postgis_libxml_version | text |  | FUNCTION |
| public.postgis_scripts_build_date | text |  | FUNCTION |
| public.postgis_lib_build_date | text |  | FUNCTION |
| public._postgis_scripts_pgsql_version | text |  | FUNCTION |
| public._postgis_pgsql_version | text |  | FUNCTION |
| public.postgis_extensions_upgrade | text | target_version text DEFAULT NULL::text | FUNCTION |
| public.postgis_full_version | text |  | FUNCTION |
| public.box2d | box2d | geometry | FUNCTION |
| public.box3d | box3d | geometry | FUNCTION |
| public.box | box | geometry | FUNCTION |
| public.box2d | box2d | box3d | FUNCTION |
| public.box3d | box3d | box2d | FUNCTION |
| public.box | box | box3d | FUNCTION |
| public.text | text | geometry | FUNCTION |
| public.box3dtobox | box | box3d | FUNCTION |
| public.geometry | geometry | box2d | FUNCTION |
| public.geometry | geometry | box3d | FUNCTION |
| public.geometry | geometry | text | FUNCTION |
| public.geometry | geometry | bytea | FUNCTION |
| public.bytea | bytea | geometry | FUNCTION |
| public.st_simplify | geometry | geometry, double precision | FUNCTION |
| public.st_simplify | geometry | geometry, double precision, boolean | FUNCTION |
| public.st_simplifyvw | geometry | geometry, double precision | FUNCTION |
| public.st_seteffectivearea | geometry | geometry, double precision DEFAULT '-1'::integer, integer DEFAULT 1 | FUNCTION |
| public.st_filterbym | geometry | geometry, double precision, double precision DEFAULT NULL::double precision, boolean DEFAULT false | FUNCTION |
| public.st_chaikinsmoothing | geometry | geometry, integer DEFAULT 1, boolean DEFAULT false | FUNCTION |
| public.st_snaptogrid | geometry | geometry, double precision, double precision, double precision, double precision | FUNCTION |
| public.st_snaptogrid | geometry | geometry, double precision, double precision | FUNCTION |
| public.st_snaptogrid | geometry | geometry, double precision | FUNCTION |
| public.st_snaptogrid | geometry | geom1 geometry, geom2 geometry, double precision, double precision, double precision, double precision | FUNCTION |
| public.st_segmentize | geometry | geometry, double precision | FUNCTION |
| public.st_lineinterpolatepoint | geometry | geometry, double precision | FUNCTION |
| public.st_lineinterpolatepoints | geometry | geometry, double precision, repeat boolean DEFAULT true | FUNCTION |
| public.st_linesubstring | geometry | geometry, double precision, double precision | FUNCTION |
| public.st_linelocatepoint | float8 | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_addmeasure | geometry | geometry, double precision, double precision | FUNCTION |
| public.st_closestpointofapproach | float8 | geometry, geometry | FUNCTION |
| public.st_distancecpa | float8 | geometry, geometry | FUNCTION |
| public.st_cpawithin | bool | geometry, geometry, double precision | FUNCTION |
| public.st_isvalidtrajectory | bool | geometry | FUNCTION |
| public.st_intersection | geometry | geom1 geometry, geom2 geometry, gridsize double precision DEFAULT '-1'::integer | FUNCTION |
| public.st_buffer | geometry | geom geometry, radius double precision, options text DEFAULT ''::text | FUNCTION |
| public.st_buffer | geometry | geom geometry, radius double precision, quadsegs integer | FUNCTION |
| public.st_minimumboundingradius | record | geometry, OUT center geometry, OUT radius double precision | FUNCTION |
| public.st_minimumboundingcircle | geometry | inputgeom geometry, segs_per_quarter integer DEFAULT 48 | FUNCTION |
| public.st_orientedenvelope | geometry | geometry | FUNCTION |
| public.st_offsetcurve | geometry | line geometry, distance double precision, params text DEFAULT ''::text | FUNCTION |
| public.st_generatepoints | geometry | area geometry, npoints integer | FUNCTION |
| public.st_generatepoints | geometry | area geometry, npoints integer, seed integer | FUNCTION |
| public.st_convexhull | geometry | geometry | FUNCTION |
| public.st_simplifypreservetopology | geometry | geometry, double precision | FUNCTION |
| public.st_isvalidreason | text | geometry | FUNCTION |
| public.st_isvaliddetail | valid_detail | geom geometry, flags integer DEFAULT 0 | FUNCTION |
| public.st_isvalidreason | text | geometry, integer | FUNCTION |
| public.st_isvalid | bool | geometry, integer | FUNCTION |
| public.st_hausdorffdistance | float8 | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_hausdorffdistance | float8 | geom1 geometry, geom2 geometry, double precision | FUNCTION |
| public.st_frechetdistance | float8 | geom1 geometry, geom2 geometry, double precision DEFAULT '-1'::integer | FUNCTION |
| public.st_maximuminscribedcircle | record | geometry, OUT center geometry, OUT nearest geometry, OUT radius double precision | FUNCTION |
| public.st_largestemptycircle | record | geom geometry, tolerance double precision DEFAULT 0.0, boundary geometry DEFAULT '0101000000000000000000F87F000000000000F87F'::geometry, OUT center geometry, OUT nearest geometry, OUT radius double precision | FUNCTION |
| public.st_difference | geometry | geom1 geometry, geom2 geometry, gridsize double precision DEFAULT '-1.0'::numeric | FUNCTION |
| public.st_boundary | geometry | geometry | FUNCTION |
| public.st_points | geometry | geometry | FUNCTION |
| public.st_symdifference | geometry | geom1 geometry, geom2 geometry, gridsize double precision DEFAULT '-1.0'::numeric | FUNCTION |
| public.st_symmetricdifference | geometry | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_union | geometry | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_union | geometry | geom1 geometry, geom2 geometry, gridsize double precision | FUNCTION |
| public.st_unaryunion | geometry | geometry, gridsize double precision DEFAULT '-1.0'::numeric | FUNCTION |
| public.st_removerepeatedpoints | geometry | geom geometry, tolerance double precision DEFAULT 0.0 | FUNCTION |
| public.st_clipbybox2d | geometry | geom geometry, box box2d | FUNCTION |
| public.st_subdivide | geometry | geom geometry, maxvertices integer DEFAULT 256, gridsize double precision DEFAULT '-1.0'::numeric | FUNCTION |
| public.st_reduceprecision | geometry | geom geometry, gridsize double precision | FUNCTION |
| public.st_makevalid | geometry | geometry | FUNCTION |
| public.st_makevalid | geometry | geom geometry, params text | FUNCTION |
| public.st_cleangeometry | geometry | geometry | FUNCTION |
| public.st_split | geometry | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_sharedpaths | geometry | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_snap | geometry | geom1 geometry, geom2 geometry, double precision | FUNCTION |
| public.st_relatematch | bool | text, text | FUNCTION |
| public.st_node | geometry | g geometry | FUNCTION |
| public.st_delaunaytriangles | geometry | g1 geometry, tolerance double precision DEFAULT 0.0, flags integer DEFAULT 0 | FUNCTION |
| public.st_triangulatepolygon | geometry | g1 geometry | FUNCTION |
| public._st_voronoi | geometry | g1 geometry, clip geometry DEFAULT NULL::geometry, tolerance double precision DEFAULT 0.0, return_polygons boolean DEFAULT true | FUNCTION |
| public.st_voronoipolygons | geometry | g1 geometry, tolerance double precision DEFAULT 0.0, extend_to geometry DEFAULT NULL::geometry | FUNCTION |
| public.st_voronoilines | geometry | g1 geometry, tolerance double precision DEFAULT 0.0, extend_to geometry DEFAULT NULL::geometry | FUNCTION |
| public.st_combinebbox | box3d | box3d, geometry | FUNCTION |
| public.st_combinebbox | box3d | box3d, box3d | FUNCTION |
| public.st_combinebbox | box2d | box2d, geometry | FUNCTION |
| public.st_extent | box2d | geometry | a |
| public.st_3dextent | box3d | geometry | a |
| public.st_collect | geometry | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_memcollect | geometry | geometry | a |
| public.st_collect | geometry | geometry[] | FUNCTION |
| public.st_memunion | geometry | geometry | a |
| public.pgis_geometry_accum_transfn | internal | internal, geometry | FUNCTION |
| public.pgis_geometry_accum_transfn | internal | internal, geometry, double precision | FUNCTION |
| public.pgis_geometry_accum_transfn | internal | internal, geometry, double precision, integer | FUNCTION |
| public.pgis_geometry_collect_finalfn | geometry | internal | FUNCTION |
| public.pgis_geometry_polygonize_finalfn | geometry | internal | FUNCTION |
| public.pgis_geometry_clusterintersecting_finalfn | _geometry | internal | FUNCTION |
| public.pgis_geometry_clusterwithin_finalfn | _geometry | internal | FUNCTION |
| public.pgis_geometry_makeline_finalfn | geometry | internal | FUNCTION |
| public.pgis_geometry_coverageunion_finalfn | geometry | internal | FUNCTION |
| public.pgis_geometry_union_parallel_transfn | internal | internal, geometry | FUNCTION |
| public.pgis_geometry_union_parallel_transfn | internal | internal, geometry, double precision | FUNCTION |
| public.pgis_geometry_union_parallel_combinefn | internal | internal, internal | FUNCTION |
| public.pgis_geometry_union_parallel_serialfn | bytea | internal | FUNCTION |
| public.pgis_geometry_union_parallel_deserialfn | internal | bytea, internal | FUNCTION |
| public.pgis_geometry_union_parallel_finalfn | geometry | internal | FUNCTION |
| public.st_union | geometry | geometry[] | FUNCTION |
| public.st_union | geometry | geometry | a |
| public.st_union | geometry | geometry, gridsize double precision | a |
| public.st_collect | geometry | geometry | a |
| public.st_clusterintersecting | _geometry | geometry | a |
| public.st_clusterwithin | _geometry | geometry, double precision | a |
| public.st_polygonize | geometry | geometry | a |
| public.st_makeline | geometry | geometry | a |
| public.st_coverageunion | geometry | geometry[] | FUNCTION |
| public.st_coverageunion | geometry | geometry | a |
| public.st_coveragesimplify | geometry | geom geometry, tolerance double precision, simplifyboundary boolean DEFAULT true | w |
| public.st_coverageinvalidedges | geometry | geom geometry, tolerance double precision DEFAULT 0.0 | w |
| public.st_coverageclean | geometry | geom geometry, gapmaximumwidth double precision DEFAULT 0.0, snappingdistance double precision DEFAULT '-1.0'::numeric, overlapmergestrategy text DEFAULT 'MERGE_LONGEST_BORDER'::text | w |
| public.st_clusterkmeans | int4 | geom geometry, k integer, max_radius double precision DEFAULT NULL::double precision | w |
| public.st_relate | text | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_relate | text | geom1 geometry, geom2 geometry, integer | FUNCTION |
| public.st_relate | bool | geom1 geometry, geom2 geometry, text | FUNCTION |
| public.st_disjoint | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public._st_linecrossingdirection | int4 | line1 geometry, line2 geometry | FUNCTION |
| public._st_dwithin | bool | geom1 geometry, geom2 geometry, double precision | FUNCTION |
| public._st_touches | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public._st_intersects | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public._st_crosses | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public._st_contains | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public._st_containsproperly | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public._st_covers | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public._st_coveredby | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public._st_within | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public._st_overlaps | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public._st_dfullywithin | bool | geom1 geometry, geom2 geometry, double precision | FUNCTION |
| public._st_3ddwithin | bool | geom1 geometry, geom2 geometry, double precision | FUNCTION |
| public._st_3ddfullywithin | bool | geom1 geometry, geom2 geometry, double precision | FUNCTION |
| public._st_3dintersects | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public._st_orderingequals | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public._st_equals | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public.postgis_index_supportfn | internal | internal | FUNCTION |
| public.st_linecrossingdirection | int4 | line1 geometry, line2 geometry | FUNCTION |
| public.st_dwithin | bool | geom1 geometry, geom2 geometry, double precision | FUNCTION |
| public.st_touches | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_intersects | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_crosses | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_contains | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_containsproperly | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_within | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_covers | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_coveredby | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_overlaps | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_dfullywithin | bool | geom1 geometry, geom2 geometry, double precision | FUNCTION |
| public.st_3ddwithin | bool | geom1 geometry, geom2 geometry, double precision | FUNCTION |
| public.st_3ddfullywithin | bool | geom1 geometry, geom2 geometry, double precision | FUNCTION |
| public.st_3dintersects | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_orderingequals | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_equals | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_isvalid | bool | geometry | FUNCTION |
| public.st_minimumclearance | float8 | geometry | FUNCTION |
| public.st_minimumclearanceline | geometry | geometry | FUNCTION |
| public.st_centroid | geometry | geometry | FUNCTION |
| public.st_geometricmedian | geometry | g geometry, tolerance double precision DEFAULT NULL::double precision, max_iter integer DEFAULT 10000, fail_if_not_converged boolean DEFAULT false | FUNCTION |
| public.st_isring | bool | geometry | FUNCTION |
| public.st_pointonsurface | geometry | geometry | FUNCTION |
| public.st_issimple | bool | geometry | FUNCTION |
| public.st_iscollection | bool | geometry | FUNCTION |
| public.equals | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public._st_geomfromgml | geometry | text, integer | FUNCTION |
| public.st_geomfromgml | geometry | text, integer | FUNCTION |
| public.st_geomfromgml | geometry | text | FUNCTION |
| public.st_gmltosql | geometry | text | FUNCTION |
| public.st_gmltosql | geometry | text, integer | FUNCTION |
| public.st_geomfromkml | geometry | text | FUNCTION |
| public.st_geomfrommarc21 | geometry | marc21xml text | FUNCTION |
| public.st_asmarc21 | text | geom geometry, format text DEFAULT 'hdddmmss'::text | FUNCTION |
| public.st_geomfromgeojson | geometry | text | FUNCTION |
| public.st_geomfromgeojson | geometry | json | FUNCTION |
| public.st_geomfromgeojson | geometry | jsonb | FUNCTION |
| public.postgis_libjson_version | text |  | FUNCTION |
| public.st_linefromencodedpolyline | geometry | txtin text, nprecision integer DEFAULT 5 | FUNCTION |
| public.st_asencodedpolyline | text | geom geometry, nprecision integer DEFAULT 5 | FUNCTION |
| public.st_assvg | text | geom geometry, rel integer DEFAULT 0, maxdecimaldigits integer DEFAULT 15 | FUNCTION |
| public._st_asgml | text | integer, geometry, integer, integer, text, text | FUNCTION |
| public.st_asgml | text | geom geometry, maxdecimaldigits integer DEFAULT 15, options integer DEFAULT 0 | FUNCTION |
| public.st_asgml | text | version integer, geom geometry, maxdecimaldigits integer DEFAULT 15, options integer DEFAULT 0, nprefix text DEFAULT NULL::text, id text DEFAULT NULL::text | FUNCTION |
| public.st_askml | text | geom geometry, maxdecimaldigits integer DEFAULT 15, nprefix text DEFAULT ''::text | FUNCTION |
| public.st_asgeojson | text | geom geometry, maxdecimaldigits integer DEFAULT 9, options integer DEFAULT 8 | FUNCTION |
| public.st_asgeojson | text | r record, geom_column text DEFAULT ''::text, maxdecimaldigits integer DEFAULT 9, pretty_bool boolean DEFAULT false, id_column text DEFAULT ''::text | FUNCTION |
| public.json | json | geometry | FUNCTION |
| public.jsonb | jsonb | geometry | FUNCTION |
| public.pgis_asmvt_transfn | internal | internal, anyelement | FUNCTION |
| public.pgis_asmvt_transfn | internal | internal, anyelement, text | FUNCTION |
| public.pgis_asmvt_transfn | internal | internal, anyelement, text, integer | FUNCTION |
| public.pgis_asmvt_transfn | internal | internal, anyelement, text, integer, text | FUNCTION |
| public.pgis_asmvt_transfn | internal | internal, anyelement, text, integer, text, text | FUNCTION |
| public.pgis_asmvt_finalfn | bytea | internal | FUNCTION |
| public.pgis_asmvt_combinefn | internal | internal, internal | FUNCTION |
| public.pgis_asmvt_serialfn | bytea | internal | FUNCTION |
| public.pgis_asmvt_deserialfn | internal | bytea, internal | FUNCTION |
| public.st_asmvt | bytea | anyelement | a |
| public.st_asmvt | bytea | anyelement, text | a |
| public.st_asmvt | bytea | anyelement, text, integer | a |
| public.st_asmvt | bytea | anyelement, text, integer, text | a |
| public.st_asmvt | bytea | anyelement, text, integer, text, text | a |
| public.st_asmvtgeom | geometry | geom geometry, bounds box2d, extent integer DEFAULT 4096, buffer integer DEFAULT 256, clip_geom boolean DEFAULT true | FUNCTION |
| public.postgis_libprotobuf_version | text |  | FUNCTION |
| public.pgis_asgeobuf_transfn | internal | internal, anyelement | FUNCTION |
| public.pgis_asgeobuf_transfn | internal | internal, anyelement, text | FUNCTION |
| public.pgis_asgeobuf_finalfn | bytea | internal | FUNCTION |
| public.st_asgeobuf | bytea | anyelement | a |
| public.st_asgeobuf | bytea | anyelement, text | a |
| public.pgis_asflatgeobuf_transfn | internal | internal, anyelement | FUNCTION |
| public.pgis_asflatgeobuf_transfn | internal | internal, anyelement, boolean | FUNCTION |
| public.pgis_asflatgeobuf_transfn | internal | internal, anyelement, boolean, text | FUNCTION |
| public.pgis_asflatgeobuf_finalfn | bytea | internal | FUNCTION |
| public.st_asflatgeobuf | bytea | anyelement | a |
| public.st_asflatgeobuf | bytea | anyelement, boolean | a |
| public.st_asflatgeobuf | bytea | anyelement, boolean, text | a |
| public.st_fromflatgeobuftotable | void | text, text, bytea | FUNCTION |
| public.st_fromflatgeobuf | anyelement | anyelement, bytea | FUNCTION |
| public.st_geohash | text | geom geometry, maxchars integer DEFAULT 0 | FUNCTION |
| public._st_sortablehash | int8 | geom geometry | FUNCTION |
| public.st_box2dfromgeohash | box2d | text, integer DEFAULT NULL::integer | FUNCTION |
| public.st_pointfromgeohash | geometry | text, integer DEFAULT NULL::integer | FUNCTION |
| public.st_geomfromgeohash | geometry | text, integer DEFAULT NULL::integer | FUNCTION |
| public.st_numpoints | int4 | geometry | FUNCTION |
| public.st_numgeometries | int4 | geometry | FUNCTION |
| public.st_geometryn | geometry | geometry, integer | FUNCTION |
| public.st_dimension | int4 | geometry | FUNCTION |
| public.st_exteriorring | geometry | geometry | FUNCTION |
| public.st_numinteriorrings | int4 | geometry | FUNCTION |
| public.st_numinteriorring | int4 | geometry | FUNCTION |
| public.st_interiorringn | geometry | geometry, integer | FUNCTION |
| public.geometrytype | text | geometry | FUNCTION |
| public.st_geometrytype | text | geometry | FUNCTION |
| public.st_forcepolygoncw | geometry | geometry | FUNCTION |
| public.st_forcerhr | geometry | geometry | FUNCTION |
| public.st_forcepolygonccw | geometry | geometry | FUNCTION |
| public.st_pointn | geometry | geometry, integer | FUNCTION |
| public.st_numpatches | int4 | geometry | FUNCTION |
| public.st_patchn | geometry | geometry, integer | FUNCTION |
| public.st_startpoint | geometry | geometry | FUNCTION |
| public.st_endpoint | geometry | geometry | FUNCTION |
| public.st_isclosed | bool | geometry | FUNCTION |
| public.st_isempty | bool | geometry | FUNCTION |
| public.st_asbinary | bytea | geometry, text | FUNCTION |
| public.st_asbinary | bytea | geometry | FUNCTION |
| public.st_astext | text | geometry | FUNCTION |
| public.st_astext | text | geometry, integer | FUNCTION |
| public.st_geometryfromtext | geometry | text | FUNCTION |
| public.st_geometryfromtext | geometry | text, integer | FUNCTION |
| public.st_geomfromtext | geometry | text | FUNCTION |
| public.st_geomfromtext | geometry | text, integer | FUNCTION |
| public.st_wkttosql | geometry | text | FUNCTION |
| public.st_pointfromtext | geometry | text | FUNCTION |
| public.st_pointfromtext | geometry | text, integer | FUNCTION |
| public.st_linefromtext | geometry | text | FUNCTION |
| public.st_linefromtext | geometry | text, integer | FUNCTION |
| public.st_polyfromtext | geometry | text | FUNCTION |
| public.st_polyfromtext | geometry | text, integer | FUNCTION |
| public.st_polygonfromtext | geometry | text, integer | FUNCTION |
| public.st_polygonfromtext | geometry | text | FUNCTION |
| public.st_mlinefromtext | geometry | text, integer | FUNCTION |
| public.st_mlinefromtext | geometry | text | FUNCTION |
| public.st_multilinestringfromtext | geometry | text | FUNCTION |
| public.st_multilinestringfromtext | geometry | text, integer | FUNCTION |
| public.st_mpointfromtext | geometry | text, integer | FUNCTION |
| public.st_mpointfromtext | geometry | text | FUNCTION |
| public.st_multipointfromtext | geometry | text | FUNCTION |
| public.st_mpolyfromtext | geometry | text, integer | FUNCTION |
| public.st_mpolyfromtext | geometry | text | FUNCTION |
| public.st_multipolygonfromtext | geometry | text, integer | FUNCTION |
| public.st_multipolygonfromtext | geometry | text | FUNCTION |
| public.st_geomcollfromtext | geometry | text, integer | FUNCTION |
| public.st_geomcollfromtext | geometry | text | FUNCTION |
| public.st_geomfromwkb | geometry | bytea | FUNCTION |
| public.st_geomfromwkb | geometry | bytea, integer | FUNCTION |
| public.st_pointfromwkb | geometry | bytea, integer | FUNCTION |
| public.st_pointfromwkb | geometry | bytea | FUNCTION |
| public.st_linefromwkb | geometry | bytea, integer | FUNCTION |
| public.st_linefromwkb | geometry | bytea | FUNCTION |
| public.st_linestringfromwkb | geometry | bytea, integer | FUNCTION |
| public.st_linestringfromwkb | geometry | bytea | FUNCTION |
| public.st_polyfromwkb | geometry | bytea, integer | FUNCTION |
| public.st_polyfromwkb | geometry | bytea | FUNCTION |
| public.st_polygonfromwkb | geometry | bytea, integer | FUNCTION |
| public.st_polygonfromwkb | geometry | bytea | FUNCTION |
| public.st_mpointfromwkb | geometry | bytea, integer | FUNCTION |
| public.st_mpointfromwkb | geometry | bytea | FUNCTION |
| public.st_multipointfromwkb | geometry | bytea, integer | FUNCTION |
| public.st_multipointfromwkb | geometry | bytea | FUNCTION |
| public.st_multilinefromwkb | geometry | bytea | FUNCTION |
| public.st_mlinefromwkb | geometry | bytea, integer | FUNCTION |
| public.st_mlinefromwkb | geometry | bytea | FUNCTION |
| public.st_mpolyfromwkb | geometry | bytea, integer | FUNCTION |
| public.st_mpolyfromwkb | geometry | bytea | FUNCTION |
| public.st_multipolyfromwkb | geometry | bytea, integer | FUNCTION |
| public.st_multipolyfromwkb | geometry | bytea | FUNCTION |
| public.st_geomcollfromwkb | geometry | bytea, integer | FUNCTION |
| public.st_geomcollfromwkb | geometry | bytea | FUNCTION |
| public._st_maxdistance | float8 | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_maxdistance | float8 | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_closestpoint | geometry | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_shortestline | geometry | geom1 geometry, geom2 geometry | FUNCTION |
| public._st_longestline | geometry | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_longestline | geometry | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_swapordinates | geometry | geom geometry, ords cstring | FUNCTION |
| public.st_flipcoordinates | geometry | geometry | FUNCTION |
| public.st_bdpolyfromtext | geometry | text, integer | FUNCTION |
| public.st_bdmpolyfromtext | geometry | text, integer | FUNCTION |
| public.geography_typmod_in | int4 | cstring[] | FUNCTION |
| public.geography_typmod_out | cstring | integer | FUNCTION |
| public.geography_in | geography | cstring, oid, integer | FUNCTION |
| public.geography_out | cstring | geography | FUNCTION |
| public.geography_recv | geography | internal, oid, integer | FUNCTION |
| public.geography_send | bytea | geography | FUNCTION |
| public.geography_analyze | bool | internal | FUNCTION |
| public.geography | geography | geography, integer, boolean | FUNCTION |
| public.geography | geography | bytea | FUNCTION |
| public.bytea | bytea | geography | FUNCTION |
| public.st_astext | text | geography | FUNCTION |
| public.st_astext | text | geography, integer | FUNCTION |
| public.st_astext | text | text | FUNCTION |
| public.st_geographyfromtext | geography | text | FUNCTION |
| public.st_geogfromtext | geography | text | FUNCTION |
| public.st_geogfromwkb | geography | bytea | FUNCTION |
| public.postgis_typmod_dims | int4 | integer | FUNCTION |
| public.postgis_typmod_srid | int4 | integer | FUNCTION |
| public.postgis_typmod_type | text | integer | FUNCTION |
| public.geography | geography | geometry | FUNCTION |
| public.geometry | geometry | geography | FUNCTION |
| public.geography_gist_consistent | bool | internal, geography, integer | FUNCTION |
| public.geography_gist_compress | internal | internal | FUNCTION |
| public.geography_gist_penalty | internal | internal, internal, internal | FUNCTION |
| public.geography_gist_picksplit | internal | internal, internal | FUNCTION |
| public.geography_gist_union | internal | bytea, internal | FUNCTION |
| public.geography_gist_same | internal | box2d, box2d, internal | FUNCTION |
| public.geography_gist_decompress | internal | internal | FUNCTION |
| public.geography_overlaps | bool | geography, geography | FUNCTION |
| public.geography_distance_knn | float8 | geography, geography | FUNCTION |
| public.geography_gist_distance | float8 | internal, geography, integer | FUNCTION |
| public.overlaps_geog | bool | gidx, geography | FUNCTION |
| public.overlaps_geog | bool | gidx, gidx | FUNCTION |
| public.overlaps_geog | bool | geography, gidx | FUNCTION |
| public.geog_brin_inclusion_add_value | bool | internal, internal, internal, internal | FUNCTION |
| public.geog_brin_inclusion_merge | internal | internal, internal | FUNCTION |
| public.geography_lt | bool | geography, geography | FUNCTION |
| public.geography_le | bool | geography, geography | FUNCTION |
| public.geography_gt | bool | geography, geography | FUNCTION |
| public.geography_ge | bool | geography, geography | FUNCTION |
| public.geography_eq | bool | geography, geography | FUNCTION |
| public.geography_cmp | int4 | geography, geography | FUNCTION |
| public.st_assvg | text | geog geography, rel integer DEFAULT 0, maxdecimaldigits integer DEFAULT 15 | FUNCTION |
| public.st_assvg | text | text | FUNCTION |
| public.st_asgml | text | version integer, geog geography, maxdecimaldigits integer DEFAULT 15, options integer DEFAULT 0, nprefix text DEFAULT 'gml'::text, id text DEFAULT ''::text | FUNCTION |
| public.st_asgml | text | geog geography, maxdecimaldigits integer DEFAULT 15, options integer DEFAULT 0, nprefix text DEFAULT 'gml'::text, id text DEFAULT ''::text | FUNCTION |
| public.st_asgml | text | text | FUNCTION |
| public.st_askml | text | geog geography, maxdecimaldigits integer DEFAULT 15, nprefix text DEFAULT ''::text | FUNCTION |
| public.st_askml | text | text | FUNCTION |
| public.st_asgeojson | text | geog geography, maxdecimaldigits integer DEFAULT 9, options integer DEFAULT 0 | FUNCTION |
| public.st_asgeojson | text | text | FUNCTION |
| public.st_distance | float8 | geog1 geography, geog2 geography, use_spheroid boolean DEFAULT true | FUNCTION |
| public.st_distance | float8 | text, text | FUNCTION |
| public._st_expand | geography | geography, double precision | FUNCTION |
| public._st_distanceuncached | float8 | geography, geography, double precision, boolean | FUNCTION |
| public._st_distanceuncached | float8 | geography, geography, boolean | FUNCTION |
| public._st_distanceuncached | float8 | geography, geography | FUNCTION |
| public._st_distancetree | float8 | geography, geography, double precision, boolean | FUNCTION |
| public._st_distancetree | float8 | geography, geography | FUNCTION |
| public._st_dwithinuncached | bool | geography, geography, double precision, boolean | FUNCTION |
| public._st_dwithinuncached | bool | geography, geography, double precision | FUNCTION |
| public.st_area | float8 | geog geography, use_spheroid boolean DEFAULT true | FUNCTION |
| public.st_area | float8 | text | FUNCTION |
| public.st_length | float8 | geog geography, use_spheroid boolean DEFAULT true | FUNCTION |
| public.st_length | float8 | text | FUNCTION |
| public.st_project | geography | geog geography, distance double precision, azimuth double precision | FUNCTION |
| public.st_project | geography | geog_from geography, geog_to geography, distance double precision | FUNCTION |
| public.st_azimuth | float8 | geog1 geography, geog2 geography | FUNCTION |
| public.st_perimeter | float8 | geog geography, use_spheroid boolean DEFAULT true | FUNCTION |
| public._st_pointoutside | geography | geography | FUNCTION |
| public.st_segmentize | geography | geog geography, max_segment_length double precision | FUNCTION |
| public._st_bestsrid | int4 | geography, geography | FUNCTION |
| public._st_bestsrid | int4 | geography | FUNCTION |
| public.st_asbinary | bytea | geography | FUNCTION |
| public.st_asbinary | bytea | geography, text | FUNCTION |
| public.st_asewkt | text | geography | FUNCTION |
| public.st_asewkt | text | geography, integer | FUNCTION |
| public.st_asewkt | text | text | FUNCTION |
| public.geometrytype | text | geography | FUNCTION |
| public.st_summary | text | geography | FUNCTION |
| public.st_geohash | text | geog geography, maxchars integer DEFAULT 0 | FUNCTION |
| public.st_srid | int4 | geog geography | FUNCTION |
| public.st_setsrid | geography | geog geography, srid integer | FUNCTION |
| public.st_centroid | geography | geography, use_spheroid boolean DEFAULT true | FUNCTION |
| public.st_centroid | geometry | text | FUNCTION |
| public._st_covers | bool | geog1 geography, geog2 geography | FUNCTION |
| public._st_dwithin | bool | geog1 geography, geog2 geography, tolerance double precision, use_spheroid boolean DEFAULT true | FUNCTION |
| public._st_coveredby | bool | geog1 geography, geog2 geography | FUNCTION |
| public.st_covers | bool | geog1 geography, geog2 geography | FUNCTION |
| public.st_dwithin | bool | geog1 geography, geog2 geography, tolerance double precision, use_spheroid boolean DEFAULT true | FUNCTION |
| public.st_coveredby | bool | geog1 geography, geog2 geography | FUNCTION |
| public.st_intersects | bool | geog1 geography, geog2 geography | FUNCTION |
| public.st_buffer | geography | geography, double precision | FUNCTION |
| public.st_buffer | geography | geography, double precision, integer | FUNCTION |
| public.st_buffer | geography | geography, double precision, text | FUNCTION |
| public.st_buffer | geometry | text, double precision | FUNCTION |
| public.st_buffer | geometry | text, double precision, integer | FUNCTION |
| public.st_buffer | geometry | text, double precision, text | FUNCTION |
| public.st_intersection | geography | geography, geography | FUNCTION |
| public.st_intersection | geometry | text, text | FUNCTION |
| public.st_covers | bool | text, text | FUNCTION |
| public.st_coveredby | bool | text, text | FUNCTION |
| public.st_dwithin | bool | text, text, double precision | FUNCTION |
| public.st_intersects | bool | text, text | FUNCTION |
| public.st_closestpoint | geography | geography, geography, use_spheroid boolean DEFAULT true | FUNCTION |
| public.st_closestpoint | geometry | text, text | FUNCTION |
| public.st_shortestline | geography | geography, geography, use_spheroid boolean DEFAULT true | FUNCTION |
| public.st_shortestline | geometry | text, text | FUNCTION |
| public.st_linesubstring | geography | geography, double precision, double precision | FUNCTION |
| public.st_linesubstring | geometry | text, double precision, double precision | FUNCTION |
| public.st_linelocatepoint | float8 | geography, geography, use_spheroid boolean DEFAULT true | FUNCTION |
| public.st_linelocatepoint | float8 | text, text | FUNCTION |
| public.st_lineinterpolatepoints | geography | geography, double precision, use_spheroid boolean DEFAULT true, repeat boolean DEFAULT true | FUNCTION |
| public.st_lineinterpolatepoints | geometry | text, double precision | FUNCTION |
| public.st_lineinterpolatepoint | geography | geography, double precision, use_spheroid boolean DEFAULT true | FUNCTION |
| public.st_lineinterpolatepoint | geometry | text, double precision | FUNCTION |
| public.st_distancesphere | float8 | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_distancesphere | float8 | geom1 geometry, geom2 geometry, radius double precision | FUNCTION |
| public.postgis_type_name | varchar | geomname character varying, coord_dimension integer, use_new_name boolean DEFAULT true | FUNCTION |
| public.postgis_constraint_srid | int4 | geomschema text, geomtable text, geomcolumn text | FUNCTION |
| public.postgis_constraint_dims | int4 | geomschema text, geomtable text, geomcolumn text | FUNCTION |
| public.postgis_constraint_type | varchar | geomschema text, geomtable text, geomcolumn text | FUNCTION |
| public.st_3ddistance | float8 | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_3dmaxdistance | float8 | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_3dclosestpoint | geometry | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_3dshortestline | geometry | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_3dlongestline | geometry | geom1 geometry, geom2 geometry | FUNCTION |
| public.st_coorddim | int2 | geometry geometry | FUNCTION |
| public.st_curvetoline | geometry | geom geometry, tol double precision DEFAULT 32, toltype integer DEFAULT 0, flags integer DEFAULT 0 | FUNCTION |
| public.st_hasarc | bool | geometry geometry | FUNCTION |
| public.st_linetocurve | geometry | geometry geometry | FUNCTION |
| public.st_numcurves | int4 | geometry geometry | FUNCTION |
| public.st_curven | geometry | geometry geometry, i integer | FUNCTION |
| public.st_point | geometry | double precision, double precision | FUNCTION |
| public.st_point | geometry | double precision, double precision, srid integer | FUNCTION |
| public.st_pointz | geometry | xcoordinate double precision, ycoordinate double precision, zcoordinate double precision, srid integer DEFAULT 0 | FUNCTION |
| public.st_pointm | geometry | xcoordinate double precision, ycoordinate double precision, mcoordinate double precision, srid integer DEFAULT 0 | FUNCTION |
| public.st_pointzm | geometry | xcoordinate double precision, ycoordinate double precision, zcoordinate double precision, mcoordinate double precision, srid integer DEFAULT 0 | FUNCTION |
| public.st_polygon | geometry | geometry, integer | FUNCTION |
| public.st_wkbtosql | geometry | wkb bytea | FUNCTION |
| public.st_locatebetween | geometry | geometry geometry, frommeasure double precision, tomeasure double precision, leftrightoffset double precision DEFAULT 0.0 | FUNCTION |
| public.st_locatealong | geometry | geometry geometry, measure double precision, leftrightoffset double precision DEFAULT 0.0 | FUNCTION |
| public.st_locatebetweenelevations | geometry | geometry geometry, fromelevation double precision, toelevation double precision | FUNCTION |
| public.st_interpolatepoint | float8 | line geometry, point geometry | FUNCTION |
| public.st_hexagon | geometry | size double precision, cell_i integer, cell_j integer, origin geometry DEFAULT '010100000000000000000000000000000000000000'::geometry | FUNCTION |
| public.st_square | geometry | size double precision, cell_i integer, cell_j integer, origin geometry DEFAULT '010100000000000000000000000000000000000000'::geometry | FUNCTION |
| public.st_hexagongrid | record | size double precision, bounds geometry, OUT geom geometry, OUT i integer, OUT j integer | FUNCTION |
| public.st_squaregrid | record | size double precision, bounds geometry, OUT geom geometry, OUT i integer, OUT j integer | FUNCTION |
| public.contains_2d | bool | box2df, geometry | FUNCTION |
| public.is_contained_2d | bool | box2df, geometry | FUNCTION |
| public.overlaps_2d | bool | box2df, geometry | FUNCTION |
| public.overlaps_2d | bool | box2df, box2df | FUNCTION |
| public.contains_2d | bool | box2df, box2df | FUNCTION |
| public.is_contained_2d | bool | box2df, box2df | FUNCTION |
| public.contains_2d | bool | geometry, box2df | FUNCTION |
| public.is_contained_2d | bool | geometry, box2df | FUNCTION |
| public.overlaps_2d | bool | geometry, box2df | FUNCTION |
| public.overlaps_nd | bool | gidx, geometry | FUNCTION |
| public.overlaps_nd | bool | gidx, gidx | FUNCTION |
| public.overlaps_nd | bool | geometry, gidx | FUNCTION |
| public.geom2d_brin_inclusion_add_value | bool | internal, internal, internal, internal | FUNCTION |
| public.geom2d_brin_inclusion_merge | internal | internal, internal | FUNCTION |
| public.geom3d_brin_inclusion_add_value | bool | internal, internal, internal, internal | FUNCTION |
| public.geom3d_brin_inclusion_merge | internal | internal, internal | FUNCTION |
| public.geom4d_brin_inclusion_add_value | bool | internal, internal, internal, internal | FUNCTION |
| public.geom4d_brin_inclusion_merge | internal | internal, internal | FUNCTION |
| public.st_simplifypolygonhull | geometry | geom geometry, vertex_fraction double precision, is_outer boolean DEFAULT true | FUNCTION |
| public.st_concavehull | geometry | param_geom geometry, param_pctconvex double precision, param_allow_holes boolean DEFAULT false | FUNCTION |
| public._st_asx3d | text | integer, geometry, integer, integer, text | FUNCTION |
| public.st_asx3d | text | geom geometry, maxdecimaldigits integer DEFAULT 15, options integer DEFAULT 0 | FUNCTION |
| public.st_angle | float8 | line1 geometry, line2 geometry | FUNCTION |
| public.st_3dlineinterpolatepoint | geometry | geometry, double precision | FUNCTION |
| public.geometry_spgist_config_2d | void | internal, internal | FUNCTION |
| public.geometry_spgist_choose_2d | void | internal, internal | FUNCTION |
| public.geometry_spgist_picksplit_2d | void | internal, internal | FUNCTION |
| public.geometry_spgist_inner_consistent_2d | void | internal, internal | FUNCTION |
| public.geometry_spgist_leaf_consistent_2d | bool | internal, internal | FUNCTION |
| public.geometry_spgist_compress_2d | internal | internal | FUNCTION |
| public.geometry_overlaps_3d | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public.geometry_contains_3d | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public.geometry_contained_3d | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public.geometry_same_3d | bool | geom1 geometry, geom2 geometry | FUNCTION |
| public.geometry_spgist_config_3d | void | internal, internal | FUNCTION |
| public.geometry_spgist_choose_3d | void | internal, internal | FUNCTION |
| public.geometry_spgist_picksplit_3d | void | internal, internal | FUNCTION |
| public.geometry_spgist_inner_consistent_3d | void | internal, internal | FUNCTION |
| public.geometry_spgist_leaf_consistent_3d | bool | internal, internal | FUNCTION |
| public.geometry_spgist_compress_3d | internal | internal | FUNCTION |
| public.geometry_spgist_config_nd | void | internal, internal | FUNCTION |
| public.geometry_spgist_choose_nd | void | internal, internal | FUNCTION |
| public.geometry_spgist_picksplit_nd | void | internal, internal | FUNCTION |
| public.geometry_spgist_inner_consistent_nd | void | internal, internal | FUNCTION |
| public.geometry_spgist_leaf_consistent_nd | bool | internal, internal | FUNCTION |
| public.geometry_spgist_compress_nd | internal | internal | FUNCTION |
| public.geography_spgist_config_nd | void | internal, internal | FUNCTION |
| public.geography_spgist_choose_nd | void | internal, internal | FUNCTION |
| public.geography_spgist_picksplit_nd | void | internal, internal | FUNCTION |
| public.geography_spgist_inner_consistent_nd | void | internal, internal | FUNCTION |
| public.geography_spgist_leaf_consistent_nd | bool | internal, internal | FUNCTION |
| public.geography_spgist_compress_nd | internal | internal | FUNCTION |
| public.st_letters | geometry | letters text, font json DEFAULT NULL::json | FUNCTION |
| public.st_removeirrelevantpointsforview | geometry | geometry, box2d, boolean DEFAULT false | FUNCTION |
| public.st_removesmallparts | geometry | geometry, double precision, double precision | FUNCTION |
| public.levenshtein | int4 | text, text | FUNCTION |
| public.levenshtein | int4 | text, text, integer, integer, integer | FUNCTION |
| public.levenshtein_less_equal | int4 | text, text, integer | FUNCTION |
| public.levenshtein_less_equal | int4 | text, text, integer, integer, integer, integer | FUNCTION |
| public.metaphone | text | text, integer | FUNCTION |
| public.soundex | text | text | FUNCTION |
| public.text_soundex | text | text | FUNCTION |
| public.difference | int4 | text, text | FUNCTION |
| public.dmetaphone | text | text | FUNCTION |
| public.dmetaphone_alt | text | text | FUNCTION |
| public.daitch_mokotoff | _text | text | FUNCTION |
| public.pg_stat_statements_reset | void | userid oid DEFAULT 0, dbid oid DEFAULT 0, queryid bigint DEFAULT 0 | FUNCTION |
| public.forbid_mutation | trigger |  | FUNCTION |
| public.set_limit | float4 | real | FUNCTION |
| public.show_limit | float4 |  | FUNCTION |
| public.show_trgm | _text | text | FUNCTION |
| public.similarity | float4 | text, text | FUNCTION |
| public.similarity_op | bool | text, text | FUNCTION |
| public.word_similarity | float4 | text, text | FUNCTION |
| public.word_similarity_op | bool | text, text | FUNCTION |
| public.word_similarity_commutator_op | bool | text, text | FUNCTION |
| public.similarity_dist | float4 | text, text | FUNCTION |
| public.word_similarity_dist_op | float4 | text, text | FUNCTION |
| public.word_similarity_dist_commutator_op | float4 | text, text | FUNCTION |
| public.gtrgm_in | gtrgm | cstring | FUNCTION |
| public.gtrgm_out | cstring | gtrgm | FUNCTION |
| public.gtrgm_consistent | bool | internal, text, smallint, oid, internal | FUNCTION |
| public.gtrgm_distance | float8 | internal, text, smallint, oid, internal | FUNCTION |
| public.gtrgm_compress | internal | internal | FUNCTION |
| public.gtrgm_decompress | internal | internal | FUNCTION |
| public.gtrgm_penalty | internal | internal, internal, internal | FUNCTION |
| public.gtrgm_picksplit | internal | internal, internal | FUNCTION |
| public.gtrgm_union | gtrgm | internal, internal | FUNCTION |
| public.gtrgm_same | internal | gtrgm, gtrgm, internal | FUNCTION |
| public.gin_extract_value_trgm | internal | text, internal | FUNCTION |
| public.gin_extract_query_trgm | internal | text, internal, smallint, internal, internal, internal, internal | FUNCTION |
| public.gin_trgm_consistent | bool | internal, smallint, text, integer, internal, internal, internal, internal | FUNCTION |
| public.gin_trgm_triconsistent | char | internal, smallint, text, integer, internal, internal, internal | FUNCTION |
| public.strict_word_similarity | float4 | text, text | FUNCTION |
| public.strict_word_similarity_op | bool | text, text | FUNCTION |
| public.strict_word_similarity_commutator_op | bool | text, text | FUNCTION |
| public.strict_word_similarity_dist_op | float4 | text, text | FUNCTION |
| public.strict_word_similarity_dist_commutator_op | float4 | text, text | FUNCTION |
| public.gtrgm_options | void | internal | FUNCTION |
| public.mw_normalize_skill_term | text | term text | FUNCTION |
| public.mw_normalized_skill_names | _text | resume jsonb | FUNCTION |
| public.mw_normalized_company_names | _text | resume jsonb | FUNCTION |
| public.mw_normalized_certificate_names | _text | resume jsonb | FUNCTION |
| public.mw_company_name_key | text | name text | FUNCTION |
| public.mw_company_name_core | text | name text | FUNCTION |
| public.mw_company_name_form | text | name text | FUNCTION |
| public.mw_normalize_occupation | text | s text | FUNCTION |
| public.job_publication_tombstone | trigger |  | FUNCTION |
| public.mw_normalized_job_skill_names | _text | posting jsonb | FUNCTION |
| public.job_first_publication | trigger |  | FUNCTION |

## Enums

| Name | Values |
| ---- | ------- |
| paradedb.rangerelation | Intersects, Contains, Within |
| paradedb.testtable | Items, Orders, Parts, Deliveries, Customers |

## Relations

```mermaid
erDiagram

"public.jobs" }o--|| "public.organizations" : ""
"public.profile_versions" }o--|| "public.persons" : ""
"public.interests" }o--|| "public.organizations" : ""
"public.match_outcomes" }o--|| "public.organizations" : ""
"restricted.protected_attributes" }o--|| "public.persons" : ""
"public.consent_records" }o--|| "public.organizations" : ""
"public.disclosure_events" }o--|| "public.organizations" : ""
"public.messages" }o--|| "public.organizations" : ""
"public.messages" }o--|| "public.persons" : ""
"public.messages" }o--|| "public.threads" : ""
"public.thread_participants" }o--|| "public.organizations" : ""
"public.thread_participants" }o--|| "public.persons" : ""
"public.thread_participants" }o--|| "public.threads" : ""
"public.threads" }o--|| "public.organizations" : ""
"public.job_versions" }o--|| "public.organizations" : ""
"public.job_versions" }o--|| "public.jobs" : ""
"public.candidacies" }o--|| "public.organizations" : ""
"public.candidacies" }o--|| "public.persons" : ""
"public.candidacies" }o--|| "public.requisitions" : ""
"public.requisitions" }o--|| "public.organizations" : ""
"public.requisitions" }o--o| "public.jobs" : ""
"public.requisitions" }o--o| "public.agreements" : ""
"public.interview_slots" }o--|| "public.organizations" : ""
"public.interview_slots" }o--o| "public.persons" : ""
"public.interview_slots" }o--o| "public.persons" : ""
"public.interview_slots" }o--|| "public.candidacies" : ""
"public.thread_workstates" }o--|| "public.organizations" : ""
"public.thread_workstates" }o--o| "public.persons" : ""
"public.thread_workstates" }o--|| "public.threads" : ""
"public.org_memberships" }o--|| "public.organizations" : ""
"public.org_memberships" }o--|| "public.persons" : ""
"public.talent_pool_members" }o--|| "public.organizations" : ""
"public.talent_pool_members" }o--|| "public.persons" : ""
"public.talent_pool_members" }o--|| "public.talent_pools" : ""
"public.talent_pools" }o--|| "public.organizations" : ""
"public.talent_pools" }o--o| "public.jobs" : ""
"public.candidate_evaluations" }o--|| "public.organizations" : ""
"public.candidate_evaluations" }o--|| "public.persons" : ""
"public.employments" }o--|| "public.organizations" : ""
"public.employments" }o--|| "public.persons" : ""
"public.employments" }o--o| "public.candidacies" : ""
"public.trusted_issuers" }o--|| "public.organizations" : ""
"public.candidate_auth_accounts" }o--|| "public.candidate_auth_users" : ""
"public.candidate_auth_sessions" }o--|| "public.candidate_auth_users" : ""
"public.candidate_auth_users" }o--|| "public.persons" : ""
"public.org_staff_invitations" }o--|| "public.organizations" : ""
"public.org_staff_invitations" }o--|| "public.persons" : ""
"public.staff_auth_accounts" }o--|| "public.staff_auth_users" : ""
"public.staff_auth_passkeys" }o--|| "public.staff_auth_users" : ""
"public.staff_auth_sessions" }o--|| "public.staff_auth_users" : ""
"public.staff_auth_two_factors" }o--|| "public.staff_auth_users" : ""
"public.staff_auth_users" }o--|| "public.organizations" : ""
"public.staff_auth_users" }o--|| "public.persons" : ""
"public.evaluation_request_items" }o--|| "public.organizations" : ""
"public.evaluation_request_items" }o--|| "public.persons" : ""
"public.evaluation_request_items" }o--|| "public.evaluation_requests" : ""
"public.evaluation_requests" }o--|| "public.organizations" : ""
"public.evaluation_requests" }o--o| "public.jobs" : ""
"public.evaluation_requests" }o--|| "public.persons" : ""
"public.evaluation_requests" }o--o| "public.persons" : ""
"public.evaluation_requests" }o--o| "public.interview_slots" : ""
"public.evaluation_requests" }o--o| "public.agreements" : ""
"public.availability_slots" }o--|| "public.persons" : ""
"public.candidate_standing_delegations" }o--|| "public.persons" : ""
"public.delegation_consumptions" }o--|| "public.organizations" : ""
"public.agent_activity_events" }o--|| "public.organizations" : ""
"public.profile_import_sources" }o--|| "public.persons" : ""
"public.suggestion_dismissals" }o--|| "public.persons" : ""
"public.organization_profiles" |o--|| "public.organizations" : ""
"public.job_briefs" }o--|| "public.organizations" : ""
"public.job_briefs" |o--|| "public.jobs" : ""
"public.job_staff_assignments" }o--|| "public.organizations" : ""
"public.job_staff_assignments" }o--|| "public.jobs" : ""
"public.job_staff_assignments" }o--|| "public.persons" : ""
"public.organization_import_sources" }o--|| "public.organizations" : ""
"public.organization_import_sources" }o--o| "public.jobs" : ""
"public.employer_ask_responses" }o--|| "public.organizations" : ""
"public.employer_ask_responses" }o--|| "public.jobs" : ""
"public.notification_preferences" }o--|| "public.persons" : ""
"public.push_deliveries" }o--|| "public.push_subscriptions" : ""
"public.push_subscriptions" }o--|| "public.persons" : ""
"public.impressions" }o--|| "public.organizations" : ""
"public.candidacy_transitions" }o--|| "public.organizations" : ""
"public.notification_deliveries" }o--|| "public.organizations" : ""
"public.staff_auth_sso_providers" }o--|| "public.organizations" : ""
"public.staff_auth_sso_providers" }o--o| "public.staff_auth_users" : ""
"public.candidate_job_assessments" }o--|| "public.organizations" : ""
"public.candidate_job_assessments" }o--|| "public.jobs" : ""
"public.candidate_job_assessments" }o--|| "public.persons" : ""
"public.candidate_auth_oauth_access_tokens" }o--o| "public.candidate_auth_sessions" : ""
"public.candidate_auth_oauth_access_tokens" }o--|| "public.candidate_auth_users" : ""
"public.candidate_auth_oauth_access_tokens" }o--|| "public.candidate_auth_oauth_clients" : ""
"public.candidate_auth_oauth_access_tokens" }o--o| "public.candidate_auth_oauth_refresh_tokens" : ""
"public.candidate_auth_oauth_clients" }o--o| "public.candidate_auth_users" : ""
"public.candidate_auth_oauth_consents" }o--|| "public.candidate_auth_users" : ""
"public.candidate_auth_oauth_consents" }o--|| "public.candidate_auth_oauth_clients" : ""
"public.interview_confirmations" }o--|| "public.organizations" : ""
"public.job_brief_criteria" }o--|| "public.organizations" : ""
"public.job_brief_criteria" }o--|| "public.jobs" : ""
"public.job_brief_versions" }o--|| "public.organizations" : ""
"public.job_brief_versions" }o--|| "public.jobs" : ""
"public.job_fit_reports" }o--|| "public.organizations" : ""
"public.job_fit_reports" }o--|| "public.jobs" : ""
"public.job_fit_reports" }o--|| "public.persons" : ""
"public.candidate_refusals" }o--o| "public.organizations" : ""
"public.candidate_refusals" }o--|| "public.persons" : ""
"public.match_declines" }o--|| "public.organizations" : ""
"public.match_declines" }o--o| "public.jobs" : ""
"public.match_declines" }o--o| "public.persons" : ""
"public.match_declines" }o--|| "public.persons" : ""
"public.match_declines" }o--o| "public.persons" : ""
"public.match_declines" }o--o| "public.agreements" : ""
"public.job_brief_revision_proposals" }o--|| "public.organizations" : ""
"public.job_brief_revision_proposals" }o--|| "public.jobs" : ""
"public.organization_brief_default_versions" }o--|| "public.organizations" : ""
"public.organization_brief_defaults" |o--|| "public.organizations" : ""
"public.organization_source_connections" }o--|| "public.organizations" : ""
"public.material_consent_records" }o--o| "public.organizations" : ""
"public.candidate_auth_passkeys" }o--|| "public.candidate_auth_users" : ""
"public.candidate_auth_two_factors" }o--|| "public.candidate_auth_users" : ""
"public.material_requests" }o--|| "public.organizations" : ""
"public.material_requests" }o--o| "public.jobs" : ""
"public.material_requests" }o--|| "public.persons" : ""
"public.material_requests" }o--o| "public.persons" : ""
"public.material_requests" }o--o| "public.agreements" : ""
"public.candidate_private_conditions" }o--|| "public.persons" : ""
"public.condition_compile_residues" }o--|| "public.persons" : ""
"public.person_calendar_connections" }o--|| "public.persons" : ""
"public.staff_auth_oauth_access_tokens" }o--o| "public.staff_auth_sessions" : ""
"public.staff_auth_oauth_access_tokens" }o--|| "public.staff_auth_users" : ""
"public.staff_auth_oauth_access_tokens" }o--|| "public.staff_auth_oauth_clients" : ""
"public.staff_auth_oauth_access_tokens" }o--o| "public.staff_auth_oauth_refresh_tokens" : ""
"public.staff_auth_oauth_clients" }o--o| "public.staff_auth_users" : ""
"public.staff_auth_oauth_consents" }o--|| "public.staff_auth_users" : ""
"public.staff_auth_oauth_consents" }o--|| "public.staff_auth_oauth_clients" : ""
"public.job_evaluation_forms" }o--|| "public.organizations" : ""
"public.job_evaluation_forms" |o--|| "public.jobs" : ""
"public.match_rankings" }o--|| "public.organizations" : ""
"public.match_rankings" }o--|| "public.jobs" : ""
"public.match_rankings" }o--|| "public.persons" : ""
"public.person_webhook_endpoints" }o--|| "public.persons" : ""
"public.person_webhook_deliveries" }o--|| "public.person_webhook_endpoints" : ""
"public.candidacy_decision_records" }o--|| "public.organizations" : ""
"public.candidacy_decision_records" }o--o| "public.jobs" : ""
"public.candidacy_decision_records" }o--|| "public.persons" : ""
"public.candidacy_decision_records" }o--|| "public.candidacies" : ""
"public.candidacy_decision_records" }o--o| "public.agreements" : ""
"public.frame_consultation_dismissals" }o--|| "public.persons" : ""
"public.sms_spend_ledger" }o--|| "public.persons" : ""
"public.phone_verification_requests" }o--|| "public.persons" : ""
"public.contact_share_records" }o--|| "public.organizations" : ""
"public.organization_known_names" }o--|| "public.organizations" : ""
"public.candidate_refusal_suggestion_dismissals" }o--|| "public.organizations" : ""
"public.candidate_refusal_suggestion_dismissals" }o--|| "public.persons" : ""
"public.job_external_publications" }o--|| "public.organizations" : ""
"public.job_external_publications" }o--|| "public.jobs" : ""
"public.job_external_publication_changes" }o--|| "public.organizations" : ""
"public.job_external_publication_changes" }o--|| "public.jobs" : ""
"public.job_conditions" }o--|| "public.organizations" : ""
"public.job_conditions" }o--|| "public.jobs" : ""
"public.thread_topics" }o--|| "public.organizations" : ""
"public.thread_topics" }o--|| "public.threads" : ""
"public.agreements" }o--|| "public.organizations" : ""
"public.agreements" }o--o| "public.persons" : ""
"public.agreements" }o--o| "public.persons" : ""
"public.agreements" }o--o| "public.threads" : ""
"public.proposal_requests" }o--|| "public.organizations" : ""
"public.proposal_requests" }o--|| "public.persons" : ""
"public.proposal_requests" }o--|| "public.threads" : ""
"public.job_publication_outbox" }o--|| "public.organizations" : ""
"public.match_cards" }o--|| "public.organizations" : ""
"public.match_cards" }o--|| "public.jobs" : ""
"public.match_cards" }o--|| "public.persons" : ""
"public.sms_code_sends" }o--|| "public.persons" : ""
"public.drafting_instructions" }o--|| "public.persons" : ""
"public.conversation_reply_drafts" }o--|| "public.persons" : ""
"public.conversation_reply_drafts" }o--|| "public.messages" : ""
"public.conversation_reply_drafts" }o--|| "public.threads" : ""
"public.conversation_asked_facts" }o--|| "public.persons" : ""
"public.conversation_asked_facts" }o--|| "public.messages" : ""
"public.conversation_asked_facts" }o--|| "public.threads" : ""
"public.interest_note_drafts" }o--|| "public.jobs" : ""
"public.interest_note_drafts" }o--|| "public.persons" : ""
"public.candidate_auth_oauth_client_resources" }o--|| "public.candidate_auth_oauth_clients" : ""
"public.candidate_auth_oauth_client_resources" }o--|| "public.candidate_auth_oauth_resources" : ""
"public.candidate_auth_oauth_refresh_tokens" }o--o| "public.candidate_auth_sessions" : ""
"public.candidate_auth_oauth_refresh_tokens" }o--|| "public.candidate_auth_users" : ""
"public.candidate_auth_oauth_refresh_tokens" }o--|| "public.candidate_auth_oauth_clients" : ""
"public.staff_auth_oauth_client_resources" }o--|| "public.staff_auth_oauth_clients" : ""
"public.staff_auth_oauth_client_resources" }o--|| "public.staff_auth_oauth_resources" : ""
"public.staff_auth_oauth_refresh_tokens" }o--o| "public.staff_auth_sessions" : ""
"public.staff_auth_oauth_refresh_tokens" }o--|| "public.staff_auth_users" : ""
"public.staff_auth_oauth_refresh_tokens" }o--|| "public.staff_auth_oauth_clients" : ""
"public.job_publication_deliveries" }o--|| "public.organizations" : ""
"public.reply_assist_consents" }o--|| "public.persons" : ""
"public.erased_selection_counts" }o--|| "public.organizations" : ""
"public.erased_selection_counts" }o--|| "public.requisitions" : ""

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
"public.jobs" {
  uuid id
  text title
  jsonb posting
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  uuid organization_id FK
  timestamp_with_time_zone published_at
  boolean assignee_only
  timestamp_with_time_zone first_published_at
  boolean publication_history_known
}
"public.chunks" {
  uuid id
  text owner_type
  uuid owner_id
  text source
  text section
  text text
  vector_1536_ embedding
  timestamp_with_time_zone created_at
  text embedding_model
  integer embedding_dims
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
"public.profile_versions" {
  uuid id
  uuid person_id FK
  integer version
  jsonb resume
  timestamp_with_time_zone created_at
}
"public.interests" {
  uuid id
  uuid organization_id FK
  text provenance
  timestamp_with_time_zone occurred_at
  timestamp_with_time_zone created_at
  uuid actor_token
  text direction
  uuid person_token
  uuid job_id
  text kind
  text rationale
  text note
}
"public.availability_signals" {
  uuid id
  text provenance
  timestamp_with_time_zone occurred_at
  timestamp_with_time_zone created_at
  uuid person_token
  text kind
  timestamp_with_time_zone effective_from
}
"public.match_outcomes" {
  uuid id
  uuid organization_id FK
  text provenance
  timestamp_with_time_zone occurred_at
  timestamp_with_time_zone created_at
  uuid person_token
  uuid job_id
  text kind
  jsonb detail
  uuid agreement_id
}
"public.verification_annotations" {
  uuid id
  text provenance
  timestamp_with_time_zone occurred_at
  timestamp_with_time_zone created_at
  uuid person_token
  text claim_path
  text state
  text method
  timestamp_with_time_zone verified_at
  uuid verified_by_token
  text issuer_trust_level
  jsonb evidence_ref
}
"restricted.protected_attributes" {
  uuid id
  uuid person_id FK
  text kind
  jsonb value
  text consent_ref
  timestamp_with_time_zone collected_at
}
"public.consent_records" {
  uuid id
  text provenance
  timestamp_with_time_zone occurred_at
  timestamp_with_time_zone created_at
  uuid person_token
  uuid grantee_organization_id FK
  text kind
  text level
  text grant_trigger
  text end_trigger
}
"public.disclosure_events" {
  uuid id
  text provenance
  timestamp_with_time_zone occurred_at
  timestamp_with_time_zone created_at
  uuid person_token
  uuid grantee_organization_id FK
  uuid material_id
  text material_action
}
"public.messages" {
  uuid id
  uuid organization_id FK
  uuid thread_id FK
  uuid sender_person_id FK
  text body
  timestamp_with_time_zone created_at
  text origin
}
"public.thread_participants" {
  uuid id
  uuid organization_id FK
  uuid thread_id FK
  uuid person_id FK
  text role
  timestamp_with_time_zone created_at
}
"public.threads" {
  uuid id
  uuid organization_id FK
  text subject_kind
  uuid subject_ref
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  timestamp_with_time_zone closed_at
}
"public.job_versions" {
  uuid id
  uuid organization_id FK
  uuid job_id FK
  integer version
  jsonb posting
  timestamp_with_time_zone created_at
}
"public.candidacies" {
  uuid id
  uuid organization_id FK
  uuid requisition_id FK
  uuid person_id FK
  text state
  integer profile_version
  timestamp_with_time_zone applied_at
  timestamp_with_time_zone state_changed_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
"public.requisitions" {
  uuid id
  uuid organization_id FK
  uuid job_id FK
  text state
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  uuid agreement_id FK
}
"public.interview_slots" {
  uuid id
  uuid organization_id FK
  uuid candidacy_id FK
  timestamp_with_time_zone starts_at
  timestamp_with_time_zone ends_at
  text status
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  text candidate_response
  timestamp_with_time_zone responded_at
  uuid confirmed_by_person_id FK
  timestamp_with_time_zone confirmed_at
  uuid cancelled_by_person_id FK
  timestamp_with_time_zone cancelled_at
  text candidate_verdict
  timestamp_with_time_zone candidate_verdict_at
  text employer_verdict
  timestamp_with_time_zone employer_verdict_at
  integer debrief_reminder_count
  timestamp_with_time_zone debrief_last_reminded_at
  jsonb contact
  text cancelled_by
  text candidate_availability_note
  timestamp_with_time_zone candidate_availability_registered_at
}
"public.thread_workstates" {
  uuid id
  uuid organization_id FK
  uuid thread_id FK
  text status
  uuid assignee_person_id FK
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
"public.org_memberships" {
  uuid id
  uuid organization_id FK
  uuid person_id FK
  text role
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  timestamp_with_time_zone onboarded_at
}
"public.talent_pool_members" {
  uuid id
  uuid organization_id FK
  uuid pool_id FK
  uuid person_id FK
  text source
  timestamp_with_time_zone created_at
}
"public.talent_pools" {
  uuid id
  uuid organization_id FK
  text kind
  text name
  uuid job_id FK
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
"public.candidate_evaluations" {
  uuid id
  uuid organization_id FK
  uuid person_id FK
  text grade
  text note
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
"public.employments" {
  uuid id
  uuid person_id FK
  uuid organization_id FK
  uuid candidacy_id FK
  text title
  text employment_type
  date start_date
  date end_date
  text state
  text source
  text end_reason
  timestamp_with_time_zone created_at
}
"public.trusted_issuers" {
  uuid id
  uuid organization_id FK
  text issuer_ref
  text display_name
  text trust_level
  timestamp_with_time_zone created_at
}
"public.candidate_auth_accounts" {
  uuid id
  text account_id
  text provider_id
  uuid user_id FK
  text access_token
  text refresh_token
  text id_token
  timestamp_with_time_zone access_token_expires_at
  timestamp_with_time_zone refresh_token_expires_at
  text scope
  text password
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
"public.candidate_auth_sessions" {
  uuid id
  timestamp_with_time_zone expires_at
  text token
  text ip_address
  text user_agent
  uuid user_id FK
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  timestamp_with_time_zone last_verified_at
}
"public.candidate_auth_users" {
  uuid id
  text name
  text email
  boolean email_verified
  text image
  uuid person_id FK
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  boolean two_factor_enabled
}
"public.candidate_auth_verifications" {
  uuid id
  text identifier
  text value
  timestamp_with_time_zone expires_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
"public.org_staff_invitations" {
  uuid id
  uuid organization_id FK
  text email
  text role
  text token_hash
  uuid invited_by_person_id FK
  timestamp_with_time_zone expires_at
  timestamp_with_time_zone accepted_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  text token_sealed
}
"public.staff_auth_accounts" {
  uuid id
  text account_id
  text provider_id
  uuid user_id FK
  text access_token
  text refresh_token
  text id_token
  timestamp_with_time_zone access_token_expires_at
  timestamp_with_time_zone refresh_token_expires_at
  text scope
  text password
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
"public.staff_auth_passkeys" {
  uuid id
  text name
  text public_key
  uuid user_id FK
  text credential_id
  integer counter
  text device_type
  boolean backed_up
  text transports
  timestamp_with_time_zone created_at
  text aaguid
}
"public.staff_auth_sessions" {
  uuid id
  timestamp_with_time_zone expires_at
  text token
  text ip_address
  text user_agent
  uuid user_id FK
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  text sso_provider_id
  timestamp_with_time_zone last_verified_at
}
"public.staff_auth_two_factors" {
  uuid id
  text secret
  text backup_codes
  uuid user_id FK
  boolean verified
  integer failed_verification_count
  timestamp_with_time_zone locked_until
}
"public.staff_auth_users" {
  uuid id
  text name
  text email
  boolean email_verified
  text image
  boolean two_factor_enabled
  uuid person_id FK
  uuid organization_id FK
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  boolean require_password_change
}
"public.staff_auth_verifications" {
  uuid id
  text identifier
  text value
  timestamp_with_time_zone expires_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
"public.evaluation_request_items" {
  uuid id
  uuid organization_id FK
  uuid request_id FK
  uuid person_id FK
  timestamp_with_time_zone created_at
  text grade
  jsonb aspect_answers
  text note
  timestamp_with_time_zone evaluated_at
}
"public.evaluation_requests" {
  uuid id
  uuid organization_id FK
  uuid job_id FK
  uuid requester_person_id FK
  uuid evaluator_person_id FK
  timestamp_with_time_zone canceled_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  text origin
  uuid interview_slot_id FK
  timestamp_with_time_zone last_reminded_at
  integer reminder_count
  uuid agreement_id FK
}
"public.occupations" {
  text esco_uri
  timestamp_with_time_zone created_at
  uuid id
  text name_en
  text name_ja
  text name_zh_hans
  text name_zh_hant
  text description
  text__ alt_labels
  vector_1536_ embedding
  text embedding_model
  integer embedding_dims
  timestamp_with_time_zone normalized_at
  boolean not_an_occupation
}
"public.availability_slots" {
  uuid id
  uuid person_id FK
  timestamp_with_time_zone starts_at
  timestamp_with_time_zone ends_at
  text source
  timestamp_with_time_zone created_at
}
"public.candidate_standing_delegations" {
  uuid id
  uuid person_id FK
  text verb
  timestamp_with_time_zone revoked_at
}
"public.delegation_consumptions" {
  uuid id
  uuid organization_id FK
  uuid delegation_id
  uuid person_token
  uuid job_id
  text tool_name
  timestamp_with_time_zone occurred_at
  timestamp_with_time_zone created_at
  text provenance
  uuid agreement_id
}
"public.agent_activity_events" {
  uuid id
  uuid organization_id FK
  text provenance
  timestamp_with_time_zone occurred_at
  timestamp_with_time_zone created_at
  uuid person_token
  text kind
  uuid job_id
}
"public.profile_import_sources" {
  uuid id
  uuid person_id FK
  text kind
  text ref
  text label
  text status
  text error
  jsonb draft
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  text stage
  text thumbnail_ref
  text thumbnail_status
  text content
}
"public.suggestion_dismissals" {
  uuid id
  uuid person_id FK
  text rule_key
  text source_ref
  text kind
  timestamp_with_time_zone dismissed_at
}
"public.organization_profiles" {
  uuid id
  uuid organization_id FK
  jsonb profile
  timestamp_with_time_zone created_at
  integer version
}
"public.job_briefs" {
  uuid id
  uuid organization_id FK
  uuid job_id FK
  text meet_criteria
  text decline_criteria
  text salary_latitude
  text talking_points
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  integer version
  integer org_defaults_version
  jsonb org_overrides
}
"public.job_staff_assignments" {
  uuid id
  uuid organization_id FK
  uuid job_id FK
  uuid person_id FK
  text role
  timestamp_with_time_zone created_at
}
"public.organization_import_sources" {
  uuid id
  uuid organization_id FK
  uuid job_id FK
  text kind
  text ref
  text label
  text status
  text error
  jsonb draft
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  text content
  text stage
}
"public.employer_ask_responses" {
  uuid id
  uuid organization_id FK
  uuid job_id FK
  text rule
  text ref_key
  text response
  timestamp_with_time_zone created_at
}
"public.notification_preferences" {
  uuid id
  uuid person_id FK
  text kind
  text channel
  boolean enabled
  timestamp_with_time_zone created_at
}
"public.email_deliveries" {
  uuid id
  uuid notification_delivery_id
  integer attempts
  text last_error
  timestamp_with_time_zone delivered_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  text message_id
  text smtp_response
}
"public.push_deliveries" {
  uuid id
  uuid push_subscription_id FK
  uuid notification_delivery_id
  integer attempts
  text last_error
  timestamp_with_time_zone delivered_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
"public.push_subscriptions" {
  uuid id
  uuid person_id FK
  text endpoint
  text p256dh
  text auth
  text user_agent
  timestamp_with_time_zone last_used_at
  timestamp_with_time_zone disabled_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
"public.impressions" {
  uuid id
  uuid organization_id FK
  text provenance
  timestamp_with_time_zone occurred_at
  timestamp_with_time_zone created_at
  uuid viewer_token
  text item_kind
  uuid item_ref
  text surface
  integer rank
  text set_hash
  text ranker_version
  real score
  jsonb context
}
"public.candidacy_transitions" {
  uuid id
  uuid organization_id FK
  text provenance
  timestamp_with_time_zone occurred_at
  timestamp_with_time_zone created_at
  uuid candidacy_id
  uuid subject_token
  uuid job_id
  text from_state
  text to_state
  uuid actor_token
  uuid agreement_id
}
"public.notification_dedupe" {
  uuid recipient_token
  text kind
  text channel
  text dedupe_key
  timestamp_with_time_zone created_at
}
"public.notification_deliveries" {
  uuid id
  text provenance
  timestamp_with_time_zone occurred_at
  timestamp_with_time_zone created_at
  uuid recipient_token
  text kind
  text channel
  text subject_kind
  text subject_ref
  text dedupe_key
  uuid organization_id FK
  uuid job_id
  uuid seat_job_id
  uuid seat_agreement_id
  text addressed_to
}
"public.staff_auth_sso_providers" {
  uuid id
  text issuer
  text domain
  text oidc_config
  text saml_config
  uuid user_id FK
  text provider_id
  uuid organization_id FK
  timestamp_with_time_zone created_at
}
"public.org_signup_requests" {
  uuid id
  text company_name
  text founder_name
  text email
  text locale
  text token_hash
  timestamp_with_time_zone expires_at
  timestamp_with_time_zone consumed_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
"public.email_suppressions" {
  uuid id
  text email_hash
  text reason
  text source
  timestamp_with_time_zone last_event_at
  timestamp_with_time_zone created_at
}
"public.candidate_job_assessments" {
  uuid id
  uuid organization_id FK
  uuid job_id FK
  uuid person_id FK
  jsonb payload
  text input_digest
  timestamp_with_time_zone generated_at
  timestamp_with_time_zone created_at
}
"public.candidate_auth_oauth_access_tokens" {
  uuid id
  text client_id FK
  uuid user_id FK
  text__ scopes
  timestamp_with_time_zone created_at
  text token
  uuid session_id FK
  text reference_id
  text authorization_code_id
  text__ resources
  text__ requested_user_info_claims
  uuid refresh_id FK
  timestamp_with_time_zone expires_at
  timestamp_with_time_zone revoked
  jsonb confirmation
}
"public.candidate_auth_oauth_clients" {
  uuid id
  text name
  text icon
  jsonb metadata
  text client_id
  text client_secret
  boolean disabled
  uuid user_id FK
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  text client_discovery_id
  boolean skip_consent
  boolean enable_end_session
  text subject_type
  text__ scopes
  text__ client_credentials_scopes
  text uri
  text__ contacts
  text tos
  text policy
  text software_id
  text software_version
  text software_statement
  text__ redirect_uris
  text__ post_logout_redirect_uris
  text backchannel_logout_uri
  boolean backchannel_logout_session_required
  text token_endpoint_auth_method
  text application_type
  text jwks
  text jwks_uri
  text__ grant_types
  text__ response_types
  boolean require_pkce
  boolean dpop_bound_access_tokens
  text reference_id
}
"public.candidate_auth_oauth_consents" {
  uuid id
  text client_id FK
  uuid user_id FK
  text__ scopes
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  text reference_id
  text__ resources
  text__ requested_user_info_claims
}
"public.interview_confirmations" {
  uuid id
  text provenance
  timestamp_with_time_zone occurred_at
  timestamp_with_time_zone created_at
  uuid organization_id FK
  uuid job_id
  uuid candidacy_ref
  uuid agreement_id
}
"public.job_brief_criteria" {
  uuid id
  uuid organization_id FK
  uuid job_id FK
  integer brief_version
  jsonb payload
  text input_digest
  text model_id
  timestamp_with_time_zone created_at
}
"public.job_brief_versions" {
  uuid id
  uuid organization_id FK
  uuid job_id FK
  integer version
  timestamp_with_time_zone created_at
}
"public.job_fit_reports" {
  uuid id
  uuid organization_id FK
  uuid job_id FK
  uuid person_id FK
  jsonb payload
  text input_digest
  text model_id
  timestamp_with_time_zone generated_at
  timestamp_with_time_zone created_at
}
"public.candidate_refusals" {
  uuid id
  uuid person_id FK
  uuid refused_org_id FK
  timestamp_with_time_zone created_at
  timestamp_with_time_zone revoked_at
  text company_name
}
"public.match_declines" {
  uuid id
  uuid organization_id FK
  uuid person_id FK
  uuid job_id FK
  text kind
  text note
  uuid decided_by FK
  timestamp_with_time_zone resume_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone released_at
  uuid released_by FK
  timestamp_with_time_zone lapsed_at
  text lapse_cause
  uuid agreement_id FK
}
"public.job_brief_revision_proposals" {
  uuid id
  uuid organization_id FK
  uuid job_id FK
  integer brief_version
  jsonb payload
  text input_digest
  text model_id
  timestamp_with_time_zone generated_at
  text status
  timestamp_with_time_zone decided_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
"public.organization_brief_default_versions" {
  uuid id
  uuid organization_id FK
  integer version
  jsonb doc
  timestamp_with_time_zone created_at
}
"public.organization_brief_defaults" {
  uuid id
  uuid organization_id FK
  jsonb doc
  integer version
  timestamp_with_time_zone created_at
}
"public.organization_source_connections" {
  uuid id
  uuid organization_id FK
  text provider
  text access_token
  text refresh_token
  timestamp_with_time_zone access_token_expires_at
  text scope
  text account_label
  timestamp_with_time_zone invalid_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
"public.skill_terms" {
  text normalized
  text display
  integer person_count
}
"public.company_terms" {
  text normalized
  text display
  integer person_count
}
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
"public.candidate_auth_passkeys" {
  uuid id
  text name
  text public_key
  uuid user_id FK
  text credential_id
  integer counter
  text device_type
  boolean backed_up
  text transports
  timestamp_with_time_zone created_at
  text aaguid
}
"public.candidate_auth_two_factors" {
  uuid id
  text secret
  text backup_codes
  uuid user_id FK
  boolean verified
  integer failed_verification_count
  timestamp_with_time_zone locked_until
}
"public.material_requests" {
  uuid id
  uuid organization_id FK
  uuid job_id FK
  uuid person_id FK
  text origin
  text kind
  text detail
  text stage
  text note
  uuid requested_by_person_id FK
  text status
  text resolution
  uuid resolved_material_id
  timestamp_with_time_zone resolved_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  text decline_note
  uuid agreement_id FK
}
"public.candidate_private_conditions" {
  uuid id
  uuid person_id FK
  text text
  integer position
  text classification
  boolean enabled
  jsonb rule
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
"public.condition_compile_residues" {
  uuid id
  uuid person_id FK
  text fragment
  text kind
  jsonb concept_tags
  text digest
  timestamp_with_time_zone created_at
}
"public.person_calendar_connections" {
  uuid id
  uuid person_id FK
  text provider
  text external_account_id
  text account_email
  text access_token
  text refresh_token
  timestamp_with_time_zone access_token_expires_at
  text scope
  timestamp_with_time_zone invalid_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
"public.staff_auth_oauth_access_tokens" {
  uuid id
  text client_id FK
  uuid user_id FK
  text__ scopes
  timestamp_with_time_zone created_at
  text token
  uuid session_id FK
  text reference_id
  text authorization_code_id
  text__ resources
  text__ requested_user_info_claims
  uuid refresh_id FK
  timestamp_with_time_zone expires_at
  timestamp_with_time_zone revoked
  jsonb confirmation
}
"public.staff_auth_oauth_clients" {
  uuid id
  text name
  text icon
  jsonb metadata
  text client_id
  text client_secret
  boolean disabled
  uuid user_id FK
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  text client_discovery_id
  boolean skip_consent
  boolean enable_end_session
  text subject_type
  text__ scopes
  text__ client_credentials_scopes
  text uri
  text__ contacts
  text tos
  text policy
  text software_id
  text software_version
  text software_statement
  text__ redirect_uris
  text__ post_logout_redirect_uris
  text backchannel_logout_uri
  boolean backchannel_logout_session_required
  text token_endpoint_auth_method
  text application_type
  text jwks
  text jwks_uri
  text__ grant_types
  text__ response_types
  boolean require_pkce
  boolean dpop_bound_access_tokens
  text reference_id
}
"public.staff_auth_oauth_consents" {
  uuid id
  text client_id FK
  uuid user_id FK
  text__ scopes
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  text reference_id
  text__ resources
  text__ requested_user_info_claims
}
"public.job_evaluation_forms" {
  uuid job_id FK
  uuid organization_id FK
  jsonb aspects
  timestamp_with_time_zone created_at
}
"public.match_rankings" {
  uuid id
  text direction
  uuid organization_id FK
  uuid person_id FK
  uuid job_id FK
  integer rank
  real forward_score
  real fused_score
  integer ranking_count
  jsonb retrievers
  jsonb sections
  integer profile_version
  integer job_version
  text ranker_version
  timestamp_with_time_zone computed_at
  timestamp_with_time_zone created_at
}
"public.person_webhook_endpoints" {
  uuid id
  uuid person_id FK
  text url
  text secret
  text__ kinds
  boolean active
  timestamp_with_time_zone auto_disabled_at
  integer consecutive_failures
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  text registered_client_id
}
"public.person_webhook_deliveries" {
  uuid id
  uuid endpoint_id FK
  uuid notification_delivery_id
  text status
  integer attempts
  timestamp_with_time_zone last_attempt_at
  integer last_status_code
  text last_error
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
"public.candidacy_decision_records" {
  uuid id
  uuid organization_id FK
  uuid candidacy_id FK
  uuid job_id FK
  uuid person_id FK
  text stage
  jsonb aspect_answers
  text deciding_note
  text handoff_note
  timestamp_with_time_zone created_at
  uuid agreement_id FK
}
"public.llm_spend_ledger" {
  uuid id
  date day
  text lane
  integer count
  timestamp_with_time_zone created_at
}
"public.legal_acceptances" {
  uuid id
  text provenance
  timestamp_with_time_zone occurred_at
  timestamp_with_time_zone created_at
  uuid person_token
  text realm
  text document_kind
  text document_version
  text document_url
  text entrance
}
"public.cert_terms" {
  text normalized
  text display
  integer person_count
}
"public.frame_consultation_dismissals" {
  uuid id
  uuid person_id FK
  text axis
  timestamp_with_time_zone dismissed_at
}
"public.sms_spend_ledger" {
  uuid id
  date day
  uuid person_id FK
  integer count
  timestamp_with_time_zone created_at
}
"public.phone_verification_requests" {
  uuid id
  uuid person_id FK
  text phone
  text code_hash
  boolean contact_use
  integer attempt_count
  integer resend_count
  timestamp_with_time_zone expires_at
  timestamp_with_time_zone consumed_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
"public.sms_deliveries" {
  uuid id
  uuid notification_delivery_id
  integer attempts
  text last_error
  timestamp_with_time_zone delivered_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  text provider_message_id
  text provider_status
  integer provider_error_code
  timestamp_with_time_zone provider_status_at
}
"public.disclosure_policy_records" {
  uuid id
  text provenance
  timestamp_with_time_zone occurred_at
  timestamp_with_time_zone created_at
  uuid person_token
  text subject
  text policy
}
"public.contact_share_records" {
  uuid id
  text provenance
  timestamp_with_time_zone occurred_at
  timestamp_with_time_zone created_at
  uuid person_token
  uuid grantee_organization_id FK
  text subject
  text grant_trigger
}
"public.organization_known_names" {
  uuid id
  uuid organization_id FK
  text name
  timestamp_with_time_zone created_at
}
"public.candidate_refusal_suggestion_dismissals" {
  uuid id
  uuid person_id FK
  uuid dismissed_org_id FK
  timestamp_with_time_zone dismissed_at
}
"public.job_external_publications" {
  uuid job_id FK
  uuid organization_id FK
  text mode
  integer version
  integer policy_version
  timestamp_with_time_zone original_published_at
  timestamp_with_time_zone first_published_at
  timestamp_with_time_zone content_updated_at
  timestamp_with_time_zone valid_through
  text stop_reason
}
"public.job_external_publication_changes" {
  uuid id
  uuid job_id FK
  uuid organization_id FK
  integer version
  integer posting_version
  integer policy_version
  text operation
  timestamp_with_time_zone changed_at
  uuid subject_token
  text actor_kind
  uuid credential_id
  text client_id
}
"public.job_conditions" {
  uuid id
  uuid organization_id FK
  uuid job_id FK
  text text
  integer position
  text classification
  boolean enabled
  jsonb rule
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
"public.thread_topics" {
  uuid id
  uuid organization_id FK
  uuid thread_id FK
  text kind
  uuid ref
  timestamp_with_time_zone opened_at
  timestamp_with_time_zone created_at
}
"public.agreements" {
  uuid id
  uuid organization_id FK
  uuid person_id FK
  uuid thread_id FK
  text origin
  uuid recorded_by_person_id FK
  timestamp_with_time_zone recorded_at
  text answer
  timestamp_with_time_zone answered_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
"public.proposal_requests" {
  uuid id
  uuid organization_id FK
  uuid person_id FK
  uuid thread_id FK
  timestamp_with_time_zone requested_at
  timestamp_with_time_zone created_at
}
"public.job_publication_outbox" {
  bigint id
  uuid job_id
  uuid organization_id FK
  integer public_version
  text kind
  timestamp_with_time_zone occurred_at
}
"public.match_cards" {
  uuid id
  uuid person_id FK
  uuid job_id FK
  uuid organization_id FK
  timestamp_with_time_zone drawn_at
  integer round
  integer position
  timestamp_with_time_zone answered_at
  text answer
  timestamp_with_time_zone released_at
  text draft
  timestamp_with_time_zone draft_generated_at
}
"public.sms_code_sends" {
  uuid id
  uuid person_id FK
  text purpose
  text provider_message_id
  text provider_status
  integer provider_error_code
  timestamp_with_time_zone provider_status_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
"public.drafting_instructions" {
  uuid id
  uuid person_id FK
  text moment
  text instruction
  timestamp_with_time_zone created_at
}
"public.conversation_reply_drafts" {
  uuid id
  uuid thread_id FK
  uuid person_id FK
  uuid message_id FK
  text body
  timestamp_with_time_zone generated_at
}
"public.conversation_asked_facts" {
  uuid id
  uuid thread_id FK
  uuid person_id FK
  uuid message_id FK
  text section_id
  timestamp_with_time_zone recorded_at
}
"public.interest_note_drafts" {
  uuid id
  uuid person_id FK
  uuid job_id FK
  text body
  timestamp_with_time_zone generated_at
}
"public.job_skill_terms" {
  text normalized
  text display
  integer job_count
}
"public.occupation_merges" {
  uuid id
  uuid from_id
  uuid into_id
  double_precision similarity
  text embedding_model
  jsonb from_names
  integer persons
  integer jobs
  timestamp_with_time_zone merged_at
}
"public.candidate_auth_oauth_client_assertions" {
  text id
  timestamp_with_time_zone expires_at
}
"public.candidate_auth_oauth_client_resources" {
  uuid id
  text client_id FK
  text resource_id FK
  jsonb metadata
  timestamp_with_time_zone created_at
}
"public.candidate_auth_oauth_refresh_tokens" {
  uuid id
  text token
  text client_id FK
  uuid session_id FK
  uuid user_id FK
  text reference_id
  text authorization_code_id
  text__ resources
  text__ requested_user_info_claims
  timestamp_with_time_zone expires_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone revoked
  timestamp_with_time_zone rotated_at
  text rotation_replay_response
  timestamp_with_time_zone rotation_replay_expires_at
  timestamp_with_time_zone auth_time
  jsonb confirmation
  text__ scopes
}
"public.candidate_auth_oauth_resources" {
  uuid id
  text identifier
  text name
  integer access_token_ttl
  integer refresh_token_ttl
  text signing_algorithm
  text signing_key_id
  text__ allowed_scopes
  jsonb custom_claims
  boolean dpop_bound_access_tokens_required
  boolean disabled
  integer policy_version
  jsonb metadata
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
"public.staff_auth_oauth_client_assertions" {
  text id
  timestamp_with_time_zone expires_at
}
"public.staff_auth_oauth_client_resources" {
  uuid id
  text client_id FK
  text resource_id FK
  jsonb metadata
  timestamp_with_time_zone created_at
}
"public.staff_auth_oauth_refresh_tokens" {
  uuid id
  text token
  text client_id FK
  uuid session_id FK
  uuid user_id FK
  text reference_id
  text authorization_code_id
  text__ resources
  text__ requested_user_info_claims
  timestamp_with_time_zone expires_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone revoked
  timestamp_with_time_zone rotated_at
  text rotation_replay_response
  timestamp_with_time_zone rotation_replay_expires_at
  timestamp_with_time_zone auth_time
  jsonb confirmation
  text__ scopes
}
"public.staff_auth_oauth_resources" {
  uuid id
  text identifier
  text name
  integer access_token_ttl
  integer refresh_token_ttl
  text signing_algorithm
  text signing_key_id
  text__ allowed_scopes
  jsonb custom_claims
  boolean dpop_bound_access_tokens_required
  boolean disabled
  integer policy_version
  jsonb metadata
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
"public.job_publication_deliveries" {
  text destination
  uuid job_id
  integer public_version
  uuid organization_id FK
  text notification
  text status
  text last_outcome
  integer attempts
  timestamp_with_time_zone next_attempt_at
  timestamp_with_time_zone accepted_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
}
"public.reply_assist_consents" {
  uuid id
  uuid person_id FK
  text notice_version
  timestamp_with_time_zone granted_at
  timestamp_with_time_zone withdrawn_at
}
"public.erased_selection_counts" {
  uuid organization_id FK
  uuid requisition_id FK
  integer activity_count
  integer funnel_count
  timestamp_with_time_zone__ deadlines
  timestamp_with_time_zone created_at
}
```

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
