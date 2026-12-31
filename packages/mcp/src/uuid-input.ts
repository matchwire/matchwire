import { z, type ZodRawShape } from "zod";

/**
 * One spelling for every id a tool is handed. A uuid is the same id in either
 * case: Postgres reads both and hands back lower case, and `z.uuid()` admits
 * both. A handler that compares the caller's spelling with a row's as strings
 * would therefore tell the same id apart from itself. So the registration
 * wrapper rewrites the fields a tool's input contract declares as uuids to
 * lower case, once, before anything reads them — and a handler never meets
 * an upper-case id.
 *
 * Only DECLARED uuid fields are rewritten: the ones the contract's input
 * side lists as `format: "uuid"`, which is what a client reads in
 * `tools/list`. A free-text field holding something a person typed that
 * happens to be uuid-shaped is left as typed.
 *
 * The reading below knows a closed set of schema types, the ones a uuid
 * field is written with or sits under in today's core contracts. A uuid
 * under any other type is not found. `uuid-input.test.ts` walks the core
 * registry and compares, per tool, the number of fields found here with the
 * number of `format: "uuid"` in the JSON Schema of the contract's input side.
 *
 * What that comparison does not hold:
 *
 * - It compares numbers. A field the input side does not list as a uuid — a
 *   string trimmed and then piped into `z.uuid()` — is in neither number, and
 *   reaches the handler as given.
 * - A tool an EE module adds goes through the same reading and is in no walk
 *   here. Its uuid fields under object, array, optional, nullable and union
 *   are rewritten; under anything else they reach its handler as given.
 * - A union arm is chosen by parsing the value the SDK already parsed. An arm
 *   whose output does not parse as its own input (a transform inside it)
 *   matches nothing, and its ids stay as given. No core contract has one.
 */
export type UuidInputPlan =
  | { kind: "uuid" }
  | { kind: "object"; fields: ReadonlyMap<string, UuidInputPlan> }
  | { kind: "array"; element: UuidInputPlan }
  | { kind: "union"; options: readonly UuidInputOption[] };

/** One arm of a union: the schema that decides whether a value is this arm's, and what to rewrite if so. */
interface UuidInputOption {
  schema: z.core.$ZodType;
  plan: UuidInputPlan | null;
}

/** Where the uuid fields of `schema` are, or `null` when it holds none this reading finds. */
function planFor(schema: z.core.$ZodType): UuidInputPlan | null {
  const def = (schema as z.core.$ZodTypes)._zod.def;
  switch (def.type) {
    case "string":
      // `z.uuid()`, the one spelling today's contracts use.
      return "format" in def && def.format === "uuid" ? { kind: "uuid" } : null;
    case "optional":
    case "nullable":
      return planFor(def.innerType);
    case "array": {
      const element = planFor(def.element);
      return element === null ? null : { kind: "array", element };
    }
    case "object": {
      const fields = new Map<string, UuidInputPlan>();
      for (const [key, field] of Object.entries(def.shape)) {
        const plan = planFor(field);
        if (plan !== null) fields.set(key, plan);
      }
      return fields.size === 0 ? null : { kind: "object", fields };
    }
    case "union": {
      const options = def.options.map((option) => ({ schema: option, plan: planFor(option) }));
      return options.every((option) => option.plan === null) ? null : { kind: "union", options };
    }
    default:
      return null;
  }
}

/** The uuid fields of a tool's input contract. */
export function uuidInputPlan(inputSchema: ZodRawShape): UuidInputPlan | null {
  return planFor(z.object(inputSchema));
}

/** How many uuid fields a plan names — what the census compares with the contract's JSON Schema. */
export function countUuidInputFields(plan: UuidInputPlan | null): number {
  if (plan === null) return 0;
  switch (plan.kind) {
    case "uuid":
      return 1;
    case "array":
      return countUuidInputFields(plan.element);
    case "object":
      return [...plan.fields.values()].reduce((sum, field) => sum + countUuidInputFields(field), 0);
    case "union":
      return plan.options.reduce((sum, option) => sum + countUuidInputFields(option.plan), 0);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function lowercased(plan: UuidInputPlan, value: unknown): unknown {
  switch (plan.kind) {
    case "uuid":
      return typeof value === "string" ? value.toLowerCase() : value;
    case "array":
      return Array.isArray(value) ? value.map((item) => lowercased(plan.element, item)) : value;
    case "object": {
      if (!isRecord(value)) return value;
      const copy = { ...value };
      for (const [key, field] of plan.fields) {
        if (key in copy) copy[key] = lowercased(field, copy[key]);
      }
      return copy;
    }
    case "union": {
      // The arm Zod itself would pick: the first one the value parses under.
      // An id-shaped string in a free-text arm stays as typed.
      const option = plan.options.find((arm) => z.safeParse(arm.schema, value).success);
      return option === undefined || option.plan === null ? value : lowercased(option.plan, value);
    }
  }
}

/** `input` with every field `plan` names in lower case; everything else as handed in. */
export function lowercaseUuidInput(
  plan: UuidInputPlan | null,
  input: Record<string, unknown>,
): Record<string, unknown> {
  return plan === null ? input : (lowercased(plan, input) as Record<string, unknown>);
}
