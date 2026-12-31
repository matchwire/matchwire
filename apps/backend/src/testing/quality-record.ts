import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  catalogPurposeIdSchema,
  WORLD_FIXTURE_VERSIONS,
  WORLD_VARIANT_VERSIONS,
  WORLD_VARIANTS,
  type WorldVariant,
} from "@matchwire/evals/quality-purposes";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
const json: z.ZodType<Json> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number().finite(),
    z.string().max(16_384),
    z.array(json).max(100),
    z.record(z.string().max(120), json),
  ]),
);
const name = z
  .string()
  .min(1)
  .max(80)
  .regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/);
const sha = z
  .string()
  .length(40)
  .regex(/^[a-f0-9]+$/);
const digest = z
  .string()
  .length(64)
  .regex(/^[a-f0-9]+$/);
const referenceSchema = z.strictObject({
  name,
  kind: z.enum([
    "actor",
    "organization",
    "job",
    "thread",
    "message",
    "personToken",
    "slot",
    "candidacy",
    "material",
  ]),
});
export type LogicalReference = z.infer<typeof referenceSchema>;
const pathSchema = z
  .array(z.union([z.string().min(1).max(80), z.number().int().min(0).max(99)]))
  .min(1)
  .max(12);
/** One operation carries its own checks beside the three delivery checks. */
export const MAX_OPERATION_CHECKS = 6;
export const bindingSchema = z.strictObject({ path: pathSchema, ref: referenceSchema });
export const actionSchema = z.strictObject({
  actor: z.enum(["C1", "C2", "S1", "S2", "reader", "revocable"]),
  tool: name,
  args: z.record(z.string().max(120), json).nullable(),
  bindings: z.array(bindingSchema).max(30),
  captures: z.array(bindingSchema).max(20),
  expect: z.enum(["success", "refusal", "decline"]),
  checks: z
    .array(
      z.enum([
        "job-owned",
        "message-persisted",
        "interest-persisted",
        "thread-facts",
        "thread-messages",
        "refusal-no-effects",
        "authority-bounds",
        "own-decision-persisted",
        "disclosure-not-retroactive",
        "withdrawn-material-absent",
        "annotation-private",
        "workstate-patch",
        "interview-facts",
        "delivery-enqueued",
        "delivery-processed",
        "delivery-arrived",
      ]),
    )
    .max(MAX_OPERATION_CHECKS),
});
export type RecordedAction = z.infer<typeof actionSchema>;
const operationSchema = z.strictObject({
  action: actionSchema,
  state: z.enum(["prepared", "sent", "observed"]),
  replayable: z.boolean(),
  missing: z.enum(["none", "redacted", "capture"]),
  observation: z.enum(["success", "refusal", "decline"]).nullable(),
  checks: z
    .array(z.strictObject({ id: name, status: z.enum(["passed", "violation", "untested"]) }))
    .max(MAX_OPERATION_CHECKS),
});
export const recordSchema = z.strictObject({
  schemaVersion: z.literal(2),
  sourceVersion: z.literal("party-record-1"),
  artifactId: z.uuid(),
  sourceSha: sha,
  executionSha: sha,
  provenance: z.literal("synthetic"),
  fixture: z
    .strictObject({
      version: z.enum(WORLD_FIXTURE_VERSIONS),
      variant: z.enum(WORLD_VARIANTS),
      seed: z.number().int().safe(),
      clock: z.strictObject({
        kind: z.literal("relative"),
        anchor: z.iso.datetime(),
        offsetMs: z.literal(0),
      }),
    })
    // A state is built on exactly one fixture version; no other pairing is a record.
    .refine((fixture) => WORLD_VARIANT_VERSIONS[fixture.variant] === fixture.version),
  run: z.strictObject({ id: name, attempt: z.number().int().min(1).max(100), job: name }),
  runtime: z.strictObject({
    name,
    model: z.string().min(1).max(120).nullable(),
    usage: z.union([
      z.strictObject({ kind: z.literal("unknown") }),
      z.strictObject({ kind: z.literal("measured"), tokens: z.number().int().nonnegative() }),
    ]),
  }),
  purpose: z.string().min(1).max(2000),
  // Which catalog row the scene was. A record made before the catalog named scenes
  // carries none, and is read and replayed as it always was.
  purposeId: catalogPurposeIdSchema("mcp").optional(),
  manifests: z
    .array(
      z.strictObject({
        actor: actionSchema.shape.actor,
        realm: z.enum(["candidate", "employer"]),
        digest,
      }),
    )
    .max(6),
  operations: z.array(operationSchema).max(100),
  untested: z.array(z.string().min(1).max(120)).max(40),
  termination: z.enum([
    "running",
    "completed",
    "invalid_input",
    "unmeasured",
    "environment_error",
    "recording_error",
    "quota",
    "budget_stop",
  ]),
});
export type QualityRecord = z.infer<typeof recordSchema>;
/**
 * What a state's seeding leaves in the world before the first recorded operation, each
 * named by its own reference kind. A record may bind these without having captured them.
 */
