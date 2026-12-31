# 0172 — Scout vocabulary retires to conversation in four locales under a one-time pre-launch licence to break three closed vocabularies, with dormant members deleted rather than renamed

Status: Accepted (2026-08-14)

## Context

matchwire is a matching service. `scout` names the thing a matching service is
not: one side picking a target and reaching for them. The sending half of that
shape is already gone — ADR-0135 retired employer-initiated active outreach, so
contact starts with the candidate and the employer's move toward a matched
candidate is the proposal. What survives is the reception-and-reply surface, still
named after the send that no longer exists.

Three changes need the same vocabulary. The first covers internal identifiers
and translation keys, the second covers the database and translations, and
the third covers public contracts. A database migration makes a name expensive
to change. This ADR fixes the words before any of the three changes ships.

The old keys used `scout` even where the labels described a conversation.
For example, the OAuth consent screen described access to conversations
with companies. The glossary used `interestRoom:thread.messagesHeading`
as an example of scout vocabulary even though it named the chat.

Both Chinese locales use `聊天` when someone opens a chat. Switching to
`会话` or `對話` in the inbox makes it harder to recognize that same chat.
Simplified Chinese also uses `登录会话` for a login session.

One further constraint shapes the decision rather than following from it. Three
vocabularies in this codebase declare themselves closed and additive-only, which
makes an ordinary rename not merely risky but forbidden by written policy. A
wholesale retirement therefore needs an explicit licence naming each of them;
silence would leave three stages each deciding for itself whether a documented
prohibition applies.

## Decision

### 1. The successor concept is `conversation`, in four locales

The canonical concept name is **`conversation`**, and the canonical per-locale
translations are:

| Concept        | en     | ja       | zh-Hans | zh-Hant |
| -------------- | ------ | -------- | ------- | ------- |
| `conversation` | `chat` | チャット | 聊天    | 聊天    |

Identifiers, keys and contracts use `conversation`. Under product canon
§§7–8 a candidate and a company share one chat. Each job is a topic
in that chat. The English and Japanese screens call it chat and チャット,
including when staff open it from their inbox. The glossary specifies
聊天 for both Simplified and Traditional Chinese.

Every successor name in §2 was unclaimed when it was chosen — no table, tool
contract, or scope member already held it — so the mapping renames into empty
space rather than merging two concepts under one word. That is why the table can
be applied mechanically.

### 2. The identifier mapping binds all three stages

No stage may choose a different word than this table gives it, and a family
absent from the table is outside the retirement. Stage 1 covers internal
identifiers, file names, i18n keys and the guard. Stage 2 renames database
objects, drops dormant _database_ objects and translates the four locales.
Stage 3 updates public contracts and separates scopes by realm. A deletion whose
subject is a public contract member travels with the contracts even when the
member is dormant, and it takes its own testids and locale labels with it —
otherwise a stage would strip the fixtures of something still live.

