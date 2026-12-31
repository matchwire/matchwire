import { z } from "zod";

/**
 * The job board's three groups — the ONE canonical vocabulary. `attention` = needs action, `moving` = active,
 * and `preparing` = in preparation. The classification itself is the exported pure
 * `classifyJobBoardGroup` in `@matchwire/db`;
 * display order + labels live in the web tier's `employer-journey-labels.ts`, which re-exports THIS array —
 * never a second literal list.
 */
export const JOB_BOARD_GROUPS = ["attention", "moving", "preparing"] as const;

export const jobBoardGroupSchema = z.enum(JOB_BOARD_GROUPS);
export type JobBoardGroup = z.infer<typeof jobBoardGroupSchema>;
