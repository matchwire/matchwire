import { type HostRefusal, renderHostRefusal, type ToolErrorPayload } from "@matchwire/mcp";
import { DEFAULT_LOCALE, matchAcceptLanguage } from "@matchwire/schema";
import type { Request, Response } from "express";

/**
 * The one place the HTTP host writes a refusal of its own
 * (`docs/decisions/0277`): the guard's, the method check's, the scope
 * check's, the body parser's and the failure to build the MCP server.
 *
 * The body is the envelope a tool's refusal carries, `{ error: { code,
 * reason?, details? } }`, so a caller branches on `error.code` and
 * `error.reason` the same way on both surfaces. On the two MCP entrances it
 * also carries `message`, one sentence in the request's language for a person
 * or their AI. Every other route gets the envelope alone: an EE module's REST
 * document declares it with no further member.
 *
 * Status and headers are the caller's to set; this writes the body and ends
 * the response. Nothing of the request reaches the body but its
 * `Accept-Language`.
 */

/** The responses that belong to an MCP entrance, marked before the guard runs. */
const entranceResponses = new WeakSet<Response>();

/** Mark `res` as an MCP entrance's, so every refusal written to it carries its sentence. */
export function markEntranceResponse(res: Response): void {
  entranceResponses.add(res);
}

/** Answer `status` with the refusal's envelope, and on an entrance its sentence. */
export function refuseAsHost(
  req: Request,
  res: Response,
  status: number,
  refusal: HostRefusal,
): void {
  const error: ToolErrorPayload = refusal;
  if (!entranceResponses.has(res)) {
    res.status(status).json({ error });
    return;
  }
  const locale = matchAcceptLanguage(req.get("accept-language") ?? null) ?? DEFAULT_LOCALE;
  res.status(status).json({ error, message: renderHostRefusal(refusal, locale) });
}
