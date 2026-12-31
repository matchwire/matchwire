/** Notifications/diagnostic words never turn a successful CLI result into a failure. */
export function actorExit(
  exit: number | null,
  success: boolean,
  errorResult: string,
  stderr: string,
) {
  if (exit === 0 && success) return "success";
  const diagnostic = errorResult || stderr;
  if (
    /not logged in|authentication.failed|login required|invalid.*oauth|token.*expired/i.test(
      diagnostic,
    )
  )
    return "authentication_failure";
  if (/rate.limit|quota|usage.limit|hit your limit/i.test(diagnostic)) return "quota";
  return "provider_failure";
}

/** A missing component is unknown, never inferred from the subscription window. */
export function actorUsage(value: unknown): number | "unknown" {
  if (!value || typeof value !== "object") return "unknown";
  const keys = [
    "input_tokens",
    "output_tokens",
    "cache_creation_input_tokens",
    "cache_read_input_tokens",
  ];
  let total = 0;
  for (const key of keys) {
    const tokens = (value as Record<string, unknown>)[key];
    if (typeof tokens !== "number" || !Number.isSafeInteger(tokens) || tokens < 0) return "unknown";
    total += tokens;
  }
  return Number.isSafeInteger(total) ? total : "unknown";
}

const member = (value: unknown) => {
  const text = typeof value === "number" ? String(value) : value;
  return typeof text === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(text)
    ? text.toLowerCase()
    : "other";
};
/**
 * How a spawned turn ended, as one string of a closed grammar: `stopped:<reason>`
 * when the supervisor ended the child, `result:<subtype>[:<category>]` when a
 * result event arrived, `exit:<code or signal>` when the child closed with
 * neither. A member the stream or the process supplied that is not a short
 * identifier is written `other`, so no stream text reaches a record.
 */
export function actorEnding(observed: {
  stopped?: string;
  result?: { subtype: unknown; category?: unknown };
  exit: number | string | null;
}) {
  if (observed.stopped !== undefined) return `stopped:${member(observed.stopped)}`;
  if (observed.result) {
    const { subtype, category } = observed.result;
    return `result:${member(subtype)}${category === undefined ? "" : `:${member(category)}`}`;
  }
  return `exit:${member(observed.exit)}`;
}
