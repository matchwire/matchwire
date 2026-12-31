import { z } from "zod";
import manifest from "./harness-learning-manifest.json" with { type: "json" };

const field = z.string().max(16000);
const text = field.trim().min(1);
export const learningCandidate = z.strictObject({
  repair: text,
  verification: text,
  cause: text,
  target: text,
  expectedEffect: text,
  failingExample: text,
  passingExample: text,
});
export const learningDecision = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("skipped"),
    reason: z.enum(["routine", "unresolved", "sufficient-canon", "known-learning"]),
  }),
  z.strictObject({
    status: z.literal("complete"),
    reason: text,
    artifact: text,
    candidate: learningCandidate,
  }),
]);
export const component = manifest.commit;
const path = field.min(1);
export const learningPaths = { repo: path, cache: path, python: path };
export const runSchema = z.strictObject({
  ...learningPaths,
  material: field,
  started: z.number(),
  priorMs: z.number().nullable(),
  deadline: z.number(),
  before: z.record(field, field),
  ownedConfig: z.boolean(),
  runtime: field,
});
