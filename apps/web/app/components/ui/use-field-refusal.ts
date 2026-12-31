import { useEffect, useState } from "react";

/**
 * One field's inline refusal on a form the client checks before the send
 * (D-216, the reply composer's stance): the submit handler sets the sentence
 * when the value is empty and the send never leaves; an answer that arrives
 * replaces it with the action's own `field`-bound sentence for this field
 * (or clears it); typing clears it. `answer` is the object whose identity
 * marks an arrival (`actionData`, a fetcher's data) and `serverError` the
 * sentence that answer binds to THIS field, or null.
 */
export function useFieldRefusal(
  serverError: string | null,
  answer: unknown,
): [string | null, (error: string | null) => void] {
  const [error, setError] = useState<string | null>(serverError);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the answer's identity IS the trigger (the reply composer's stance).
  useEffect(() => {
    setError(serverError);
  }, [answer]);
  return [error, setError];
}
