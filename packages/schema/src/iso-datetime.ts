import { z } from "zod";

/**
 * Existing public datetime contracts allow minute precision as well as seconds.
 * Zod's default now requires seconds for qualified instants; compose its two
 * supported precision grammars without copying the calendar or timezone rules.
 * A string format preserves max/refine, one invalid_format issue and date-time
 * JSON Schema metadata, unlike a union's nested invalid_union errors.
 */
export function isoDatetimeSchema(options: { offset?: boolean } = {}) {
  const seconds = z.regexes.datetime(options);
  const minutes = z.regexes.datetime({ ...options, precision: -1 });
  return z.stringFormat("datetime", new RegExp(`(?:${seconds.source})|(?:${minutes.source})`));
}
