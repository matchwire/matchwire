import { cn } from "./cn";

/** Shared interactive file-drop face; behavior and focus handling stay with the caller. */
export const DROPZONE_CLASSES = cn(
  "flex w-full flex-col items-center gap-0 rounded-card border-(length:--border-width-dropzone) border-border border-dashed",
  "px-4 py-card-tight text-center text-meta",
);
