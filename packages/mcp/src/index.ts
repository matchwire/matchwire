/**
 * matchwire product MCP server. See ADR-0014 and ADR-0073.
 */
export {
  type OAuthStoreSelection,
  type ResolvedViewer,
  resolveViewerContext,
  toolCredentialOf,
} from "./auth";
export { callerOrganization, employerViewer } from "./employer-viewer";
export { discoveryExclusion, matchingPauseRefusal } from "./matching-pause";
export {
  type ArrayPage,
  DEFAULT_LIST_LIMIT,
  LIST_LIMIT_MAX,
  listCursorInput,
  listLimitInput,
  nextCursorOutput,
  PAGINATION_SENTENCE,
  type PageFromArrayInput,
  pageFromArray,
} from "./pagination";
export {
  nameProposalOccupations,
  OCCUPATION_NAME_SENTENCE,
  readerLocale,
} from "./occupation-display";
export { startStdio } from "./stdio";
export {
  TOOL_ERROR_CODES,
  type ToolErrorEnvelope,
  toolErrorEnvelopeOf,
  toolErrorEnvelopeSchema,
  type ToolErrorPayload,
} from "./tool-error";
export { editionTools } from "./edition-tools";
export { recordMcpInternalFailure } from "./internal-failure";
export {
  personaRefusal,
  registerProductTool,
  requiredScopeForTool,
  seatRefusal,
  withBoundPerson,
} from "./tool";
/**
 * The seat a connection is SHOWN the server by (ADR-0105): what an entrance
 * reads before `createMcpServer` so an evaluator is given that seat's listing
 * and first instructions. The stateless HTTP entrance asks per request
 * (`seatSurfaceForRequest`), the resident stdio server once at start
 * (`readSeatSurface`).
 */
export { readSeatSurface, type SeatSurface, seatSurfaceForRequest } from "./seat-surface";
/**
 * The names a tool defined OUTSIDE this repository is written against: an EE
 * module's tool definitions, and the contract snapshot test that sits beside
 * them. Renaming or removing one breaks a build this repository cannot see, so
 * the private side pins this list and a change here is reviewed as a change to
 * an external API (README.md, "Tools defined outside this repository").
 */
export { createMcpServer, requiredScopeForToolName } from "./server";
/**
 * The version the initialize handshake reports (the release-please root
 * version, read at load time from release-version.json at the package
 * root). Exported so a consumer of the published
 * tarball — the publish workflow's smoke — can compare it with the installed
 * manifest without opening a session.
 */
export { MCP_SERVER_VERSION } from "./version";
export {
  type AnyToolDefinition,
  defineTool,
  NO_SUBJECT,
  type NoPersonaSubject,
  type PersonaSubject,
  type ReadToolDefinition,
  type ToolContext,
  type ToolCredential,
  type ToolDefinition,
  ToolRefusedError,
  type WriteToolDefinition,
} from "./tool";
/**
 * What the HTTP host in front of the tools writes when it refuses a request
 * itself: the closed union of its refusals and the sentence for each.
 */
export {
  HOST_REFUSAL_REASONS,
  type HostRefusal,
  renderHostRefusal,
} from "./host-refusal-text";
export { hostRefusalBodySchema } from "./tool-error-envelope";
export { undeclaredTextFields } from "./other-party-text";
export { type ListedTool, renderToolSurface } from "./tool-surface";
export {
  matchTool,
  searchTool,
} from "./tools";
