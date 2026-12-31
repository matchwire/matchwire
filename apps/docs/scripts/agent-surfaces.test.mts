import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, test } from "node:test";
import docsConfig from "../next.config.mjs";

/**
 * The settings of Next that name a coding agent or its protocol, and that the
 * docs app switches off each one that writes instruction files, stops a
 * command to instruct, or opens an endpoint for an agent to connect to
 * (docs/decisions/0236). The settings are not listed here to be believed:
 * they are counted out of the schema Next checks a config against, by walking
 * every object in it, and each one found is held by identity in one of two
 * lists — switched off, not about a coding agent. A release that adds one
 * reddens this file until it is placed.
 *
 * A setting that acts toward an agent under a name with neither word is not
 * found here, nor is a name the schema holds as a record's key instead of an
 * object's.
 *
 * What is not held here: that a build stops under an agent while the
 * installed Next has an advisory. The advisory goes away with the next
 * update, and the test would then hold nothing.
 */

/** A node of the zod build Next compiles in; only `_def` is read. */
interface SchemaNode {
  _def: Record<string, unknown> & { typeName?: string };
  shape?: Record<string, SchemaNode>;
}

const { configSchema } = createRequire(import.meta.url)("next/dist/server/config-schema.js") as {
  configSchema: SchemaNode;
};

const isNode = (value: unknown): value is SchemaNode =>
  typeof value === "object" && value !== null && "_def" in value;

/** The schemas one node holds, whatever kind of node it is. */
function childrenOf(node: SchemaNode): SchemaNode[] {
  const found: unknown[] = [];
  for (const [name, value] of Object.entries(node._def)) {
    if (name === "getter" && typeof value === "function") found.push(value());
    else if (value instanceof Map) found.push(...value.values());
    else if (Array.isArray(value)) found.push(...value);
    else found.push(value);
  }
  return found.filter(isNode);
}

/**
 * Every key of every object in `schema`, as a dotted path from the config's
 * root. A key below an array, a union, a function's arguments or an object's
 * catch-all keeps the path of the key that holds it. An object held under two
 * keys is read under both; only a schema that holds itself is cut, where it
 * comes round again.
 */
function keyPathsOf(schema: SchemaNode): string[] {
  const paths = new Set<string>();
  const above = new Set<SchemaNode>();
  const walk = (node: SchemaNode, prefix: string) => {
    if (above.has(node)) return;
    above.add(node);
    if (node._def.typeName === "ZodObject" && node.shape) {
      for (const [key, value] of Object.entries(node.shape)) {
        const path = prefix ? `${prefix}.${key}` : key;
        paths.add(path);
        walk(value, path);
      }
    }
    for (const child of childrenOf(node)) walk(child, prefix);
    above.delete(node);
  };
  walk(schema, "");
  return [...paths].sort();
}

/** The last name of a path names an agent or the protocol one speaks, in any casing. */
const namesAgent = (path: string) => /agent|mcp/i.test(path.slice(path.lastIndexOf(".") + 1));

/** Every key in `schema` whose name does. */
const namedForAgentsIn = (schema: SchemaNode) => keyPathsOf(schema).filter(namesAgent);

/**
 * Writes instruction files, stops a command to instruct, or opens the
 * development server's MCP endpoint: the docs config sets each to `false`.
 */
const SWITCHED_OFF = [
  "agentRules",
  "experimental.agentFeedback",
  "experimental.agentUpgrade",
  "experimental.mcpServer",
];

/** Says "agent" and means something else: the HTTP agent of `fetch`. */
const NOT_A_CODING_AGENT = ["httpAgentOptions"];

const NAMED = [...SWITCHED_OFF, ...NOT_A_CODING_AGENT].sort();

/** The value the docs config holds at a dotted path. */
const configured = (path: string): unknown =>
  path
    .split(".")
    .reduce<unknown>(
      (value, key) => (value as Record<string, unknown> | undefined)?.[key],
      docsConfig,
    );

describe("the settings of Next that name a coding agent", () => {
  test("every key that names one is placed in a list", () => {
    assert.deepEqual(namedForAgentsIn(configSchema), NAMED);
  });

  test("the docs config names every other one and sets it to false", () => {
    const owed = namedForAgentsIn(configSchema).filter(
      (path) => !NOT_A_CODING_AGENT.includes(path),
    );
    assert.deepEqual(owed, SWITCHED_OFF);
    for (const path of owed) {
      assert.equal(configured(path), false, `${path} is not switched off`);
    }
  });
});
