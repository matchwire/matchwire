/**
 * Sentry trace sample-rate resolution from an environment variable.
 *
 * Browser-safe by construction: this module (the
 * `@matchwire/observability/sentry-sample-rate` subpath) imports nothing — no
 * OTel, no Node builtins — so both the web client bundle
 * (`VITE_SENTRY_TRACES_SAMPLE_RATE`, inlined at build time) and the server
 * init (`SENTRY_TRACES_SAMPLE_RATE`) share one tested implementation.
 *
 * Posture: unset ⇒ 1.0 (trace everything). At near-zero traffic a fractional
 * sample rate means effectively no traces; the monthly threshold review in
 * `docs/llm-ops-runbook.md` lowers the rate via env once real traffic arrives.
 * Misconfiguration must never break app startup, so invalid input falls back
 * to the default and out-of-range numbers are clamped — this never throws.
 */

/** Default sample rate when the env var is unset or unparseable. */
const DEFAULT_TRACES_SAMPLE_RATE = 1.0;

/**
 * Resolve a Sentry `tracesSampleRate` from a raw env-var value.
 *
 * - unset / empty / whitespace-only ⇒ 1.0 (default: trace everything)
 * - finite number in [0, 1] ⇒ that value
 * - finite number outside [0, 1] ⇒ clamped into [0, 1]
 * - unparseable ("abc", "NaN", "Infinity", …) ⇒ 1.0 — never throws
 */
export function resolveTracesSampleRate(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_TRACES_SAMPLE_RATE;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_TRACES_SAMPLE_RATE;
  return Math.min(1, Math.max(0, parsed));
}