| Family                 | Current                                                                                                                                                    | Successor                                                                                                                                                              | Stage |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| MCP tool               | `list_scout_threads`                                                                                                                                       | `list_conversations`                                                                                                                                                   | 3     |
| MCP tool               | `get_scout_thread`                                                                                                                                         | `get_conversation`                                                                                                                                                     | 3     |
| MCP tool               | `reply_to_scout`                                                                                                                                           | `reply_to_conversation`                                                                                                                                                | 3     |
| MCP tool               | `propose_scout_interview_slot`                                                                                                                             | `propose_conversation_interview_slot`                                                                                                                                  | 3     |
| API scope category     | `scout` → `scout:read` / `scout:write`                                                                                                                     | Split by realm. Candidate face `conversation` → `conversation:read` / `conversation:write`, employer face `thread` → `thread:read` / `thread:write`                    | 3     |
| Consent label key      | `oauthConsent.scope.scout_read` / `_write`                                                                                                                 | `oauthConsent.scope.conversation_read` / `_write` (candidate) and `orgOauthConsent.scope.thread_read` / `_write` (staff)                                               | 3     |
| URL                    | `/scouts/:threadId`                                                                                                                                        | `/conversations/:conversationId`                                                                                                                                       | 3     |
| URL                    | `/scouts` (a redirect to `/decisions`)                                                                                                                     | retired with no successor stub                                                                                                                                         | 3     |
| Notification kind      | `scout_received`                                                                                                                                           | **deleted** (§5)                                                                                                                                                       | 3     |
| DB table               | `scout_nominations`                                                                                                                                        | `nominations`                                                                                                                                                          | 2     |
| DB table               | `scout_evaluation_events`                                                                                                                                  | `conversation_evaluation_events`                                                                                                                                       | 2     |
| DB table               | `scout_recalls`                                                                                                                                            | **deleted** (§5)                                                                                                                                                       | 2     |
| DB column              | `organization_profiles.scout_guidance`                                                                                                                     | **deleted** (§5)                                                                                                                                                       | 2     |
| DB column              | `job_briefs.scout_guidance`                                                                                                                                | `job_briefs.conversation_guidance` / `conversationGuidance` (§5)                                                                                                       | 2     |
| Zod schema             | `scoutThread{Entry,Detail,Message,Triage}Schema`, `scoutTriageStateSchema`                                                                                 | `conversation{Entry,Detail,Message,Triage}Schema`, `conversationTriageStateSchema` — `Thread` drops, the conversation IS the chat                                      | 1     |
| Schema type            | `ScoutThread*Output`, `ScoutTriageStateOutput`                                                                                                             | `Conversation*Output`, `ConversationTriageStateOutput`                                                                                                                 | 1     |
| Evaluation vocabulary  | `SCOUT_EVALUATION_TAGS` / `_DISPOSITIONS` / `_MIN_EVALUATORS`, `POSITIVE_` / `NEGATIVE_` variants, `ScoutEvaluationTag`, `scoutEvaluation*Schema`          | `CONVERSATION_EVALUATION_*`, `ConversationEvaluation*`, `conversationEvaluation*`                                                                                      | 1     |
| Persisted material ref | `SCOUT_MESSAGE_MATERIAL_REF_PREFIX` = `"scout_message:"`, `scoutMessageMaterialRef()`                                                                      | `CONVERSATION_MESSAGE_MATERIAL_REF_PREFIX` = `"conversation_message:"`, `conversationMessageMaterialRef()`                                                             | 2     |
| Persisted enum member  | `ASSESSMENT_MATERIAL_KINDS`' `"scout_message"`                                                                                                             | `"conversation_message"`                                                                                                                                               | 2     |
| Persisted enum member  | engagement `via`'s `"scout"`                                                                                                                               | `"conversation"`                                                                                                                                                       | 2     |
| MCP NotFoundResource   | `person_or_scout`, `scout_engagement`                                                                                                                      | `person_or_conversation`, `conversation_engagement`                                                                                                                    | 1     |
| Web refusal reason     | `scout_not_found`, `scout_engagement_not_found`                                                                                                            | `conversation_not_found`, `conversation_engagement_not_found`                                                                                                          | 1     |
| DB read model          | `listScoutThreadsForPerson`, `getScoutThreadForPerson`, `scoutTriageState`, `SCOUT_INBOUND_CONTEXT_LIMIT`, `ScoutThread{Entry,Detail,Message,Triage}`      | `listConversationsForPerson`, `getConversationForPerson`, `conversationTriageState`, `CONVERSATION_INBOUND_CONTEXT_LIMIT`, `Conversation{Entry,Detail,Message,Triage}` | 1     |
| DB evaluation          | `recordScoutEvaluation`, `RecordScoutEvaluation{Input,Result}`, `foldScoutEvaluations`, `ScoutEvaluationWindow`, `scoutEvaluations{,Total,Last30d}`        | the same names with `Scout` → `Conversation`                                                                                                                           | 1     |
| DB interview slot      | `proposeScoutInterviewSlot`, `ScoutEngagementNotFoundError`, `ScoutSlotCandidacyExistsError`, `getScoutInterviewSlotParent`, `lane: "scout"`               | `proposeConversationInterviewSlot`, `Conversation*` errors and parent, `lane: "conversation"`                                                                          | 1     |
| SQL alias              | `'scout' AS arm`, `first_scout`                                                                                                                            | `'conversation' AS arm`, `first_conversation`                                                                                                                          | 1     |
| Market constant        | `MARKET_REPLY_RATE_MIN_ORG_SCOUTS`                                                                                                                         | `MARKET_REPLY_RATE_MIN_ORG_CONVERSATIONS`                                                                                                                              | 1     |
| Prompt / eval          | `draft-scout-reply`, `draftScoutReplyPrompt`, `DRAFT_SCOUT_REPLY_*`, `{{scoutMessage}}`, promptfoo id `draft_scout_reply`, `golden-draft-scout-reply.json` | the same names with `scout` → `conversation`                                                                                                                           | 1     |
| i18n key               | `jobs:tell.lint.field.scoutGuidance`                                                                                                                       | `jobs:tell.lint.field.conversationGuidance`                                                                                                                            | 2     |
| File name              | `packages/schema/src/scout.ts` (every export is `nomination*`)                                                                                             | `packages/schema/src/nomination.ts`                                                                                                                                    | 1     |
| File name              | the `scout-*` modules and tool files                                                                                                                       | the same names with `scout` → `conversation`                                                                                                                           | 1     |
| File name              | the candidate reception route and its server module                                                                                                        | `routes/conversation.tsx` and `conversations.server.ts` — not the mechanical `conversation-thread.tsx`, since `Thread` drops everywhere                                | 1     |
| `data-testid`          | the `scout-*` prefix                                                                                                                                       | the `conversation-*` prefix                                                                                                                                            | 1     |
| `data-testid`          | the `scout_received` testids                                                                                                                               | none — they vanish with the kind, so they move when the kind does                                                                                                      | 3     |
| tbls viewpoint         | `scouting` / "Scouting and talent pools"                                                                                                                   | `conversation`, with the generated `docs/db` viewpoint regenerated                                                                                                     | 2     |
| Advisory lock          | `scout-recall:` namespace                                                                                                                                  | removed with the recall read path (§5)                                                                                                                                 | 2     |

