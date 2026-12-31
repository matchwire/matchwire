import type { CredentialRealm } from "@matchwire/db";
import { getExtensionBundle, mcpToolBundleSlot } from "@matchwire/edition";
import { apiScopes } from "@matchwire/schema";
import { McpServer } from "@modelcontextprotocol/server";
import {
  type AnyToolDefinition,
  registerToolForCheck,
  requiredScopeForTool,
  toolServesRealm,
} from "./tool";
import { productTools } from "./tools";

/**
 * Every name the core registry defines, including the ones a realm or edition
 * gate skips for a given caller: a bundle may not take any of them. The
 * registry is a module constant, so the set is built once.
 */
const CORE_TOOL_NAMES: ReadonlySet<string> = new Set(productTools.map((tool) => tool.name));

function refuse(detail: string): never {
  throw new Error(
    `MCP tool slot "${mcpToolBundleSlot.id}" ${detail} The bundle is refused whole: fix the EE ` +
      "module's registration.",
  );
}

/**
 * Check the whole bundle before any of it is used: an entry that is not a
 * named tool, a name the bundle carries twice, or a name the core registry
 * already defines. The last one is refused even where a gate would skip the
 * core tool for this caller — otherwise the module's tool would stand in for
 * a core name on one face or edition and collide with it on another, and
 * which of the two a caller reached would depend on the credential.
 */
function assertToolNames(bundle: readonly unknown[]): void {
  const seen = new Set<string>();
  // `entries()` visits holes too; `forEach` would skip a sparse slot unchecked.
  for (const [index, item] of bundle.entries()) {
    const name = typeof item === "object" && item !== null ? (item as { name?: unknown }).name : "";
    if (typeof name !== "string" || name === "") {
      refuse(
        `carries a malformed entry (item ${index}) — each entry is a tool definition object ` +
          "with a non-empty string name.",
      );
    }
    if (CORE_TOOL_NAMES.has(name)) {
      refuse(
        `registers "${name}" (item ${index}), a name the core registry already defines — a ` +
          "tool name belongs to exactly one definition.",
      );
    }
    if (seen.has(name)) {
      refuse(
        `registers "${name}" twice (item ${index}) — a tool name belongs to exactly one ` +
          "definition.",
      );
    }
    seen.add(name);
  }
}

type Fields = Record<string, unknown>;

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const TOOL_REALMS: ReadonlySet<unknown> = new Set(["candidate", "employer", "both"]);
const BINDINGS_WITH_SUBJECT: ReadonlySet<unknown> = new Set([
  "required",
  "ifBound",
  "ifBoundElseMember",
]);

function subjectProblem(subject: unknown): string | undefined {
  if (!isFields(subject)) return "`subject` is a subject declaration object";
  if (subject.binding === "none") return undefined;
  if (!BINDINGS_WITH_SUBJECT.has(subject.binding)) {
    return '`subject.binding` is "none", "required", "ifBound" or "ifBoundElseMember"';
  }
  if (typeof subject.field !== "string" || subject.field === "") {
    return '`subject.field` is the name of an input field when the binding is not "none"';
  }
  if (subject.fillWhen !== undefined && typeof subject.fillWhen !== "function") {
    return "`subject.fillWhen`, when declared, is a function";
  }
  return undefined;
}

/** A well-formed `persons.id`, to ask a field's schema whether it takes one. */
const SAMPLE_PERSON_ID = "11111111-1111-4111-8111-111111111111";

/**
 * A subject names a field the tool's input does not have, or one that takes
 * no person id. The wrapper reads and fills the acting person through that
 * name, and the SDK drops a key the schema does not declare, so such a tool
 * would be held to no person at all.
 */