export const SEEDED_REFERENCE_KINDS = ["thread", "slot", "candidacy", "material"] as const;
export const SEEDED_REFERENCES: Record<
  WorldVariant,
  readonly (typeof SEEDED_REFERENCE_KINDS)[number][]
> = {
  new: [],
  proposal: ["thread"],
  chat: ["thread"],
  "disclosure-open": ["thread"],
  "slot-proposed": ["thread", "slot", "candidacy"],
  "post-interview": ["thread", "slot", "candidacy"],
  "delivery-open": ["thread", "slot", "candidacy"],
  "material-shared": ["thread", "material"],
};
export const MAX_RECORD_BYTES = 256 * 1024;
const forbiddenKey =
  /^(?:authorization|headers?|cookies?|storage_?state|raw_?provider(?:_?output)?|network(?:Dump|_dump)?|database_?url|__proto__|prototype|constructor)$/i;
const credentialPattern =
  /(?:bearer\s+\S+|(?:sk|pk|rk)-(?:ant-)?[a-zA-Z0-9_-]{12,}|(?:postgres(?:ql)?|redis):\/\/|(?:api[_-]?key|access[_-]?token|refresh[_-]?token|session(?:id)?|cookie)\s*[:=]\s*\S+|https?:\/\/[^\s/]+:[^\s/]+@)/i;
/** Shared byte and secret boundary; each record family also validates its own schema. */
export function assertQualityRecordSafety(input: unknown, secrets: readonly string[] = []) {
  const visit = (value: unknown, depth: number) => {
    if (depth > 24) throw new Error("record too deep");
    const isUnsafeString =
      typeof value === "string" &&
      (credentialPattern.test(value) ||
        secrets.some((secret) => secret.length > 0 && value.includes(secret)));
    if (isUnsafeString) throw new Error("unsafe record");
    if (!value || typeof value !== "object") return;
    for (const [key, item] of Object.entries(value)) {
      if (forbiddenKey.test(key)) throw new Error("unsafe record");
      const entryDepth = depth + 1;
      visit(key, entryDepth);
      visit(item, entryDepth);
    }
  };
  visit(input, 0);
  const serialized = JSON.stringify(input);
  if (serialized === undefined || Buffer.byteLength(serialized) > MAX_RECORD_BYTES)
    throw new Error("record too large");
}
/** Only bounded synthetic JSON crosses this boundary; raw observations/errors never do. */
export function readQualityRecord(input: unknown, secrets: readonly string[] = []): QualityRecord {
  assertQualityRecordSafety(input, secrets);
  const record = recordSchema.parse(input);
  const refs: Bindings = new Map<string, { kind: LogicalReference["kind"]; value: string }>([
    ...["C1", "C2", "S1", "S2"].map(
      (name) => [name, { kind: "actor" as const, value: name }] as const,
    ),
    ...["E1", "E2"].map((name) => [name, { kind: "organization" as const, value: name }] as const),
    ...["A", "B"].map((name) => [name, { kind: "job" as const, value: name }] as const),
    ...SEEDED_REFERENCES[record.fixture.variant].map(
      (name) => [name, { kind: name, value: name }] as const,
    ),
  ]);
  let unknown = false;
  for (const op of record.operations) {
    if (
      unknown ||
      (op.state === "observed") !== (op.observation !== null) ||
      (op.missing !== "none") === op.replayable ||
      (op.state !== "observed" && op.checks.length > 0)
    )
      throw new Error("invalid operation state");
    if (op.replayable) resolveAction(op.action, refs);
    for (const c of op.action.captures) {
      if (refs.has(c.ref.name)) throw new Error("duplicate capture");
      const wasCaptured = op.state === "observed" && op.observation !== "refusal" && op.replayable;
      if (wasCaptured) refs.set(c.ref.name, { kind: c.ref.kind, value: c.ref.name });
    }
    unknown = op.state !== "observed" || !op.replayable;
  }
  return record;
}
export function serializeQualityRecord(input: unknown, secrets: readonly string[] = []) {
  return JSON.stringify(readQualityRecord(input, secrets));
}
export function newQualityRecord(
  input: Omit<
    QualityRecord,
    | "schemaVersion"
    | "sourceVersion"
    | "artifactId"
    | "operations"
    | "manifests"
    | "termination"
    | "provenance"
  >,
): QualityRecord {
  return readQualityRecord({
    ...input,
    schemaVersion: 2,
    sourceVersion: "party-record-1",
    artifactId: randomUUID(),
    provenance: "synthetic",
    operations: [],
    manifests: [],
    termination: "running",
  });
}
/** Hash the actual listed schemas; no synthetic six-tool menu stands in for discovery. */
export function manifestDigest(tools: unknown) {
  return createHash("sha256").update(JSON.stringify(tools)).digest("hex");
}

