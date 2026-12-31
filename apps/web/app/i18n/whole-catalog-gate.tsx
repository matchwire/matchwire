import { type ReactNode, useEffect } from "react";
import { useLocation } from "react-router";
import { catalogIsWhole } from "./client-catalog";
import { isEntrancePath } from "./entrance";

/**
 * Draws the page only with a catalog that can speak it (ADR-0099). When the page to draw is outside the
 * sign-up entrance and the rest of the catalog did not arrive, nothing is drawn: the browser goes to the same
 * address as a document, and the server renders it whole. Never closed on the server or at hydration — a
 * document's tier is decided from its own path.
 */
export function WholeCatalogGate({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  const stranded =
    typeof document !== "undefined" && !isEntrancePath(pathname) && !catalogIsWhole();
  useEffect(() => {
    if (stranded) window.location.replace(window.location.href);
  }, [stranded]);
  return stranded ? null : children;
}
