import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { cn, STANDALONE_LINK_CLASSES } from "./cn";

/**
 * Page-header convention: breadcrumbs on nested pages, a bold page-scale
 * title, one-sentence description, and at most one primary action on the right.
 * Breadcrumbs use plain anchors so this UI layer remains router-free.
 */

interface PageHeaderBreadcrumb {
  label: string;
  /** Omit for an unlinked crumb; the current location is always unlinked. */
  href?: string;
  /** Test ID for a linked ancestor crumb. */
  testId?: string;
}

export interface PageHeaderProps {
  /** Breadcrumbs for nested pages; the final item is the current location. */
  breadcrumbs?: readonly PageHeaderBreadcrumb[];
  /** The page's name — the h1's whole content, so its accessible name is this text alone. */
  title: ReactNode;
  /**
   * Decoration beside the title (state chips, counts, a note): rendered as
   * the h1's SIBLING on the same wrapping row, never inside it, so a screen
   * reader's heading list reads the title and nothing else.
   */
  titleAside?: ReactNode;
  description?: ReactNode;
  /** Rightmost slot for the single primary action. */
  actions?: ReactNode;
  className?: string;
}

export function PageHeader({
  breadcrumbs,
  title,
  titleAside,
  description,
  actions,
  className,
}: PageHeaderProps) {
  const { t } = useTranslation("common");
  // The h1 is the landing after a submission that changed the page
  // (`landing-focus.tsx`): focusable by script only, no ring — a heading is
  // not an interactive element (§12).
  const heading = (
    <h1 tabIndex={-1} className="m-0 font-bold text-fg text-page outline-none">
      {title}
    </h1>
  );
  return (
    <header
      className={cn("mb-6 flex flex-wrap items-start justify-between gap-x-6 gap-y-3", className)}
    >
      <div className="flex min-w-0 flex-col gap-1">
        {breadcrumbs !== undefined && breadcrumbs.length > 0 ? (
          <nav aria-label={t("ui.breadcrumbs")} className="text-fg-muted text-meta">
            <ol className="m-0 flex list-none flex-wrap items-center gap-1.5 p-0">
              {breadcrumbs.map((crumb, index) => {
                const isLast = index === breadcrumbs.length - 1;
                return (
                  <li
                    key={crumb.href ?? crumb.label}
                    className="flex items-center gap-1.5"
                    aria-current={isLast ? "page" : undefined}
                  >
                    {crumb.href !== undefined && !isLast ? (
                      <a
                        href={crumb.href}
                        data-testid={crumb.testId}
                        className={cn(STANDALONE_LINK_CLASSES, "wrap-anywhere")}
                      >
                        {crumb.label}
                      </a>
                    ) : (
                      <span
                        className="wrap-anywhere"
                        data-testid={isLast ? "breadcrumb-current" : undefined}
                      >
                        {crumb.label}
                      </span>
                    )}
                    {isLast ? null : (
                      <span aria-hidden="true" className="text-fg-faint">
                        /
                      </span>
                    )}
                  </li>
                );
              })}
            </ol>
          </nav>
        ) : null}
        {titleAside !== undefined ? (
          <div className="flex flex-wrap items-center gap-2">
            {heading}
            {titleAside}
          </div>
        ) : (
          heading
        )}
        {description !== undefined ? (
          <p className="m-0 text-body text-fg-muted">{description}</p>
        ) : null}
      </div>
      {actions !== undefined ? (
        <div className="flex max-w-full shrink-0 flex-wrap items-center gap-2">{actions}</div>
      ) : null}
    </header>
  );
}
