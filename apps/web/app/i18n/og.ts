/**
 * OGP tag values. The client-safe half: the shape shared with the root loader and the static English
 * fallback the Layout uses when loader data is absent (ErrorBoundary rendering). `og.server.ts` builds the
 * per-locale values from the `common:og.*` catalog; `og.test.ts` pins `OG_FALLBACK` to the en catalog so the
 * fallback cannot drift from the default-locale card.
 */

import type { OgLocaleValue } from "./config";

export interface OgMeta {
  ogTitle: string;
  ogDescription: string;
  ogLocale: OgLocaleValue;
  ogLocaleAlternates: OgLocaleValue[];
  ogImageUrl: string;
}

/**
 * ErrorBoundary fallback: the en card as a literal, because this client-shared module cannot read the catalog.
 * `og.test.ts` pins it to the en `common:og.*` values, and `honest-landing-copy.test.ts` keeps both from
 * promising the direct-deal engine docs/decisions/0119 abandoned, or hedging that it is on the way. That
 * guard scans this file whole, so the retired feature is named by ADR number here, never by its own word.
 *
 * The og:image is ROOT-RELATIVE: this module is shared with the client, so it can read neither
 * `MW_PUBLIC_WEB_URL` nor the request — rather than fabricate an absolute origin, the fallback degrades to a
 * relative URL (same "degrade, never a fabricated URL" posture as `.env.example`). The loader path always
 * carries the absolute URL from `ogImageOrigin`.
 */
export const OG_FALLBACK: OgMeta = {
  ogTitle: "matchwire — Your career, represented.",
  ogDescription:
    "Self-hostable, AI-native talent marketplace. Candidates and hiring teams each work through their own AI agent, from matching to a confirmed interview.",
  ogLocale: "en_US",
  ogLocaleAlternates: ["ja_JP", "zh_CN", "zh_TW"],
  ogImageUrl: "/og-image.png",
};
