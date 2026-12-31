import { z } from "zod";
import { coreNotificationSubjectKindSchema } from "./notification";
import { MESSAGE_BODY_MAX_LENGTH } from "./string-limits";
import { schemaVersionV2Schema } from "./version";

/**
 * Messaging/thread vocabulary and the seam's input contracts.
 *
 * ONE thread/message model shared by both inboxes: every message write flows
 * through the single choke point `postMessage` in `@matchwire/db`. The role / origin names
 * below are stored in rows and therefore irreversible vocabulary. Value
 * sets extend additively without a migration
 * (columns are the lock, Zod is the gate). Message BODIES are erasable
 * content, deliberately NOT capture — see docs/decisions/0069.
 */

/** `thread_participants.role` — the two Stage1 thread sides. */
export const threadParticipantRoleSchema = z
  .enum(["candidate", "employer"])
  .describe(
    'Thread participant role: "candidate" (the person the thread is about hiring) or "employer" (the company-side human — a persons row too). Additional roles are additive values.',
  );
export type ThreadParticipantRole = z.infer<typeof threadParticipantRoleSchema>;

/**
 * `messages.origin` — which HAND wrote the message: a human at a
 * keyboard (`human`) or an agent through an MCP tool (`agent`). Origin is a
 * fact about the write path, never about the name on the bubble — the
 * sender's physics (`sender_person_id` = the acting person) is unchanged
 * (ADR-0069). Recorded at write time because the path is only knowable then;
 * additive enum values extend without a migration (column locks, Zod gates).
 */
export const MESSAGE_ORIGINS = ["human", "agent"] as const;
export const messageOriginSchema = z
  .enum(MESSAGE_ORIGINS)
  .describe(
    'Which hand wrote the message: "human" (a person in a web UI) or "agent" (an AI acting for a person through an MCP tool). Never changes who the sender is.',
  );
export type MessageOrigin = z.infer<typeof messageOriginSchema>;

/**
 * `thread_topics.kind` — what kind of thing a chat's topic is. A chat is one
 * per candidate–company pair; a job is a topic inside it, and so are terms
 * the pair agreed independently of any job posting (`agreement`, whose `ref`
 * is the agreement record's own id — ADR-0229). The vocabulary extends
 * additively (the column's CHECK moves with it, in the migration that adds
 * the value); the kind says what the topic's `ref` points at.
 */
export const threadTopicKindSchema = z
  .enum(["job", "agreement"])
  .describe(
    'Topic kind of a chat: "job" (the topic is a job posting; ref = the job id) or "agreement" (the topic is terms agreed independently of any job posting; ref = the agreement id).',
  );
export type ThreadTopicKind = z.infer<typeof threadTopicKindSchema>;

/**
 * The optional subject of a thread — the chat's FIRST topic (and the copy of
 * the current one in `threads.subject_*`), by ref only. Reuses the CORE notification subject vocabulary so references cannot drift
 * (a subject kind a loaded module adds is never a chat's topic);
 * Stage1 writers use `job` (a conversation thread is about a job), `candidacy` is
 * the designed extension (Zod-only: a ref, never an FK).
 */
export const threadSubjectSchema = z
  .strictObject({
    kind: coreNotificationSubjectKindSchema,
    ref: z
      .uuid()
      .describe(
        "What the thread is about: a job id in Stage1; a candidacy id is the designed extension (ref, never FK).",
      ),
  })
  .describe(
    "The subject of a thread, by opaque reference only. Stage1 writers use job; both fields or neither (the DB CHECK mirrors this).",
  );

/** One participant of {@link openThreadInputSchema}. */
export const threadParticipantInputSchema = z
  .strictObject({
    personId: z
      .uuid()
      .describe(
        "The participating person (persons.id FK — a participant row dies with its person, erasure posture).",
      ),
    role: threadParticipantRoleSchema,
  })
  .describe("A thread participant: a person and their side of the conversation.");

function isNotStage1ParticipantShape(roles: ("candidate" | "employer")[]) {
  return !(roles.includes("candidate") && roles.includes("employer"));
}

/**
 * The strict, versioned input contract of `openThread` (`$id`
 * …/open-thread-input/2 — major 2 renamed the organization field; the v1
 * snapshot stays frozen and served). Stage1 participant shape: exactly one
 * `candidate` plus one `employer`, two distinct persons (relaxing to multiple
 * employer-side participants later is additive).
 */
export const openThreadInputSchema = z
  .strictObject({
    schemaVersion: schemaVersionV2Schema,
    organizationId: z
      .uuid()
      .describe(
        "The organization the thread lives in (organizations.id). Stage1 threads are single-organization (internal marketplace); cross-organization scouts are Stage2 and ride the disclosure gate seam.",
      ),
    subject: threadSubjectSchema
      .optional()
      .describe("What the thread is about; omit for a free-standing conversation."),
    participants: z
      .array(threadParticipantInputSchema)
      .length(2)
      .describe("Exactly one candidate + one employer in Stage1 (additively relaxable)."),
  })
  .superRefine((input, ctx) => {
    const roles = input.participants.map((participant) => participant.role);
    if (isNotStage1ParticipantShape(roles)) {
      ctx.addIssue({
        code: "custom",
        path: ["participants"],
        message: "Stage1 threads take exactly one candidate + one employer",
      });
    }
    if (input.participants[0]?.personId === input.participants[1]?.personId) {
      ctx.addIssue({
        code: "custom",
        path: ["participants"],
        message: "participants must be two distinct persons",
      });
    }
  })
  .describe(
    "Input contract of openThread (the thread-opening seam): strict, versioned; one candidate + one employer.",
  );
export type OpenThreadInput = z.infer<typeof openThreadInputSchema>;

/**
 * The strict, versioned input contract of `postMessage` (`$id`
 * …/post-message-input/2) — the SINGLE message write path. UIs and MCP tools
 * never insert message rows directly.
 */
export const postMessageInputSchema = z
  .strictObject({
    schemaVersion: schemaVersionV2Schema,
    threadId: z.uuid().describe("The thread to append to (threads.id)."),
    senderPersonId: z
      .uuid()
      .describe(
        "The authoring person (persons.id) — must be a participant of the thread, seated on the side the caller declares.",
      ),
    origin: messageOriginSchema
      .default("human")
      .describe(
        'Which hand wrote the message. Defaults to "human" — only agent write paths (MCP reply tools) pass "agent" explicitly.',
      ),
    body: z
      .string()
      .min(1)
      .max(MESSAGE_BODY_MAX_LENGTH)
      .describe(
        "Plain-text message body — user-authored, PII-bearing, erasable content (dies with its author; deliberately NOT capture, ADR-0069). Ceiling ADR-0153: the seam enforces it for every caller, including agent-drafted replies.",
      ),
  })
  .describe(
    "Input contract of postMessage (the single message write path): strict, versioned; the seam validates participanthood AND the side the caller declares, then notifies the counterpart through publishNotification. The declared side is NOT part of this payload — a caller must never get to pick its own fence (see postMessage's senderSide argument).",
  );
// z.input (the asks/job-brief precedent): `origin` defaults to "human" at
// parse time, so callers may omit it — existing human write paths unchanged.
export type PostMessageInput = z.input<typeof postMessageInputSchema>;
