import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "./ui/button";

/**
 * Decision-consequence hints start visible. One dismissal hides every kind
 * persistently. SSR does not read localStorage; an effect synchronizes after
 * mount, so previously dismissed users may see one initial flash. State changes
 * occur only in effects and event handlers, making StrictMode double calls safe.
 */

/** Shared localStorage key for every consequence-hint kind. */
export const DECIDE_HINT_STORAGE_KEY = "mw-decide-hint";

/**
 * Reads dismissal through injected storage so it remains unit-testable in Node.
 */
export function isHintDismissed(storage: Pick<Storage, "getItem">, key: string): boolean {
  return storage.getItem(key) === "off";
}

export function persistHintDismissed(storage: Pick<Storage, "setItem">, key: string): void {
  storage.setItem(key, "off");
}

export function useDismissedHint(key: string): { dismissed: boolean; dismiss: () => void } {
  const [dismissed, setDismissed] = useState(false);
  useEffect(() => {
    if (isHintDismissed(window.localStorage, key)) setDismissed(true);
  }, [key]);
  const dismiss = () => {
    persistHintDismissed(window.localStorage, key);
    setDismissed(true);
  };
  return { dismissed, dismiss };
}

/**
 * Presentation-only component; caller-owned `dismissed` makes SSR branching deterministic.
 * A row with no frame of its own: one rule separates it from what stands above.
 * The sentence keeps at least its basis beside the button; in a row too narrow
 * for both, the button moves to a line of its own instead of pushing past the edge.
 * The button is never wider than the row: wording that does not fit one line
 * wraps inside it.
 */
export function DecideHint({
  text,
  dismissed,
  onDismiss,
}: {
  text: string;
  dismissed: boolean;
  onDismiss: () => void;
}) {
  const { t } = useTranslation("decisions");
  if (dismissed) return null;
  return (
    <div
      className="mt-3.5 flex flex-wrap items-start gap-2.5 border-border-soft border-t pt-3.5"
      data-testid="decide-hint"
    >
      <p className="m-0 min-w-0 flex-1 basis-24 text-fg-muted text-meta">{text}</p>
      <Button
        size="sm"
        className="ml-auto max-w-full flex-none"
        onClick={onDismiss}
        data-testid="decide-hint-dismiss"
      >
        {t("detail.hintDismiss")}
      </Button>
    </div>
  );
}
