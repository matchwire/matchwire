import { JOB_POSTING_VERSION } from "@matchwire/schema";
import { z } from "zod";

// Persisted text is a corpus, not caller prose: a credential cannot be hidden
// under a harmless key. Extend this vocabulary with reviewed synthetic cases.
const literal = z.enum([
  "saved",
  "dismissed",
  "person_to_job",
  JOB_POSTING_VERSION,
  "Quality draft",
  "Quality company",
]);
const ref = z.strictObject({ $ref: z.enum(["candidate", "outsider", "job", "draft"]) });
const args = z.union([
  z.strictObject({
    actorPersonId: ref,
    direction: z.literal("person_to_job"),
    kind: z.enum(["saved", "dismissed"]),
    jobId: ref,
  }),
  z.strictObject({ personId: ref }),
  z.strictObject({ jobId: ref }),
  z.strictObject({
    posting: z.strictObject({
      schemaVersion: z.literal(JOB_POSTING_VERSION),
      title: literal,
      description: literal,
      hiringOrganization: z.strictObject({ name: literal }),
    }),
  }),
]);
const [annotationArgs, personArgs, jobArgs, postingArgs] = args.options;
const toolArgs = {
  annotate_interest: annotationArgs,
  list_person_interests: personArgs,
  list_job_interests: jobArgs,
  create_job_posting: postingArgs,
  get_job_posting: jobArgs,
};
export const stepSchema = z
  .strictObject({
    actor: z.enum(["candidate", "employer"]),
    tool: z.enum([
      "annotate_interest",
      "list_person_interests",
      "list_job_interests",
      "create_job_posting",
      "get_job_posting",
    ]),
    args,
    expect: z.enum(["success", "refusal"]),
    contract: z.enum([
      "private-save",
      "own-saves",
      "hidden-save",
      "draft-created",
      "draft-owned",
      "subject-denied",
    ]),
    capture: z
      .strictObject({ name: z.literal("draft"), path: z.tuple([z.literal("jobId")]) })
      .optional(),
  })
  .refine(
    (step) => toolArgs[step.tool].safeParse(step.args).success,
    "arguments must match the tool",
  );
const sha = z.string().regex(/^[a-f0-9]{40}$/);
export const traceSchema = z.strictObject({
  schemaVersion: z.literal(1),
  sourceSha: sha,
  fixture: z.literal("quality-v1"),
  scenario: z.literal("private-save-and-draft"),
  steps: z.array(stepSchema).min(1).max(100),
});
export type QualityTrace = z.infer<typeof traceSchema>;
export type QualityStep = z.infer<typeof stepSchema>;
export type Outcome =
  | "passed"
  | "invalid_trace"
  | "contract_violation"
  | "environment_error"
  | "budget_exhausted";
export interface Observation {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content?: unknown;
}
export interface QualityDriver {
  refs: Map<string, unknown>;
  call(step: QualityStep, args: Record<string, unknown>, timeoutMs: number): Promise<Observation>;
  check(
    step: QualityStep,
    observation: Observation,
    args: Record<string, unknown>,
  ): Promise<boolean>;
}
/**
 * A refusal's envelope as the wire carries it: the LAST content block of an
 * error result, parsed as JSON.
 */
