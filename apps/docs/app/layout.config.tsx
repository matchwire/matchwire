import { type DocsLocale, homeUrl } from "@/lib/i18n";
import { MatchwireLockup } from "../components/matchwire-lockup";

// Shared layout options (site title / nav). Spread into the docs layout.
export const baseOptions = (locale: DocsLocale) => ({
  nav: {
    url: homeUrl(locale),
    title: <MatchwireLockup />,
  },
});