function subjectFieldProblem(subject: Fields, inputSchema: Fields): string | undefined {
  if (subject.binding === "none") return undefined;
  const field = subject.field as string;
  const schema = Object.hasOwn(inputSchema, field)
    ? (inputSchema[field] as { safeParse?: unknown } | null | undefined)
    : undefined;
  let takesPersonId = false;
  try {
    takesPersonId =
      typeof schema?.safeParse === "function" &&
      (schema.safeParse(SAMPLE_PERSON_ID) as { success?: unknown }).success === true;
  } catch {
    // A schema that throws, or that can only be parsed asynchronously, is
    // refused by name like any other field that takes no person id.
  }
  return takesPersonId
    ? undefined
    : "`subject.field` names a field of `inputSchema` that takes a person id";
}

function annotationsProblem(kind: "read" | "write", annotations: unknown): string | undefined {
  if (!isFields(annotations)) return "`annotations` is an object";
  if (annotations.readOnlyHint !== (kind === "read")) {
    return "`annotations.readOnlyHint` is true for a read tool and false for a write tool";
  }
  if (typeof annotations.openWorldHint !== "boolean") {
    return "`annotations.openWorldHint` is a boolean";
  }
  if (kind === "read") {
    // Only meaningful when `readOnlyHint` is false; the definition type forbids them here.
    if (annotations.destructiveHint !== undefined) {
      return "`annotations.destructiveHint` is absent on a read tool";
    }
    if (annotations.idempotentHint !== undefined) {
      return "`annotations.idempotentHint` is absent on a read tool";
    }
    return undefined;
  }
  if (typeof annotations.destructiveHint !== "boolean") {
    return "`annotations.destructiveHint` is a boolean on a write tool";
  }
  if (typeof annotations.idempotentHint !== "boolean") {
    return "`annotations.idempotentHint` is a boolean on a write tool";
  }
  return undefined;
}

/**
 * The first declaration the registration wrapper relies on that this entry
 * does not make, or `undefined`. The types guarantee all of them for a tool
 * written with `defineTool` and compiled against this package; this is the
 * runtime half, for a module built against another version or cast past the
 * types. Without it a missing `realm` reads as "serves no face", a missing
 * `annotations` lists a write as the client's worst-case default, and a
 * missing `handler` fails on the first call — each a tool that looks
 * registered and is not what the module declared.
 *
 * Declarations only. The zod values inside the two schemas are not inspected
 * here, except that the subject's field is asked whether it takes a person id
 * — recognising one would take `instanceof` across module copies; whether
 * the SDK accepts them is asked of the SDK itself ({@link assertToolsRegister}).
 * No field on the entry gates it either — a bundle tool is present because its
 * module registered it.
 */
function declarationProblem(tool: Fields): string | undefined {
  if (tool.kind !== "read" && tool.kind !== "write") return '`kind` is "read" or "write"';
  if (typeof tool.title !== "string") return "`title` is a string";
  if (typeof tool.description !== "string") return "`description` is a string";
  if (typeof tool.scope !== "string") return "`scope` is a scope category";
  if (!TOOL_REALMS.has(tool.realm)) return '`realm` is "candidate", "employer" or "both"';
  const subject = subjectProblem(tool.subject);
  if (subject !== undefined) return subject;
  const annotations = annotationsProblem(tool.kind, tool.annotations);
  if (annotations !== undefined) return annotations;
  if (!isFields(tool.inputSchema)) return "`inputSchema` is an object of zod fields";
  const subjectField = subjectFieldProblem(tool.subject as Fields, tool.inputSchema);
  if (subjectField !== undefined) return subjectField;
  if (!isFields(tool.outputSchema)) return "`outputSchema` is an object of zod fields";
  if (typeof tool.handler !== "function") return "`handler` is a function";
  if (tool.refineInput !== undefined && typeof tool.refineInput !== "function") {
    return "`refineInput`, when declared, is a function";
  }
  if (tool.publishedJob !== undefined && typeof tool.publishedJob !== "function") {
    return "`publishedJob`, when declared, is a function";
  }
  return undefined;
}

/** Run after {@link assertToolNames}: every entry is an object with a usable name. */
function assertToolDeclarations(bundle: readonly unknown[]): void {
  for (const [index, item] of bundle.entries()) {
    const tool = item as Fields;
    const problem = declarationProblem(tool);
    if (problem !== undefined) {
      refuse(
        `carries a tool with an incomplete declaration (item ${index}, "${String(tool.name)}"): ` +
          `${problem}.`,
      );
    }
  }
}

