import type { ComponentProps } from "react";
import { Button, type ButtonProps } from "./ui/button";
import { cn } from "./ui/cn";

/**
 * The look of an entry list shared by both realms (D-159): one framed box per
 * entry, a row of framed verbs at the bottom of the box, and one framed add
 * button at the end of the list. The module owns appearance only — no hook,
 * no copy, no knowledge of how a verb saves or deletes — so the candidate
 * profile's optimistic delete and the company page's fetcher form both wear
 * the same face.
 */

export const ENTRY_CLASSES = "flex flex-col gap-2 rounded-input border border-border-soft p-4";

/** The verb row at the bottom of a box; children line up from the left. */
export const ENTRY_VERBS_CLASSES = "flex flex-wrap items-center gap-2";

export function EntryBox({ className, ...rest }: ComponentProps<"div">) {
  return <div className={cn(ENTRY_CLASSES, className)} {...rest} />;
}

export function EntryVerbs({ className, ...rest }: ComponentProps<"div">) {
  return <div className={cn(ENTRY_VERBS_CLASSES, className)} {...rest} />;
}

/** The list's add button — the caller supplies type, onClick, testid and label. */
export function EntryAddButton(props: ButtonProps) {
  return (
    <div>
      <Button size="sm" {...props} />
    </div>
  );
}