### 3. A one-time pre-launch licence to break three closed vocabularies

Three vocabularies declare themselves additive-only, and this ADR authorizes
breaking each of them **once**:

1. **Capture vocabulary.** `packages/schema/src/notification.ts` states that kind
   / channel / subject-kind names are persisted and therefore irreversible, and
   that value sets extend additively.
2. **API scope vocabulary.** `packages/schema/src/api-scope.ts` declares
   "ADDITIVE-ONLY: never remove or rename a member — external credentials carry
   these strings", which is the stronger prohibition of the two: `hasApiScope`
   tests membership against a closed set, so an unknown string is never
   satisfied and a rename silently voids every stored grant.
3. **MCP tool names within a contract major.** `packages/mcp/contracts/README.md`
   forbids renaming within a major and prescribes Parallel Change. This ADR
   permits **replacing tool names inside `contracts/tools/*.v1.json` while
   staying at v1**. For this family alone the licence is the first use of a
   standing pre-launch rule. Under ADR-0073, before the first deployment
   the maintainer can authorize a tool removal or rename within a major in
   the issue. The PR body must declare the breaking change. Removal of
   the application tool followed this rule. The permission ends at
   deployment. The one-time limit below
   applies to the other three families.

The licence rests on the standing adjudication already written into AGENTS.md's
pre-launch data posture: the product is unlaunched, schema and
behavior changes need no retroactive migration of existing rows, and a spec may
adjudicate a destructive reset instead. Its shape is ADR-0064's, quoted rather
than reinvented — the pre-launch destructive rename is a one-time exception and
must not be treated as precedent after anything is deployed. The former migration 0124 reset private conditions before launch.
It used `DROP TABLE` without moving rows.

