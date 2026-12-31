import { policyLinksEndPoint } from "@matchwire/edition";
import type { LegalDocumentKind } from "@matchwire/schema";
import { createContext, useContext } from "react";
import { useTranslation } from "react-i18next";
import { FragmentPoint, hasWebFragment } from "./fragment-point";
import { cn, STANDALONE_LINK_CLASSES } from "./ui/cn";

/** The documents the operator configured, terms first, as the root loader hands them over. */
export const PolicyLinksContext = createContext<
  readonly { kind: LegalDocumentKind; url: string }[] | undefined
>(undefined);

/**
 * One link to each policy the operator configured, for the pages that open
 * without a session: a visitor can read them before entering anything. Reading
 * records nothing. Acceptance stays on the consent page (ADR-0201). Each link
 * opens a new tab so the form behind it keeps what was typed, and sends no
 * referrer because reset and invitation addresses carry a token. An edition
 * module may end the row with one link of its own. With no document configured
 * and no such link nothing is drawn, the wrapper included. A page without root
 * data draws nothing either, because it has no catalog for the link's words.
 */
export function PolicyLinks({
  as: Wrapper = "p",
  className,
}: {
  as?: "p" | "footer";
  className?: string;
}) {
  const { t } = useTranslation("auth");
  const documents = useContext(PolicyLinksContext);
  if (documents === undefined) return null;
  if (documents.length === 0 && !hasWebFragment(policyLinksEndPoint)) return null;
  const names: Record<LegalDocumentKind, string> = {
    terms: t("legalConsent.termsName"),
    privacy: t("legalConsent.privacyName"),
  };
  return (
    <Wrapper
      className={cn("flex flex-wrap gap-x-4 gap-y-1 text-sub", className)}
      data-testid="policy-links"
    >
      {documents.map(({ kind, url }) => (
        <a
          key={kind}
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className={STANDALONE_LINK_CLASSES}
          data-testid={`policy-links-${kind}`}
        >
          {names[kind]}
          <span className="sr-only">{t("legalRevision.opensNewTab")}</span>
        </a>
      ))}
      <FragmentPoint point={policyLinksEndPoint} />
    </Wrapper>
  );
}
