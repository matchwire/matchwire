import type { ListToolsResult } from "@modelcontextprotocol/server";
import { type AnyToolDefinition, requiredPersonField } from "./tool";

/**
 * What a connection is listed, as distinct from what is registered.
 *
 * The SDK renders one JSON Schema per registered tool, and a call is validated
 * against the registered zod schema, never against the listing. So the listing
 * can leave out what its reader cannot use without changing what a call is
 * held to (ADR-0073):
 *
 * - A uuid is listed by its format alone. The pattern beside it accepts every
 *   uuid version, so it says nothing the format does not, and the server
 *   checks each id itself.
 * - A connection bound to a person is not listed the person field that the
 *   server fills (`withBoundPerson`). A call that passes the field is still
 *   validated and still compared with the bound person.
 * - A person in the evaluator seat is listed the tools that seat can call.
 *
 * Everything here is pure and works on the JSON the SDK produced.
 */

type Tool = ListToolsResult["tools"][number];
type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The keywords whose value is one schema. */
const SCHEMA_KEYWORDS = [
  "items",
  "additionalProperties",
  "unevaluatedProperties",
  "unevaluatedItems",
  "propertyNames",
  "contains",
  "not",
  "if",
  "then",
  "else",
] as const;
/** The keywords whose value is a list of schemas. */
const SCHEMA_LIST_KEYWORDS = ["anyOf", "oneOf", "allOf", "prefixItems"] as const;
/** The keywords whose value maps a name to a schema: the name is data, never a keyword. */
const SCHEMA_MAP_KEYWORDS = [
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
] as const;

/**
 * `schema` with the `pattern` removed from every string schema that carries
 * `format: "uuid"`, at any depth. Every other pattern stays. The walk follows
 * the keywords that hold a schema and nothing else, so a property that is
 * itself named `pattern` or `format`, and a `const`, `default` or `enum` value,
 * are left as they are. Returns the same object where nothing changed.
 */
export function withoutUuidPatterns<Schema>(schema: Schema): Schema {
  if (!isObject(schema)) return schema;
  let next: Json = schema;
  const set = (key: string, value: unknown) => {
    if (value === next[key]) return;
    if (next === schema) next = { ...schema };
    next[key] = value;
  };
  if (schema.format === "uuid" && typeof schema.pattern === "string") {
    const { pattern: _pattern, ...rest } = schema;
    next = rest;
  }
  for (const key of SCHEMA_KEYWORDS) {
    if (key in next) set(key, withoutUuidPatterns(next[key]));
  }
  for (const key of SCHEMA_LIST_KEYWORDS) {
    const list = next[key];
    if (!Array.isArray(list)) continue;
    const mapped = list.map((member) => withoutUuidPatterns(member));
    if (mapped.some((member, index) => member !== list[index])) set(key, mapped);
  }
  for (const key of SCHEMA_MAP_KEYWORDS) {
    const map = next[key];
    if (!isObject(map)) continue;
    const entries = Object.entries(map).map(([name, member]) => [
      name,
      withoutUuidPatterns(member),
    ]);
    if (entries.some(([name, member]) => member !== map[name as string])) {
      set(key, Object.fromEntries(entries));
    }
  }
  return next as Schema;
}

/**
 * An object schema without the property `field`: the property and, where
 * present, its entry in `required`. An emptied `required` is dropped, as the
 * SDK lists none for a schema that requires nothing.
 */
export function withoutProperty<Schema extends Json>(schema: Schema, field: string): Schema {
  const { properties, required } = schema;
  if (!isObject(properties) || !(field in properties)) return schema;
  const { [field]: _hidden, ...kept } = properties;
  const next: Json = { ...schema, properties: kept };
  if (Array.isArray(required)) {
    const still = required.filter((name) => name !== field);
    if (still.length === 0) delete next.required;
    else next.required = still;
  }
  return next as Schema;
}

/**
 * By tool name, the input field a connection bound to a person is not listed:
 * the subject field that the tool's own schema requires and the server fills
 * on every call that leaves it out. A tool that fills it for some calls only
 * (`fillWhen`) keeps the field listed, because its caller sometimes has to
 * name the person.
 */
export function boundPersonFields(
  tools: readonly AnyToolDefinition[],
): ReadonlyMap<string, string> {
  const fields = new Map<string, string>();
  for (const tool of tools) {
    const field = requiredPersonField(tool);
    if (field !== null && tool.subject.fillWhen === undefined) fields.set(tool.name, field);
  }
  return fields;
}

/** What one listing is narrowed by. */
export interface ListedSurface {
  /** The tool names the listing admits; omitted admits every registered tool. */
  names?: ReadonlySet<string>;
  /**
   * By tool name, the input field left out ({@link boundPersonFields}); omitted
   * leaves none out. A function, because it is read only when a listing is
   * computed and not for each server that shares the kept one.
   */
  hiddenFields?: () => ReadonlyMap<string, string>;
}

/** The function that turns the SDK's listing into the one this surface is shown. */
export function listedSurface({ names, hiddenFields }: ListedSurface = {}) {
  return (tools: readonly Tool[]): Tool[] => {
    const hiddenByName = hiddenFields?.();
    return tools
      .filter((listed) => names === undefined || names.has(listed.name))
      .map((listed) => {
        const hidden = hiddenByName?.get(listed.name);
        const inputSchema = withoutUuidPatterns(
          hidden === undefined ? listed.inputSchema : withoutProperty(listed.inputSchema, hidden),
        );
        const outputSchema =
          listed.outputSchema === undefined ? undefined : withoutUuidPatterns(listed.outputSchema);
        return inputSchema === listed.inputSchema && outputSchema === listed.outputSchema
          ? listed
          : { ...listed, inputSchema, ...(outputSchema === undefined ? {} : { outputSchema }) };
      });
  };
}
