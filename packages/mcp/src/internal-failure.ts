import { errorLogLines } from "@matchwire/db";

/**
 * The record of a failure the caller only ever hears as `internal`
 * (ADR-0073's stable, non-leaky answer) or as the entrance's bare 503/500:
 * once to the process's stderr, once to the error tracker the process handed
 * in. The answer says nothing by design, so this record is the only place the
 * cause can be read.
 *
 * What is written: the stage, the tool's registered name or the route's
 * mounted shape, and the error folded by `errorLogLines` — the name and
 * message, the frames and the `cause` chain, a database error as its
 * statement and never its parameters. Nothing a request supplied: no URL, no
 * path value, no query, no tool argument, no credential, no organization or
 * person id.
 *
 * The headline and the stage names are what an operator greps for: adding a
 * stage is free, renaming or removing one changes a contract.
 */

/** Where the failure was caught. A closed vocabulary. */
export type McpInternalFailureStage =
  /** `refineInput` threw something that is not a caller's `ZodError`. */
  | "input"
  /** The tool carries no usable `subject` declaration. */
  | "subject"
  /** The seat read (`seatRefusal`) could not be made. */
  | "seat"
  /** The roster read (`subjectMembershipRefusal`) could not be made. */
  | "membership"
  /** The published-job check or the handler threw, or refused as `internal`. */
  | "handler"
  /** The handler's result did not pass the tool's `outputSchema`, or could not be serialized. */
  | "output"
  /** The entrance could not resolve the credential. */
  | "auth"
  /** The entrance could not build, connect or hand the request to the server. */
  | "server";

/**
 * The error tracker's capture, as the process hands it in. Structural, so the
 * Sentry SDK's namespace function fits as it is and this package depends on
 * no SDK; whatever it returns is discarded.
 */
export type CaptureException = (
  error: unknown,
  context?: { tags?: Record<string, string> },
) => unknown;

/** What the record names beside the stage: a tool call, or an entrance's route. */
export interface McpInternalFailurePlace {
  /** The tool's registered name. */
  toolName?: string;
  /** The route as mounted — `/mcp`, `POST /v1/things` — never a request's path. */
  route?: string;
}

export interface McpInternalFailure extends McpInternalFailurePlace {
  stage: McpInternalFailureStage;
  /** What was thrown or caught, as it is. */
  error: unknown;
}

function headline({ stage, toolName, route }: McpInternalFailure): string {
  if (toolName !== undefined) return `mcp internal failure: ${stage} tool=${toolName}`;
  if (route !== undefined) return `mcp internal failure: ${stage} route=${route}`;
  return `mcp internal failure: ${stage}`;
}

function foldedLines(error: unknown): string[] {
  try {
    return errorLogLines(error);
  } catch {
    // A value whose own accessors throw: the headline is still written.
    return [];
  }
}

/**
 * Record one failure: one `console.error` — stderr, never stdout, which is the
 * JSON-RPC line on the stdio transport — and, when the process handed a
 * tracker in, one `captureException` with the stage and the place as tags.
 * The stderr line is written whether or not a tracker was handed in, so a
 * process that forgot the wiring is not silent.
 *
 * Never throws and never rejects: a console that throws, a tracker that
 * throws and a tracker whose promise rejects all stay inside, so recording
 * cannot change the answer the caller is about to get.
 */
export function recordMcpInternalFailure(
  failure: McpInternalFailure,
  captureException?: CaptureException,
): void {
  try {
    console.error([headline(failure), ...foldedLines(failure.error)].join("\n"));
  } catch {
    // Nothing is left to report to.
  }
  if (captureException === undefined) return;
  try {
    const { stage, toolName, route } = failure;
    const sent = captureException(failure.error, {
      tags: {
        mcp_stage: stage,
        ...(toolName === undefined ? {} : { mcp_tool: toolName }),
        ...(route === undefined ? {} : { mcp_route: route }),
      },
    });
    // A tracker that answers a promise: its rejection is held here.
    Promise.resolve(sent).catch(() => {});
  } catch {
    // The stderr line above is the record.
  }
}
