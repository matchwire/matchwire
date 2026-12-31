import type { TFunction } from "i18next";
import { data } from "react-router";
import {
  checkRewriteRateLimit,
  REWRITE_INSTRUCTION_MAX,
  REWRITE_TEXT_MAX,
  rewriteFieldContext,
  rewriteText,
} from "./rewrite.server";

/**
 * The single `_action=rewrite-field` handler body shared by every
 * consuming route (/profile, /company, /jobs/:jobId/brief, /jobs/:jobId/tell).
 * Each route action calls this AFTER its own realm gate — there is no
 * realm-neutral rewrite endpoint (ADR-0098: one endpoint must never resolve
 * both session realms). Validates the closed field vocabulary + lengths
 * BEFORE any LLM call, rate-limits per `${organizationId}:${personId}`, and
 * persists NOTHING — the form decides, the normal save path commits.
 *
 * Lives next to (not inside) rewrite.server.ts so the integration tests'
 * existing `vi.mock("../rewrite.server")` seam keeps intercepting the LLM
 * call and the limiter.
 */
// The return type stays inferred on purpose: `data({ error }, init)` carries
// its payload type into each route's actionData; a widened annotation
// (ReturnType<typeof data> = unknown payload) would poison every caller.
export async function handleRewriteField(
  form: FormData,
  args: { rateLimitKey: string; t: TFunction },
) {
  const { rateLimitKey, t } = args;
  const kind = form.get("kind");
  const field = form.get("field");
  const text = form.get("text");
  const instruction = form.get("instruction");
  const fieldContext = typeof field === "string" ? rewriteFieldContext(field) : undefined;
  if (
    (kind !== "beautify" && kind !== "instructed") ||
    typeof field !== "string" ||
    fieldContext === undefined ||
    typeof text !== "string" ||
    text.trim() === "" ||
    text.length > REWRITE_TEXT_MAX
  ) {
    return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
  }
  let input: Parameters<typeof rewriteText>[0];
  if (kind === "instructed") {
    if (
      typeof instruction !== "string" ||
      instruction.trim() === "" ||
      instruction.length > REWRITE_INSTRUCTION_MAX
    ) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    input = { kind, field, text, instruction, fieldContext };
  } else {
    input = { kind, field, text, fieldContext };
  }
  const allowed = await checkRewriteRateLimit(rateLimitKey);
  if (!allowed) {
    return data({ error: t("rewrite:rateLimited") }, { status: 429 });
  }
  try {
    const result = await rewriteText(input);
    if (result.kind === "fact_needed") {
      // A missing-fact question travels as a non-error success
      // (nothing failed — the seam refused to invent). An empty question
      // (a bare sentinel line) falls back to the catalog question so the
      // UI never renders an empty card/toast.
      const question =
        result.question === "" ? t("rewrite:factAsk.fallbackQuestion") : result.question;
      return { ok: true as const, factNeeded: true as const, question };
    }
    return { ok: true as const, text: result.text };
  } catch {
    // LLM failure, including a missing key: no crash and no partial write.
    return data({ error: t("rewrite:failed") }, { status: 502 });
  }
}
