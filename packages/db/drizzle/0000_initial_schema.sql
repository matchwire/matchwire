CREATE SCHEMA restricted;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;
--> statement-breakpoint
CREATE FUNCTION public.forbid_mutation() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION 'table "%" is append-only — % is forbidden', TG_TABLE_NAME, TG_OP;
END;
$$;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;
--> statement-breakpoint
CREATE FUNCTION public.mw_normalize_skill_term(term text) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
  SELECT translate(
    regexp_replace(lower(normalize(term, NFKC)), '\s', '', 'g'),
    'ァアィイゥウェエォオカガキギクグケゲコゴサザシジスズセゼソゾタダチヂッツヅテデトドナニヌネノハバパヒビピフブプヘベペホボポマミムメモャヤュユョヨラリルレロヮワヰヱヲンヴヵヶ',
    'ぁあぃいぅうぇえぉおかがきぎくぐけげこごさざしじすずせぜそぞただちぢっつづてでとどなにぬねのはばぱひびぴふぶぷへべぺほぼぽまみむめもゃやゅゆょよらりるれろゎわゐゑをんゔゕゖ'
  )
$$;
--> statement-breakpoint
CREATE FUNCTION public.mw_normalized_skill_names(resume jsonb) RETURNS text[]
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
  SELECT CASE
    WHEN jsonb_typeof(resume -> 'skills') = 'array' THEN (
      SELECT coalesce(
        array_agg(public.mw_normalize_skill_term(skill ->> 'name')) FILTER (WHERE skill ->> 'name' IS NOT NULL),
        '{}'::text[]
      )
      FROM jsonb_array_elements(resume -> 'skills') AS skill
    )
    ELSE '{}'::text[]
  END
$$;
--> statement-breakpoint
CREATE FUNCTION public.mw_normalized_company_names(resume jsonb) RETURNS text[]
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
  SELECT CASE
    WHEN jsonb_typeof(resume -> 'work') = 'array' THEN (
      SELECT coalesce(
        array_agg(public.mw_normalize_skill_term(entry ->> 'name')) FILTER (WHERE entry ->> 'name' IS NOT NULL),
        '{}'::text[]
      )
      FROM jsonb_array_elements(resume -> 'work') AS entry
    )
    ELSE '{}'::text[]
  END
$$;
--> statement-breakpoint
CREATE FUNCTION public.mw_normalized_certificate_names(resume jsonb) RETURNS text[]
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
  SELECT CASE
    WHEN jsonb_typeof(resume -> 'certificates') = 'array' THEN (
      SELECT coalesce(
        array_agg(public.mw_normalize_skill_term(entry ->> 'name')) FILTER (WHERE entry ->> 'name' IS NOT NULL),
        '{}'::text[]
      )
      FROM jsonb_array_elements(resume -> 'certificates') AS entry
    )
    ELSE '{}'::text[]
  END
$$;
--> statement-breakpoint
CREATE FUNCTION public.mw_company_name_key(name text) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
  SELECT regexp_replace(lower(normalize(name, NFKC)), '\s', '', 'g')
$$;
--> statement-breakpoint
CREATE FUNCTION public.mw_company_name_core(name text) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $_$
  SELECT CASE
    WHEN k ~ '^(株式会社|有限会社|合同会社|合資会社|合名会社|\(株\)|\(有\)|\(同\)|\(資\)|\(名\))'
      THEN regexp_replace(k, '^(株式会社|有限会社|合同会社|合資会社|合名会社|\(株\)|\(有\)|\(同\)|\(資\)|\(名\))', '')
    WHEN k ~ '(株式会社|有限会社|合同会社|合資会社|合名会社|\(株\)|\(有\)|\(同\)|\(資\)|\(名\))$'
      THEN regexp_replace(k, '(株式会社|有限会社|合同会社|合資会社|合名会社|\(株\)|\(有\)|\(同\)|\(資\)|\(名\))$', '')
    ELSE k
  END
  FROM (SELECT public.mw_company_name_key(name) AS k) AS folded
$_$;
--> statement-breakpoint
CREATE FUNCTION public.mw_company_name_form(name text) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $_$
  SELECT CASE
    WHEN token IN ('株式会社', '(株)') THEN '株式会社'
    WHEN token IN ('有限会社', '(有)') THEN '有限会社'
    WHEN token IN ('合同会社', '(同)') THEN '合同会社'
    WHEN token IN ('合資会社', '(資)') THEN '合資会社'
    WHEN token IN ('合名会社', '(名)') THEN '合名会社'
  END
  FROM (
    SELECT COALESCE(
      (regexp_match(k, '^(株式会社|有限会社|合同会社|合資会社|合名会社|\(株\)|\(有\)|\(同\)|\(資\)|\(名\))'))[1],
      (regexp_match(k, '(株式会社|有限会社|合同会社|合資会社|合名会社|\(株\)|\(有\)|\(同\)|\(資\)|\(名\))$'))[1]
    ) AS token
    FROM (SELECT public.mw_company_name_key(name) AS k) AS folded
  ) AS extracted
$_$;
--> statement-breakpoint
CREATE FUNCTION public.mw_normalize_occupation(s text) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
  SELECT translate(
    regexp_replace(lower(normalize(s, NFKC)), '[・\s]', '', 'g'),
    'ァアィイゥウェエォオカガキギクグケゲコゴサザシジスズセゼソゾタダチヂッツヅテデトドナニヌネノハバパヒビピフブプヘベペホボポマミムメモャヤュユョヨラリルレロヮワヰヱヲンヴヵヶ',
    'ぁあぃいぅうぇえぉおかがきぎくぐけげこごさざしじすずせぜそぞただちぢっつづてでとどなにぬねのはばぱひびぴふぶぷへべぺほぼぽまみむめもゃやゅゆょよらりるれろゎわゐゑをんゔゕゖ'
  )
$$;
--> statement-breakpoint
CREATE FUNCTION public.job_publication_tombstone() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
DECLARE
  last_version integer;
BEGIN
  SELECT public_version INTO last_version
  FROM public.job_publication_outbox
  WHERE job_id = OLD.id
  ORDER BY public_version DESC
  LIMIT 1;
  IF FOUND THEN
    INSERT INTO public.job_publication_outbox
      (job_id, organization_id, public_version, kind)
    VALUES
      (OLD.id, OLD.organization_id, last_version + 1, 'removed');
  END IF;
  RETURN OLD;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION public.mw_normalized_job_skill_names(posting jsonb) RETURNS text[]
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
  SELECT coalesce(array_agg(public.mw_normalize_skill_term(name)), '{}'::text[])
  FROM (
    SELECT skill #>> '{}' AS name
    FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(posting -> 'skills') = 'array' THEN posting -> 'skills' ELSE '[]'::jsonb END
    ) AS skill
    WHERE jsonb_typeof(skill) = 'string'
    UNION ALL
    SELECT requirement ->> 'name'
    FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(posting -> 'skillRequirements') = 'array' THEN posting -> 'skillRequirements' ELSE '[]'::jsonb END
    ) AS requirement
    WHERE jsonb_typeof(requirement) = 'object' AND jsonb_typeof(requirement -> 'name') = 'string'
  ) AS listed
