import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { localeTestInstance } from "../../i18n/test-instance";

function renderWithLocale(locale: "en" | "ja", node: ReactNode): string {
  return renderToStaticMarkup(
    <I18nextProvider i18n={localeTestInstance(locale)}>{node}</I18nextProvider>,
  );
}

export const renderJa = (node: ReactNode): string => renderWithLocale("ja", node);
export const renderEn = (node: ReactNode): string => renderWithLocale("en", node);
