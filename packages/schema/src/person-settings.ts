/**
 * Person-level settings contracts.
 *
 * Settings are NOT part of the candidate profile contract: they live in
 * dedicated `persons` columns (additive, no `CANDIDATE_PROFILE_VERSION`
 * bump), never inside the `resume` jsonb.
 */

import { z } from "zod";
import { writtenBy } from "./text-author";
import { DEFAULT_LOCALE, SUPPORTED_LOCALES, type SupportedLocale } from "./locale";

export { DEFAULT_LOCALE, SUPPORTED_LOCALES, type SupportedLocale };

export const supportedLocaleSchema = z.enum(SUPPORTED_LOCALES);

/**
 * Resolve an Accept-Language header against the product locale vocabulary.
 * Web and MCP share this pure helper so q-ordering, base-language matching,
 * and the Chinese script/region policy cannot drift (ADR-0099).
 */
export function matchAcceptLanguage(header: string | null): SupportedLocale | null {
  if (header === null || header.trim() === "") return null;
  const entries = header
    .split(",")
    .map((part) => {
      const [tag = "", ...params] = part.trim().split(";");
      const q = params
        .map((parameter) => parameter.trim())
        .find((parameter) => /^q=/i.test(parameter));
      const parsedWeight = q === undefined ? 1 : Number(q.slice(2));
      const weight = Number.isFinite(parsedWeight) && parsedWeight <= 1 ? parsedWeight : 0;
      return { tag: tag.trim(), weight };
    })
    .filter((entry) => entry.tag !== "" && entry.weight > 0)
    .sort((a, b) => b.weight - a.weight);

  for (const { tag } of entries) {
    if (tag === "*") continue;
    let locale: Intl.Locale;
    try {
      locale = new Intl.Locale(tag);
    } catch {
      continue;
    }
    if (locale.language === "en") return "en";
    if (locale.language === "ja") return "ja";
    if (locale.language !== "zh") continue;
    if (locale.script === "Hans") return "zh-Hans";
    if (locale.script === "Hant" || ["TW", "HK", "MO"].includes(locale.region ?? ""))
      return "zh-Hant";
    return "zh-Hans";
  }
  return null;
}

let supportedTimeZones: ReadonlySet<string> | undefined;

function timeZoneCatalog(): ReadonlySet<string> {
  if (supportedTimeZones === undefined) {
    // "UTC" is a canonical identifier a device can legitimately report via
    // `Intl.DateTimeFormat().resolvedOptions().timeZone`, but some runtimes
    // (Node's ICU) omit it from `supportedValuesOf` — accept it explicitly.
    supportedTimeZones = new Set([...Intl.supportedValuesOf("timeZone"), "UTC"]);
  }
  return supportedTimeZones;
}

/**
 * An IANA time-zone name (e.g. "Asia/Tokyo"), validated against the
 * runtime's `Intl.supportedValuesOf("timeZone")` catalog. Callers that allow
 * "unset — the display layer infers from the device" use
 * `timeZoneSchema.nullable()`.
 */
export const timeZoneSchema = writtenBy("matchwire", z.string())
  .refine((value) => timeZoneCatalog().has(value), {
    message: "must be an IANA time zone name (Intl.supportedValuesOf)",
  })
  .describe('An IANA time-zone name, e.g. "Asia/Tokyo".');
