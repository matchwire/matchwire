import {
  addEvaluationAspect,
  getDb,
  getJobEvaluationForm,
  type JobEvaluationFormRefusalReason,
  JobEvaluationFormRefusedError,
  moveEvaluationAspect,
  removeEvaluationAspect,
  updateEvaluationAspect,
} from "@matchwire/db";
import type {
  DisclosureContext,
  EvaluationAspectStage,
  JobEvalAspect,
  JobEvaluationForm,
} from "@matchwire/schema";

export type EvaluationAspectEditResult =
  | { ok: true }
  | { refused: JobEvaluationFormRefusalReason | "invalid" };

/**
 * The job's evaluation form — BOTH lanes, typed (the lane-native
 * editor renders types, options, required, and order).
 * `null` for a job invisible to the viewer (the route's not-found posture).
 */
export async function loadJobEvaluationForm(
  context: DisclosureContext,
  viewerPersonId: string,
  jobId: string,
): Promise<JobEvaluationForm | null> {
  try {
    return await getJobEvaluationForm(getDb(), context, { personId: viewerPersonId }, jobId);
  } catch (error) {
    if (error instanceof JobEvaluationFormRefusedError) return null;
    throw error;
  }
}

async function edit(run: () => Promise<unknown>): Promise<EvaluationAspectEditResult> {
  try {
    await run();
    return { ok: true };
  } catch (error) {
    if (error instanceof JobEvaluationFormRefusedError) return { refused: error.reason };
    if (error instanceof Error && error.name === "ZodError") return { refused: "invalid" };
    throw error;
  }
}

export async function addJobEvaluationAspect(
  context: DisclosureContext,
  viewerPersonId: string,
  input: { jobId: string; stage: EvaluationAspectStage; aspect: JobEvalAspect },
): Promise<EvaluationAspectEditResult> {
  return edit(() => addEvaluationAspect(getDb(), context, { personId: viewerPersonId }, input));
}

export async function updateJobEvaluationAspect(
  context: DisclosureContext,
  viewerPersonId: string,
  input: { jobId: string; stage: EvaluationAspectStage; index: number; aspect: JobEvalAspect },
): Promise<EvaluationAspectEditResult> {
  return edit(() => updateEvaluationAspect(getDb(), context, { personId: viewerPersonId }, input));
}

export async function removeJobEvaluationAspect(
  context: DisclosureContext,
  viewerPersonId: string,
  input: { jobId: string; stage: EvaluationAspectStage; index: number },
): Promise<EvaluationAspectEditResult> {
  return edit(() => removeEvaluationAspect(getDb(), context, { personId: viewerPersonId }, input));
}

export async function moveJobEvaluationAspect(
  context: DisclosureContext,
  viewerPersonId: string,
  input: { jobId: string; stage: EvaluationAspectStage; from: number; to: number },
): Promise<EvaluationAspectEditResult> {
  return edit(() => moveEvaluationAspect(getDb(), context, { personId: viewerPersonId }, input));
}
