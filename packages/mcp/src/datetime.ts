import { isoDatetimeSchema } from "@matchwire/schema";
import { z } from "zod";

/**
 * The MCP datetime-input convention: every tool input field that
 * takes a full ISO 8601 datetime accepts `Z` OR a `±hh:mm` offset (JST
 * included) and is UTC-normalized by the handler's existing `new Date(...)`.
 * Offset-less "local" strings stay rejected — without a zone they are
 * ambiguous — and the refusal is {@link ISO_DATETIME_MESSAGE}, a single
 * custom-code issue.
 *
 * Why `.refine` instead of `z.iso.datetime({ offset: true, error })`:
 * verified on zod 4.4.3 that the format issue carries the giant `pattern`
 * regex regardless of a custom message, and the MCP SDK's
 * `getParseErrorMessage` dumps the stringified issues array verbatim to the
 * calling agent — only a custom-code issue avoids the regex dump. The wire
 * JSON Schema keeps `format: "date-time"` via `.meta()` (and loses the
 * `pattern` key — a loosening, allowed within major 1).
 */

/** The one human/agent-readable refusal for a bad datetime input. */
export const ISO_DATETIME_MESSAGE =
  "must be an ISO 8601 datetime with timezone, e.g. 2026-07-15T01:00:00Z or 2026-07-15T10:00:00+09:00";

/** Runtime validity: `Z` or `±hh:mm` offset required, local rejected. */
const checker = isoDatetimeSchema({ offset: true });

/**
 * The undecorated string schema — for internal parser copies (e.g.
 * `save_availability`'s refineInput) that re-validate without wire metadata.
 */
export const isoDatetimeString = z.string().refine((value) => checker.safeParse(value).success, {
  error: ISO_DATETIME_MESSAGE,
});

/** One datetime INPUT field: clean refusal + `format: "date-time"` on the wire. */
export const isoDatetimeInput = (description: string) =>
  isoDatetimeString.meta({ format: "date-time" }).describe(description);