The licence covers exactly four families — notification kinds, API scope members,
MCP tool names, and persisted enum members and reference prefixes — and nothing
else. The table and column drops in §5 need no entry here: no additive-only
declaration guards a table or a column, so they are ordinary destructive schema
changes resting directly on the pre-launch posture, which is the same ground as the earlier reset. The licence exists
only where a written prohibition has to be lifted.

No alias window, no dual-name period, no backward-compatibility shim: with
no deployment there is no reader to be compatible with, so a second name would
buy only the cost of carrying it. ADR-0064's one-time clause remains in force
here for the capture, scope and persisted-enum families; once anything is
launched the answer returns to expand-contract for every family.

The licence was spent on `scout_received` and is not used again. A later
deletion of a notification kind before launch needs a decision of the
maintainer that covers that kind. One such decision exists: on 2026-12-26 the
maintainer decided to remove every trace of the retired approval feature. The
decision did not name `approval_pending` and `approval_decided`. This record
reads it as covering them, because they belonged to nothing but that feature.
§5 records their deletion, which also rests on the pre-launch posture in
`docs/domain-conventions.md`.

### 4. Renaming the scope category reaches tools that are not being renamed

Tools with no `scout` in their name also declare `scope: "scout"`:
`list_employer_threads`, `get_employer_thread`, `reply_to_candidate`,
`save_thread_workstate`. Renaming the category therefore rewrites the
declarations of tools whose names this ADR leaves alone — the scope rename is a
wider edit than the tool rename, not a subset of it.

