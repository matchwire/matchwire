import type { ReactNode } from "react";

/**
 * Keep the action next to its label and description so its scope is clear in a list of
 * settings.
 */
export function OperationRow({
  label,
  description,
  children,
}: {
  label: string;
  description: string;
  /** The right-end verb. */
  children: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3">
      <span className="min-w-48 flex-1">
        <span className="block font-semibold text-body text-fg">{label}</span>
        <span className="block text-fg-muted text-meta">{description}</span>
      </span>
      {children}
    </div>
  );
}
