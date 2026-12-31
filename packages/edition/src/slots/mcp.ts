import { declareExtensionSlot, type ExtensionBundleSlot } from "./slot";

/**
 * One MCP tool an EE module adds to the product server. `unknown` on purpose:
 * a tool definition is made of `@matchwire/mcp`'s types and of zod schemas,
 * and this package depends on neither (`@matchwire/mcp` depends on this one).
 * The module writes each item with `defineTool` from `@matchwire/mcp`, which
 * is where it gets its type; `@matchwire/mcp` reads the bundle back as tool
 * definitions when it composes a server.
 */
export type McpToolContribution = unknown;

/**
 * The MCP tools a loaded EE module adds. Unregistered or empty (community, or
 * a module that adds none): the server registers the core tools only, and a
 * name the bundle would have carried is a name that never existed. The reader
 * is `editionTools()` in `@matchwire/mcp`, not a function here, for the same
 * dependency reason as the item type.
 */
export const mcpToolBundleSlot: ExtensionBundleSlot<McpToolContribution> =
  declareExtensionSlot("mcp-tools");
