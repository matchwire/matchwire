/** One call of the fake's `handler`: the two arguments the server handed over. */
export interface OneMcpToolCall {
  readonly input: unknown;
  readonly context: unknown;
}

/**
 * The fake's shape, spelled without `@matchwire/mcp`'s types or zod — this
 * package depends on neither. `@matchwire/mcp` checks from its side that this
 * still is a tool definition: its typecheck assigns the fake to
 * `AnyToolDefinition`, and its tests put the fake through a real server.
 */
export interface OneMcpTool {
  readonly name: "test-ee-tool";
  readonly title: string;
  readonly description: string;
  readonly kind: "read";
  readonly realm: "both";
  readonly scope: "profile";
  readonly subject: { readonly binding: "none" };
  readonly annotations: { readonly readOnlyHint: true; readonly openWorldHint: false };
  readonly inputSchema: Record<string, never>;
  readonly outputSchema: Record<string, never>;
  readonly handler: (input: unknown, context: unknown) => Promise<Record<string, never>>;
  readonly calls: readonly OneMcpToolCall[];
}

/**
 * One MCP tool to put in a bundle: `[oneMcpTool()]`. Its name is always
 * `test-ee-tool`: a read tool on both faces, billed to `profile:read`, acting
 * for no particular person, taking no input and returning the empty object.
 * `handler` records `{ input, context }` in `calls`, in call order. Each call
 * of this function returns a new plain object with its own `calls`, so a test
 * varies one declaration with a spread — `{ ...oneMcpTool(), realm: "candidate" }`
 * keeps recording into the `calls` of the object it was spread from.
 */
export function oneMcpTool(): OneMcpTool {
  const calls: OneMcpToolCall[] = [];
  return {
    name: "test-ee-tool",
    title: "Test EE tool",
    description: "A test-only tool that records each call and returns an empty result.",
    kind: "read",
    realm: "both",
    scope: "profile",
    subject: { binding: "none" },
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {},
    outputSchema: {},
    handler: async (input, context) => {
      calls.push({ input, context });
      return {};
    },
    calls,
  };
}
