import type { JobContact } from "@matchwire/schema";
import { Fragment, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { cn, STANDALONE_LINK_CLASSES } from "./ui/cn";

/**
 * A contact link is a target of its own line, so its box reaches 24px high on
 * a fine pointer (WCAG 2.5.8): phone and email stacked on two lines at a
 * narrow width each keep a 24×24 box. The box is never wider than the line it
 * sits on: an address that does not fit continues on the next line inside the
 * same link, breaking wherever the line ends.
 */
const CONTACT_LINK_CLASSES = cn(STANDALONE_LINK_CLASSES, "min-h-6 max-w-full wrap-anywhere");

/**
 * `tel:` target for a number kept in customary notation: whitespace and
 * parentheses drop, hyphens stay (RFC 3966 visual separators). The DISPLAY
 * keeps the notation the employer wrote — the contract never normalizes.
 */
export function telHref(phone: string): string {
  return `tel:${phone.replace(/[\s()]/g, "")}`;
}

/**
 * The one rendering of an employer contact: phone (`tel:`) and email
 * (`mailto:`) as links, the note trailing on the shared list separator. The
 * posting page, the editor preview and the engagement rail's day-of line
 * all draw this, so the value reads the same wherever the posting reaches.
 */
export function JobContactLine({
  contact,
  testId,
  className,
}: {
  contact: JobContact;
  testId: string;
  className?: string;
}) {
  const { t } = useTranslation("common");
  const parts: ReactNode[] = [];
  if (contact.phone !== undefined) {
    parts.push(
      <a
        key="phone"
        href={telHref(contact.phone)}
        className={CONTACT_LINK_CLASSES}
        data-testid={`${testId}-phone`}
      >
        {contact.phone}
      </a>,
    );
  }
  if (contact.email !== undefined) {
    parts.push(
      <a
        key="email"
        href={`mailto:${contact.email}`}
        className={CONTACT_LINK_CLASSES}
        data-testid={`${testId}-email`}
      >
        {contact.email}
      </a>,
    );
  }
  if (contact.note !== undefined) {
    parts.push(
      <span key="note" data-testid={`${testId}-note`}>
        {contact.note}
      </span>,
    );
  }
  return (
    <span className={className} data-testid={testId}>
      {parts.map((part, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: fixed-order channel list, never reordered
        <Fragment key={index}>
          {index > 0 ? t("separator.list") : null}
          {part}
        </Fragment>
      ))}
    </span>
  );
}
