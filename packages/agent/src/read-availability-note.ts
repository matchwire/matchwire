import { readAvailabilityNotePrompt } from "@matchwire/prompts";
import {
  type AvailabilityNoteRead,
  availabilityNoteReadSchema,
  calendarWeekday,
  INTERVIEW_SLOT_AVAILABILITY_NOTE_MAX_LENGTH,
  zonedCalendarDate,
} from "@matchwire/schema";
import { generateObject, zodSchema } from "ai";
import { type LlmFailureReason, llmFailureReason } from "./llm-failure";
import { modelFor } from "./model";

/**
 * The company receives the candidate's words even if the model fails. Reject invalid
 * bands and report the failure so the candidate knows no times were registered.
 */

/** Synchronous save-path call — the person is waiting. */
export const READ_AVAILABILITY_NOTE_TIMEOUT_MS = 8_000;

const WEEKDAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

/** The typed projection the seam reads — nothing else. */
export interface ReadAvailabilityNoteInput {
  /** The note, truncated to the column's ceiling. */
  text: string;
  /** Today's calendar date in the person's zone (YYYY-MM-DD). */
  today: string;
  /** Today's English weekday name. */
  weekdayOfToday: string;
}

export type ReadAvailabilityNoteFn = (
  input: ReadAvailabilityNoteInput,
) => Promise<AvailabilityNoteRead>;

/** Injectable seams for `vi.mock`-free testing. */
export interface ReadAvailabilityNoteDeps {
  /** LLM seam (defaults to `modelFor("fast")` + `generateObject`). */
  read?: ReadAvailabilityNoteFn;
  /** `experimental_telemetry` passthrough for the default read (ADR-0020). */
  telemetry?: {
    isEnabled: boolean;
    functionId?: string;
    metadata?: Record<string, string | number | boolean>;
  };
  /** Default-read timeout; defaults to {@link READ_AVAILABILITY_NOTE_TIMEOUT_MS}. */
  timeoutMs?: number;
}

/** Assemble the bounded seam input: the note, and today in the person's zone. */
export function buildReadAvailabilityNoteInput(
  text: string,
  now: Date,
  timeZone: string,
): ReadAvailabilityNoteInput {
  const today = zonedCalendarDate(now, timeZone);
  return {
    text:
      text.length > INTERVIEW_SLOT_AVAILABILITY_NOTE_MAX_LENGTH
        ? text.slice(0, INTERVIEW_SLOT_AVAILABILITY_NOTE_MAX_LENGTH)
        : text,
    today,
    weekdayOfToday: WEEKDAY_NAMES[calendarWeekday(today)] ?? "Sunday",
  };
}

/**
 * The reading schema as the PROVIDER sees it — the exact object handed to
 * `generateObject`, registered in `STRUCTURED_OUTPUT_SEAMS` so the live
 * smoke probes the grammar the request actually compiles (two band arms, no
 * reuse: the default conversion stays small).
 */
export const READ_AVAILABILITY_NOTE_SCHEMA = zodSchema(availabilityNoteReadSchema);

const defaultRead =
  (deps: ReadAvailabilityNoteDeps): ReadAvailabilityNoteFn =>
  async (input) => {
    const { object } = await generateObject({
      model: modelFor("fast"),
      schema: READ_AVAILABILITY_NOTE_SCHEMA,
      abortSignal: AbortSignal.timeout(deps.timeoutMs ?? READ_AVAILABILITY_NOTE_TIMEOUT_MS),
      prompt: readAvailabilityNotePrompt({
        noteText: input.text,
        today: input.today,
        weekdayOfToday: input.weekdayOfToday,
      }),
      ...(deps.telemetry !== undefined && { experimental_telemetry: deps.telemetry }),
    });
    return object;
  };

/** A reading, or the typed reason nothing may be registered from it. */
export type ReadAvailabilityNoteOutcome =
  | { kind: "read"; value: AvailabilityNoteRead }
  | { kind: "unavailable"; reason: LlmFailureReason };

/**
 * Read one note, or answer WHY it could not be read — the reason feeds the
 * reporting tiers (`isNonTransientLlmFailure`), the same way the compile lane
 * keeps an outage from looking like an unlucky timeout.
 */
export async function readAvailabilityNoteOutcome(
  input: ReadAvailabilityNoteInput,
  deps: ReadAvailabilityNoteDeps = {},
): Promise<ReadAvailabilityNoteOutcome> {
  let read: unknown;
  try {
    read = await (deps.read ?? defaultRead(deps))(input);
  } catch (error) {
    return { kind: "unavailable", reason: llmFailureReason(error) };
  }
  const parsed = availabilityNoteReadSchema.safeParse(read);
  return parsed.success
    ? { kind: "read", value: parsed.data }
    : { kind: "unavailable", reason: "invalid_model_output" };
}

/**
 * Read one note, or `null` on any failure — the db choke's seam contract
 * (`AvailabilityNoteSeam`). Callers that can report a failure use
 * {@link readAvailabilityNoteOutcome} and keep the reason.
 */
export async function readAvailabilityNote(
  input: ReadAvailabilityNoteInput,
  deps: ReadAvailabilityNoteDeps = {},
): Promise<AvailabilityNoteRead | null> {
  const outcome = await readAvailabilityNoteOutcome(input, deps);
  return outcome.kind === "read" ? outcome.value : null;
}