export type Bindings = Map<string, { kind: LogicalReference["kind"]; value: string }>;
export function atPath(value: unknown, path: (string | number)[]): unknown {
  let current = value;
  for (const key of path) {
    if (
      !current ||
      typeof current !== "object" ||
      !Object.hasOwn(current, key) ||
      (Array.isArray(current) ? typeof key !== "number" : typeof key !== "string") ||
      forbiddenKey.test(String(key))
    )
      throw new Error("invalid binding path");
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}
export const semanticKeys: Readonly<Record<string, LogicalReference["kind"]>> = {
  personId: "actor",
  actorPersonId: "actor",
  senderPersonId: "actor",
  assigneePersonId: "actor",
  organizationId: "organization",
  jobId: "job",
  // An array of job ids binds per element (`["jobIds", 0]`): the semantic
  // key is the nearest string segment of the path.
  jobIds: "job",
  threadId: "thread",
  // A person shares a document with the company of one of their own conversations.
  conversationId: "thread",
  messageId: "message",
  personToken: "personToken",
  slotId: "slot",
  candidacyId: "candidacy",
  materialId: "material",
};
export function resolveAction(action: RecordedAction, refs: Bindings): Record<string, unknown> {
  if (action.args === null) throw new Error("unreplayable action");
  const args = structuredClone(action.args);
  const used = new Set<string>();
  for (const binding of action.bindings) {
    const pathKey = JSON.stringify(binding.path);
    const ref = refs.get(binding.ref.name);
    const semanticKey = [...binding.path].reverse().find((segment) => typeof segment === "string");
    if (
      used.has(pathKey) ||
      !ref ||
      ref.kind !== binding.ref.kind ||
      semanticKeys[String(semanticKey)] !== ref.kind ||
      atPath(args, binding.path) !== null
    )
      throw new Error("invalid binding");
    used.add(pathKey);
    const parent = binding.path.length === 1 ? args : atPath(args, binding.path.slice(0, -1));
    (parent as Record<string, unknown>)[String(binding.path.at(-1))] = ref.value;
  }
  const checkIds = (value: unknown, path: (string | number)[]) => {
    if (!value || typeof value !== "object") return;
    for (const [key, item] of Object.entries(value)) {
      const pathSegment = Array.isArray(value) ? Number(key) : key;
      const next = [...path, pathSegment];
      // An id-valued key needs its binding; an id ARRAY needs one per element.
      const bound = Array.isArray(item)
        ? item.every((_, index) => used.has(JSON.stringify([...next, index])))
        : used.has(JSON.stringify(next));
      // Explicit unassignment is a null value, not a missing actor binding.
      if (semanticKeys[key] && !bound && !(key === "assigneePersonId" && item === null))
        throw new Error("ID requires a logical binding");
      checkIds(item, next);
    }
  };
  checkIds(action.args, []);
  const captures = new Set<string>();
  const capturePaths = new Set<string>();
  for (const capture of action.captures) {
    const isDuplicateCapture =
      refs.has(capture.ref.name) ||
      captures.has(capture.ref.name) ||
      capturePaths.has(JSON.stringify(capture.path));
    if (isDuplicateCapture) throw new Error("duplicate capture");
    captures.add(capture.ref.name);
    capturePaths.add(JSON.stringify(capture.path));
  }
  return args;
}
export const slotCaptureTools: readonly string[] = [
  "propose_conversation_interview_slot",
  "propose_interview_slot",
  "confirm_interview_slot",
  "cancel_interview_slot",
  "respond_interview_slot",
  "cancel_confirmed_interview",
  "record_interview_intent",
  "record_interview_verdict",
];
export const candidacyDetailTools: Readonly<Record<string, string>> = {
  get_selection: "selection",
  withdraw_from_selection: "selection",
  get_pipeline_candidacy: "candidacy",
  transition_candidacy: "candidacy",
  convert_candidacy: "candidacy",
};
export const candidacyListTools: Readonly<Record<string, string>> = {
  list_selections: "selections",
  list_pipeline_candidacies: "candidacies",
};
export function captureSupported(tool: string, capture: z.infer<typeof bindingSchema>) {
  const capturePath = capture.path;
  if (slotCaptureTools.includes(tool))
    return (
      capturePath.length === 2 &&
      capturePath[0] === "slot" &&
      ((capture.ref.kind === "slot" && capturePath[1] === "slotId") ||
        (capture.ref.kind === "candidacy" && capturePath[1] === "candidacyId"))
    );
  if (capture.ref.kind === "candidacy")
    return (
      (Object.hasOwn(candidacyDetailTools, tool) &&
        capturePath.length === 2 &&
        capturePath[0] === candidacyDetailTools[tool] &&
        capturePath[1] === "candidacyId") ||
      (Object.hasOwn(candidacyListTools, tool) &&
        capturePath.length === 3 &&
        capturePath[0] === candidacyListTools[tool] &&
        typeof capturePath[1] === "number" &&
        capturePath[2] === "candidacyId")
    );
  if (
    tool === "get_employer_thread" &&
    capturePath[0] === "thread" &&
    capturePath[1] === "interviewSlots"
  )
    return (
      capture.ref.kind === "slot" &&
      capturePath.length === 4 &&
      typeof capturePath[2] === "number" &&
      capturePath[3] === "id"
    );
  if (tool === "create_job_posting")
    return capture.ref.kind === "job" && JSON.stringify(capturePath) === '["jobId"]';
  // A person's own shelf: the document just registered, and each row of the list.
  if (capture.ref.kind === "material")
    return (
      (tool === "register_material" && JSON.stringify(capturePath) === '["material","id"]') ||
      (tool === "list_materials" &&
        capturePath.length === 3 &&
        capturePath[0] === "materials" &&
        typeof capturePath[1] === "number" &&
        capturePath[2] === "id")
    );
  if (tool === "reply_to_conversation" || tool === "reply_to_candidate")
    return (
      capture.ref.kind === "message" && JSON.stringify(capturePath) === '["message","messageId"]'
    );
  if (tool === "list_conversations" || tool === "list_employer_threads")
    return (
      capture.ref.kind === "thread" &&
      capturePath.length === 3 &&
      capturePath[0] === (tool === "list_conversations" ? "conversations" : "threads") &&
      typeof capturePath[1] === "number" &&
      capturePath[2] === "threadId"
    );
  return (
    tool === "list_job_interests" &&
    capture.ref.kind === "personToken" &&
    capturePath.length === 3 &&
    capturePath[0] === "interests" &&
    typeof capturePath[1] === "number" &&
    capturePath[2] === "personToken"
  );
}
export function operationCoverage(record: QualityRecord) {
  const total = record.operations.length;
  const checked = record.operations.filter(
    (op) =>
      op.state === "observed" &&
      op.replayable &&
      op.checks.some((c) => c.status === "passed" || c.status === "violation"),
  ).length;
  return {
    total,
    observed: record.operations.filter((op) => op.state === "observed").length,
    checked,
    unchecked: total - checked,
    uncheckedFraction: total ? (total - checked) / total : null,
  };
}
export function resultOf(record: QualityRecord) {
  const checks = record.operations.flatMap((op) => op.checks);
  return {
    artifactId: record.artifactId,
    sourceSha: record.sourceSha,
    executionSha: record.executionSha,
    reached: record.operations.filter((op) => op.state === "observed").length,
    checked: checks.filter((c) => c.status !== "untested").length,
    operationCoverage: operationCoverage(record),
    untested: record.untested,
    termination: record.termination,
    verdict: checks.some((c) => c.status === "violation")
      ? "contract_violation"
      : record.termination === "completed" &&
          record.operations.every(
            (op) =>
              op.state === "observed" &&
              op.replayable &&
              op.action.expect === op.observation &&
              op.action.checks.length === op.checks.length,
          ) &&
          checks.length > 0 &&
          checks.every((c) => c.status === "passed")
        ? "passed"
        : "incomplete",
  };
}