Surfaces that must follow the category: the design comment justifying the
`material` category, which cites `scout` as "A two-actor category like `scout`"
and loses its referent; `CORE_CANDIDATE_OAUTH_SCOPES` and `CORE_EMPLOYER_OAUTH_SCOPES`
(the derived list follows through R3's census, which gains a realm argument);
the two consent-screen label-key families — `oauthConsent.scope.*` (candidate)
and `orgOauthConsent.scope.*` (staff), 16 lines across four locales — where
each screen falls back to displaying the raw scope string when a label key is
missing; both OAuth discovery documents
(`.well-known/oauth-authorization-server` and
`.well-known/oauth-protected-resource`); the staff developer tab's PAT presets
(`personal-token-scopes.ts`); the organization connections screen's raw scope
display; the credential-minting CLI help (generated from `CORE_API_SCOPES`); the
stored scope arrays on `api_credentials` and the candidate OAuth access-token and
consent tables; and ADR-0105's enumeration.

**The scope rename happens in stage 3, together with realm separation.** Both
edits touch the same category enumeration and the same per-tool `scope`
declarations, and splitting them would rewrite one file twice with an
intermediate state in which neither guard reads coherently. The realm side is
already settled by ADR-0170 and ADR-0171 (a mandatory declared realm, gated at
server composition), and the reason both are needed together is on record: a
candidate consent can carry `scout:read`, so scope alone cannot close a face.

### 5. Dormant members are deleted; live ones are renamed

"No writers" was verified against the code rather than inherited from the issue,
and the verification changed two of the verdicts.

| Subject                                | Verdict                                         | Grounds                                                                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scout_recalls`                        | **deleted**                                     | Zero production writers, and the write-coverage sweep pins the table with an empty owner list, so any new writer fails the gate. Nothing is deployed, so the table holds no rows either — an empty set that cannot grow makes `threadNotRecalledSql`'s exclusion permanently vacuous. Integration tests insert rows precisely to show the predicate works when rows exist, which is why zero writers alone would not be the argument. |
| `organization_profiles.scout_guidance` | **deleted**                                     | Zero readers, zero writers; its sole owning module writes only the profile document and its timestamp. The only references are one integration test.                                                                                                                                                                                                                                                                                  |
| `job_briefs.scout_guidance`            | **renamed** to `conversation_guidance`          | Live at this decision, not dormant — see below; the field itself retired afterwards (ADR-0195).                                                                                                                                                                                                                                                                                                                                       |
| `scout_received`                       | **deleted**, not renamed                        | Dormant with no issuer since ADR-0135 — see below.                                                                                                                                                                                                                                                                                                                                                                                    |
| `scout_nominations`                    | **renamed** to `nominations`                    | Live at this decision (the two market-salary features read it); the lane and the table retired afterwards (ADR-0135).                                                                                                                                                                                                                                                                                                                 |
| `scout_evaluation_events`              | **renamed** to `conversation_evaluation_events` | Live. A table rename moves no rows, so it does not fight the capture layer's mutation-ban trigger, but the trigger name, the capture partition registry, the erasure registry, and the test harness's truncate list all follow.                                                                                                                                                                                                       |
| `scout_templates`                      | nothing to do                                   | Already dropped by an earlier migration; the surviving references are migration-immutability assertions.                                                                                                                                                                                                                                                                                                                              |
| `scout_threads`                        | nothing to do                                   | No such table exists. The candidate reception surface is a read-only projection over the shared thread/message spine.                                                                                                                                                                                                                                                                                                                 |

**`job_briefs.scout_guidance` is renamed, not deleted, by this decision.** The
authorization to delete covered _dormant_ `scout_guidance` columns, and only one
of the two was dormant. This one was live on every axis at the time: SQL writers
in the job-brief module reached from five production call sites (the
`save_job_brief` tool, the brief authoring route, company import, job
duplication, and revision-proposal approval), four column readers, membership in
`JOB_BRIEF_FIELDS` with both the legal lint fold and the brief-invisibility sweep
gating on that membership, four-locale labels behind the lint refusal, and two
MCP tool contracts. Deleting it would destroy employer-authored text — a feature
removal, which is outside the scope of a vocabulary decision whose code changes
are meant to be mechanical. That removal was later decided on its own terms:
ADR-0195 retires the field entirely (§7).

**`scout_received` is deleted, not renamed to `conversation_opened`.** ADR-0142's
title ends "and no notification kind is added": it already adjudicated that a
conversation opening adds no notification kind. `mutual_interest` already fires
at that instant. Introducing `conversation_opened` would therefore manufacture
the very kind ADR-0142 declined and overlap a live one, differing from the
rejected proposal only in spelling. The kind meanwhile has had no issuer since
ADR-0135, and the sole reason it survived that retirement — capture vocabulary is
additive-only — is precisely what §3 lifts. Deleting it implements two existing
decisions; renaming it would contradict one of them.

Having no issuer is not the same as having no reader, and the readers are what a
deletion has to find. Deleting the kind removes a **publicly documented webhook
kind** from the ATS integration reference, the webhook-endpoint tool contract, and
the notification-event schemas, along with its per-kind subscription checkbox on
the organization webhook screen, its membership in the notification-preference
kind set, and its channel defaults. Two production readers of historical rows go
with it: a branch of the per-job last-activity query in the job-board module, and
an arm of the notification landing map — plus the four-locale mail copy for a kind
that can no longer be delivered. That is a
breaking change to a documented surface, authorized by §3's pre-launch posture
and by nothing else. If a "conversation opened" notification is ever wanted, it
is added fresh as a new kind rather than inherited through a rename. Because the
kind is a member of versioned public contracts — the webhook-endpoint tool
contract and the notification-event schemas — its removal goes into stage 3 with
the other public-contract replacements rather than with the database renames.

**`approval_pending` and `approval_decided` are deleted (2026-12-26 decision, as
read in §3).**
No sender used either kind. Personal webhooks, five MCP tool contracts
and the notification-event schema still published both names. The deletion treats
each place that can hold a stored name on its own:

- A row of the append-only delivery log stays, and the read of the log leaves
  it out (ADR-0068).
- A person webhook that also chose other kinds loses the two names and
  nothing else.
- A person webhook that chose only these kinds is switched off, and its choice
  is cleared. An empty choice cannot be read back, and a cleared choice on an
  active webhook would subscribe it to every kind.
- A saved on/off setting of either kind is deleted.

The notification-event schema moves to major 5, and major 4 stays served
frozen. The tool contracts keep their majors under ADR-0073's pre-launch
rule. The other kinds that nothing sends stay in the vocabulary, because the
decision does not cover them.

The `scout_recalls` deletion removes the shared exclusion predicate and its three
candidate-side call sites with the table. ADR-0118 declares that read path canon,
so **ADR-0118 is edited in place** to withdraw it rather than superseded, per
AGENTS.md's rule that a drifted ADR is corrected where it stands.

### 6. The homograph guard is namespace-scoped with a per-key allowlist

Chinese `招募` and `招聘` are legitimate general recruiting vocabulary, not scout
residue: `docs/i18n-glossary.md` itself assigns `招聘` to zh-Hans and `招募` to
zh-Hant as locale-canonical terms. Mechanical replacement of either is forbidden.

Two narrower carve-outs were tested against the catalogs and both fail. Matching
only a compound such as `招募邀約` misses the scout sense carried by a bare
`招募` in the decisions and messages namespaces, and misses a third spelling
entirely. Matching only keys whose name contains `scout` fails in both
directions: most scout-sense values in a locale have no `scout` in their key, and
`engagements`' `rail.withdrawQuestionScout` has `scout` in the key while its
value carries the _engagement_ sense — its sibling
`rail.withdrawQuestionCandidacy` sharing the same wording proves it. Some
scout-sense values contain no `招` character at all, so any inventory narrowed to
`招募|招聘` drops them.

The guard therefore:

1. **Never bans by character occurrence.** `docs/i18n-glossary.md` explicitly
   forbids using string mismatch or the presence of particular characters as a
   quality signal, because zh-Hans and zh-Hant legitimately coincide on some
   values. The distinction that makes the rest of this section consistent: the
   guard bans a token only inside a namespace and key it has been pointed at, so
   the same characters elsewhere in the same locale are untouched. A global
   character check has no such scope and is what the glossary forbids.
2. **Scopes by namespace, then allowlists by key.** The scout sense lives in
   `interestRoom`, `decisions`, `messages`, `org`, and `reports`. `engagements`
   is **hard-excluded** — that exclusion is what neutralizes the
   `rail.withdrawQuestionScout` counter-example.
3. **Sweeps `interestRoom` wholesale**, where every occurrence carries the scout
   sense; the other four namespaces are handled key by key.
4. **Checks for retired words only.** A reply button can say “Reply” without
   naming the chat. Reviewers check the translation in context.
5. Takes its implementation form from the sibling design-token guard: a banned
   set, an allowlist that each stage shrinks toward empty, a full-set consistency
   assertion, and a rule id — added as one rule to the i18n catalog checker,
   which already receives catalogs keyed by locale, namespace, and key, and which
   is already wired into the PR gate.

### 7. Outside this decision

- English marketing prose uses "scouting" in the ordinary sense of seeking
  something out. Revising that copy is a separate editorial task.
- Employer-side `*_thread*` tool names keep `thread`, because the shared
  thread/message spine already owns that word. The resulting asymmetry —
  `conversation` on the candidate face, `thread` on the employer face — is
  accepted deliberately.
- No brief category contributes to `job_briefs.conversation_guidance`.
  ADR-0195 separately removes the column, contract keys, UI labels and
  prompt line without a successor.
- Frozen history is not rewritten: `packages/db/drizzle`, `specs/archive`,
  `CHANGELOG.md`, and existing ADR filenames — including ADR-0118's — keep
  `scout`.

## Alternatives considered

- **`thread` / Thread** — rejected. `threads` and `thread_participants` are real
  generic tables and three employer-face tools already use the word. Naming the
  candidate reception surface `thread` would erase, in vocabulary, the
  distinction between the shared spine and one projection over it. `thread`
  outnumbers `conversation` in existing key names, but that is evidence the word
  is taken, not a qualification.
- **`message` / Message** — rejected despite being the most frequent word in
  shipped copy across all four locales. `message_received`, the `messages` table,
  and `postMessage` already mean "one message", so reusing the word for the chat
  would make the granularity ambiguous at every mention.
- **`room` / Room** — rejected. Shipped copy pairs it with the conversation word
  ("open the conversation room"), and `room` alone is a UI metaphor rather than a
  contract noun; `interestRoom` already holds it as a namespace identifier on
  the UI side.
- **`conversation_opened` as the successor to `scout_received`** — rejected for
  the reasons in §5: ADR-0142 decided against adding a kind for this event, and
  `mutual_interest` already covers the instant.
- **Deleting `job_briefs.scout_guidance` alongside the organization-profile
  column** — rejected. The delete authorization was for dormant columns and this
  one is live; deleting it would destroy employer-authored text, which is a
  product decision rather than a vocabulary one.
- **Giving the renamed brief column a name that asserts no conversation** —
  considered seriously. The objection is real: `conversation_guidance` names a
  conversation for text an employer authors _before_ any conversation exists, so
  the name asserts a thing that is not yet there. It lost to uniformity, which is
  this ADR's entire purpose — a mapping table that exempts one member invites
  three stages to reason about exemptions. And guidance authored in advance for a
  future conversation is coherent on its own terms, the same way interview
  guidance predates the interview it shapes.
- **Keeping the `scout` identifiers and moving only the translations** — rejected.
  It contradicts the adjudication and it is the status quo that produced the
  present harm: key names and values already belong to different vocabularies.
- **Parallel Change with aliases on the public contracts** — rejected. With no
  deployment there is no external credential and no external client to keep
  working, so a dual-name period would carry pure operational cost.
- **Keep `会话` and `對話` or use `对话` and `對話`.** Keeping the most
  common labels would change fewer strings. Using corresponding characters
  would align the scripts. Neither choice preserves the word people see
  when they open a chat in both locales.

## Consequences

- Three staged units inherit their vocabulary instead of choosing it, and a
  reviewer can check any one of them against one table.
- Two closed vocabularies lose their absolute prohibition for one change each,
  which is a real weakening of a useful rule. It is bounded by naming the four
  families and by keeping ADR-0064's one-time clause in force for the capture,
  scope and persisted-enum families; after launch the answer is
  expand-contract, and this ADR is not precedent for a second break of those
  three. The approval kinds left the capture vocabulary on a later
  decision, as read in §3. The MCP tool-name family alone stands on ADR-0073's pre-launch
  posture, which repeats until deployment.
- A publicly documented webhook kind and its subscription control disappear
  rather than move, so anyone reading the integration reference across this
  change sees a removal with no successor. That is the cost of implementing
  ADR-0142's decision rather than working around it.
- ADR-0118 loses its read-side canon, and the candidate-side rule that every new
  read surface must ride the exclusion predicate goes with it — the predicate's
  three call sites and the recall advisory lock retire together.
- The i18n guard can only prove retired words absent, never that successors
  arrived, so the successor translations stay a review obligation rather than a
  mechanical one. The homograph carve-out is recorded in the glossary so a later
  sweep does not rediscover `招募` as a defect.
- The stages inherit a hazard list, because a bulk rename is not self-verifying.
  The retired-vocabulary guard builds its own tokens from split string literals
  and so is invisible to naive replacement, while its anti-vacuity case names the
  surviving tool names one by one. The lint baseline for string limits is keyed by
  file name, so renaming a schema file detaches it. The promptfoo baselines and
  human labels are keyed by task id. VRT screenshot names and seed hash inputs are
  identity, so renaming them changes what is compared. The not-found selectors sit
  inside four long ICU `select` strings that have to move together. A migration
  builds the old column name into a JSON expression, and migrations are never
  edited retroactively. Copy assertions live in e2e and unit specs that the
  catalogs do not reach. And the suppressions sitting near `scout` mentions can
  absorb rename errors — so a green typecheck is not a completion condition for
  stage 1.