const FACES = ["employer", "candidate"] as const satisfies readonly CredentialRealm[];

/**
 * Run after {@link assertToolDeclarations}: every entry declares `kind`, `realm`
 * and a `scope` category. The scope the registration wrapper will bill —
 * category × verb, the same derivation the scope gate reads at call time —
 * is one the process grants: a core scope, or one the module's api-scopes
 * bundle added in the same boot. Otherwise the tool would be listed and
 * refused on every call, with nothing to tell the module author which
 * spelling went wrong. The refusal names a face the tool serves. Checked on
 * the bundle, not for the caller: a candidate-only tool's scope is held on the employer face's
 * composition too, as a candidate-only core name is. `apiScopes()` is read
 * once per bundle read, and only for a non-empty bundle, so community never
 * reads it here.
 */
function assertToolScopes(bundle: readonly AnyToolDefinition[]): void {
  if (bundle.length === 0) return;
  const scopes: ReadonlySet<string> = new Set<string>(apiScopes());
  for (const [index, tool] of bundle.entries()) {
    const scope = requiredScopeForTool(tool);
    for (const face of FACES) {
      if (!toolServesRealm(tool, face)) continue;
      if (!scopes.has(scope)) {
        refuse(
          `carries a tool that requires a scope this process does not have (item ${index}, ` +
            `"${tool.name}"): "${scope}" on the ${face} face — the scopes are the core ones and ` +
            "the ones the EE module's api-scopes bundle added at boot; a tool's scope category " +
            "and kind must spell one of them.",
        );
      }
    }
  }
}

/**
 * Run last: register every entry on a scratch server, the same SDK call the
 * real composition makes. What the SDK will not register — a schema field
 * that is not zod, a shape mixing zod with something else, a field name it
 * cannot take — throws there with a sentence that names neither the slot nor
 * the tool, and on a realm-gated tool only for the callers that reach it.
 * Here it is met for every entry, whichever realm it serves, and named. The
 * SDK's reason is carried as it came; it says `inputSchema` for either schema.
 * What registration accepts and the listing later cannot convert is not
 * covered: that is what the module's own contract snapshot shows.
 */
function assertToolsRegister(bundle: readonly AnyToolDefinition[]): void {
  if (bundle.length === 0) return;
  const scratch = new McpServer({ name: "edition-tools-check", version: "0.0.0" });
  for (const [index, tool] of bundle.entries()) {
    try {
      registerToolForCheck(scratch, tool);
    } catch (error) {
      refuse(
        `carries a tool the MCP SDK does not register (item ${index}, "${tool.name}"): ` +
          `${(error instanceof Error ? error.message : String(error)).replace(/\.$/, "")}.`,
      );
    }
  }
}

/**
 * The tools a loaded EE module added, in the order it registered them — the
 * empty list in community and under a module that adds none, so the caller
 * carries no edition branch. The slot's items are untyped on the
 * `@matchwire/edition` side (it cannot depend on this package); here they are
 * read back as what the module wrote them with, `defineTool`.
 *
 * Read on every `createMcpServer`, like the core registry: the bundle is the
 * module's own array, never copied, and it is checked whole on every read.
 * Throws on a bundle that could not be served as registered — see
 * {@link assertToolNames}, {@link declarationProblem}, {@link assertToolScopes}
 * and {@link assertToolsRegister}. Together they refuse every bundle the
 * composition in `server.ts` would throw on, as long as an entry reads the
 * same each time it is read (plain data, not a getter that changes its
 * answer). Hard-errors before `loadEdition()` completed, like every other
 * edition read.
 */
export function editionTools(): readonly AnyToolDefinition[] {
  const bundle = getExtensionBundle(mcpToolBundleSlot);
  assertToolNames(bundle);
  assertToolDeclarations(bundle);
  const tools = bundle as readonly AnyToolDefinition[];
  assertToolScopes(tools);
  assertToolsRegister(tools);
  return tools;
}
