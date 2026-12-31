import { isoDatetimeSchema } from "@matchwire/schema";
import { ProposalRequestRefusedError, requestProposal } from "@matchwire/db";
import { z } from "zod";
import { CONNECTED_PERSON_ID, defineTool, ToolRefusedError } from "./tool";
import { toolErrorPayloadFromDbError } from "./tool-error";

/**
 * The proposal request tool (ADR-0231) — the candidate's "please
 * propose another job", over the SAME `@matchwire/db` seam the chat's rail
 * calls (`requestProposal`), so agents and humans observe identical
 * semantics (product canon §3 6., §5): one row, the company sees
 * a request for a proposal in the chat and the inbox and receives a notification
 * (`proposal_requested`), and the request closes with the company's next
 * proposal — jobs or terms — which the conversation reads of both realms
 * fold from the same predicate, each as its own reader (`proposalRequest`). No answer verb exists: the company
 * proposes, or it does not (matchwire does not judge).
 */

export const requestProposalTool = defineTool({
  kind: "write",
  name: "request_proposal",
  scope: "conversation",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Ask the company for another job from the chat",
  description:
    "Ask the company for another job in an open chat. The company sees the request in " +
    "the chat and inbox and receives a notification. The next proposal of jobs or terms " +
    "closes the request. When get_conversation shows a null proposalRequest, you can ask " +
    "again. already_requested means a request is still open. no_open_thread means the chat " +
    "is missing, closed or belongs to another person. A refusal saves nothing. If " +
    "notificationsPublished is false, the request still stands. Do not repeat it.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    threadId: z.uuid().describe("Open chat ID from list_conversations conversations[].threadId."),
  },
  outputSchema: {
    requestId: z.uuid().describe("ID of this request for another job."),
    requestedAt: isoDatetimeSchema().describe("When the person asked (ISO 8601, UTC)."),
    notificationsPublished: z
      .boolean()
      .describe("False if notification failed. The request was saved."),
  },
  async handler(input, ctx) {
    // The seam resolves the chat through the person's OWN candidate
    // participation and folds a missing, foreign and closed chat into ONE
    // refusal — the same two words the candidate's screen answers with; the
    // bound subject keeps that from being an existence oracle.
    try {
      const result = await requestProposal(ctx.db, {
        personId: input.personId,
        threadId: input.threadId,
      });
      return {
        requestId: result.requestId,
        requestedAt: result.requestedAt.toISOString(),
        notificationsPublished: result.notificationsPublished,
      };
    } catch (error) {
      // The seam's typed refusal passes through verbatim; anything else is the registry's.
      if (error instanceof ProposalRequestRefusedError) {
        throw new ToolRefusedError(error.message, toolErrorPayloadFromDbError(error));
      }
      throw error;
    }
  },
});