$$;
--> statement-breakpoint
CREATE FUNCTION public.job_first_publication() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.published_at IS NOT NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.publication_history_known AND NEW.first_published_at IS NULL THEN
    NEW.first_published_at := NEW.published_at;
  END IF;
  UPDATE public.organizations
  SET first_publication_at = NEW.published_at, first_publication_job_id = NEW.id
  WHERE id = NEW.organization_id
    AND publication_history_known
    AND first_publication_at IS NULL;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TABLE public.organizations (
    id uuid DEFAULT gen_random_uuid() CONSTRAINT companies_id_not_null NOT NULL,
    name text CONSTRAINT companies_name_not_null NOT NULL,
    created_at timestamp with time zone DEFAULT now() CONSTRAINT companies_created_at_not_null NOT NULL,
    updated_at timestamp with time zone DEFAULT now() CONSTRAINT companies_updated_at_not_null NOT NULL,
    require_staff_two_factor boolean DEFAULT true NOT NULL,
    first_publication_at timestamp with time zone,
    first_publication_job_id uuid,
    publication_history_known boolean DEFAULT true NOT NULL,
    name_request_stage text,
    contact_request_stage text,
    CONSTRAINT organizations_contact_request_stage_check CHECK (((contact_request_stage IS NULL) OR (contact_request_stage = ANY (ARRAY['match'::text, 'scheduling'::text])))),
    CONSTRAINT organizations_first_publication_known_check CHECK ((publication_history_known OR (first_publication_at IS NULL))),
    CONSTRAINT organizations_first_publication_pair_check CHECK (((first_publication_at IS NULL) = (first_publication_job_id IS NULL))),
    CONSTRAINT organizations_name_request_stage_check CHECK (((name_request_stage IS NULL) OR (name_request_stage = ANY (ARRAY['match'::text, 'scheduling'::text, 'interview_passed'::text]))))
);
--> statement-breakpoint
CREATE TABLE public.jobs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    title text NOT NULL,
    posting jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    organization_id uuid NOT NULL,
    published_at timestamp with time zone,
    assignee_only boolean DEFAULT false NOT NULL,
    first_published_at timestamp with time zone,
    publication_history_known boolean DEFAULT true NOT NULL,
    CONSTRAINT jobs_first_published_known_check CHECK ((publication_history_known OR (first_published_at IS NULL)))
);
--> statement-breakpoint
CREATE TABLE public.chunks (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner_type text NOT NULL,
    owner_id uuid NOT NULL,
    source text NOT NULL,
    section text NOT NULL,
    text text NOT NULL,
    embedding public.vector(1536) NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    embedding_model text NOT NULL,
    embedding_dims integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.persons (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    subject_token uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    email text,
    resume jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    time_zone text,
    onboarded_at timestamp with time zone,
    locale text DEFAULT 'en'::text NOT NULL,
    avatar_ref text,
    avatar_display_ref text,
    interview_lead_time_value integer,
    interview_lead_time_unit text,
    phone text,
    phone_contact_use boolean DEFAULT false NOT NULL,
    CONSTRAINT persons_email_length_check CHECK ((char_length(email) <= 254)),
    CONSTRAINT persons_interview_lead_time_pair_check CHECK (((interview_lead_time_value IS NULL) = (interview_lead_time_unit IS NULL))),
    CONSTRAINT persons_interview_lead_time_unit_check CHECK (((interview_lead_time_unit IS NULL) OR (interview_lead_time_unit = ANY (ARRAY['day'::text, 'hour'::text])))),
    CONSTRAINT persons_interview_lead_time_value_check CHECK (((interview_lead_time_value IS NULL) OR ((interview_lead_time_value >= 0) AND (((interview_lead_time_unit = 'day'::text) AND (interview_lead_time_value <= 14)) OR ((interview_lead_time_unit = 'hour'::text) AND (interview_lead_time_value <= 336)))))),
    CONSTRAINT persons_locale_length_check CHECK ((char_length(locale) <= 35)),
    CONSTRAINT persons_phone_length_check CHECK ((char_length(phone) <= 16)),
    CONSTRAINT persons_time_zone_length_check CHECK ((char_length(time_zone) <= 64))
);
--> statement-breakpoint
CREATE TABLE public.profile_versions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    person_id uuid NOT NULL,
    version integer NOT NULL,
    resume jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.interests (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    provenance text NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    actor_token uuid NOT NULL,
    direction text NOT NULL,
    person_token uuid NOT NULL,
    job_id uuid NOT NULL,
    kind text NOT NULL,
    rationale text,
    note text
);
--> statement-breakpoint
CREATE TABLE public.availability_signals (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    provenance text NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    person_token uuid NOT NULL,
    kind text NOT NULL,
    effective_from timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE public.match_outcomes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    provenance text NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    person_token uuid NOT NULL,
    job_id uuid,
    kind text NOT NULL,
    detail jsonb,
    agreement_id uuid,
    CONSTRAINT match_outcomes_seat_check CHECK ((num_nonnulls(job_id, agreement_id) = 1))
);
--> statement-breakpoint
CREATE TABLE public.verification_annotations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    provenance text NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    person_token uuid NOT NULL,
    claim_path text NOT NULL,
    state text NOT NULL,
    method text NOT NULL,
    verified_at timestamp with time zone NOT NULL,
    verified_by_token uuid NOT NULL,
    issuer_trust_level text NOT NULL,
    evidence_ref jsonb
);
--> statement-breakpoint
CREATE TABLE restricted.protected_attributes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    person_id uuid NOT NULL,
    kind text NOT NULL,
    value jsonb,
    consent_ref text,
    collected_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.consent_records (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    provenance text NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    person_token uuid NOT NULL,
    grantee_organization_id uuid NOT NULL,
    kind text NOT NULL,
    level text,
    grant_trigger text,
    end_trigger text,
    CONSTRAINT consent_records_end_trigger_check CHECK (((end_trigger IS NULL) OR ((kind = 'withdrawn'::text) AND (end_trigger = 'engagement_ended'::text)))),
    CONSTRAINT consent_records_grant_trigger_check CHECK (((grant_trigger IS NULL) OR (grant_trigger = ANY (ARRAY['application'::text, 'mutual_interest'::text, 'scheduling'::text, 'interview_passed'::text])))),
    CONSTRAINT consent_records_kind_check CHECK ((kind = ANY (ARRAY['granted'::text, 'withdrawn'::text]))),
    CONSTRAINT consent_records_level_check CHECK (((level IS NULL) OR (level = ANY (ARRAY['none'::text, 'anonymous'::text, 'full'::text]))))
);
--> statement-breakpoint
CREATE TABLE public.disclosure_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    provenance text NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    person_token uuid NOT NULL,
    grantee_organization_id uuid NOT NULL,
    material_id uuid,
    material_action text,
    CONSTRAINT disclosure_events_material_action_check CHECK (((material_action IS NULL) OR (material_action = ANY (ARRAY['opened'::text, 'viewed'::text, 'downloaded'::text])))),
    CONSTRAINT disclosure_events_material_pair_check CHECK (((material_id IS NULL) = (material_action IS NULL)))
);
--> statement-breakpoint
CREATE TABLE public.messages (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    thread_id uuid NOT NULL,
    sender_person_id uuid NOT NULL,
    body text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    origin text DEFAULT 'human'::text NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.thread_participants (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    thread_id uuid NOT NULL,
    person_id uuid NOT NULL,
    role text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.threads (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    subject_kind text,
    subject_ref uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    closed_at timestamp with time zone,
    CONSTRAINT threads_subject_both_or_neither_check CHECK (((subject_kind IS NULL) = (subject_ref IS NULL)))
);
--> statement-breakpoint
CREATE TABLE public.job_versions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    job_id uuid NOT NULL,
    version integer NOT NULL,
    posting jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.candidacies (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    requisition_id uuid NOT NULL,
    person_id uuid NOT NULL,
    state text NOT NULL,
    profile_version integer,
    applied_at timestamp with time zone NOT NULL,
    state_changed_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.requisitions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    job_id uuid,
    state text DEFAULT 'open'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    agreement_id uuid,
    CONSTRAINT requisitions_seat_check CHECK ((num_nonnulls(job_id, agreement_id) = 1))
);
--> statement-breakpoint
CREATE TABLE public.interview_slots (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    candidacy_id uuid NOT NULL,
    starts_at timestamp with time zone NOT NULL,
    ends_at timestamp with time zone,
    status text DEFAULT 'proposed'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    candidate_response text,
    responded_at timestamp with time zone,
    confirmed_by_person_id uuid,
    confirmed_at timestamp with time zone,
    cancelled_by_person_id uuid,
    cancelled_at timestamp with time zone,
    candidate_verdict text,
    candidate_verdict_at timestamp with time zone,
    employer_verdict text,
    employer_verdict_at timestamp with time zone,
    debrief_reminder_count integer DEFAULT 0 NOT NULL,
    debrief_last_reminded_at timestamp with time zone,
    contact jsonb,
    cancelled_by text,
    candidate_availability_note text,
    candidate_availability_registered_at timestamp with time zone,
    CONSTRAINT interview_slots_cancelled_by_check CHECK (((cancelled_by IS NULL) OR (cancelled_by = ANY (ARRAY['candidate'::text, 'employer'::text])))),
    CONSTRAINT interview_slots_candidate_response_check CHECK (((candidate_response IS NULL) OR (candidate_response = ANY (ARRAY['accepted'::text, 'declined'::text])))),
    CONSTRAINT interview_slots_candidate_verdict_check CHECK (((candidate_verdict IS NULL) OR (candidate_verdict = ANY (ARRAY['continue'::text, 'withdraw'::text])))),
    CONSTRAINT interview_slots_date_order_check CHECK (((ends_at IS NULL) OR (starts_at < ends_at))),
    CONSTRAINT interview_slots_employer_verdict_check CHECK (((employer_verdict IS NULL) OR (employer_verdict = ANY (ARRAY['passed'::text, 'declined'::text])))),
    CONSTRAINT interview_slots_status_check CHECK ((status = ANY (ARRAY['proposed'::text, 'confirmed'::text, 'cancelled'::text])))
);
--> statement-breakpoint
CREATE TABLE public.thread_workstates (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    thread_id uuid NOT NULL,
    status text DEFAULT 'open'::text NOT NULL,
    assignee_person_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.org_memberships (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    person_id uuid NOT NULL,
    role text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    onboarded_at timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE public.talent_pool_members (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    pool_id uuid NOT NULL,
    person_id uuid NOT NULL,
    source text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.talent_pools (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    kind text NOT NULL,
    name text NOT NULL,
    job_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT talent_pools_target_job_check CHECK (((kind = 'target'::text) = (job_id IS NOT NULL)))
);
--> statement-breakpoint
CREATE TABLE public.candidate_evaluations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    person_id uuid NOT NULL,
    grade text,
    note text DEFAULT ''::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT candidate_evaluations_grade_check CHECK ((grade = ANY (ARRAY['S'::text, 'A'::text, 'B'::text])))
);
--> statement-breakpoint
CREATE TABLE public.employments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    person_id uuid NOT NULL,
    organization_id uuid NOT NULL,
    candidacy_id uuid,
    title text,
    employment_type text,
    start_date date NOT NULL,
    end_date date,
    state text NOT NULL,
    source text NOT NULL,
    end_reason text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT employments_converted_candidacy_check CHECK (((source = 'converted'::text) = (candidacy_id IS NOT NULL))),
    CONSTRAINT employments_date_order_check CHECK (((end_date IS NULL) OR (start_date <= end_date))),
    CONSTRAINT employments_ended_end_date_check CHECK (((state = 'ended'::text) = (end_date IS NOT NULL))),
    CONSTRAINT employments_ended_end_reason_check CHECK (((state = 'ended'::text) = (end_reason IS NOT NULL)))
);
--> statement-breakpoint
CREATE TABLE public.trusted_issuers (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    issuer_ref text NOT NULL,
    display_name text NOT NULL,
    trust_level text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.candidate_auth_accounts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    account_id text NOT NULL,
    provider_id text NOT NULL,
    user_id uuid NOT NULL,
    access_token text,
    refresh_token text,
    id_token text,
    access_token_expires_at timestamp with time zone,
    refresh_token_expires_at timestamp with time zone,
    scope text,
    password text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.candidate_auth_sessions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    token text NOT NULL,
    ip_address text,
    user_agent text,
    user_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    last_verified_at timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE public.candidate_auth_users (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    email text NOT NULL,
    email_verified boolean DEFAULT false NOT NULL,
    image text,
    person_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    two_factor_enabled boolean DEFAULT false,
    CONSTRAINT candidate_auth_users_email_length_check CHECK ((char_length(email) <= 254))
);
--> statement-breakpoint
CREATE TABLE public.candidate_auth_verifications (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    identifier text NOT NULL,
    value text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.org_staff_invitations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    email text NOT NULL,
    role text NOT NULL,
    token_hash text NOT NULL,
    invited_by_person_id uuid NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    accepted_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    token_sealed text,
    CONSTRAINT org_staff_invitations_email_length_check CHECK ((char_length(email) <= 254))
);
--> statement-breakpoint
CREATE TABLE public.staff_auth_accounts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    account_id text NOT NULL,
    provider_id text NOT NULL,
    user_id uuid NOT NULL,
    access_token text,
    refresh_token text,
    id_token text,
    access_token_expires_at timestamp with time zone,
    refresh_token_expires_at timestamp with time zone,
    scope text,
    password text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.staff_auth_passkeys (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text,
    public_key text NOT NULL,
    user_id uuid NOT NULL,
    credential_id text NOT NULL,
    counter integer NOT NULL,
    device_type text NOT NULL,
    backed_up boolean NOT NULL,
    transports text,
    created_at timestamp with time zone,
    aaguid text
);
--> statement-breakpoint
CREATE TABLE public.staff_auth_sessions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    token text NOT NULL,
    ip_address text,
    user_agent text,
    user_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    sso_provider_id text,
    last_verified_at timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE public.staff_auth_two_factors (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    secret text NOT NULL,
    backup_codes text NOT NULL,
    user_id uuid NOT NULL,
    verified boolean DEFAULT true,
    failed_verification_count integer DEFAULT 0,
    locked_until timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE public.staff_auth_users (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    email text NOT NULL,
    email_verified boolean DEFAULT false NOT NULL,
    image text,
    two_factor_enabled boolean DEFAULT false,
    person_id uuid NOT NULL,
    organization_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    require_password_change boolean DEFAULT false NOT NULL,
    CONSTRAINT staff_auth_users_email_length_check CHECK ((char_length(email) <= 254))
);
--> statement-breakpoint
CREATE TABLE public.staff_auth_verifications (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    identifier text NOT NULL,
    value text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.evaluation_request_items (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    request_id uuid NOT NULL,
    person_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    grade text,
    aspect_answers jsonb DEFAULT '[]'::jsonb CONSTRAINT evaluation_request_items_aspect_grades_not_null NOT NULL,
    note text DEFAULT ''::text NOT NULL,
    evaluated_at timestamp with time zone,
    CONSTRAINT evaluation_request_items_grade_check CHECK ((grade = ANY (ARRAY['S'::text, 'A'::text, 'B'::text])))
);
--> statement-breakpoint
CREATE TABLE public.evaluation_requests (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    job_id uuid,
    requester_person_id uuid,
    evaluator_person_id uuid NOT NULL,
    canceled_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    origin text DEFAULT 'manual'::text NOT NULL,
    interview_slot_id uuid,
    last_reminded_at timestamp with time zone,
    reminder_count integer DEFAULT 0 NOT NULL,
    agreement_id uuid,
    CONSTRAINT evaluation_requests_origin_check CHECK ((origin = ANY (ARRAY['manual'::text, 'interview'::text]))),
    CONSTRAINT evaluation_requests_seat_check CHECK ((num_nonnulls(job_id, agreement_id) = 1))
);
--> statement-breakpoint
CREATE TABLE public.occupations (
    esco_uri text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name_en text NOT NULL,
    name_ja text NOT NULL,
    name_zh_hans text NOT NULL,
    name_zh_hant text NOT NULL,
    description text,
    alt_labels text[] DEFAULT '{}'::text[] NOT NULL,
    embedding public.vector(1536),
    embedding_model text,
    embedding_dims integer,
    normalized_at timestamp with time zone,
    not_an_occupation boolean DEFAULT false NOT NULL,
    CONSTRAINT occupations_embedding_record_check CHECK ((((embedding IS NULL) AND (embedding_model IS NULL) AND (embedding_dims IS NULL)) OR ((embedding IS NOT NULL) AND (embedding_model IS NOT NULL) AND (embedding_dims IS NOT NULL)))),
    CONSTRAINT occupations_not_an_occupation_marked_check CHECK (((NOT not_an_occupation) OR (normalized_at IS NOT NULL)))
);
--> statement-breakpoint
CREATE TABLE public.availability_slots (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    person_id uuid NOT NULL,
    starts_at timestamp with time zone NOT NULL,
    ends_at timestamp with time zone NOT NULL,
    source text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT availability_slots_date_order_check CHECK ((starts_at < ends_at)),
    CONSTRAINT availability_slots_source_check CHECK ((source = ANY (ARRAY['manual'::text, 'note'::text, 'agent'::text])))
);
--> statement-breakpoint
CREATE TABLE public.candidate_standing_delegations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    person_id uuid NOT NULL,
    verb text NOT NULL,
    revoked_at timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE public.delegation_consumptions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    delegation_id uuid NOT NULL,
    person_token uuid NOT NULL,
    job_id uuid NOT NULL,
    tool_name text NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    provenance text NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.agent_activity_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    provenance text NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    person_token uuid NOT NULL,
    kind text NOT NULL,
    job_id uuid NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.profile_import_sources (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    person_id uuid NOT NULL,
    kind text NOT NULL,
    ref text NOT NULL,
    label text NOT NULL,
    status text NOT NULL,
    error text,
    draft jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    stage text,
    thumbnail_ref text,
    thumbnail_status text,
    content text,
    CONSTRAINT profile_import_sources_error_check CHECK (((error IS NULL) OR (error = ANY (ARRAY['unfetchable_url'::text, 'fetch_failed'::text, 'fetch_refused'::text, 'content_too_large'::text, 'unsupported_content_type'::text, 'extraction_unavailable'::text, 'no_extractable_content'::text, 'extraction_failed'::text, 'invalid_json_resume'::text, 'storage_unavailable'::text, 'unsupported_kind'::text, 'connector_unauthorized'::text, 'unsupported_format'::text, 'upload_failed'::text])))),
    CONSTRAINT profile_import_sources_kind_check CHECK ((kind = ANY (ARRAY['file_json_resume'::text, 'file_document'::text, 'url'::text, 'lapras'::text, 'pasted_text'::text]))),
    CONSTRAINT profile_import_sources_stage_check CHECK ((stage = ANY (ARRAY['reading'::text, 'extracting'::text]))),
    CONSTRAINT profile_import_sources_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'processing'::text, 'drafted'::text, 'failed'::text]))),
    CONSTRAINT profile_import_sources_thumbnail_status_check CHECK ((thumbnail_status = ANY (ARRAY['queued'::text, 'processing'::text, 'ready'::text, 'failed'::text])))
);
--> statement-breakpoint
CREATE TABLE public.suggestion_dismissals (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    person_id uuid NOT NULL,
    rule_key text NOT NULL,
    source_ref text NOT NULL,
    kind text NOT NULL,
    dismissed_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.organization_profiles (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    profile jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    version integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.job_briefs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    job_id uuid NOT NULL,
    meet_criteria text,
    decline_criteria text,
    salary_latitude text,
    talking_points text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    org_defaults_version integer DEFAULT 0 NOT NULL,
    org_overrides jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.job_staff_assignments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    job_id uuid NOT NULL,
    person_id uuid NOT NULL,
    role text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT job_staff_assignments_role_check CHECK ((role = ANY (ARRAY['owner'::text, 'interviewer'::text])))
);
--> statement-breakpoint
CREATE TABLE public.organization_import_sources (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    job_id uuid,
    kind text NOT NULL,
    ref text NOT NULL,
    label text NOT NULL,
    status text NOT NULL,
    error text,
    draft jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    content text,
    stage text,
    CONSTRAINT organization_import_sources_error_check CHECK (((error IS NULL) OR (error = ANY (ARRAY['unfetchable_url'::text, 'fetch_failed'::text, 'fetch_refused'::text, 'content_too_large'::text, 'unsupported_content_type'::text, 'extraction_unavailable'::text, 'no_extractable_content'::text, 'extraction_failed'::text, 'invalid_json_resume'::text, 'storage_unavailable'::text, 'unsupported_kind'::text, 'connector_unauthorized'::text, 'unsupported_format'::text, 'upload_failed'::text])))),
    CONSTRAINT organization_import_sources_kind_check CHECK ((kind = ANY (ARRAY['url'::text, 'file_document'::text, 'pasted_text'::text, 'google_drive_file'::text, 'notion_page'::text]))),
    CONSTRAINT organization_import_sources_stage_check CHECK ((stage = ANY (ARRAY['reading'::text, 'extracting'::text]))),
    CONSTRAINT organization_import_sources_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'processing'::text, 'drafted'::text, 'failed'::text])))
);
--> statement-breakpoint
CREATE TABLE public.employer_ask_responses (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    job_id uuid NOT NULL,
    rule text NOT NULL,
    ref_key text DEFAULT ''::text NOT NULL,
    response text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.notification_preferences (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    person_id uuid NOT NULL,
    kind text NOT NULL,
    channel text NOT NULL,
    enabled boolean NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.email_deliveries (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    notification_delivery_id uuid NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    last_error text,
    delivered_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    message_id text,
    smtp_response text
);
--> statement-breakpoint
CREATE TABLE public.push_deliveries (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    push_subscription_id uuid NOT NULL,
    notification_delivery_id uuid NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    last_error text,
    delivered_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.push_subscriptions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    person_id uuid NOT NULL,
    endpoint text NOT NULL,
    p256dh text NOT NULL,
    auth text NOT NULL,
    user_agent text,
    last_used_at timestamp with time zone,
    disabled_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.impressions (
    id uuid DEFAULT gen_random_uuid() CONSTRAINT impressions_partitioned_id_not_null NOT NULL,
    organization_id uuid CONSTRAINT impressions_partitioned_organization_id_not_null NOT NULL,
    provenance text CONSTRAINT impressions_partitioned_provenance_not_null NOT NULL,
    occurred_at timestamp with time zone CONSTRAINT impressions_partitioned_occurred_at_not_null NOT NULL,
    created_at timestamp with time zone DEFAULT now() CONSTRAINT impressions_partitioned_created_at_not_null NOT NULL,
    viewer_token uuid CONSTRAINT impressions_partitioned_viewer_token_not_null NOT NULL,
    item_kind text CONSTRAINT impressions_partitioned_item_kind_not_null NOT NULL,
    item_ref uuid CONSTRAINT impressions_partitioned_item_ref_not_null NOT NULL,
    surface text CONSTRAINT impressions_partitioned_surface_not_null NOT NULL,
    rank integer CONSTRAINT impressions_partitioned_rank_not_null NOT NULL,
    set_hash text CONSTRAINT impressions_partitioned_set_hash_not_null NOT NULL,
    ranker_version text CONSTRAINT impressions_partitioned_ranker_version_not_null NOT NULL,
    score real,
    context jsonb
)
PARTITION BY RANGE (occurred_at);
--> statement-breakpoint
CREATE TABLE public.candidacy_transitions (
    id uuid DEFAULT gen_random_uuid() CONSTRAINT candidacy_transitions_partitioned_id_not_null NOT NULL,
    organization_id uuid CONSTRAINT candidacy_transitions_partitioned_organization_id_not_null NOT NULL,
    provenance text CONSTRAINT candidacy_transitions_partitioned_provenance_not_null NOT NULL,
    occurred_at timestamp with time zone CONSTRAINT candidacy_transitions_partitioned_occurred_at_not_null NOT NULL,
    created_at timestamp with time zone DEFAULT now() CONSTRAINT candidacy_transitions_partitioned_created_at_not_null NOT NULL,
    candidacy_id uuid CONSTRAINT candidacy_transitions_partitioned_candidacy_id_not_null NOT NULL,
    subject_token uuid CONSTRAINT candidacy_transitions_partitioned_subject_token_not_null NOT NULL,
    job_id uuid,
    from_state text CONSTRAINT candidacy_transitions_partitioned_from_state_not_null NOT NULL,
    to_state text CONSTRAINT candidacy_transitions_partitioned_to_state_not_null NOT NULL,
    actor_token uuid,
    agreement_id uuid,
    CONSTRAINT candidacy_transitions_seat_check CHECK ((num_nonnulls(job_id, agreement_id) = 1))
)
PARTITION BY RANGE (occurred_at);
--> statement-breakpoint
CREATE TABLE public.notification_dedupe (
    recipient_token uuid NOT NULL,
    kind text NOT NULL,
    channel text NOT NULL,
    dedupe_key text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.notification_deliveries (
    id uuid DEFAULT gen_random_uuid() CONSTRAINT notification_deliveries_partitioned_id_not_null NOT NULL,
    provenance text CONSTRAINT notification_deliveries_partitioned_provenance_not_null NOT NULL,
    occurred_at timestamp with time zone CONSTRAINT notification_deliveries_partitioned_occurred_at_not_null NOT NULL,
    created_at timestamp with time zone DEFAULT now() CONSTRAINT notification_deliveries_partitioned_created_at_not_null NOT NULL,
    recipient_token uuid CONSTRAINT notification_deliveries_partitioned_recipient_token_not_null NOT NULL,
    kind text CONSTRAINT notification_deliveries_partitioned_kind_not_null NOT NULL,
    channel text CONSTRAINT notification_deliveries_partitioned_channel_not_null NOT NULL,
    subject_kind text CONSTRAINT notification_deliveries_partitioned_subject_kind_not_null NOT NULL,
    subject_ref text CONSTRAINT notification_deliveries_partitioned_subject_ref_not_null NOT NULL,
    dedupe_key text,
    organization_id uuid NOT NULL,
    job_id uuid,
    seat_job_id uuid,
    seat_agreement_id uuid,
    addressed_to text,
    CONSTRAINT notification_deliveries_addressed_to_check CHECK ((addressed_to = ANY (ARRAY['candidate'::text, 'staff'::text]))),
    CONSTRAINT notification_deliveries_one_seat_check CHECK ((num_nonnulls(seat_job_id, seat_agreement_id) <= 1))
)
PARTITION BY RANGE (occurred_at);
--> statement-breakpoint
CREATE TABLE public.staff_auth_sso_providers (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    issuer text NOT NULL,
    domain text NOT NULL,
    oidc_config text,
    saml_config text,
    user_id uuid,
    provider_id text NOT NULL,
    organization_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.org_signup_requests (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    company_name text NOT NULL,
    founder_name text NOT NULL,
    email text NOT NULL,
    locale text NOT NULL,
    token_hash text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    consumed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT org_signup_requests_email_length_check CHECK ((char_length(email) <= 254)),
    CONSTRAINT org_signup_requests_locale_length_check CHECK ((char_length(locale) <= 35))
);
--> statement-breakpoint
CREATE TABLE public.email_suppressions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    email_hash text NOT NULL,
    reason text NOT NULL,
    source text NOT NULL,
    last_event_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.candidate_job_assessments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    job_id uuid NOT NULL,
    person_id uuid NOT NULL,
    payload jsonb NOT NULL,
    input_digest text NOT NULL,
    generated_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.candidate_auth_oauth_access_tokens (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    client_id text NOT NULL,
    user_id uuid NOT NULL,
    scopes text[] NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    token text,
    session_id uuid,
    reference_id text,
    authorization_code_id text,
    resources text[],
    requested_user_info_claims text[],
    refresh_id uuid,
    expires_at timestamp with time zone NOT NULL,
    revoked timestamp with time zone,
    confirmation jsonb
);
--> statement-breakpoint
CREATE TABLE public.candidate_auth_oauth_clients (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text,
    icon text,
    metadata jsonb,
    client_id text NOT NULL,
    client_secret text,
    disabled boolean DEFAULT false NOT NULL,
    user_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    client_discovery_id text,
    skip_consent boolean,
    enable_end_session boolean,
    subject_type text,
    scopes text[],
    client_credentials_scopes text[] DEFAULT '{}'::text[],
    uri text,
    contacts text[],
    tos text,
    policy text,
    software_id text,
    software_version text,
    software_statement text,
    redirect_uris text[] NOT NULL,
    post_logout_redirect_uris text[],
    backchannel_logout_uri text,
    backchannel_logout_session_required boolean,
    token_endpoint_auth_method text,
    application_type text,
    jwks text,
    jwks_uri text,
    grant_types text[],
    response_types text[],
    require_pkce boolean,
    dpop_bound_access_tokens boolean DEFAULT false,
    reference_id text
);
--> statement-breakpoint
CREATE TABLE public.candidate_auth_oauth_consents (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    client_id text NOT NULL,
    user_id uuid NOT NULL,
    scopes text[] NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    reference_id text,
    resources text[],
    requested_user_info_claims text[]
);
--> statement-breakpoint
CREATE TABLE public.interview_confirmations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    provenance text NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    organization_id uuid NOT NULL,
    job_id uuid,
    candidacy_ref uuid CONSTRAINT interview_confirmations_interview_ref_not_null NOT NULL,
    agreement_id uuid,
    CONSTRAINT interview_confirmations_seat_check CHECK ((num_nonnulls(job_id, agreement_id) = 1))
);
--> statement-breakpoint
CREATE TABLE public.job_brief_criteria (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    job_id uuid NOT NULL,
    brief_version integer NOT NULL,
    payload jsonb NOT NULL,
    input_digest text NOT NULL,
    model_id text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.job_brief_versions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    job_id uuid NOT NULL,
    version integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.job_fit_reports (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    job_id uuid NOT NULL,
    person_id uuid NOT NULL,
    payload jsonb NOT NULL,
    input_digest text NOT NULL,
    model_id text NOT NULL,
    generated_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT job_fit_reports_payload_dropped_check CHECK (((payload -> 'dropped'::text) IS NULL))
);
--> statement-breakpoint
CREATE TABLE public.candidate_refusals (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    person_id uuid NOT NULL,
    refused_org_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    revoked_at timestamp with time zone,
    company_name text NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.match_declines (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    person_id uuid NOT NULL,
    job_id uuid,
    kind text NOT NULL,
    note text,
    decided_by uuid,
    resume_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    released_at timestamp with time zone,
    released_by uuid,
    lapsed_at timestamp with time zone,
    lapse_cause text,
    agreement_id uuid,
    CONSTRAINT match_declines_seat_check CHECK ((num_nonnulls(job_id, agreement_id) = 1))
);
--> statement-breakpoint
CREATE TABLE public.job_brief_revision_proposals (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    job_id uuid NOT NULL,
    brief_version integer NOT NULL,
    payload jsonb NOT NULL,
    input_digest text NOT NULL,
    model_id text NOT NULL,
    generated_at timestamp with time zone NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    decided_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT job_brief_revision_proposals_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'approved'::text, 'dismissed'::text, 'superseded'::text])))
);
--> statement-breakpoint
CREATE TABLE public.organization_brief_default_versions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    version integer NOT NULL,
    doc jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.organization_brief_defaults (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    doc jsonb NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.organization_source_connections (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    provider text NOT NULL,
    access_token text NOT NULL,
    refresh_token text,
    access_token_expires_at timestamp with time zone,
    scope text,
    account_label text NOT NULL,
    invalid_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT organization_source_connections_provider_check CHECK ((provider = ANY (ARRAY['google_drive'::text, 'notion'::text])))
);
--> statement-breakpoint
CREATE TABLE public.skill_terms (
    normalized text NOT NULL,
    display text NOT NULL,
    person_count integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.company_terms (
    normalized text NOT NULL,
    display text NOT NULL,
    person_count integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.material_consent_records (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    provenance text NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    person_token uuid NOT NULL,
    material_id uuid NOT NULL,
    kind text NOT NULL,
    policy text,
    grantee_organization_id uuid,
    grant_trigger text,
    end_trigger text,
    CONSTRAINT material_consent_records_end_trigger_check CHECK (((end_trigger IS NULL) OR ((kind = 'company_withdrawn'::text) AND (end_trigger = 'engagement_ended'::text)))),
    CONSTRAINT material_consent_records_grant_trigger_check CHECK (((grant_trigger IS NULL) OR ((kind = 'company_granted'::text) AND (grant_trigger = ANY (ARRAY['application'::text, 'mutual_interest'::text, 'scheduling'::text, 'interview_passed'::text, 'request'::text]))))),
    CONSTRAINT material_consent_records_grantee_presence_check CHECK (((kind <> 'policy_set'::text) = (grantee_organization_id IS NOT NULL))),
    CONSTRAINT material_consent_records_kind_check CHECK ((kind = ANY (ARRAY['policy_set'::text, 'company_granted'::text, 'company_withdrawn'::text]))),
    CONSTRAINT material_consent_records_policy_check CHECK (((policy IS NULL) OR (policy = ANY (ARRAY['private'::text, 'on_match'::text, 'on_scheduling'::text, 'on_interview_passed'::text])))),
    CONSTRAINT material_consent_records_policy_presence_check CHECK (((kind = 'policy_set'::text) = (policy IS NOT NULL)))
);
--> statement-breakpoint
CREATE TABLE public.candidate_auth_passkeys (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text,
    public_key text NOT NULL,
    user_id uuid NOT NULL,
    credential_id text NOT NULL,
    counter integer NOT NULL,
    device_type text NOT NULL,
    backed_up boolean NOT NULL,
    transports text,
    created_at timestamp with time zone,
    aaguid text
);
--> statement-breakpoint
CREATE TABLE public.candidate_auth_two_factors (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    secret text NOT NULL,
    backup_codes text NOT NULL,
    user_id uuid NOT NULL,
    verified boolean DEFAULT true,
    failed_verification_count integer DEFAULT 0,
    locked_until timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE public.material_requests (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    job_id uuid,
    person_id uuid NOT NULL,
    origin text NOT NULL,
    kind text NOT NULL,
    detail text,
    stage text,
    note text,
    requested_by_person_id uuid,
    status text DEFAULT 'open'::text NOT NULL,
    resolution text,
    resolved_material_id uuid,
    resolved_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    decline_note text,
    agreement_id uuid,
    CONSTRAINT material_requests_company_stage_kind_check CHECK (((origin <> 'company_stage'::text) OR (kind = ANY (ARRAY['identity'::text, 'email'::text, 'phone'::text])))),
    CONSTRAINT material_requests_declaration_seat_check CHECK (((origin <> 'declaration'::text) OR (job_id IS NOT NULL))),
    CONSTRAINT material_requests_decline_note_check CHECK (((decline_note IS NULL) OR (status = 'declined'::text))),
    CONSTRAINT material_requests_detail_presence_check CHECK (((kind <> 'other'::text) OR (detail IS NOT NULL))),
    CONSTRAINT material_requests_kind_check CHECK ((kind = ANY (ARRAY['work_history'::text, 'resume'::text, 'portfolio'::text, 'other'::text, 'identity'::text, 'email'::text, 'phone'::text]))),
    CONSTRAINT material_requests_note_origin_check CHECK (((note IS NULL) OR (origin = 'adhoc'::text))),
    CONSTRAINT material_requests_origin_check CHECK ((origin = ANY (ARRAY['declaration'::text, 'adhoc'::text, 'offer'::text, 'interview'::text, 'company_stage'::text]))),
    CONSTRAINT material_requests_resolution_check CHECK (((resolution IS NULL) OR (resolution = ANY (ARRAY['grant'::text, 'delegation'::text])))),
    CONSTRAINT material_requests_resolution_presence_check CHECK (((status = 'fulfilled'::text) = (resolution IS NOT NULL))),
    CONSTRAINT material_requests_resolved_at_presence_check CHECK (((status <> 'open'::text) = (resolved_at IS NOT NULL))),
    CONSTRAINT material_requests_seat_check CHECK ((num_nonnulls(job_id, agreement_id) = 1)),
    CONSTRAINT material_requests_stage_check CHECK (((stage IS NULL) OR (stage = ANY (ARRAY['match'::text, 'scheduling'::text, 'interview_passed'::text])))),
    CONSTRAINT material_requests_stage_presence_check CHECK (((origin = 'declaration'::text) = (stage IS NOT NULL))),
    CONSTRAINT material_requests_status_check CHECK ((status = ANY (ARRAY['open'::text, 'fulfilled'::text, 'declined'::text]))),
    CONSTRAINT material_requests_subject_kind_check CHECK (((kind <> ALL (ARRAY['identity'::text, 'email'::text, 'phone'::text])) OR ((origin <> 'declaration'::text) AND (detail IS NULL) AND (stage IS NULL) AND (resolved_material_id IS NULL))))
);
--> statement-breakpoint
CREATE TABLE public.candidate_private_conditions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    person_id uuid NOT NULL,
    text text NOT NULL,
    "position" integer NOT NULL,
    classification text NOT NULL,
    enabled boolean NOT NULL,
    rule jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT candidate_private_conditions_classification_check CHECK ((classification = ANY (ARRAY['auto'::text, 'protected'::text, 'unsupported'::text, 'subjective'::text, 'ambiguous'::text]))),
    CONSTRAINT candidate_private_conditions_rule_auto_check CHECK (((classification = 'auto'::text) = (rule IS NOT NULL))),
    CONSTRAINT candidate_private_conditions_text_length_check CHECK ((char_length(text) <= 256))
);
--> statement-breakpoint
CREATE TABLE public.condition_compile_residues (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    person_id uuid NOT NULL,
    fragment text NOT NULL,
    kind text NOT NULL,
    concept_tags jsonb NOT NULL,
    digest text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT condition_compile_residues_digest_check CHECK ((digest ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT condition_compile_residues_fragment_length_check CHECK ((char_length(fragment) <= 256)),
    CONSTRAINT condition_compile_residues_kind_check CHECK ((kind = ANY (ARRAY['protected'::text, 'unsupported'::text, 'subjective'::text, 'ambiguous'::text])))
);
--> statement-breakpoint
CREATE TABLE public.person_calendar_connections (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    person_id uuid NOT NULL,
    provider text NOT NULL,
    external_account_id text NOT NULL,
    account_email text NOT NULL,
    access_token text NOT NULL,
    refresh_token text,
    access_token_expires_at timestamp with time zone,
    scope text,
    invalid_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT person_calendar_connections_provider_check CHECK ((provider = 'google_calendar'::text))
);
--> statement-breakpoint
CREATE TABLE public.staff_auth_oauth_access_tokens (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    client_id text NOT NULL,
    user_id uuid NOT NULL,
    scopes text[] NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    token text,
    session_id uuid,
    reference_id text,
    authorization_code_id text,
    resources text[],
    requested_user_info_claims text[],
    refresh_id uuid,
    expires_at timestamp with time zone NOT NULL,
    revoked timestamp with time zone,
    confirmation jsonb
);
--> statement-breakpoint
CREATE TABLE public.staff_auth_oauth_clients (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text,
    icon text,
    metadata jsonb,
    client_id text NOT NULL,
    client_secret text,
    disabled boolean DEFAULT false NOT NULL,
    user_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    client_discovery_id text,
    skip_consent boolean,
    enable_end_session boolean,
    subject_type text,
    scopes text[],
    client_credentials_scopes text[] DEFAULT '{}'::text[],
    uri text,
    contacts text[],
    tos text,
    policy text,
    software_id text,
    software_version text,
    software_statement text,
    redirect_uris text[] NOT NULL,
    post_logout_redirect_uris text[],
    backchannel_logout_uri text,
    backchannel_logout_session_required boolean,
    token_endpoint_auth_method text,
    application_type text,
    jwks text,
    jwks_uri text,
    grant_types text[],
    response_types text[],
    require_pkce boolean,
    dpop_bound_access_tokens boolean DEFAULT false,
    reference_id text
);
--> statement-breakpoint
CREATE TABLE public.staff_auth_oauth_consents (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    client_id text NOT NULL,
    user_id uuid NOT NULL,
    scopes text[] NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    reference_id text,
    resources text[],
    requested_user_info_claims text[]
);
--> statement-breakpoint
CREATE TABLE public.job_evaluation_forms (
    job_id uuid NOT NULL,
    organization_id uuid NOT NULL,
    aspects jsonb DEFAULT '{"doc": [], "interview": []}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.match_rankings (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    direction text NOT NULL,
    organization_id uuid NOT NULL,
    person_id uuid NOT NULL,
    job_id uuid NOT NULL,
    rank integer NOT NULL,
    forward_score real NOT NULL,
    fused_score real NOT NULL,
    ranking_count integer NOT NULL,
    retrievers jsonb NOT NULL,
    sections jsonb NOT NULL,
    profile_version integer,
    job_version integer,
    ranker_version text NOT NULL,
    computed_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.person_webhook_endpoints (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    person_id uuid NOT NULL,
    url text NOT NULL,
    secret text NOT NULL,
    kinds text[],
    active boolean DEFAULT true NOT NULL,
    auto_disabled_at timestamp with time zone,
    consecutive_failures integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    registered_client_id text
);
--> statement-breakpoint
CREATE TABLE public.person_webhook_deliveries (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    endpoint_id uuid NOT NULL,
    notification_delivery_id uuid NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    last_attempt_at timestamp with time zone,
    last_status_code integer,
    last_error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.candidacy_decision_records (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    candidacy_id uuid NOT NULL,
    job_id uuid,
    person_id uuid NOT NULL,
    stage text NOT NULL,
    aspect_answers jsonb DEFAULT '[]'::jsonb NOT NULL,
    deciding_note text,
    handoff_note text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    agreement_id uuid,
    CONSTRAINT candidacy_decision_records_seat_check CHECK ((num_nonnulls(job_id, agreement_id) = 1)),
    CONSTRAINT candidacy_decision_records_stage_check CHECK ((stage = ANY (ARRAY['doc'::text, 'interview'::text])))
);
--> statement-breakpoint
CREATE TABLE public.llm_spend_ledger (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    day date NOT NULL,
    lane text NOT NULL,
    count integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.legal_acceptances (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    provenance text NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    person_token uuid NOT NULL,
    realm text NOT NULL,
    document_kind text NOT NULL,
    document_version text NOT NULL,
    document_url text NOT NULL,
    entrance text NOT NULL,
    CONSTRAINT legal_acceptances_document_kind_check CHECK ((document_kind = ANY (ARRAY['terms'::text, 'privacy'::text]))),
    CONSTRAINT legal_acceptances_entrance_check CHECK ((entrance = ANY (ARRAY['email'::text, 'social'::text, 'magic_link'::text, 'invite'::text, 'org_signup'::text, 'revision_consent'::text, 'revision_notice'::text]))),
    CONSTRAINT legal_acceptances_realm_check CHECK ((realm = ANY (ARRAY['candidate'::text, 'staff'::text])))
);
--> statement-breakpoint
CREATE TABLE public.cert_terms (
    normalized text NOT NULL,
    display text NOT NULL,
    person_count integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.frame_consultation_dismissals (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    person_id uuid NOT NULL,
    axis text NOT NULL,
    dismissed_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.sms_spend_ledger (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    day date NOT NULL,
    person_id uuid NOT NULL,
    count integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.phone_verification_requests (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    person_id uuid NOT NULL,
    phone text NOT NULL,
    code_hash text NOT NULL,
    contact_use boolean NOT NULL,
    attempt_count integer DEFAULT 0 NOT NULL,
    resend_count integer DEFAULT 0 NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    consumed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT phone_verification_requests_code_hash_length_check CHECK ((char_length(code_hash) <= 64)),
    CONSTRAINT phone_verification_requests_phone_length_check CHECK ((char_length(phone) <= 16))
);
--> statement-breakpoint
CREATE TABLE public.sms_deliveries (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    notification_delivery_id uuid NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    last_error text,
    delivered_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    provider_message_id text,
    provider_status text,
    provider_error_code integer,
    provider_status_at timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE public.disclosure_policy_records (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    provenance text NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    person_token uuid NOT NULL,
    subject text NOT NULL,
    policy text NOT NULL,
    CONSTRAINT disclosure_policy_records_policy_check CHECK ((policy = ANY (ARRAY['private'::text, 'on_match'::text, 'on_scheduling'::text, 'on_interview_passed'::text]))),
    CONSTRAINT disclosure_policy_records_subject_check CHECK ((subject = ANY (ARRAY['identity'::text, 'email'::text, 'phone'::text])))
);
--> statement-breakpoint
CREATE TABLE public.contact_share_records (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    provenance text NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    person_token uuid NOT NULL,
    grantee_organization_id uuid NOT NULL,
    subject text NOT NULL,
    grant_trigger text NOT NULL,
    CONSTRAINT contact_share_records_grant_trigger_check CHECK ((grant_trigger = ANY (ARRAY['application'::text, 'mutual_interest'::text, 'scheduling'::text, 'interview_passed'::text, 'request'::text]))),
    CONSTRAINT contact_share_records_subject_check CHECK ((subject = ANY (ARRAY['email'::text, 'phone'::text])))
);
--> statement-breakpoint
CREATE TABLE public.organization_known_names (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    name text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.candidate_refusal_suggestion_dismissals (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    person_id uuid NOT NULL,
    dismissed_org_id uuid CONSTRAINT candidate_refusal_suggestion_dismissa_dismissed_org_id_not_null NOT NULL,
    dismissed_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.job_external_publications (
    job_id uuid NOT NULL,
    organization_id uuid NOT NULL,
    mode text DEFAULT 'market-only'::text NOT NULL,
    version integer DEFAULT 0 NOT NULL,
    policy_version integer,
    original_published_at timestamp with time zone,
    first_published_at timestamp with time zone,
    content_updated_at timestamp with time zone,
    valid_through timestamp with time zone,
    stop_reason text,
    CONSTRAINT job_external_publications_indexable_check CHECK (((mode <> 'indexable'::text) OR ((original_published_at IS NOT NULL) AND (valid_through IS NOT NULL) AND (policy_version IS NOT NULL)))),
    CONSTRAINT job_external_publications_mode_check CHECK ((mode = ANY (ARRAY['market-only'::text, 'indexable'::text]))),
    CONSTRAINT job_external_publications_policy_check CHECK ((policy_version = 1)),
    CONSTRAINT job_external_publications_stop_check CHECK ((stop_reason = 'withdrawn'::text)),
    CONSTRAINT job_external_publications_version_check CHECK ((version >= 0))
);
--> statement-breakpoint
CREATE TABLE public.job_external_publication_changes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    job_id uuid NOT NULL,
    organization_id uuid NOT NULL,
    version integer NOT NULL,
    posting_version integer NOT NULL,
    policy_version integer NOT NULL,
    operation text NOT NULL,
    changed_at timestamp with time zone DEFAULT now() NOT NULL,
    subject_token uuid NOT NULL,
    actor_kind text NOT NULL,
    credential_id uuid,
    client_id text,
    CONSTRAINT job_external_publication_changes_attribution_check CHECK ((((actor_kind = 'ui'::text) AND (credential_id IS NULL) AND (client_id IS NULL)) OR ((actor_kind = 'api'::text) AND (credential_id IS NOT NULL) AND (client_id IS NULL)) OR ((actor_kind = 'oauth'::text) AND (credential_id IS NOT NULL) AND (client_id IS NOT NULL)))),
    CONSTRAINT job_external_publication_changes_client_check CHECK (((char_length(client_id) >= 1) AND (char_length(client_id) <= 2048))),
    CONSTRAINT job_external_publication_changes_operation_check CHECK ((operation = ANY (ARRAY['grant'::text, 'withdraw'::text]))),
    CONSTRAINT job_external_publication_changes_policy_check CHECK ((policy_version = 1)),
    CONSTRAINT job_external_publication_changes_posting_check CHECK ((posting_version > 0)),
    CONSTRAINT job_external_publication_changes_version_check CHECK ((version > 0))
);
--> statement-breakpoint
CREATE TABLE public.job_conditions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    job_id uuid NOT NULL,
    text text NOT NULL,
    "position" integer NOT NULL,
    classification text NOT NULL,
    enabled boolean NOT NULL,
    rule jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT job_conditions_classification_check CHECK ((classification = ANY (ARRAY['auto'::text, 'protected'::text, 'unsupported'::text, 'subjective'::text, 'ambiguous'::text]))),
    CONSTRAINT job_conditions_rule_auto_check CHECK (((classification = 'auto'::text) = (rule IS NOT NULL))),
    CONSTRAINT job_conditions_text_length_check CHECK ((char_length(text) <= 256))
);
--> statement-breakpoint
CREATE TABLE public.thread_topics (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    thread_id uuid NOT NULL,
    kind text NOT NULL,
    ref uuid NOT NULL,
    opened_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT thread_topics_kind_check CHECK ((kind = ANY (ARRAY['job'::text, 'agreement'::text])))
);
--> statement-breakpoint
CREATE TABLE public.agreements (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    person_id uuid,
    thread_id uuid,
    origin text NOT NULL,
    recorded_by_person_id uuid,
    recorded_at timestamp with time zone NOT NULL,
    answer text,
    answered_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT agreements_answer_both_or_neither_check CHECK (((answer IS NULL) = (answered_at IS NULL))),
    CONSTRAINT agreements_answer_check CHECK ((answer = ANY (ARRAY['proceed'::text, 'decline'::text, 'lapsed'::text]))),
    CONSTRAINT agreements_chat_origin_thread_check CHECK (((origin <> 'chat'::text) OR (thread_id IS NOT NULL))),
    CONSTRAINT agreements_origin_check CHECK ((origin = ANY (ARRAY['chat'::text, 'proposal'::text])))
);
--> statement-breakpoint
CREATE TABLE public.proposal_requests (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    person_id uuid NOT NULL,
    thread_id uuid NOT NULL,
    requested_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.job_publication_outbox (
    id bigint NOT NULL,
    job_id uuid NOT NULL,
    organization_id uuid NOT NULL,
    public_version integer NOT NULL,
    kind text NOT NULL,
    occurred_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT job_publication_outbox_kind_check CHECK ((kind = ANY (ARRAY['updated'::text, 'removed'::text]))),
    CONSTRAINT job_publication_outbox_version_check CHECK ((public_version > 0))
);
--> statement-breakpoint
CREATE TABLE public.match_cards (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    person_id uuid NOT NULL,
    job_id uuid NOT NULL,
    organization_id uuid NOT NULL,
    drawn_at timestamp with time zone DEFAULT now() NOT NULL,
    round integer NOT NULL,
    "position" integer NOT NULL,
    answered_at timestamp with time zone,
    answer text,
    released_at timestamp with time zone,
    draft text,
    draft_generated_at timestamp with time zone,
    CONSTRAINT match_cards_answer_check CHECK (((answered_at IS NULL) = (answer IS NULL))),
    CONSTRAINT match_cards_answer_kind_check CHECK (((answer IS NULL) OR (answer = ANY (ARRAY['interested'::text, 'passed'::text])))),
    CONSTRAINT match_cards_draft_check CHECK (((draft IS NULL) = (draft_generated_at IS NULL))),
    CONSTRAINT match_cards_position_check CHECK (("position" >= 0)),
    CONSTRAINT match_cards_round_check CHECK ((round > 0))
);
--> statement-breakpoint
CREATE TABLE public.sms_code_sends (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    person_id uuid NOT NULL,
    purpose text NOT NULL,
    provider_message_id text NOT NULL,
    provider_status text,
    provider_error_code integer,
    provider_status_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT sms_code_sends_purpose_check CHECK ((purpose = ANY (ARRAY['verification'::text, 'two_factor'::text])))
);
--> statement-breakpoint
CREATE TABLE public.drafting_instructions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    person_id uuid NOT NULL,
    moment text NOT NULL,
    instruction text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT drafting_instructions_instruction_check CHECK (((char_length(instruction) >= 1) AND (char_length(instruction) <= 1000))),
    CONSTRAINT drafting_instructions_moment_check CHECK ((moment = ANY (ARRAY['match'::text, 'outreach'::text])))
);
--> statement-breakpoint
CREATE TABLE public.conversation_reply_drafts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    thread_id uuid NOT NULL,
    person_id uuid NOT NULL,
    message_id uuid NOT NULL,
    body text NOT NULL,
    generated_at timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.conversation_asked_facts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    thread_id uuid NOT NULL,
    person_id uuid NOT NULL,
    message_id uuid NOT NULL,
    section_id text NOT NULL,
    recorded_at timestamp with time zone NOT NULL,
    CONSTRAINT conversation_asked_facts_section_id_check CHECK ((section_id = ANY (ARRAY['work'::text, 'skills'::text, 'desiredSalary'::text, 'desiredLocations'::text, 'basics'::text, 'languages'::text, 'education'::text, 'certificates'::text])))
);
--> statement-breakpoint
CREATE TABLE public.interest_note_drafts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    person_id uuid NOT NULL,
    job_id uuid NOT NULL,
    body text NOT NULL,
    generated_at timestamp with time zone NOT NULL,
    CONSTRAINT interest_note_drafts_body_check CHECK (((char_length(body) >= 1) AND (char_length(body) <= 2000)))
);
--> statement-breakpoint
CREATE TABLE public.job_skill_terms (
    normalized text NOT NULL,
    display text NOT NULL,
    job_count integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.occupation_merges (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    from_id uuid NOT NULL,
    into_id uuid NOT NULL,
    similarity double precision NOT NULL,
    embedding_model text NOT NULL,
    from_names jsonb NOT NULL,
    persons integer NOT NULL,
    jobs integer NOT NULL,
    merged_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.candidate_auth_oauth_client_assertions (
    id text NOT NULL,
    expires_at timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.candidate_auth_oauth_client_resources (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    client_id text NOT NULL,
    resource_id text NOT NULL,
    metadata jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.candidate_auth_oauth_refresh_tokens (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    token text NOT NULL,
    client_id text NOT NULL,
    session_id uuid,
    user_id uuid NOT NULL,
    reference_id text,
    authorization_code_id text,
    resources text[],
    requested_user_info_claims text[],
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    revoked timestamp with time zone,
    rotated_at timestamp with time zone,
    rotation_replay_response text,
    rotation_replay_expires_at timestamp with time zone,
    auth_time timestamp with time zone,
    confirmation jsonb,
    scopes text[] NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.candidate_auth_oauth_resources (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    identifier text NOT NULL,
    name text NOT NULL,
    access_token_ttl integer,
    refresh_token_ttl integer,
    signing_algorithm text,
    signing_key_id text,
    allowed_scopes text[],
    custom_claims jsonb,
    dpop_bound_access_tokens_required boolean DEFAULT false CONSTRAINT candidate_auth_oauth_resour_dpop_bound_access_tokens_r_not_null NOT NULL,
    disabled boolean DEFAULT false NOT NULL,
    policy_version integer DEFAULT 1 NOT NULL,
    metadata jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.staff_auth_oauth_client_assertions (
    id text NOT NULL,
    expires_at timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.staff_auth_oauth_client_resources (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    client_id text NOT NULL,
    resource_id text NOT NULL,
    metadata jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.staff_auth_oauth_refresh_tokens (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    token text NOT NULL,
    client_id text NOT NULL,
    session_id uuid,
    user_id uuid NOT NULL,
    reference_id text,
    authorization_code_id text,
    resources text[],
    requested_user_info_claims text[],
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    revoked timestamp with time zone,
    rotated_at timestamp with time zone,
    rotation_replay_response text,
    rotation_replay_expires_at timestamp with time zone,
    auth_time timestamp with time zone,
    confirmation jsonb,
    scopes text[] NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.staff_auth_oauth_resources (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    identifier text NOT NULL,
    name text NOT NULL,
    access_token_ttl integer,
    refresh_token_ttl integer,
    signing_algorithm text,
    signing_key_id text,
    allowed_scopes text[],
    custom_claims jsonb,
    dpop_bound_access_tokens_required boolean DEFAULT false CONSTRAINT staff_auth_oauth_resources_dpop_bound_access_tokens_re_not_null NOT NULL,
    disabled boolean DEFAULT false NOT NULL,
    policy_version integer DEFAULT 1 NOT NULL,
    metadata jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.job_publication_deliveries (
    destination text NOT NULL,
    job_id uuid NOT NULL,
    public_version integer NOT NULL,
    organization_id uuid NOT NULL,
    notification text NOT NULL,
    status text NOT NULL,
    last_outcome text,
    attempts integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone,
    accepted_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT job_publication_deliveries_accepted_check CHECK (((status = 'accepted'::text) = (accepted_at IS NOT NULL))),
    CONSTRAINT job_publication_deliveries_attempts_check CHECK ((attempts >= 0)),
    CONSTRAINT job_publication_deliveries_destination_check CHECK ((destination = ANY (ARRAY['google_indexing'::text, 'indexnow'::text]))),
    CONSTRAINT job_publication_deliveries_notification_check CHECK ((notification = ANY (ARRAY['updated'::text, 'removed'::text]))),
    CONSTRAINT job_publication_deliveries_outcome_check CHECK ((last_outcome = ANY (ARRAY['accepted'::text, 'accepted_key_pending'::text, 'rate_limited'::text, 'server_error'::text, 'rejected'::text, 'unauthorized'::text, 'page_unconfirmed'::text, 'url_refused'::text]))),
    CONSTRAINT job_publication_deliveries_pending_check CHECK (((status = 'pending'::text) = (next_attempt_at IS NOT NULL))),
    CONSTRAINT job_publication_deliveries_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'accepted'::text, 'unneeded'::text, 'superseded'::text, 'failed'::text]))),
    CONSTRAINT job_publication_deliveries_version_check CHECK ((public_version > 0))
);
--> statement-breakpoint
ALTER TABLE public.job_publication_outbox ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.job_publication_outbox_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);
--> statement-breakpoint
SELECT pg_catalog.setval('public.job_publication_outbox_id_seq', 1, false);
--> statement-breakpoint
ALTER TABLE public.organizations
    ADD CONSTRAINT organizations_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX organizations_name_trgm_idx ON public.organizations USING gin (name public.gin_trgm_ops);
--> statement-breakpoint
CREATE INDEX organizations_name_core_idx ON public.organizations USING btree (public.mw_company_name_core(name));
--> statement-breakpoint
ALTER TABLE public.jobs
    ADD CONSTRAINT jobs_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX jobs_occupations_idx ON public.jobs USING gin (((posting -> 'occupations'::text)));
--> statement-breakpoint
CREATE INDEX jobs_organization_id_idx ON public.jobs USING btree (organization_id);
--> statement-breakpoint
ALTER TABLE ONLY public.jobs
    ADD CONSTRAINT jobs_id_organization_id_unique UNIQUE (id, organization_id);
--> statement-breakpoint
CREATE INDEX jobs_skill_names_idx ON public.jobs USING gin (public.mw_normalized_job_skill_names(posting));
--> statement-breakpoint
ALTER TABLE public.chunks
    ADD CONSTRAINT chunks_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX chunks_owner_idx ON public.chunks USING btree (owner_type, owner_id);
--> statement-breakpoint
CREATE INDEX chunks_embedding_resume_idx ON public.chunks USING hnsw (embedding public.vector_cosine_ops) WHERE (source = 'resume'::text);
--> statement-breakpoint
CREATE INDEX chunks_embedding_job_idx ON public.chunks USING hnsw (embedding public.vector_cosine_ops) WHERE (source = 'job'::text);
--> statement-breakpoint
ALTER TABLE public.persons
    ADD CONSTRAINT persons_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.persons
    ADD CONSTRAINT persons_subject_token_unique UNIQUE (subject_token);
--> statement-breakpoint
CREATE INDEX persons_desired_locations_idx ON public.persons USING gin (((resume -> 'desiredLocations'::text)));
--> statement-breakpoint
CREATE INDEX persons_mobility_open_idx ON public.persons USING btree (((resume ->> 'mobility'::text))) WHERE ((resume ->> 'openToWork'::text))::boolean;
--> statement-breakpoint
CREATE INDEX persons_desired_occupations_idx ON public.persons USING gin (((resume -> 'desiredOccupations'::text)));
--> statement-breakpoint
CREATE INDEX persons_skill_names_idx ON public.persons USING gin (public.mw_normalized_skill_names(resume));
--> statement-breakpoint
CREATE INDEX persons_updated_at_id_idx ON public.persons USING btree (updated_at DESC NULLS LAST, id);
--> statement-breakpoint
ALTER TABLE ONLY public.persons
    ADD CONSTRAINT persons_email_unique UNIQUE (email);
--> statement-breakpoint
CREATE INDEX persons_company_names_idx ON public.persons USING gin (public.mw_normalized_company_names(resume));
--> statement-breakpoint
CREATE INDEX persons_certificate_names_idx ON public.persons USING gin (public.mw_normalized_certificate_names(resume));
--> statement-breakpoint
ALTER TABLE public.profile_versions
    ADD CONSTRAINT profile_versions_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.profile_versions
    ADD CONSTRAINT profile_versions_person_id_version_unique UNIQUE (person_id, version);
--> statement-breakpoint
ALTER TABLE public.interests
    ADD CONSTRAINT interests_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX interests_organization_id_person_token_job_id_idx ON public.interests USING btree (organization_id, person_token, job_id);
--> statement-breakpoint
CREATE INDEX interests_organization_id_job_id_idx ON public.interests USING btree (organization_id, job_id);
--> statement-breakpoint
ALTER TABLE public.availability_signals
    ADD CONSTRAINT availability_signals_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE public.match_outcomes
    ADD CONSTRAINT match_outcomes_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX match_outcomes_organization_id_idx ON public.match_outcomes USING btree (organization_id);
--> statement-breakpoint
ALTER TABLE public.verification_annotations
    ADD CONSTRAINT verification_annotations_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY restricted.protected_attributes
    ADD CONSTRAINT protected_attributes_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE public.consent_records
    ADD CONSTRAINT consent_records_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX consent_records_person_token_idx ON public.consent_records USING btree (person_token);
--> statement-breakpoint
ALTER TABLE public.disclosure_events
    ADD CONSTRAINT disclosure_events_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX disclosure_events_person_token_idx ON public.disclosure_events USING btree (person_token);
--> statement-breakpoint
ALTER TABLE public.messages
    ADD CONSTRAINT messages_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX messages_organization_id_thread_id_created_at_idx ON public.messages USING btree (organization_id, thread_id, created_at);
--> statement-breakpoint
CREATE INDEX messages_sender_person_id_idx ON public.messages USING btree (sender_person_id);
--> statement-breakpoint
ALTER TABLE public.thread_participants
    ADD CONSTRAINT thread_participants_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.thread_participants
    ADD CONSTRAINT thread_participants_thread_id_person_id_unique UNIQUE (thread_id, person_id);
--> statement-breakpoint
CREATE INDEX thread_participants_organization_id_idx ON public.thread_participants USING btree (organization_id);
--> statement-breakpoint
CREATE INDEX thread_participants_person_id_organization_id_idx ON public.thread_participants USING btree (person_id, organization_id);
--> statement-breakpoint
ALTER TABLE public.threads
    ADD CONSTRAINT threads_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX threads_organization_id_idx ON public.threads USING btree (organization_id);
--> statement-breakpoint
ALTER TABLE public.job_versions
    ADD CONSTRAINT job_versions_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.job_versions
    ADD CONSTRAINT job_versions_job_id_version_unique UNIQUE (job_id, version);
--> statement-breakpoint
CREATE INDEX job_versions_organization_id_idx ON public.job_versions USING btree (organization_id);
--> statement-breakpoint
ALTER TABLE public.candidacies
    ADD CONSTRAINT candidacies_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE UNIQUE INDEX candidacies_active_unique ON public.candidacies USING btree (organization_id, requisition_id, person_id) WHERE (state = ANY (ARRAY['applied'::text, 'screening_passed'::text, 'interviewing'::text, 'offered'::text, 'accepted'::text]));
--> statement-breakpoint
CREATE INDEX candidacies_organization_id_idx ON public.candidacies USING btree (organization_id);
--> statement-breakpoint
CREATE INDEX candidacies_person_id_idx ON public.candidacies USING btree (person_id);
--> statement-breakpoint
ALTER TABLE public.requisitions
    ADD CONSTRAINT requisitions_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.requisitions
    ADD CONSTRAINT requisitions_organization_id_job_id_unique UNIQUE (organization_id, job_id);
--> statement-breakpoint
CREATE UNIQUE INDEX requisitions_organization_id_agreement_id_unique ON public.requisitions USING btree (organization_id, agreement_id) WHERE (agreement_id IS NOT NULL);
--> statement-breakpoint
CREATE INDEX requisitions_agreement_id_idx ON public.requisitions USING btree (agreement_id);
--> statement-breakpoint
ALTER TABLE public.interview_slots
    ADD CONSTRAINT interview_slots_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX interview_slots_candidacy_id_idx ON public.interview_slots USING btree (candidacy_id);
--> statement-breakpoint
CREATE INDEX interview_slots_organization_id_idx ON public.interview_slots USING btree (organization_id);
--> statement-breakpoint
CREATE UNIQUE INDEX interview_slots_confirmed_unique ON public.interview_slots USING btree (organization_id, candidacy_id) WHERE ((status = 'confirmed'::text) AND (employer_verdict IS NULL));
--> statement-breakpoint
ALTER TABLE public.thread_workstates
    ADD CONSTRAINT thread_workstates_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.thread_workstates
    ADD CONSTRAINT thread_workstates_organization_id_thread_id_unique UNIQUE (organization_id, thread_id);
--> statement-breakpoint
ALTER TABLE public.org_memberships
    ADD CONSTRAINT org_memberships_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.org_memberships
    ADD CONSTRAINT org_memberships_organization_id_person_id_unique UNIQUE (organization_id, person_id);
--> statement-breakpoint
ALTER TABLE public.talent_pool_members
    ADD CONSTRAINT talent_pool_members_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.talent_pool_members
    ADD CONSTRAINT talent_pool_members_organization_id_pool_id_person_id_unique UNIQUE (organization_id, pool_id, person_id);
--> statement-breakpoint
ALTER TABLE public.talent_pools
    ADD CONSTRAINT talent_pools_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.talent_pools
    ADD CONSTRAINT talent_pools_organization_id_name_unique UNIQUE (organization_id, name);
--> statement-breakpoint
CREATE UNIQUE INDEX talent_pools_organization_watchlist_unique ON public.talent_pools USING btree (organization_id) WHERE (kind = 'watchlist'::text);
--> statement-breakpoint
ALTER TABLE public.candidate_evaluations
    ADD CONSTRAINT candidate_evaluations_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.candidate_evaluations
    ADD CONSTRAINT candidate_evaluations_organization_id_person_id_unique UNIQUE (organization_id, person_id);
--> statement-breakpoint
ALTER TABLE public.employments
    ADD CONSTRAINT employments_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX employments_person_id_idx ON public.employments USING btree (person_id);
--> statement-breakpoint
CREATE INDEX employments_candidacy_id_idx ON public.employments USING btree (candidacy_id);
--> statement-breakpoint
CREATE INDEX employments_organization_id_idx ON public.employments USING btree (organization_id);
--> statement-breakpoint
CREATE UNIQUE INDEX employments_active_unique ON public.employments USING btree (organization_id, person_id) WHERE (state = 'active'::text);
--> statement-breakpoint
ALTER TABLE public.trusted_issuers
    ADD CONSTRAINT trusted_issuers_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.trusted_issuers
    ADD CONSTRAINT trusted_issuers_organization_id_issuer_ref_unique UNIQUE (organization_id, issuer_ref);
--> statement-breakpoint
ALTER TABLE public.candidate_auth_accounts
    ADD CONSTRAINT candidate_auth_accounts_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX candidate_auth_accounts_user_id_idx ON public.candidate_auth_accounts USING btree (user_id);
--> statement-breakpoint
ALTER TABLE public.candidate_auth_sessions
    ADD CONSTRAINT candidate_auth_sessions_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.candidate_auth_sessions
    ADD CONSTRAINT candidate_auth_sessions_token_unique UNIQUE (token);
--> statement-breakpoint
CREATE INDEX candidate_auth_sessions_user_id_idx ON public.candidate_auth_sessions USING btree (user_id);
--> statement-breakpoint
ALTER TABLE public.candidate_auth_users
    ADD CONSTRAINT candidate_auth_users_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.candidate_auth_users
    ADD CONSTRAINT candidate_auth_users_email_unique UNIQUE (email);
--> statement-breakpoint
CREATE INDEX candidate_auth_users_person_id_idx ON public.candidate_auth_users USING btree (person_id);
--> statement-breakpoint
ALTER TABLE public.candidate_auth_verifications
    ADD CONSTRAINT candidate_auth_verifications_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX candidate_auth_verifications_identifier_idx ON public.candidate_auth_verifications USING btree (identifier);
--> statement-breakpoint
ALTER TABLE public.org_staff_invitations
    ADD CONSTRAINT org_staff_invitations_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.org_staff_invitations
    ADD CONSTRAINT org_staff_invitations_token_hash_unique UNIQUE (token_hash);
--> statement-breakpoint
CREATE INDEX org_staff_invitations_organization_id_idx ON public.org_staff_invitations USING btree (organization_id);
--> statement-breakpoint
CREATE UNIQUE INDEX org_staff_invitations_pending_email_unique ON public.org_staff_invitations USING btree (organization_id, email) WHERE (accepted_at IS NULL);
--> statement-breakpoint
ALTER TABLE public.staff_auth_accounts
    ADD CONSTRAINT staff_auth_accounts_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX staff_auth_accounts_user_id_idx ON public.staff_auth_accounts USING btree (user_id);
--> statement-breakpoint
ALTER TABLE public.staff_auth_passkeys
    ADD CONSTRAINT staff_auth_passkeys_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX staff_auth_passkeys_credential_id_idx ON public.staff_auth_passkeys USING btree (credential_id);
--> statement-breakpoint
CREATE INDEX staff_auth_passkeys_user_id_idx ON public.staff_auth_passkeys USING btree (user_id);
--> statement-breakpoint
ALTER TABLE public.staff_auth_sessions
    ADD CONSTRAINT staff_auth_sessions_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.staff_auth_sessions
    ADD CONSTRAINT staff_auth_sessions_token_unique UNIQUE (token);
--> statement-breakpoint
CREATE INDEX staff_auth_sessions_user_id_idx ON public.staff_auth_sessions USING btree (user_id);
--> statement-breakpoint
ALTER TABLE public.staff_auth_two_factors
    ADD CONSTRAINT staff_auth_two_factors_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX staff_auth_two_factors_user_id_idx ON public.staff_auth_two_factors USING btree (user_id);
--> statement-breakpoint
ALTER TABLE public.staff_auth_users
    ADD CONSTRAINT staff_auth_users_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.staff_auth_users
    ADD CONSTRAINT staff_auth_users_email_unique UNIQUE (email);
--> statement-breakpoint
CREATE INDEX staff_auth_users_person_id_idx ON public.staff_auth_users USING btree (person_id);
--> statement-breakpoint
CREATE INDEX staff_auth_users_organization_id_idx ON public.staff_auth_users USING btree (organization_id);
--> statement-breakpoint
ALTER TABLE public.staff_auth_verifications
    ADD CONSTRAINT staff_auth_verifications_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX staff_auth_verifications_identifier_idx ON public.staff_auth_verifications USING btree (identifier);
--> statement-breakpoint
ALTER TABLE public.evaluation_request_items
    ADD CONSTRAINT evaluation_request_items_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.evaluation_request_items
    ADD CONSTRAINT evaluation_request_items_request_id_person_id_unique UNIQUE (request_id, person_id);
--> statement-breakpoint
CREATE INDEX evaluation_request_items_organization_id_person_id_idx ON public.evaluation_request_items USING btree (organization_id, person_id);
--> statement-breakpoint
CREATE INDEX evaluation_request_items_person_id_idx ON public.evaluation_request_items USING btree (person_id);
--> statement-breakpoint
ALTER TABLE public.evaluation_requests
    ADD CONSTRAINT evaluation_requests_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX evaluation_requests_received_page_idx ON public.evaluation_requests USING btree (organization_id, evaluator_person_id, created_at, id);
--> statement-breakpoint
CREATE INDEX evaluation_requests_sent_page_idx ON public.evaluation_requests USING btree (organization_id, requester_person_id, created_at, id);
--> statement-breakpoint
CREATE UNIQUE INDEX evaluation_requests_interview_evaluator_unique ON public.evaluation_requests USING btree (interview_slot_id, evaluator_person_id) WHERE (origin = 'interview'::text);
--> statement-breakpoint
CREATE INDEX evaluation_requests_evaluator_person_id_idx ON public.evaluation_requests USING btree (evaluator_person_id);
--> statement-breakpoint
CREATE INDEX evaluation_requests_requester_person_id_idx ON public.evaluation_requests USING btree (requester_person_id);
--> statement-breakpoint
CREATE INDEX evaluation_requests_job_id_idx ON public.evaluation_requests USING btree (job_id);
--> statement-breakpoint
CREATE INDEX evaluation_requests_agreement_id_idx ON public.evaluation_requests USING btree (agreement_id);
--> statement-breakpoint
ALTER TABLE public.occupations
    ADD CONSTRAINT occupations_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.occupations
    ADD CONSTRAINT occupations_esco_uri_unique UNIQUE (esco_uri);
--> statement-breakpoint
CREATE INDEX occupations_embedding_idx ON public.occupations USING hnsw (embedding public.vector_cosine_ops) WHERE ((normalized_at IS NOT NULL) AND (NOT not_an_occupation));
--> statement-breakpoint
CREATE INDEX occupations_name_en_key_idx ON public.occupations USING btree (public.mw_normalize_occupation(name_en));
--> statement-breakpoint
CREATE INDEX occupations_name_ja_key_idx ON public.occupations USING btree (public.mw_normalize_occupation(name_ja));
--> statement-breakpoint
CREATE INDEX occupations_name_zh_hans_key_idx ON public.occupations USING btree (public.mw_normalize_occupation(name_zh_hans));
--> statement-breakpoint
CREATE INDEX occupations_name_zh_hant_key_idx ON public.occupations USING btree (public.mw_normalize_occupation(name_zh_hant));
--> statement-breakpoint
ALTER TABLE public.availability_slots
    ADD CONSTRAINT availability_slots_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX availability_slots_person_starts_at_idx ON public.availability_slots USING btree (person_id, starts_at);
--> statement-breakpoint
ALTER TABLE public.candidate_standing_delegations
    ADD CONSTRAINT candidate_standing_delegations_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE UNIQUE INDEX candidate_standing_delegations_active_unique ON public.candidate_standing_delegations USING btree (person_id, verb) WHERE (revoked_at IS NULL);
--> statement-breakpoint
ALTER TABLE public.delegation_consumptions
    ADD CONSTRAINT delegation_consumptions_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX delegation_consumptions_organization_person_job_idx ON public.delegation_consumptions USING btree (organization_id, person_token, job_id);
--> statement-breakpoint
CREATE INDEX delegation_consumptions_person_token_occurred_at_id_idx ON public.delegation_consumptions USING btree (person_token, occurred_at, id);
--> statement-breakpoint
ALTER TABLE public.agent_activity_events
    ADD CONSTRAINT agent_activity_events_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX agent_activity_events_organization_person_token_occurred_at_idx ON public.agent_activity_events USING btree (organization_id, person_token, occurred_at);
--> statement-breakpoint
CREATE UNIQUE INDEX agent_activity_events_person_kind_job_unique ON public.agent_activity_events USING btree (organization_id, person_token, kind, job_id);
--> statement-breakpoint
ALTER TABLE public.profile_import_sources
    ADD CONSTRAINT profile_import_sources_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX profile_import_sources_person_created_at_idx ON public.profile_import_sources USING btree (person_id, created_at);
--> statement-breakpoint
ALTER TABLE public.suggestion_dismissals
    ADD CONSTRAINT suggestion_dismissals_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX suggestion_dismissals_person_idx ON public.suggestion_dismissals USING btree (person_id);
--> statement-breakpoint
ALTER TABLE public.organization_profiles
    ADD CONSTRAINT organization_profiles_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.organization_profiles
    ADD CONSTRAINT organization_profiles_organization_id_unique UNIQUE (organization_id);
--> statement-breakpoint
ALTER TABLE public.job_briefs
    ADD CONSTRAINT job_briefs_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.job_briefs
    ADD CONSTRAINT job_briefs_job_id_unique UNIQUE (job_id);
--> statement-breakpoint
CREATE INDEX job_briefs_organization_id_idx ON public.job_briefs USING btree (organization_id);
--> statement-breakpoint
ALTER TABLE public.job_staff_assignments
    ADD CONSTRAINT job_staff_assignments_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.job_staff_assignments
    ADD CONSTRAINT job_staff_assignments_organization_job_id_person_id_role_unique UNIQUE (organization_id, job_id, person_id, role);
--> statement-breakpoint
ALTER TABLE public.organization_import_sources
    ADD CONSTRAINT organization_import_sources_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX organization_import_sources_organization_job_created_at_idx ON public.organization_import_sources USING btree (organization_id, job_id, created_at);
--> statement-breakpoint
ALTER TABLE public.employer_ask_responses
    ADD CONSTRAINT employer_ask_responses_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.employer_ask_responses
    ADD CONSTRAINT employer_ask_responses_organization_job_id_rule_ref_key_unique UNIQUE (organization_id, job_id, rule, ref_key);
--> statement-breakpoint
ALTER TABLE public.notification_preferences
    ADD CONSTRAINT notification_preferences_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE UNIQUE INDEX notification_preferences_cell_unique ON public.notification_preferences USING btree (person_id, kind, channel);
--> statement-breakpoint
ALTER TABLE public.email_deliveries
    ADD CONSTRAINT email_deliveries_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE UNIQUE INDEX email_deliveries_notification_delivery_unique ON public.email_deliveries USING btree (notification_delivery_id);
--> statement-breakpoint
ALTER TABLE public.push_deliveries
    ADD CONSTRAINT push_deliveries_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE UNIQUE INDEX push_deliveries_subscription_delivery_unique ON public.push_deliveries USING btree (push_subscription_id, notification_delivery_id);
--> statement-breakpoint
ALTER TABLE public.push_subscriptions
    ADD CONSTRAINT push_subscriptions_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.push_subscriptions
    ADD CONSTRAINT push_subscriptions_endpoint_unique UNIQUE (endpoint);
--> statement-breakpoint
CREATE INDEX push_subscriptions_person_id_idx ON public.push_subscriptions USING btree (person_id);
--> statement-breakpoint
ALTER TABLE public.impressions
    ADD CONSTRAINT impressions_id_occurred_at_pk PRIMARY KEY (id, occurred_at);
--> statement-breakpoint
CREATE INDEX impressions_organization_id_item_kind_item_ref_occurred_at_idx ON public.impressions USING btree (organization_id, item_kind, item_ref, occurred_at);
--> statement-breakpoint
ALTER TABLE public.candidacy_transitions
    ADD CONSTRAINT candidacy_transitions_id_occurred_at_pk PRIMARY KEY (id, occurred_at);
--> statement-breakpoint
CREATE INDEX candidacy_transitions_candidacy_id_idx ON public.candidacy_transitions USING btree (candidacy_id);
--> statement-breakpoint
CREATE INDEX candidacy_transitions_organization_id_idx ON public.candidacy_transitions USING btree (organization_id);
--> statement-breakpoint
CREATE INDEX candidacy_transitions_subject_token_idx ON public.candidacy_transitions USING btree (subject_token);
--> statement-breakpoint
ALTER TABLE public.notification_dedupe
    ADD CONSTRAINT notification_dedupe_pk PRIMARY KEY (recipient_token, kind, channel, dedupe_key);
--> statement-breakpoint
ALTER TABLE public.notification_deliveries
    ADD CONSTRAINT notification_deliveries_id_occurred_at_pk PRIMARY KEY (id, occurred_at);
--> statement-breakpoint
CREATE INDEX notification_deliveries_kind_occurred_at_idx ON public.notification_deliveries USING btree (kind, occurred_at);
--> statement-breakpoint
CREATE INDEX notification_deliveries_occurred_at_id_idx ON public.notification_deliveries USING btree (occurred_at, id);
--> statement-breakpoint
CREATE INDEX notification_deliveries_dedupe_lookup_idx ON public.notification_deliveries USING btree (recipient_token, kind, channel, dedupe_key) WHERE (dedupe_key IS NOT NULL);
--> statement-breakpoint
CREATE INDEX notification_deliveries_inbox_read_idx ON public.notification_deliveries USING btree (kind, channel, recipient_token, occurred_at);
--> statement-breakpoint
CREATE INDEX notification_deliveries_organization_id_occurred_at_id_idx ON public.notification_deliveries USING btree (organization_id, occurred_at, id);
--> statement-breakpoint
ALTER TABLE public.staff_auth_sso_providers
    ADD CONSTRAINT staff_auth_sso_providers_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.staff_auth_sso_providers
    ADD CONSTRAINT staff_auth_sso_providers_provider_id_unique UNIQUE (provider_id);
--> statement-breakpoint
ALTER TABLE ONLY public.staff_auth_sso_providers
    ADD CONSTRAINT staff_auth_sso_providers_organization_id_domain_unique UNIQUE (organization_id, domain);
--> statement-breakpoint
CREATE INDEX staff_auth_sso_providers_domain_idx ON public.staff_auth_sso_providers USING btree (domain);
--> statement-breakpoint
CREATE INDEX staff_auth_sso_providers_user_id_idx ON public.staff_auth_sso_providers USING btree (user_id);
--> statement-breakpoint
ALTER TABLE public.org_signup_requests
    ADD CONSTRAINT org_signup_requests_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.org_signup_requests
    ADD CONSTRAINT org_signup_requests_token_hash_unique UNIQUE (token_hash);
--> statement-breakpoint
CREATE UNIQUE INDEX org_signup_requests_active_email_unique ON public.org_signup_requests USING btree (email) WHERE (consumed_at IS NULL);
--> statement-breakpoint
ALTER TABLE public.email_suppressions
    ADD CONSTRAINT email_suppressions_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE UNIQUE INDEX email_suppressions_email_hash_reason_unique ON public.email_suppressions USING btree (email_hash, reason);
--> statement-breakpoint
ALTER TABLE public.candidate_job_assessments
    ADD CONSTRAINT candidate_job_assessments_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE UNIQUE INDEX candidate_job_assessments_pair_unique ON public.candidate_job_assessments USING btree (organization_id, job_id, person_id);
--> statement-breakpoint
CREATE INDEX candidate_job_assessments_organization_person_id_idx ON public.candidate_job_assessments USING btree (organization_id, person_id);
--> statement-breakpoint
CREATE INDEX candidate_job_assessments_person_id_idx ON public.candidate_job_assessments USING btree (person_id);
--> statement-breakpoint
CREATE INDEX candidate_job_assessments_job_id_idx ON public.candidate_job_assessments USING btree (job_id);
--> statement-breakpoint
ALTER TABLE public.candidate_auth_oauth_access_tokens
    ADD CONSTRAINT candidate_auth_oauth_access_tokens_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX candidate_auth_oauth_access_tokens_client_id_idx ON public.candidate_auth_oauth_access_tokens USING btree (client_id);
--> statement-breakpoint
CREATE INDEX candidate_auth_oauth_access_tokens_user_id_idx ON public.candidate_auth_oauth_access_tokens USING btree (user_id);
--> statement-breakpoint
CREATE INDEX candidate_auth_oauth_access_tokens_session_id_idx ON public.candidate_auth_oauth_access_tokens USING btree (session_id);
--> statement-breakpoint
CREATE INDEX candidate_auth_oauth_access_tokens_authorization_code_id_idx ON public.candidate_auth_oauth_access_tokens USING btree (authorization_code_id);
--> statement-breakpoint
CREATE INDEX candidate_auth_oauth_access_tokens_refresh_id_idx ON public.candidate_auth_oauth_access_tokens USING btree (refresh_id);
--> statement-breakpoint
ALTER TABLE ONLY public.candidate_auth_oauth_access_tokens
    ADD CONSTRAINT candidate_auth_oauth_access_tokens_token_unique UNIQUE (token);
--> statement-breakpoint
ALTER TABLE public.candidate_auth_oauth_clients
    ADD CONSTRAINT candidate_auth_oauth_clients_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.candidate_auth_oauth_clients
    ADD CONSTRAINT candidate_auth_oauth_clients_client_id_unique UNIQUE (client_id);
--> statement-breakpoint
CREATE INDEX candidate_auth_oauth_clients_user_id_idx ON public.candidate_auth_oauth_clients USING btree (user_id);
--> statement-breakpoint
ALTER TABLE public.candidate_auth_oauth_consents
    ADD CONSTRAINT candidate_auth_oauth_consents_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX candidate_auth_oauth_consents_client_id_idx ON public.candidate_auth_oauth_consents USING btree (client_id);
--> statement-breakpoint
CREATE INDEX candidate_auth_oauth_consents_user_id_idx ON public.candidate_auth_oauth_consents USING btree (user_id);
--> statement-breakpoint
ALTER TABLE public.interview_confirmations
    ADD CONSTRAINT interview_confirmations_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX interview_confirmations_organization_id_occurred_at_idx ON public.interview_confirmations USING btree (organization_id, occurred_at);
--> statement-breakpoint
CREATE UNIQUE INDEX interview_confirmations_candidacy_ref_unique ON public.interview_confirmations USING btree (organization_id, candidacy_ref);
--> statement-breakpoint
ALTER TABLE public.job_brief_criteria
    ADD CONSTRAINT job_brief_criteria_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE UNIQUE INDEX job_brief_criteria_job_version_unique ON public.job_brief_criteria USING btree (job_id, brief_version);
--> statement-breakpoint
CREATE INDEX job_brief_criteria_organization_id_idx ON public.job_brief_criteria USING btree (organization_id);
--> statement-breakpoint
ALTER TABLE public.job_brief_versions
    ADD CONSTRAINT job_brief_versions_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.job_brief_versions
    ADD CONSTRAINT job_brief_versions_job_id_version_unique UNIQUE (job_id, version);
--> statement-breakpoint
CREATE INDEX job_brief_versions_organization_id_idx ON public.job_brief_versions USING btree (organization_id);
--> statement-breakpoint
ALTER TABLE public.job_fit_reports
    ADD CONSTRAINT job_fit_reports_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE UNIQUE INDEX job_fit_reports_pair_unique ON public.job_fit_reports USING btree (organization_id, job_id, person_id);
--> statement-breakpoint
CREATE INDEX job_fit_reports_person_id_idx ON public.job_fit_reports USING btree (person_id);
--> statement-breakpoint
CREATE INDEX job_fit_reports_job_id_idx ON public.job_fit_reports USING btree (job_id);
--> statement-breakpoint
ALTER TABLE public.candidate_refusals
    ADD CONSTRAINT candidate_refusals_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE UNIQUE INDEX candidate_refusals_active_unique ON public.candidate_refusals USING btree (person_id, refused_org_id) WHERE (revoked_at IS NULL);
--> statement-breakpoint
CREATE UNIQUE INDEX candidate_refusals_name_only_active_unique ON public.candidate_refusals USING btree (person_id, public.mw_company_name_key(company_name)) WHERE ((refused_org_id IS NULL) AND (revoked_at IS NULL));
--> statement-breakpoint
CREATE INDEX candidate_refusals_name_only_core_idx ON public.candidate_refusals USING btree (public.mw_company_name_core(company_name)) WHERE ((refused_org_id IS NULL) AND (revoked_at IS NULL));
--> statement-breakpoint
ALTER TABLE public.match_declines
    ADD CONSTRAINT match_declines_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE UNIQUE INDEX match_declines_active_unique ON public.match_declines USING btree (organization_id, person_id, job_id) WHERE ((released_at IS NULL) AND (lapsed_at IS NULL));
--> statement-breakpoint
CREATE INDEX match_declines_person_id_idx ON public.match_declines USING btree (person_id);
--> statement-breakpoint
CREATE INDEX match_declines_job_id_idx ON public.match_declines USING btree (job_id);
--> statement-breakpoint
CREATE UNIQUE INDEX match_declines_agreement_active_unique ON public.match_declines USING btree (organization_id, person_id, agreement_id) WHERE ((agreement_id IS NOT NULL) AND (released_at IS NULL) AND (lapsed_at IS NULL));
--> statement-breakpoint
CREATE INDEX match_declines_agreement_id_idx ON public.match_declines USING btree (agreement_id);
--> statement-breakpoint
ALTER TABLE public.job_brief_revision_proposals
    ADD CONSTRAINT job_brief_revision_proposals_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE UNIQUE INDEX job_brief_revision_proposals_pending_unique ON public.job_brief_revision_proposals USING btree (job_id) WHERE (status = 'pending'::text);
--> statement-breakpoint
CREATE INDEX job_brief_revision_proposals_organization_id_idx ON public.job_brief_revision_proposals USING btree (organization_id);
--> statement-breakpoint
CREATE INDEX job_brief_revision_proposals_job_id_idx ON public.job_brief_revision_proposals USING btree (job_id);
--> statement-breakpoint
ALTER TABLE public.organization_brief_default_versions
    ADD CONSTRAINT organization_brief_default_versions_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.organization_brief_default_versions
    ADD CONSTRAINT organization_brief_default_versions_organization_id_version_uni UNIQUE (organization_id, version);
--> statement-breakpoint
ALTER TABLE public.organization_brief_defaults
    ADD CONSTRAINT organization_brief_defaults_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.organization_brief_defaults
    ADD CONSTRAINT organization_brief_defaults_organization_id_unique UNIQUE (organization_id);
--> statement-breakpoint
ALTER TABLE public.organization_source_connections
    ADD CONSTRAINT organization_source_connections_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.organization_source_connections
    ADD CONSTRAINT organization_source_connections_org_provider_unique UNIQUE (organization_id, provider);
--> statement-breakpoint
ALTER TABLE public.skill_terms
    ADD CONSTRAINT skill_terms_pkey PRIMARY KEY (normalized);
--> statement-breakpoint
CREATE INDEX skill_terms_normalized_trgm_idx ON public.skill_terms USING gin (normalized public.gin_trgm_ops);
--> statement-breakpoint
ALTER TABLE public.company_terms
    ADD CONSTRAINT company_terms_pkey PRIMARY KEY (normalized);
--> statement-breakpoint
CREATE INDEX company_terms_normalized_trgm_idx ON public.company_terms USING gin (normalized public.gin_trgm_ops);
--> statement-breakpoint
ALTER TABLE public.material_consent_records
    ADD CONSTRAINT material_consent_records_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX material_consent_records_person_token_idx ON public.material_consent_records USING btree (person_token);
--> statement-breakpoint
ALTER TABLE public.candidate_auth_passkeys
    ADD CONSTRAINT candidate_auth_passkeys_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX candidate_auth_passkeys_credential_id_idx ON public.candidate_auth_passkeys USING btree (credential_id);
--> statement-breakpoint
CREATE INDEX candidate_auth_passkeys_user_id_idx ON public.candidate_auth_passkeys USING btree (user_id);
--> statement-breakpoint
ALTER TABLE public.candidate_auth_two_factors
    ADD CONSTRAINT candidate_auth_two_factors_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX candidate_auth_two_factors_user_id_idx ON public.candidate_auth_two_factors USING btree (user_id);
--> statement-breakpoint
ALTER TABLE public.material_requests
    ADD CONSTRAINT material_requests_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE UNIQUE INDEX material_requests_open_unique ON public.material_requests USING btree (organization_id, job_id, person_id, kind, COALESCE(detail, ''::text)) WHERE (status = 'open'::text);
--> statement-breakpoint
CREATE INDEX material_requests_person_idx ON public.material_requests USING btree (person_id, status, created_at, id);
--> statement-breakpoint
CREATE INDEX material_requests_pair_idx ON public.material_requests USING btree (organization_id, job_id, person_id, created_at);
--> statement-breakpoint
CREATE UNIQUE INDEX material_requests_declaration_unique ON public.material_requests USING btree (organization_id, job_id, person_id, kind, COALESCE(detail, ''::text), stage) WHERE ((origin = 'declaration'::text) AND (status <> 'declined'::text));
--> statement-breakpoint
CREATE UNIQUE INDEX material_requests_offer_unique ON public.material_requests USING btree (organization_id, job_id, person_id, kind) WHERE (origin = 'offer'::text);
--> statement-breakpoint
CREATE UNIQUE INDEX material_requests_interview_unique ON public.material_requests USING btree (organization_id, job_id, person_id, kind) WHERE (origin = 'interview'::text);
--> statement-breakpoint
CREATE UNIQUE INDEX material_requests_agreement_open_unique ON public.material_requests USING btree (organization_id, agreement_id, person_id, kind, COALESCE(detail, ''::text)) WHERE ((status = 'open'::text) AND (agreement_id IS NOT NULL));
--> statement-breakpoint
CREATE UNIQUE INDEX material_requests_agreement_offer_unique ON public.material_requests USING btree (organization_id, agreement_id, person_id, kind) WHERE ((origin = 'offer'::text) AND (agreement_id IS NOT NULL));
--> statement-breakpoint
CREATE INDEX material_requests_agreement_id_idx ON public.material_requests USING btree (agreement_id);
--> statement-breakpoint
CREATE UNIQUE INDEX material_requests_company_stage_unique ON public.material_requests USING btree (organization_id, person_id, kind) WHERE ((origin = 'company_stage'::text) AND (status <> 'fulfilled'::text));
--> statement-breakpoint
ALTER TABLE public.candidate_private_conditions
    ADD CONSTRAINT candidate_private_conditions_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX candidate_private_conditions_person_id_idx ON public.candidate_private_conditions USING btree (person_id);
--> statement-breakpoint
ALTER TABLE public.condition_compile_residues
    ADD CONSTRAINT condition_compile_residues_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.condition_compile_residues
    ADD CONSTRAINT condition_compile_residues_person_digest_unique UNIQUE (person_id, digest);
--> statement-breakpoint
ALTER TABLE public.person_calendar_connections
    ADD CONSTRAINT person_calendar_connections_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.person_calendar_connections
    ADD CONSTRAINT person_calendar_connections_person_provider_account_unique UNIQUE (person_id, provider, external_account_id);
--> statement-breakpoint
ALTER TABLE public.staff_auth_oauth_access_tokens
    ADD CONSTRAINT staff_auth_oauth_access_tokens_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX staff_auth_oauth_access_tokens_client_id_idx ON public.staff_auth_oauth_access_tokens USING btree (client_id);
--> statement-breakpoint
CREATE INDEX staff_auth_oauth_access_tokens_user_id_idx ON public.staff_auth_oauth_access_tokens USING btree (user_id);
--> statement-breakpoint
CREATE INDEX staff_auth_oauth_access_tokens_session_id_idx ON public.staff_auth_oauth_access_tokens USING btree (session_id);
--> statement-breakpoint
CREATE INDEX staff_auth_oauth_access_tokens_authorization_code_id_idx ON public.staff_auth_oauth_access_tokens USING btree (authorization_code_id);
--> statement-breakpoint
CREATE INDEX staff_auth_oauth_access_tokens_refresh_id_idx ON public.staff_auth_oauth_access_tokens USING btree (refresh_id);
--> statement-breakpoint
ALTER TABLE ONLY public.staff_auth_oauth_access_tokens
    ADD CONSTRAINT staff_auth_oauth_access_tokens_token_unique UNIQUE (token);
--> statement-breakpoint
ALTER TABLE public.staff_auth_oauth_clients
    ADD CONSTRAINT staff_auth_oauth_clients_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.staff_auth_oauth_clients
    ADD CONSTRAINT staff_auth_oauth_clients_client_id_unique UNIQUE (client_id);
--> statement-breakpoint
CREATE INDEX staff_auth_oauth_clients_user_id_idx ON public.staff_auth_oauth_clients USING btree (user_id);
--> statement-breakpoint
ALTER TABLE public.staff_auth_oauth_consents
    ADD CONSTRAINT staff_auth_oauth_consents_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX staff_auth_oauth_consents_client_id_idx ON public.staff_auth_oauth_consents USING btree (client_id);
--> statement-breakpoint
CREATE INDEX staff_auth_oauth_consents_user_id_idx ON public.staff_auth_oauth_consents USING btree (user_id);
--> statement-breakpoint
ALTER TABLE public.job_evaluation_forms
    ADD CONSTRAINT job_evaluation_forms_pkey PRIMARY KEY (job_id);
--> statement-breakpoint
CREATE INDEX job_evaluation_forms_organization_id_idx ON public.job_evaluation_forms USING btree (organization_id);
--> statement-breakpoint
ALTER TABLE public.match_rankings
    ADD CONSTRAINT match_rankings_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE UNIQUE INDEX match_rankings_direction_pair_unique ON public.match_rankings USING btree (direction, person_id, job_id);
--> statement-breakpoint
CREATE INDEX match_rankings_direction_job_id_person_id_idx ON public.match_rankings USING btree (direction, job_id, person_id);
--> statement-breakpoint
CREATE INDEX match_rankings_person_id_idx ON public.match_rankings USING btree (person_id);
--> statement-breakpoint
CREATE INDEX match_rankings_job_id_idx ON public.match_rankings USING btree (job_id);
--> statement-breakpoint
ALTER TABLE public.person_webhook_endpoints
    ADD CONSTRAINT person_webhook_endpoints_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE UNIQUE INDEX person_webhook_endpoints_person_id_url_unique ON public.person_webhook_endpoints USING btree (person_id, url);
--> statement-breakpoint
ALTER TABLE public.person_webhook_deliveries
    ADD CONSTRAINT person_webhook_deliveries_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE UNIQUE INDEX person_webhook_deliveries_endpoint_delivery_unique ON public.person_webhook_deliveries USING btree (endpoint_id, notification_delivery_id);
--> statement-breakpoint
CREATE INDEX person_webhook_deliveries_endpoint_created_at_id_idx ON public.person_webhook_deliveries USING btree (endpoint_id, created_at, id);
--> statement-breakpoint
ALTER TABLE public.candidacy_decision_records
    ADD CONSTRAINT candidacy_decision_records_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX candidacy_decision_records_handoff_read_idx ON public.candidacy_decision_records USING btree (organization_id, job_id, person_id, created_at);
--> statement-breakpoint
CREATE INDEX candidacy_decision_records_candidacy_id_idx ON public.candidacy_decision_records USING btree (candidacy_id, created_at);
--> statement-breakpoint
CREATE INDEX candidacy_decision_records_person_id_idx ON public.candidacy_decision_records USING btree (person_id);
--> statement-breakpoint
CREATE INDEX candidacy_decision_records_job_id_idx ON public.candidacy_decision_records USING btree (job_id);
--> statement-breakpoint
CREATE INDEX candidacy_decision_records_agreement_id_idx ON public.candidacy_decision_records USING btree (agreement_id);
--> statement-breakpoint
ALTER TABLE public.llm_spend_ledger
    ADD CONSTRAINT llm_spend_ledger_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE UNIQUE INDEX llm_spend_ledger_day_lane_unique ON public.llm_spend_ledger USING btree (day, lane);
--> statement-breakpoint
ALTER TABLE public.legal_acceptances
    ADD CONSTRAINT legal_acceptances_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX legal_acceptances_person_token_idx ON public.legal_acceptances USING btree (person_token);
--> statement-breakpoint
ALTER TABLE public.cert_terms
    ADD CONSTRAINT cert_terms_pkey PRIMARY KEY (normalized);
--> statement-breakpoint
CREATE INDEX cert_terms_normalized_trgm_idx ON public.cert_terms USING gin (normalized public.gin_trgm_ops);
--> statement-breakpoint
ALTER TABLE public.frame_consultation_dismissals
    ADD CONSTRAINT frame_consultation_dismissals_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX frame_consultation_dismissals_person_idx ON public.frame_consultation_dismissals USING btree (person_id);
--> statement-breakpoint
ALTER TABLE public.sms_spend_ledger
    ADD CONSTRAINT sms_spend_ledger_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE UNIQUE INDEX sms_spend_ledger_day_person_unique ON public.sms_spend_ledger USING btree (day, person_id);
--> statement-breakpoint
CREATE INDEX sms_spend_ledger_person_id_idx ON public.sms_spend_ledger USING btree (person_id);
--> statement-breakpoint
ALTER TABLE public.phone_verification_requests
    ADD CONSTRAINT phone_verification_requests_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE UNIQUE INDEX phone_verification_requests_active_person_unique ON public.phone_verification_requests USING btree (person_id) WHERE (consumed_at IS NULL);
--> statement-breakpoint
ALTER TABLE public.sms_deliveries
    ADD CONSTRAINT sms_deliveries_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE UNIQUE INDEX sms_deliveries_notification_delivery_unique ON public.sms_deliveries USING btree (notification_delivery_id);
--> statement-breakpoint
CREATE UNIQUE INDEX sms_deliveries_provider_message_id_unique ON public.sms_deliveries USING btree (provider_message_id) WHERE (provider_message_id IS NOT NULL);
--> statement-breakpoint
ALTER TABLE public.disclosure_policy_records
    ADD CONSTRAINT disclosure_policy_records_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX disclosure_policy_records_person_token_idx ON public.disclosure_policy_records USING btree (person_token);
--> statement-breakpoint
ALTER TABLE public.contact_share_records
    ADD CONSTRAINT contact_share_records_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.contact_share_records
    ADD CONSTRAINT contact_share_records_pair_subject_unique UNIQUE (person_token, grantee_organization_id, subject);
--> statement-breakpoint
ALTER TABLE public.organization_known_names
    ADD CONSTRAINT organization_known_names_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE UNIQUE INDEX organization_known_names_key_unique ON public.organization_known_names USING btree (organization_id, public.mw_company_name_key(name));
--> statement-breakpoint
CREATE INDEX organization_known_names_core_idx ON public.organization_known_names USING btree (public.mw_company_name_core(name));
--> statement-breakpoint
CREATE INDEX organization_known_names_name_trgm_idx ON public.organization_known_names USING gin (name public.gin_trgm_ops);
--> statement-breakpoint
ALTER TABLE public.candidate_refusal_suggestion_dismissals
    ADD CONSTRAINT candidate_refusal_suggestion_dismissals_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE UNIQUE INDEX candidate_refusal_suggestion_dismissals_pair_unique ON public.candidate_refusal_suggestion_dismissals USING btree (person_id, dismissed_org_id);
--> statement-breakpoint
ALTER TABLE public.job_external_publications
    ADD CONSTRAINT job_external_publications_pkey PRIMARY KEY (job_id);
--> statement-breakpoint
CREATE INDEX job_external_publications_organization_id_idx ON public.job_external_publications USING btree (organization_id);
--> statement-breakpoint
ALTER TABLE public.job_external_publication_changes
    ADD CONSTRAINT job_external_publication_changes_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.job_external_publication_changes
    ADD CONSTRAINT job_external_publication_changes_job_version_unique UNIQUE (job_id, version);
--> statement-breakpoint
CREATE INDEX job_external_publication_changes_org_idx ON public.job_external_publication_changes USING btree (organization_id);
--> statement-breakpoint
ALTER TABLE public.job_conditions
    ADD CONSTRAINT job_conditions_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX job_conditions_organization_id_job_id_idx ON public.job_conditions USING btree (organization_id, job_id);
--> statement-breakpoint
CREATE INDEX job_conditions_job_id_idx ON public.job_conditions USING btree (job_id);
--> statement-breakpoint
ALTER TABLE public.thread_topics
    ADD CONSTRAINT thread_topics_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX thread_topics_thread_id_opened_at_id_idx ON public.thread_topics USING btree (thread_id, opened_at, id);
--> statement-breakpoint
CREATE INDEX thread_topics_organization_id_kind_ref_idx ON public.thread_topics USING btree (organization_id, kind, ref);
--> statement-breakpoint
ALTER TABLE public.agreements
    ADD CONSTRAINT agreements_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE UNIQUE INDEX agreements_open_unique ON public.agreements USING btree (organization_id, person_id) WHERE (answer IS NULL);
--> statement-breakpoint
CREATE INDEX agreements_organization_id_person_id_idx ON public.agreements USING btree (organization_id, person_id);
--> statement-breakpoint
CREATE INDEX agreements_person_id_idx ON public.agreements USING btree (person_id);
--> statement-breakpoint
CREATE INDEX agreements_thread_id_idx ON public.agreements USING btree (thread_id);
--> statement-breakpoint
ALTER TABLE public.proposal_requests
    ADD CONSTRAINT proposal_requests_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE INDEX proposal_requests_organization_id_person_id_requested_at_idx ON public.proposal_requests USING btree (organization_id, person_id, requested_at DESC NULLS LAST);
--> statement-breakpoint
CREATE INDEX proposal_requests_person_id_idx ON public.proposal_requests USING btree (person_id);
--> statement-breakpoint
CREATE INDEX proposal_requests_thread_id_idx ON public.proposal_requests USING btree (thread_id);
--> statement-breakpoint
ALTER TABLE public.job_publication_outbox
    ADD CONSTRAINT job_publication_outbox_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.job_publication_outbox
    ADD CONSTRAINT job_publication_outbox_job_version_unique UNIQUE (job_id, public_version);
--> statement-breakpoint
CREATE INDEX job_publication_outbox_newest_idx ON public.job_publication_outbox USING btree (job_id, public_version, id, kind, organization_id);
--> statement-breakpoint
ALTER TABLE public.match_cards
    ADD CONSTRAINT match_cards_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE UNIQUE INDEX match_cards_open_pair_unique ON public.match_cards USING btree (person_id, job_id) WHERE ((answered_at IS NULL) AND (released_at IS NULL));
--> statement-breakpoint
CREATE INDEX match_cards_person_id_idx ON public.match_cards USING btree (person_id);
--> statement-breakpoint
CREATE INDEX match_cards_job_id_idx ON public.match_cards USING btree (job_id);
--> statement-breakpoint
ALTER TABLE public.sms_code_sends
    ADD CONSTRAINT sms_code_sends_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE UNIQUE INDEX sms_code_sends_provider_message_id_unique ON public.sms_code_sends USING btree (provider_message_id);
--> statement-breakpoint
CREATE INDEX sms_code_sends_person_id_idx ON public.sms_code_sends USING btree (person_id);
--> statement-breakpoint
ALTER TABLE public.drafting_instructions
    ADD CONSTRAINT drafting_instructions_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE UNIQUE INDEX drafting_instructions_person_moment_unique ON public.drafting_instructions USING btree (person_id, moment);
--> statement-breakpoint
ALTER TABLE public.conversation_reply_drafts
    ADD CONSTRAINT conversation_reply_drafts_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE UNIQUE INDEX conversation_reply_drafts_thread_person_unique ON public.conversation_reply_drafts USING btree (thread_id, person_id);
--> statement-breakpoint
CREATE INDEX conversation_reply_drafts_person_id_idx ON public.conversation_reply_drafts USING btree (person_id);
--> statement-breakpoint
CREATE INDEX conversation_reply_drafts_message_id_idx ON public.conversation_reply_drafts USING btree (message_id);
--> statement-breakpoint
ALTER TABLE public.conversation_asked_facts
    ADD CONSTRAINT conversation_asked_facts_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE UNIQUE INDEX conversation_asked_facts_person_message_section_unique ON public.conversation_asked_facts USING btree (person_id, message_id, section_id);
--> statement-breakpoint
CREATE INDEX conversation_asked_facts_thread_id_idx ON public.conversation_asked_facts USING btree (thread_id);
--> statement-breakpoint
CREATE INDEX conversation_asked_facts_message_id_idx ON public.conversation_asked_facts USING btree (message_id);
--> statement-breakpoint
ALTER TABLE public.interest_note_drafts
    ADD CONSTRAINT interest_note_drafts_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE UNIQUE INDEX interest_note_drafts_person_job_unique ON public.interest_note_drafts USING btree (person_id, job_id);
--> statement-breakpoint
CREATE INDEX interest_note_drafts_job_id_idx ON public.interest_note_drafts USING btree (job_id);
--> statement-breakpoint
ALTER TABLE public.job_skill_terms
    ADD CONSTRAINT job_skill_terms_pkey PRIMARY KEY (normalized);
--> statement-breakpoint
CREATE INDEX job_skill_terms_normalized_trgm_idx ON public.job_skill_terms USING gin (normalized public.gin_trgm_ops);
--> statement-breakpoint
ALTER TABLE public.occupation_merges
    ADD CONSTRAINT occupation_merges_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE public.candidate_auth_oauth_client_assertions
    ADD CONSTRAINT candidate_auth_oauth_client_assertions_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE public.candidate_auth_oauth_client_resources
    ADD CONSTRAINT candidate_auth_oauth_client_resources_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE UNIQUE INDEX candidate_auth_oauth_client_resources_client_resource_unique ON public.candidate_auth_oauth_client_resources USING btree (client_id, resource_id);
--> statement-breakpoint
CREATE INDEX candidate_auth_oauth_client_resources_resource_id_idx ON public.candidate_auth_oauth_client_resources USING btree (resource_id);
--> statement-breakpoint
ALTER TABLE public.candidate_auth_oauth_refresh_tokens
    ADD CONSTRAINT candidate_auth_oauth_refresh_tokens_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.candidate_auth_oauth_refresh_tokens
    ADD CONSTRAINT candidate_auth_oauth_refresh_tokens_token_unique UNIQUE (token);
--> statement-breakpoint
CREATE INDEX candidate_auth_oauth_refresh_tokens_client_id_idx ON public.candidate_auth_oauth_refresh_tokens USING btree (client_id);
--> statement-breakpoint
CREATE INDEX candidate_auth_oauth_refresh_tokens_session_id_idx ON public.candidate_auth_oauth_refresh_tokens USING btree (session_id);
--> statement-breakpoint
CREATE INDEX candidate_auth_oauth_refresh_tokens_user_id_idx ON public.candidate_auth_oauth_refresh_tokens USING btree (user_id);
--> statement-breakpoint
CREATE INDEX candidate_auth_oauth_refresh_tokens_authorization_code_id_idx ON public.candidate_auth_oauth_refresh_tokens USING btree (authorization_code_id);
--> statement-breakpoint
ALTER TABLE public.candidate_auth_oauth_resources
    ADD CONSTRAINT candidate_auth_oauth_resources_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.candidate_auth_oauth_resources
    ADD CONSTRAINT candidate_auth_oauth_resources_identifier_unique UNIQUE (identifier);
--> statement-breakpoint
ALTER TABLE public.staff_auth_oauth_client_assertions
    ADD CONSTRAINT staff_auth_oauth_client_assertions_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE public.staff_auth_oauth_client_resources
    ADD CONSTRAINT staff_auth_oauth_client_resources_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE UNIQUE INDEX staff_auth_oauth_client_resources_client_resource_unique ON public.staff_auth_oauth_client_resources USING btree (client_id, resource_id);
--> statement-breakpoint
CREATE INDEX staff_auth_oauth_client_resources_resource_id_idx ON public.staff_auth_oauth_client_resources USING btree (resource_id);
--> statement-breakpoint
ALTER TABLE public.staff_auth_oauth_refresh_tokens
    ADD CONSTRAINT staff_auth_oauth_refresh_tokens_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.staff_auth_oauth_refresh_tokens
    ADD CONSTRAINT staff_auth_oauth_refresh_tokens_token_unique UNIQUE (token);
--> statement-breakpoint
CREATE INDEX staff_auth_oauth_refresh_tokens_client_id_idx ON public.staff_auth_oauth_refresh_tokens USING btree (client_id);
--> statement-breakpoint
CREATE INDEX staff_auth_oauth_refresh_tokens_session_id_idx ON public.staff_auth_oauth_refresh_tokens USING btree (session_id);
--> statement-breakpoint
CREATE INDEX staff_auth_oauth_refresh_tokens_user_id_idx ON public.staff_auth_oauth_refresh_tokens USING btree (user_id);
--> statement-breakpoint
CREATE INDEX staff_auth_oauth_refresh_tokens_authorization_code_id_idx ON public.staff_auth_oauth_refresh_tokens USING btree (authorization_code_id);
--> statement-breakpoint
ALTER TABLE public.staff_auth_oauth_resources
    ADD CONSTRAINT staff_auth_oauth_resources_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.staff_auth_oauth_resources
    ADD CONSTRAINT staff_auth_oauth_resources_identifier_unique UNIQUE (identifier);
--> statement-breakpoint
ALTER TABLE public.job_publication_deliveries
    ADD CONSTRAINT job_publication_deliveries_pk PRIMARY KEY (destination, job_id, public_version);
--> statement-breakpoint
CREATE INDEX job_publication_deliveries_org_idx ON public.job_publication_deliveries USING btree (organization_id);
--> statement-breakpoint
CREATE INDEX job_publication_deliveries_accepted_idx ON public.job_publication_deliveries USING btree (destination, accepted_at) WHERE (status = 'accepted'::text);
--> statement-breakpoint
CREATE INDEX job_publication_deliveries_pending_idx ON public.job_publication_deliveries USING btree (destination, next_attempt_at) WHERE (status = 'pending'::text);
--> statement-breakpoint
CREATE TRIGGER "agent_activity_events_forbid_mutation" BEFORE DELETE OR UPDATE ON public.agent_activity_events FOR EACH ROW EXECUTE FUNCTION public.forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER "availability_signals_forbid_mutation" BEFORE DELETE OR UPDATE ON public.availability_signals FOR EACH ROW EXECUTE FUNCTION public.forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER "candidacy_transitions_forbid_mutation" BEFORE DELETE OR UPDATE ON public.candidacy_transitions FOR EACH ROW EXECUTE FUNCTION public.forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER "consent_records_forbid_mutation" BEFORE DELETE OR UPDATE ON public.consent_records FOR EACH ROW EXECUTE FUNCTION public.forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER "contact_share_records_forbid_mutation" BEFORE DELETE OR UPDATE ON public.contact_share_records FOR EACH ROW EXECUTE FUNCTION public.forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER "delegation_consumptions_forbid_mutation" BEFORE DELETE OR UPDATE ON public.delegation_consumptions FOR EACH ROW EXECUTE FUNCTION public.forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER "disclosure_events_forbid_mutation" BEFORE DELETE OR UPDATE ON public.disclosure_events FOR EACH ROW EXECUTE FUNCTION public.forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER "disclosure_policy_records_forbid_mutation" BEFORE DELETE OR UPDATE ON public.disclosure_policy_records FOR EACH ROW EXECUTE FUNCTION public.forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER "impressions_forbid_mutation" BEFORE DELETE OR UPDATE ON public.impressions FOR EACH ROW EXECUTE FUNCTION public.forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER "interests_forbid_mutation" BEFORE DELETE OR UPDATE ON public.interests FOR EACH ROW EXECUTE FUNCTION public.forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER "interview_confirmations_forbid_mutation" BEFORE DELETE OR UPDATE ON public.interview_confirmations FOR EACH ROW EXECUTE FUNCTION public.forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER jobs_first_publication BEFORE INSERT OR UPDATE OF published_at ON public.jobs FOR EACH ROW WHEN ((new.published_at IS NOT NULL)) EXECUTE FUNCTION public.job_first_publication();
--> statement-breakpoint
CREATE TRIGGER jobs_publication_tombstone AFTER DELETE ON public.jobs FOR EACH ROW EXECUTE FUNCTION public.job_publication_tombstone();
--> statement-breakpoint
CREATE TRIGGER "legal_acceptances_forbid_mutation" BEFORE DELETE OR UPDATE ON public.legal_acceptances FOR EACH ROW EXECUTE FUNCTION public.forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER "match_outcomes_forbid_mutation" BEFORE DELETE OR UPDATE ON public.match_outcomes FOR EACH ROW EXECUTE FUNCTION public.forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER "material_consent_records_forbid_mutation" BEFORE DELETE OR UPDATE ON public.material_consent_records FOR EACH ROW EXECUTE FUNCTION public.forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER "notification_dedupe_forbid_mutation" BEFORE DELETE OR UPDATE ON public.notification_dedupe FOR EACH ROW EXECUTE FUNCTION public.forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER "notification_deliveries_forbid_mutation" BEFORE DELETE OR UPDATE ON public.notification_deliveries FOR EACH ROW EXECUTE FUNCTION public.forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER "verification_annotations_forbid_mutation" BEFORE DELETE OR UPDATE ON public.verification_annotations FOR EACH ROW EXECUTE FUNCTION public.forbid_mutation();
--> statement-breakpoint
ALTER TABLE "public"."jobs" ADD CONSTRAINT "jobs_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."profile_versions" ADD CONSTRAINT "profile_versions_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."interests" ADD CONSTRAINT "interests_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action;
--> statement-breakpoint
ALTER TABLE "public"."match_outcomes" ADD CONSTRAINT "match_outcomes_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action;
--> statement-breakpoint
ALTER TABLE "restricted"."protected_attributes" ADD CONSTRAINT "protected_attributes_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."consent_records" ADD CONSTRAINT "consent_records_grantee_organization_id_organizations_id_fk" FOREIGN KEY ("grantee_organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action;
--> statement-breakpoint
ALTER TABLE "public"."disclosure_events" ADD CONSTRAINT "disclosure_events_grantee_organization_id_organizations_id_fk" FOREIGN KEY ("grantee_organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action;
--> statement-breakpoint
ALTER TABLE "public"."messages" ADD CONSTRAINT "messages_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action;
--> statement-breakpoint
ALTER TABLE "public"."messages" ADD CONSTRAINT "messages_sender_person_id_persons_id_fk" FOREIGN KEY ("sender_person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."messages" ADD CONSTRAINT "messages_thread_id_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."threads"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."thread_participants" ADD CONSTRAINT "thread_participants_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action;
--> statement-breakpoint
ALTER TABLE "public"."thread_participants" ADD CONSTRAINT "thread_participants_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."thread_participants" ADD CONSTRAINT "thread_participants_thread_id_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."threads"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."threads" ADD CONSTRAINT "threads_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action;
--> statement-breakpoint
ALTER TABLE "public"."job_versions" ADD CONSTRAINT "job_versions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."job_versions" ADD CONSTRAINT "job_versions_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."candidacies" ADD CONSTRAINT "candidacies_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."candidacies" ADD CONSTRAINT "candidacies_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."candidacies" ADD CONSTRAINT "candidacies_requisition_id_requisitions_id_fk" FOREIGN KEY ("requisition_id") REFERENCES "public"."requisitions"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."requisitions" ADD CONSTRAINT "requisitions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."requisitions" ADD CONSTRAINT "requisitions_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."requisitions" ADD CONSTRAINT "requisitions_agreement_id_agreements_id_fk" FOREIGN KEY ("agreement_id") REFERENCES "public"."agreements"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."interview_slots" ADD CONSTRAINT "interview_slots_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."interview_slots" ADD CONSTRAINT "interview_slots_cancelled_by_person_id_persons_id_fk" FOREIGN KEY ("cancelled_by_person_id") REFERENCES "public"."persons"("id") ON DELETE set null;
--> statement-breakpoint
ALTER TABLE "public"."interview_slots" ADD CONSTRAINT "interview_slots_confirmed_by_person_id_persons_id_fk" FOREIGN KEY ("confirmed_by_person_id") REFERENCES "public"."persons"("id") ON DELETE set null;
--> statement-breakpoint
ALTER TABLE "public"."interview_slots" ADD CONSTRAINT "interview_slots_candidacy_id_candidacies_id_fk" FOREIGN KEY ("candidacy_id") REFERENCES "public"."candidacies"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."thread_workstates" ADD CONSTRAINT "thread_workstates_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."thread_workstates" ADD CONSTRAINT "thread_workstates_assignee_person_id_persons_id_fk" FOREIGN KEY ("assignee_person_id") REFERENCES "public"."persons"("id") ON DELETE set null;
--> statement-breakpoint
ALTER TABLE "public"."thread_workstates" ADD CONSTRAINT "thread_workstates_thread_id_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."threads"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."org_memberships" ADD CONSTRAINT "org_memberships_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."org_memberships" ADD CONSTRAINT "org_memberships_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."talent_pool_members" ADD CONSTRAINT "talent_pool_members_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."talent_pool_members" ADD CONSTRAINT "talent_pool_members_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."talent_pool_members" ADD CONSTRAINT "talent_pool_members_pool_id_talent_pools_id_fk" FOREIGN KEY ("pool_id") REFERENCES "public"."talent_pools"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."talent_pools" ADD CONSTRAINT "talent_pools_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."talent_pools" ADD CONSTRAINT "talent_pools_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."candidate_evaluations" ADD CONSTRAINT "candidate_evaluations_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."candidate_evaluations" ADD CONSTRAINT "candidate_evaluations_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."employments" ADD CONSTRAINT "employments_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."employments" ADD CONSTRAINT "employments_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."employments" ADD CONSTRAINT "employments_candidacy_id_candidacies_id_fk" FOREIGN KEY ("candidacy_id") REFERENCES "public"."candidacies"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."trusted_issuers" ADD CONSTRAINT "trusted_issuers_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action;
--> statement-breakpoint
ALTER TABLE "public"."candidate_auth_accounts" ADD CONSTRAINT "candidate_auth_accounts_user_id_candidate_auth_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."candidate_auth_users"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."candidate_auth_sessions" ADD CONSTRAINT "candidate_auth_sessions_user_id_candidate_auth_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."candidate_auth_users"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."candidate_auth_users" ADD CONSTRAINT "candidate_auth_users_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."org_staff_invitations" ADD CONSTRAINT "org_staff_invitations_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."org_staff_invitations" ADD CONSTRAINT "org_staff_invitations_invited_by_person_id_persons_id_fk" FOREIGN KEY ("invited_by_person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."staff_auth_accounts" ADD CONSTRAINT "staff_auth_accounts_user_id_staff_auth_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."staff_auth_users"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."staff_auth_passkeys" ADD CONSTRAINT "staff_auth_passkeys_user_id_staff_auth_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."staff_auth_users"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."staff_auth_sessions" ADD CONSTRAINT "staff_auth_sessions_user_id_staff_auth_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."staff_auth_users"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."staff_auth_two_factors" ADD CONSTRAINT "staff_auth_two_factors_user_id_staff_auth_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."staff_auth_users"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."staff_auth_users" ADD CONSTRAINT "staff_auth_users_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."staff_auth_users" ADD CONSTRAINT "staff_auth_users_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."evaluation_request_items" ADD CONSTRAINT "evaluation_request_items_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."evaluation_request_items" ADD CONSTRAINT "evaluation_request_items_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."evaluation_request_items" ADD CONSTRAINT "evaluation_request_items_request_id_evaluation_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."evaluation_requests"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."evaluation_requests" ADD CONSTRAINT "evaluation_requests_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."evaluation_requests" ADD CONSTRAINT "evaluation_requests_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."evaluation_requests" ADD CONSTRAINT "evaluation_requests_evaluator_person_id_persons_id_fk" FOREIGN KEY ("evaluator_person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."evaluation_requests" ADD CONSTRAINT "evaluation_requests_requester_person_id_persons_id_fk" FOREIGN KEY ("requester_person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."evaluation_requests" ADD CONSTRAINT "evaluation_requests_interview_slot_id_interview_slots_id_fk" FOREIGN KEY ("interview_slot_id") REFERENCES "public"."interview_slots"("id") ON DELETE set null;
--> statement-breakpoint
ALTER TABLE "public"."evaluation_requests" ADD CONSTRAINT "evaluation_requests_agreement_id_agreements_id_fk" FOREIGN KEY ("agreement_id") REFERENCES "public"."agreements"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."availability_slots" ADD CONSTRAINT "availability_slots_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."candidate_standing_delegations" ADD CONSTRAINT "candidate_standing_delegations_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."delegation_consumptions" ADD CONSTRAINT "delegation_consumptions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action;
--> statement-breakpoint
ALTER TABLE "public"."agent_activity_events" ADD CONSTRAINT "agent_activity_events_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action;
--> statement-breakpoint
ALTER TABLE "public"."profile_import_sources" ADD CONSTRAINT "profile_import_sources_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."suggestion_dismissals" ADD CONSTRAINT "suggestion_dismissals_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."organization_profiles" ADD CONSTRAINT "organization_profiles_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."job_briefs" ADD CONSTRAINT "job_briefs_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."job_briefs" ADD CONSTRAINT "job_briefs_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."job_staff_assignments" ADD CONSTRAINT "job_staff_assignments_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."job_staff_assignments" ADD CONSTRAINT "job_staff_assignments_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."job_staff_assignments" ADD CONSTRAINT "job_staff_assignments_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."organization_import_sources" ADD CONSTRAINT "organization_import_sources_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."organization_import_sources" ADD CONSTRAINT "organization_import_sources_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."employer_ask_responses" ADD CONSTRAINT "employer_ask_responses_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."employer_ask_responses" ADD CONSTRAINT "employer_ask_responses_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."notification_preferences" ADD CONSTRAINT "notification_preferences_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."push_deliveries" ADD CONSTRAINT "push_deliveries_push_subscription_id_push_subscriptions_id_fk" FOREIGN KEY ("push_subscription_id") REFERENCES "public"."push_subscriptions"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."push_subscriptions" ADD CONSTRAINT "push_subscriptions_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE public.impressions
    ADD CONSTRAINT impressions_organization_id_organizations_id_fk FOREIGN KEY (organization_id) REFERENCES public.organizations(id);
--> statement-breakpoint
ALTER TABLE public.candidacy_transitions
    ADD CONSTRAINT candidacy_transitions_organization_id_organizations_id_fk FOREIGN KEY (organization_id) REFERENCES public.organizations(id);
--> statement-breakpoint
ALTER TABLE public.notification_deliveries
    ADD CONSTRAINT notification_deliveries_organization_id_organizations_id_fk FOREIGN KEY (organization_id) REFERENCES public.organizations(id);
--> statement-breakpoint
ALTER TABLE "public"."staff_auth_sso_providers" ADD CONSTRAINT "staff_auth_sso_providers_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."staff_auth_sso_providers" ADD CONSTRAINT "staff_auth_sso_providers_user_id_staff_auth_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."staff_auth_users"("id") ON DELETE set null;
--> statement-breakpoint
ALTER TABLE "public"."candidate_job_assessments" ADD CONSTRAINT "candidate_job_assessments_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."candidate_job_assessments" ADD CONSTRAINT "candidate_job_assessments_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."candidate_job_assessments" ADD CONSTRAINT "candidate_job_assessments_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."candidate_auth_oauth_access_tokens" ADD CONSTRAINT "candidate_auth_oauth_access_tokens_session_id_candidate_auth_se" FOREIGN KEY ("session_id") REFERENCES "public"."candidate_auth_sessions"("id") ON DELETE set null;
--> statement-breakpoint
ALTER TABLE "public"."candidate_auth_oauth_access_tokens" ADD CONSTRAINT "candidate_auth_oauth_access_tokens_user_id_candidate_auth_users" FOREIGN KEY ("user_id") REFERENCES "public"."candidate_auth_users"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE ONLY public.candidate_auth_oauth_access_tokens
    ADD CONSTRAINT candidate_auth_oauth_access_tokens_client_id_candidate_auth_oau FOREIGN KEY (client_id) REFERENCES public.candidate_auth_oauth_clients(client_id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "public"."candidate_auth_oauth_access_tokens" ADD CONSTRAINT "candidate_auth_oauth_access_tokens_refresh_id_candidate_auth_oa" FOREIGN KEY ("refresh_id") REFERENCES "public"."candidate_auth_oauth_refresh_tokens"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."candidate_auth_oauth_clients" ADD CONSTRAINT "candidate_auth_oauth_clients_user_id_candidate_auth_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."candidate_auth_users"("id") ON DELETE set null;
--> statement-breakpoint
ALTER TABLE "public"."candidate_auth_oauth_consents" ADD CONSTRAINT "candidate_auth_oauth_consents_user_id_candidate_auth_users_id_f" FOREIGN KEY ("user_id") REFERENCES "public"."candidate_auth_users"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE ONLY public.candidate_auth_oauth_consents
    ADD CONSTRAINT candidate_auth_oauth_consents_client_id_candidate_auth_oauth_cl FOREIGN KEY (client_id) REFERENCES public.candidate_auth_oauth_clients(client_id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "public"."interview_confirmations" ADD CONSTRAINT "interview_confirmations_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action;
--> statement-breakpoint
ALTER TABLE "public"."job_brief_criteria" ADD CONSTRAINT "job_brief_criteria_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."job_brief_criteria" ADD CONSTRAINT "job_brief_criteria_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."job_brief_versions" ADD CONSTRAINT "job_brief_versions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."job_brief_versions" ADD CONSTRAINT "job_brief_versions_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."job_fit_reports" ADD CONSTRAINT "job_fit_reports_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."job_fit_reports" ADD CONSTRAINT "job_fit_reports_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."job_fit_reports" ADD CONSTRAINT "job_fit_reports_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."candidate_refusals" ADD CONSTRAINT "candidate_refusals_refused_org_id_organizations_id_fk" FOREIGN KEY ("refused_org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."candidate_refusals" ADD CONSTRAINT "candidate_refusals_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."match_declines" ADD CONSTRAINT "match_declines_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."match_declines" ADD CONSTRAINT "match_declines_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."match_declines" ADD CONSTRAINT "match_declines_decided_by_persons_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."persons"("id") ON DELETE set null;
--> statement-breakpoint
ALTER TABLE "public"."match_declines" ADD CONSTRAINT "match_declines_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."match_declines" ADD CONSTRAINT "match_declines_released_by_persons_id_fk" FOREIGN KEY ("released_by") REFERENCES "public"."persons"("id") ON DELETE set null;
--> statement-breakpoint
ALTER TABLE "public"."match_declines" ADD CONSTRAINT "match_declines_agreement_id_agreements_id_fk" FOREIGN KEY ("agreement_id") REFERENCES "public"."agreements"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."job_brief_revision_proposals" ADD CONSTRAINT "job_brief_revision_proposals_organization_id_organizations_id_f" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."job_brief_revision_proposals" ADD CONSTRAINT "job_brief_revision_proposals_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."organization_brief_default_versions" ADD CONSTRAINT "organization_brief_default_versions_organization_id_organizatio" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."organization_brief_defaults" ADD CONSTRAINT "organization_brief_defaults_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."organization_source_connections" ADD CONSTRAINT "organization_source_connections_organization_id_organizations_i" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."material_consent_records" ADD CONSTRAINT "material_consent_records_grantee_organization_id_organizations_" FOREIGN KEY ("grantee_organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action;
--> statement-breakpoint
ALTER TABLE "public"."candidate_auth_passkeys" ADD CONSTRAINT "candidate_auth_passkeys_user_id_candidate_auth_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."candidate_auth_users"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."candidate_auth_two_factors" ADD CONSTRAINT "candidate_auth_two_factors_user_id_candidate_auth_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."candidate_auth_users"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."material_requests" ADD CONSTRAINT "material_requests_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."material_requests" ADD CONSTRAINT "material_requests_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."material_requests" ADD CONSTRAINT "material_requests_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."material_requests" ADD CONSTRAINT "material_requests_requested_by_person_id_persons_id_fk" FOREIGN KEY ("requested_by_person_id") REFERENCES "public"."persons"("id") ON DELETE set null;
--> statement-breakpoint
ALTER TABLE "public"."material_requests" ADD CONSTRAINT "material_requests_agreement_id_agreements_id_fk" FOREIGN KEY ("agreement_id") REFERENCES "public"."agreements"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."candidate_private_conditions" ADD CONSTRAINT "candidate_private_conditions_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."condition_compile_residues" ADD CONSTRAINT "condition_compile_residues_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."person_calendar_connections" ADD CONSTRAINT "person_calendar_connections_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."staff_auth_oauth_access_tokens" ADD CONSTRAINT "staff_auth_oauth_access_tokens_session_id_staff_auth_sessions_i" FOREIGN KEY ("session_id") REFERENCES "public"."staff_auth_sessions"("id") ON DELETE set null;
--> statement-breakpoint
ALTER TABLE "public"."staff_auth_oauth_access_tokens" ADD CONSTRAINT "staff_auth_oauth_access_tokens_user_id_staff_auth_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."staff_auth_users"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE ONLY public.staff_auth_oauth_access_tokens
    ADD CONSTRAINT staff_auth_oauth_access_tokens_client_id_staff_auth_oauth_clien FOREIGN KEY (client_id) REFERENCES public.staff_auth_oauth_clients(client_id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "public"."staff_auth_oauth_access_tokens" ADD CONSTRAINT "staff_auth_oauth_access_tokens_refresh_id_staff_auth_oauth_refr" FOREIGN KEY ("refresh_id") REFERENCES "public"."staff_auth_oauth_refresh_tokens"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."staff_auth_oauth_clients" ADD CONSTRAINT "staff_auth_oauth_clients_user_id_staff_auth_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."staff_auth_users"("id") ON DELETE set null;
--> statement-breakpoint
ALTER TABLE "public"."staff_auth_oauth_consents" ADD CONSTRAINT "staff_auth_oauth_consents_user_id_staff_auth_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."staff_auth_users"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE ONLY public.staff_auth_oauth_consents
    ADD CONSTRAINT staff_auth_oauth_consents_client_id_staff_auth_oauth_clients_cl FOREIGN KEY (client_id) REFERENCES public.staff_auth_oauth_clients(client_id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "public"."job_evaluation_forms" ADD CONSTRAINT "job_evaluation_forms_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."job_evaluation_forms" ADD CONSTRAINT "job_evaluation_forms_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."match_rankings" ADD CONSTRAINT "match_rankings_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."match_rankings" ADD CONSTRAINT "match_rankings_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."match_rankings" ADD CONSTRAINT "match_rankings_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."person_webhook_endpoints" ADD CONSTRAINT "person_webhook_endpoints_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."person_webhook_deliveries" ADD CONSTRAINT "person_webhook_deliveries_endpoint_id_person_webhook_endpoints_" FOREIGN KEY ("endpoint_id") REFERENCES "public"."person_webhook_endpoints"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."candidacy_decision_records" ADD CONSTRAINT "candidacy_decision_records_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."candidacy_decision_records" ADD CONSTRAINT "candidacy_decision_records_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."candidacy_decision_records" ADD CONSTRAINT "candidacy_decision_records_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."candidacy_decision_records" ADD CONSTRAINT "candidacy_decision_records_candidacy_id_candidacies_id_fk" FOREIGN KEY ("candidacy_id") REFERENCES "public"."candidacies"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."candidacy_decision_records" ADD CONSTRAINT "candidacy_decision_records_agreement_id_agreements_id_fk" FOREIGN KEY ("agreement_id") REFERENCES "public"."agreements"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."frame_consultation_dismissals" ADD CONSTRAINT "frame_consultation_dismissals_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."sms_spend_ledger" ADD CONSTRAINT "sms_spend_ledger_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."phone_verification_requests" ADD CONSTRAINT "phone_verification_requests_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."contact_share_records" ADD CONSTRAINT "contact_share_records_grantee_organization_id_organizations_id_" FOREIGN KEY ("grantee_organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action;
--> statement-breakpoint
ALTER TABLE "public"."organization_known_names" ADD CONSTRAINT "organization_known_names_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."candidate_refusal_suggestion_dismissals" ADD CONSTRAINT "candidate_refusal_suggestion_dismissals_dismissed_org_id_organi" FOREIGN KEY ("dismissed_org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."candidate_refusal_suggestion_dismissals" ADD CONSTRAINT "candidate_refusal_suggestion_dismissals_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."job_external_publications" ADD CONSTRAINT "job_external_publications_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE ONLY public.job_external_publications
    ADD CONSTRAINT job_external_publications_owner_fk FOREIGN KEY (job_id, organization_id) REFERENCES public.jobs(id, organization_id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "public"."job_external_publication_changes" ADD CONSTRAINT "job_external_publication_changes_organization_id_organizations_" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE ONLY public.job_external_publication_changes
    ADD CONSTRAINT job_external_publication_changes_owner_fk FOREIGN KEY (job_id, organization_id) REFERENCES public.jobs(id, organization_id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "public"."job_conditions" ADD CONSTRAINT "job_conditions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."job_conditions" ADD CONSTRAINT "job_conditions_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."thread_topics" ADD CONSTRAINT "thread_topics_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action;
--> statement-breakpoint
ALTER TABLE "public"."thread_topics" ADD CONSTRAINT "thread_topics_thread_id_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."threads"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."agreements" ADD CONSTRAINT "agreements_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."agreements" ADD CONSTRAINT "agreements_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE set null;
--> statement-breakpoint
ALTER TABLE "public"."agreements" ADD CONSTRAINT "agreements_recorded_by_person_id_persons_id_fk" FOREIGN KEY ("recorded_by_person_id") REFERENCES "public"."persons"("id") ON DELETE set null;
--> statement-breakpoint
ALTER TABLE "public"."agreements" ADD CONSTRAINT "agreements_thread_id_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."threads"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."proposal_requests" ADD CONSTRAINT "proposal_requests_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."proposal_requests" ADD CONSTRAINT "proposal_requests_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."proposal_requests" ADD CONSTRAINT "proposal_requests_thread_id_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."threads"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."job_publication_outbox" ADD CONSTRAINT "job_publication_outbox_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."match_cards" ADD CONSTRAINT "match_cards_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."match_cards" ADD CONSTRAINT "match_cards_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."match_cards" ADD CONSTRAINT "match_cards_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."sms_code_sends" ADD CONSTRAINT "sms_code_sends_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."drafting_instructions" ADD CONSTRAINT "drafting_instructions_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."conversation_reply_drafts" ADD CONSTRAINT "conversation_reply_drafts_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."conversation_reply_drafts" ADD CONSTRAINT "conversation_reply_drafts_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."conversation_reply_drafts" ADD CONSTRAINT "conversation_reply_drafts_thread_id_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."threads"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."conversation_asked_facts" ADD CONSTRAINT "conversation_asked_facts_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."conversation_asked_facts" ADD CONSTRAINT "conversation_asked_facts_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."conversation_asked_facts" ADD CONSTRAINT "conversation_asked_facts_thread_id_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."threads"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."interest_note_drafts" ADD CONSTRAINT "interest_note_drafts_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."interest_note_drafts" ADD CONSTRAINT "interest_note_drafts_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE ONLY public.candidate_auth_oauth_client_resources
    ADD CONSTRAINT candidate_auth_oauth_client_resources_client_id_candidate_auth_ FOREIGN KEY (client_id) REFERENCES public.candidate_auth_oauth_clients(client_id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.candidate_auth_oauth_client_resources
    ADD CONSTRAINT candidate_auth_oauth_client_resources_resource_id_candidate_aut FOREIGN KEY (resource_id) REFERENCES public.candidate_auth_oauth_resources(identifier) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "public"."candidate_auth_oauth_refresh_tokens" ADD CONSTRAINT "candidate_auth_oauth_refresh_tokens_session_id_candidate_auth_s" FOREIGN KEY ("session_id") REFERENCES "public"."candidate_auth_sessions"("id") ON DELETE set null;
--> statement-breakpoint
ALTER TABLE "public"."candidate_auth_oauth_refresh_tokens" ADD CONSTRAINT "candidate_auth_oauth_refresh_tokens_user_id_candidate_auth_user" FOREIGN KEY ("user_id") REFERENCES "public"."candidate_auth_users"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE ONLY public.candidate_auth_oauth_refresh_tokens
    ADD CONSTRAINT candidate_auth_oauth_refresh_tokens_client_id_candidate_auth_oa FOREIGN KEY (client_id) REFERENCES public.candidate_auth_oauth_clients(client_id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.staff_auth_oauth_client_resources
    ADD CONSTRAINT staff_auth_oauth_client_resources_client_id_staff_auth_oauth_cl FOREIGN KEY (client_id) REFERENCES public.staff_auth_oauth_clients(client_id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.staff_auth_oauth_client_resources
    ADD CONSTRAINT staff_auth_oauth_client_resources_resource_id_staff_auth_oauth_ FOREIGN KEY (resource_id) REFERENCES public.staff_auth_oauth_resources(identifier) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "public"."staff_auth_oauth_refresh_tokens" ADD CONSTRAINT "staff_auth_oauth_refresh_tokens_session_id_staff_auth_sessions_" FOREIGN KEY ("session_id") REFERENCES "public"."staff_auth_sessions"("id") ON DELETE set null;
--> statement-breakpoint
ALTER TABLE "public"."staff_auth_oauth_refresh_tokens" ADD CONSTRAINT "staff_auth_oauth_refresh_tokens_user_id_staff_auth_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."staff_auth_users"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE ONLY public.staff_auth_oauth_refresh_tokens
    ADD CONSTRAINT staff_auth_oauth_refresh_tokens_client_id_staff_auth_oauth_clie FOREIGN KEY (client_id) REFERENCES public.staff_auth_oauth_clients(client_id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "public"."job_publication_deliveries" ADD CONSTRAINT "job_publication_deliveries_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade;
--> statement-breakpoint
DO $partitions$
DECLARE
  root text;
  current_month timestamp := date_trunc('month', now() AT TIME ZONE 'UTC');
  boundary timestamp;
BEGIN
  FOREACH root IN ARRAY ARRAY['candidacy_transitions', 'impressions', 'notification_deliveries'] LOOP
    FOR i IN 0..2 LOOP
      boundary := current_month + i * interval '1 month';
      EXECUTE format(
        'CREATE TABLE public.%I PARTITION OF public.%I FOR VALUES FROM (%L) TO (%L)',
        root || '_' || to_char(boundary, 'YYYYMM'), root,
        boundary || '+00', (boundary + interval '1 month') || '+00');
    END LOOP;
    EXECUTE format('CREATE TABLE public.%I PARTITION OF public.%I DEFAULT', root || '_default', root);
  END LOOP;
END $partitions$;
--> statement-breakpoint
DO $index_names$
DECLARE
  child record;
BEGIN
  FOR child IN
    SELECT i.relname AS index_name, t.relname AS partition_name
    FROM pg_catalog.pg_inherits h
    JOIN pg_catalog.pg_class i ON i.oid = h.inhrelid
    JOIN pg_catalog.pg_index x ON x.indexrelid = i.oid
    JOIN pg_catalog.pg_class t ON t.oid = x.indrelid
    WHERE h.inhparent = 'public.impressions_organization_id_item_kind_item_ref_occurred_at_idx'::regclass
  LOOP
    EXECUTE format('ALTER INDEX public.%I RENAME TO %I', child.index_name,
      left(child.partition_name || '_org_item_kind_item_ref_occurred_at', 53) || '_idx');
  END LOOP;
END $index_names$;
