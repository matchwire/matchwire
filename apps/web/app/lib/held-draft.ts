import { useState } from "react";

/**
 * A draft that outlives its card's optimistic hide (D-248): a decision card
 * unmounts while its send is in flight, so a draft kept in the card's own
 * state is gone when a cut-off send brings the card back. The text is held
 * here from the send until the server's verdict says it went (`release`);
 * the card standing again reads it back.
 */
const held = new Map<string, string>();

export function useHeldDraft(key: string): {
  value: string;
  setValue: (next: string) => void;
  /** At the send: keep the text until the verdict. */
  hold: () => void;
  /** At the verdict that it went: forget it. */
  release: () => void;
} {
  const [value, setValue] = useState(() => held.get(key) ?? "");
  return {
    value,
    setValue,
    hold: () => held.set(key, value),
    release: () => held.delete(key),
  };
}
