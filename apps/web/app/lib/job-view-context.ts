import { candidateDecisionKindSchema, UUID_PATTERN } from "@matchwire/schema";
import { candidateDecisionDetailHref } from "./candidate-home";

/**
 * Job-posting `from` context: `?from=search|interests|decide|eng|thread` (+ ref `d=`/`e=`/`t=`) rides the
 * same-company posting links — body and rail render identically. The validated back target `backHref` is kept,
 * but the job posting draws no way back (D-093; the browser's own back returns). Every ref is validated HERE before any href is
 * built (`e=`/`t=` are UUIDs; `d=` is `<kind>/<ref>` over the candidate decision-kind vocabulary), and every
 * back target is an APP-RELATIVE path assembled from the validated parts — the raw parameter never reaches a
 * `Link`, closing the open-redirect path. Unknown values and failed validations degrade to the `search` default.
 */

const JOB_VIEW_FROM_VALUES = ["search", "interests", "decide", "eng", "thread"] as const;

export interface JobViewContext {
  /** The validated from value (`search` = default / unknown / ref-invalid). */
  value: (typeof JOB_VIEW_FROM_VALUES)[number];
  /** App-relative back target, built only from validated parts. */
  backHref: string;
  /**
   * The query string other-posting links re-append so the context rides along within the same job posting
   * surface); `""` for the default.
   */
  carry: string;
}

const DEFAULT_CONTEXT: JobViewContext = { value: "search", backHref: "/search", carry: "" };

export function jobViewContext(url: URL): JobViewContext {
  const from = url.searchParams.get("from");
  if (from === "interests") {
    // Saved-interest lens URL.
    return { value: "interests", backHref: "/search?tab=interests", carry: "?from=interests" };
  }
  if (from === "decide") {
    const ref = url.searchParams.get("d");
    const parts = ref?.split("/") ?? [];
    const [kind, id] = parts;
    const isInvalidDecisionRef =
      parts.length !== 2 ||
      !candidateDecisionKindSchema.safeParse(kind).success ||
      id === undefined ||
      !UUID_PATTERN.test(id);
    if (isInvalidDecisionRef) {
      return DEFAULT_CONTEXT;
    }
    return {
      value: "decide",
      backHref: candidateDecisionDetailHref(kind as string, id),
      carry: `?from=decide&d=${kind}/${id}`,
    };
  }
  if (from === "eng") {
    const e = url.searchParams.get("e");
    if (e === null || !UUID_PATTERN.test(e)) return DEFAULT_CONTEXT;
    return { value: "eng", backHref: `/engagements/${e}`, carry: `?from=eng&e=${e}` };
  }
  if (from === "thread") {
    const t = url.searchParams.get("t");
    if (t === null || !UUID_PATTERN.test(t)) return DEFAULT_CONTEXT;
    return { value: "thread", backHref: `/conversations/${t}`, carry: `?from=thread&t=${t}` };
  }
  return DEFAULT_CONTEXT;
}
