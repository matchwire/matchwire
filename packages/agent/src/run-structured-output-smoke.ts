import { generateObject } from "ai";
import { llmFailureReason, providerRejectionDetail } from "./llm-failure";
import { modelFor } from "./model";
import { STRUCTURED_OUTPUT_SEAMS } from "./structured-output-seams";

/**
 * Live structured-output smoke: issue ONE real request per registered seam and fail on a provider
 * rejection.
 *
 * This is the check the whole test lane structurally cannot make. Every unit and integration test injects
 * the seam, so the provider never sees our schemas; a schema whose compiled grammar the provider refuses
 * therefore fails 100% of production saves while CI stays green. That happened
 * (`classify_private_condition`, "the compiled grammar is too large"), and it was found by hand.
 *
 * Deliberately near-free: `maxOutputTokens: 1` means the provider validates and compiles the tool grammar —
 * where the rejection happens — and then generates essentially nothing. The run therefore expects the
 * answer to be unusable and ignores that: the ONLY failure is `provider_rejected`, the band the SDK marks
 * non-retryable. Overload and rate limits are reported and tolerated, because this lane must not turn the
 * nightly red for weather.
 *
 * A refused seam is printed through `providerRejectionDetail`: the provider's wording for a 400 — the reason
 * a schema is refused, which is what this lane exists to read — and the bare status for any other refusal.
 */

const PROBE_PROMPT = "Answer with the smallest valid object for the schema.";

interface SeamResult {
  name: string;
  file: string;
  status: "ok" | "rejected" | "transient";
  detail: string;
}

async function probeSeam(seam: (typeof STRUCTURED_OUTPUT_SEAMS)[number]): Promise<SeamResult> {
  try {
    await generateObject({
      model: modelFor("fast"),
      schema: seam.schema,
      prompt: PROBE_PROMPT,
      maxOutputTokens: 1,
      maxRetries: 0,
    });
    return { name: seam.name, file: seam.file, status: "ok", detail: "accepted" };
  } catch (error) {
    const reason = llmFailureReason(error);
    if (reason === "provider_rejected") {
      return {
        name: seam.name,
        file: seam.file,
        status: "rejected",
        detail: providerRejectionDetail(error),
      };
    }
    // Any other band means the request itself was accepted (or never got a verdict): the grammar compiled.
    return {
      name: seam.name,
      file: seam.file,
      status: reason === "timeout" ? "transient" : "ok",
      detail: reason,
    };
  }
}

async function main(): Promise<void> {
  if (process.env.ANTHROPIC_API_KEY === undefined || process.env.ANTHROPIC_API_KEY === "") {
    console.log("No ANTHROPIC_API_KEY — skipping the structured-output smoke (soft gate).");
    return;
  }
  const label = { rejected: "REJECTED", transient: "UNKNOWN ", ok: "ok      " } as const;
  const results: SeamResult[] = [];
  for (const seam of STRUCTURED_OUTPUT_SEAMS) {
    const result = await probeSeam(seam);
    results.push(result);
    console.log(`${label[result.status]} ${result.name} — ${result.detail}`);
  }
  const rejected = results.filter((result) => result.status === "rejected");
  if (rejected.length > 0) {
    for (const result of rejected) {
      console.error(
        `::error file=${result.file}::${result.name}: the provider refuses this schema — ${result.detail}`,
      );
    }
    process.exitCode = 1;
    return;
  }
  // A timeout is not an acceptance — the request never got a verdict. Say so rather than counting it as
  // proof, so a lane that quietly stopped measuring cannot read as a clean bill of health.
  const unknown = results.filter((result) => result.status === "transient");
  console.log(
    `${results.length - unknown.length}/${results.length} structured-output seams accepted by the provider.`,
  );
  if (unknown.length > 0) {
    console.log(
      `::warning::no verdict for ${unknown.map((result) => result.name).join(", ")} (timed out) — these were NOT checked this run.`,
    );
  }
}

await main();