export function refusalEnvelope(observation: Observation): unknown {
  if (observation.isError !== true || !Array.isArray(observation.content)) return undefined;
  const last: unknown = observation.content.at(-1);
  if (typeof last !== "object" || last === null || !("text" in last)) return undefined;
  if (typeof last.text !== "string") return undefined;
  try {
    return JSON.parse(last.text);
  } catch {
    return undefined;
  }
}
function resolveArgs(value: unknown, refs: Map<string, unknown>): unknown {
  if (value !== null && typeof value === "object") {
    if ("$ref" in value) {
      const name = String(value.$ref);
      if (!refs.has(name)) throw new Error("unresolved reference");
      return refs.get(name);
    }
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, resolveArgs(item, refs)]),
    );
  }
  return value;
}
/** This is the only persistence entry: no raw observations or errors escape. */
export function serializeTrace(input: unknown): string {
  return JSON.stringify(traceSchema.parse(input));
}
export async function replayTrace(
  input: unknown,
  driver: QualityDriver,
  options: { executionSha: string; maxSteps?: number; timeoutMs?: number },
) {
  const parsed = traceSchema.safeParse(input);
  let completedChecks = 0;
  const checks: { step: number; contract: QualityStep["contract"]; passed: boolean }[] = [];
  const result = (status: Outcome) => ({
    status,
    sourceSha: parsed.success ? parsed.data.sourceSha : null,
    executionSha: sha.safeParse(options.executionSha).success ? options.executionSha : null,
    completedChecks,
    checks,
  });
  if (!parsed.success || !sha.safeParse(options.executionSha).success)
    return result("invalid_trace");
  const maxSteps = options.maxSteps ?? 100,
    timeoutMs = options.timeoutMs ?? 20_000;
  if (!Number.isInteger(maxSteps) || maxSteps < 0 || !Number.isFinite(timeoutMs) || timeoutMs < 0)
    return result("invalid_trace");
  const started = performance.now();
  for (const [index, step] of parsed.data.steps.entries()) {
    const remainingMs = timeoutMs - (performance.now() - started);
    if (index >= maxSteps || remainingMs <= 0) return result("budget_exhausted");
    let resolved: Record<string, unknown>;
    try {
      resolved = resolveArgs(step.args, driver.refs) as Record<string, unknown>;
    } catch {
      return result("invalid_trace");
    }
    try {
      const observation = await driver.call(step, resolved, remainingMs);
      if (performance.now() - started >= timeoutMs) return result("budget_exhausted");
      const refusal = z
        .object({ error: z.object({ code: z.string(), reason: z.string().optional() }) })
        .safeParse(refusalEnvelope(observation));
      const expected =
        step.expect === "refusal" ? refusal.success : !observation.isError && !refusal.success;
      const passed = expected && (await driver.check(step, observation, resolved));
      if (performance.now() - started >= timeoutMs) return result("budget_exhausted");
      checks.push({ step: index, contract: step.contract, passed });
      completedChecks++;
      if (!passed) return result("contract_violation");
      if (step.capture) {
        const value = observation.structuredContent?.[step.capture.path[0]];
        if (!z.uuid().safeParse(value).success || driver.refs.has(step.capture.name))
          return result("invalid_trace");
        driver.refs.set(step.capture.name, value);
      }
    } catch {
      const exceptionOutcome =
        performance.now() - started >= timeoutMs ? "budget_exhausted" : "environment_error";
      return result(exceptionOutcome);
    }
  }
  return result("passed");
}
export function smokeTrace(sourceSha: string): QualityTrace {
  const refOf = ($ref: "candidate" | "outsider" | "job" | "draft") => ({ $ref });
  return traceSchema.parse({
    schemaVersion: 1,
    sourceSha,
    fixture: "quality-v1",
    scenario: "private-save-and-draft",
    steps: [
      {
        actor: "candidate",
        tool: "annotate_interest",
        args: {
          actorPersonId: refOf("candidate"),
          direction: "person_to_job",
          kind: "saved",
          jobId: refOf("job"),
        },
        expect: "success",
        contract: "private-save",
      },
      {
        actor: "candidate",
        tool: "list_person_interests",
        args: { personId: refOf("candidate") },
        expect: "success",
        contract: "own-saves",
      },
      {
        actor: "employer",
        tool: "list_job_interests",
        args: { jobId: refOf("job") },
        expect: "success",
        contract: "hidden-save",
      },
      {
        actor: "employer",
        tool: "create_job_posting",
        args: {
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "Quality draft",
            description: "Quality draft",
            hiringOrganization: { name: "Quality company" },
          },
        },
        expect: "success",
        contract: "draft-created",
        capture: { name: "draft", path: ["jobId"] },
      },
      {
        actor: "employer",
        tool: "get_job_posting",
        args: { jobId: refOf("draft") },
        expect: "success",
        contract: "draft-owned",
      },
      {
        actor: "candidate",
        tool: "list_person_interests",
        args: { personId: refOf("outsider") },
        expect: "refusal",
        contract: "subject-denied",
      },
    ],
  });
}
