import { draftProfileSummaryPrompt, PROFILE_SUMMARY_NONE } from "@matchwire/prompts";
import { BASICS_SUMMARY_MAX_LENGTH, type ImportFragment } from "@matchwire/schema";
import { generateText } from "ai";
import { modelFor } from "./model";

/**
 * The worker stores the suggestion on the import draft. Only the candidate's approval
 * writes it to the profile. Generation failures must leave the rest of the import usable.
 */

/** Worker-context wait — no interactive latency budget, but bounded well under the job retry band. */
export const DRAFT_PROFILE_SUMMARY_TIMEOUT_MS = 30_000;

/**
 * A candidate must be able to save the suggestion unchanged. Reject text over the profile
 * write limit so the worker can keep the original summary if it fits.
 */
export const PROFILE_SUMMARY_DRAFT_MAX_LENGTH = BASICS_SUMMARY_MAX_LENGTH;

export const PROFILE_FACTS_MAX_LENGTH = 2_000;

export interface DraftProfileSummaryInput {
  /** The CV's own extracted self-introduction, when it had one. */
  rawSummary: string | null;
  /** The work/skills projection of the extracted fragment ({@link summarizeFragmentFacts}). */
  profileFacts: string;
}

export type GenerateProfileSummaryFn = (input: DraftProfileSummaryInput) => Promise<string>;

export interface DraftProfileSummaryDeps {
  /** LLM seam (defaults to `modelFor("fast")` + `generateText`). */
  generate?: GenerateProfileSummaryFn;
  /** `experimental_telemetry` passthrough for the default generate (ADR-0020). */
  telemetry?: {
    isEnabled: boolean;
    functionId?: string;
    metadata?: Record<string, string | number | boolean>;
  };
  /** Default-generate timeout; defaults to {@link DRAFT_PROFILE_SUMMARY_TIMEOUT_MS}. */
  timeoutMs?: number;
}

const truncate = (value: string, max: number): string =>
  value.length > max ? value.slice(0, max) : value;

/**
 * Work and skills give the model enough context to draft an introduction.
 * Omit contact fields and dates to avoid sharing unnecessary personal details.
 */
export function summarizeFragmentFacts(fragment: ImportFragment): string {
  const lines: string[] = [];
  for (const entry of fragment.work ?? []) {
    const summary = entry.summary === undefined ? "" : ` — ${entry.summary}`;
    lines.push(`Work: ${entry.position} at ${entry.name}${summary}`);
  }
  const skills = (fragment.skills ?? []).map((skill) => skill.name);
  if (skills.length > 0) lines.push(`Skills: ${skills.join(", ")}`);
  return truncate(lines.join("\n"), PROFILE_FACTS_MAX_LENGTH);
}

/** Skip generation when the fragment has no facts to support a summary. */
export function buildDraftProfileSummaryInput(
  fragment: ImportFragment,
): DraftProfileSummaryInput | null {
  const raw = fragment.basics?.summary?.trim() ?? "";
  const profileFacts = summarizeFragmentFacts(fragment);
  if (raw === "" && profileFacts === "") return null;
  return {
    rawSummary: raw === "" ? null : truncate(raw, PROFILE_SUMMARY_DRAFT_MAX_LENGTH),
    profileFacts,
  };
}

const defaultGenerate =
  (deps: DraftProfileSummaryDeps): GenerateProfileSummaryFn =>
  async (input) => {
    const { text } = await generateText({
      model: modelFor("fast"),
      abortSignal: AbortSignal.timeout(deps.timeoutMs ?? DRAFT_PROFILE_SUMMARY_TIMEOUT_MS),
      prompt: draftProfileSummaryPrompt({
        rawSummary: input.rawSummary ?? PROFILE_SUMMARY_NONE,
        profileFacts: input.profileFacts === "" ? PROFILE_SUMMARY_NONE : input.profileFacts,
      }),
      ...(deps.telemetry !== undefined && { experimental_telemetry: deps.telemetry }),
    });
    return text;
  };

/** Trim once so review and save use exactly the same text. */
export async function draftProfileSummary(
  input: DraftProfileSummaryInput,
  deps: DraftProfileSummaryDeps = {},
): Promise<string | null> {
  try {
    const generate = deps.generate ?? defaultGenerate(deps);
    const text = (await generate(input)).trim();
    if (text === "" || text.length > PROFILE_SUMMARY_DRAFT_MAX_LENGTH) return null;
    return text;
  } catch {
    return null;
  }
}
