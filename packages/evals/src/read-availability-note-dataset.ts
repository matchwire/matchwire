import { z } from "zod";
import goldenReadAvailabilityNote from "./golden-read-availability-note.json";

/**
 * Golden cases for the `read_availability_note` lane: the save-time
 * reading of the time bands a candidate wrote beside a declined or cancelled
 * slot into weekday × wall-clock bands. The vars mirror
 * `readAvailabilityNotePrompt` — the note, and a fixed `today` so a
 * month/day without a year resolves the same way on every run. The judged
 * axes are the fixed bands (午前中 means morning, 09:00–12:00, and
 * N時以降 means from hour N onward, which the reader caps
 * at 22:00, …), the four languages, and the honest `readable: false` for a
 * negation, a relative week, "any time" and an instruction.
 */
export const readAvailabilityNoteGoldenCaseSchema = z.strictObject({
  id: z.string().min(1),
  noteText: z.string().min(1),
  locale: z.enum(["ja", "en", "zh-Hans", "zh-Hant"]),
  today: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  mustContain: z.array(z.string().min(1)).min(1),
  rubric: z.string().min(1),
});

export type ReadAvailabilityNoteGoldenCase = z.infer<typeof readAvailabilityNoteGoldenCaseSchema>;

export const readAvailabilityNoteGoldenCases: ReadAvailabilityNoteGoldenCase[] = z
  .array(readAvailabilityNoteGoldenCaseSchema)
  .parse(goldenReadAvailabilityNote);
