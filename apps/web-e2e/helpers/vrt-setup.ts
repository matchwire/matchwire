import { beginVrtClock, captureVrtClock, resetVrtClock, VrtDateCrossing } from "./vrt-clock.ts";

type Teardown = () => Promise<void>;

/** Two complete worlds at most; only a calendar crossing admits the second. */
export async function setupVrtWorld(
  prepare: (retain: (close: Teardown) => void) => Promise<void>,
  resetSessions: Teardown,
): Promise<Teardown> {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const retained: Teardown[] = [];
    const close = async () => {
      const errors: unknown[] = [];
      for (const retire of retained.reverse()) {
        try {
          await retire();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) throw new AggregateError(errors, "VRT resource retirement failed");
    };
    try {
      await beginVrtClock();
      await resetSessions();
      await prepare((retire) => retained.push(retire));
      await captureVrtClock();
      return close;
    } catch (error) {
      try {
        await close();
      } finally {
        await resetVrtClock();
        await resetSessions();
      }
      if (!(error instanceof VrtDateCrossing) || attempt === 2) throw error;
    }
  }
  throw new Error("VRT setup exhausted its attempts");
}
