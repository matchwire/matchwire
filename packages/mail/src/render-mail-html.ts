import type { SupportedLocale } from "@matchwire/schema";
import en from "./locales/en.json" with { type: "json" };
import ja from "./locales/ja.json" with { type: "json" };
import zhHans from "./locales/zh-Hans.json" with { type: "json" };
import zhHant from "./locales/zh-Hant.json" with { type: "json" };

/**
 * Shared lightweight HTML layer for every transactional mail. The finished
 * text part is the ONLY content input: the HTML is derived from it, so the
 * two parts cannot drift apart and a client that drops the HTML still
 * receives the complete mail. One layout for all kinds; no images, no
 * external assets, no tracking — inline CSS plus a single embedded dark-mode
 * media query, so a self-host serves nothing beyond the mail itself.
 */

export const labels: Record<SupportedLocale, { button: string; fallback: string }> = {
  en,
  ja,
  "zh-Hans": zhHans,
  "zh-Hant": zhHant,
};
const FOOTER_MARKER_PATTERN = /^--\n/;

/**
 * Design-token literals (docs/design/README.md §3). Mail renders outside the
 * app's CSS pipeline and `light-dark()` does not exist in mail clients, so
 * the token VALUES are baked in: light values inline (complete without any
 * `<style>` support), dark values only in the embedded media query. Gmail's
 * forced inversion is absorbed by the light values staying readable when
 * inverted.
 */
const TOKENS = {
  bg: { light: "#fafafa", dark: "#12122a" },
  surface: { light: "#ffffff", dark: "#191938" },
  border: { light: "rgba(26,26,46,.14)", dark: "rgba(236,236,244,.16)" },
  fg: { light: "#1a1a2e", dark: "#ececf4" },
  fgMuted: { light: "#4f4f68", dark: "#a9a9c4" },
  wireText: { light: "#3b5ce8", dark: "#8ba0ff" },
  wireSolid: { light: "#3b5ce8", dark: "#8ba0ff" },
  wireOnSolid: { light: "#ffffff", dark: "#12122a" },
} as const;

const FONT_STACK = "system-ui, 'Hiragino Sans', 'Noto Sans JP', sans-serif";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function paragraphHtml(lines: string[]): string {
  const body = lines.map(escapeHtml).join("<br />");
  return `<p class="mw-fg" style="margin:0 0 16px;font-size:14px;line-height:1.8;color:${TOKENS.fg.light};">${body}</p>`;
}

/**
 * The action line's replacement: one button, the fallback line, then the
 * URL verbatim as PLAIN TEXT — visible and copyable directly under the
 * button, so the reader can verify where the button goes before clicking.
 */
function buttonBlockHtml(url: string, locale: SupportedLocale): string {
  const href = escapeHtml(url);
  return [
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 16px;"><tr><td class="mw-btn" style="background-color:${TOKENS.wireSolid.light};border-radius:6px;">` +
      `<a href="${href}" class="mw-btn" style="display:inline-block;padding:10px 24px;font-family:${FONT_STACK};font-size:14px;font-weight:600;line-height:1.5;color:${TOKENS.wireOnSolid.light};background-color:${TOKENS.wireSolid.light};border-radius:6px;text-decoration:none;">${escapeHtml(labels[locale].button)}</a>` +
      `</td></tr></table>`,
    `<p class="mw-muted" style="margin:0 0 4px;font-size:12px;line-height:1.7;color:${TOKENS.fgMuted.light};">${escapeHtml(labels[locale].fallback)}</p>`,
    `<p class="mw-url" style="margin:0 0 16px;font-size:12px;line-height:1.7;word-break:break-all;color:${TOKENS.wireText.light};">${href}</p>`,
  ].join("\n");
}

function documentHtml(
  blocks: string[],
  footer: string | null,
  locale: SupportedLocale,
  jsonLd: Record<string, unknown> | undefined,
): string {
  // `<` is escaped to \u003c (valid inside JSON strings) so no value can
  // close the script element and re-enter the HTML parser.
  const jsonLdHtml =
    jsonLd === undefined
      ? ""
      : `\n<script type="application/ld+json">${JSON.stringify(jsonLd).replaceAll("<", "\\u003c")}</script>`;
  const footerHtml =
    footer === null
      ? ""
      : `\n<tr><td style="padding:16px 8px 0;"><p class="mw-muted" style="margin:0;font-family:${FONT_STACK};font-size:12px;line-height:1.7;color:${TOKENS.fgMuted.light};">${footer
          .split("\n")
          .map(escapeHtml)
          .join("<br />")}</p></td></tr>`;
  return `<!doctype html>
<html lang="${escapeHtml(locale)}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="color-scheme" content="light dark" />
<meta name="supported-color-schemes" content="light dark" />
<style>
@media (prefers-color-scheme: dark) {
  body, .mw-bg { background-color: ${TOKENS.bg.dark} !important; }
  .mw-card { background-color: ${TOKENS.surface.dark} !important; border-color: ${TOKENS.border.dark} !important; }
  .mw-fg { color: ${TOKENS.fg.dark} !important; }
  .mw-muted { color: ${TOKENS.fgMuted.dark} !important; }
  .mw-wordmark, .mw-url { color: ${TOKENS.wireText.dark} !important; }
  .mw-btn { background-color: ${TOKENS.wireSolid.dark} !important; color: ${TOKENS.wireOnSolid.dark} !important; }
}
</style>${jsonLdHtml}
</head>
<body class="mw-bg" style="margin:0;padding:0;background-color:${TOKENS.bg.light};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="mw-bg" style="background-color:${TOKENS.bg.light};">
<tr><td align="center" style="padding:32px 16px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;">
<tr><td style="padding:0 8px 12px;"><span class="mw-wordmark" style="font-family:${FONT_STACK};font-size:16px;font-weight:700;letter-spacing:.02em;color:${TOKENS.wireText.light};">matchwire</span></td></tr>
<tr><td class="mw-card" style="background-color:${TOKENS.surface.light};border:1px solid ${TOKENS.border.light};border-radius:8px;padding:28px 32px 12px;font-family:${FONT_STACK};">
${blocks.join("\n")}
</td></tr>${footerHtml}
</table>
</td></tr>
</table>
</body>
</html>
`;
}

function parseMailText(text: string) {
  const paragraphs = text.split("\n\n");
  let footer: string | null = null;
  const last = paragraphs.at(-1);
  if (last !== undefined && FOOTER_MARKER_PATTERN.test(last)) {
    paragraphs.pop();
    footer = last.replace(FOOTER_MARKER_PATTERN, "");
  }
  return { paragraphs, footer };
}

/**
 * Render the HTML part for one mail from its finished text part. The button
 * block (button → fallback line → the URL verbatim) replaces the first line
 * that is exactly `actionUrl`: the link line the sending code appended
 * itself. The shape of the text never chooses a button. Without `actionUrl`
 * (a self-host without a public web URL), or when no line equals it, the
 * same layout composes with no button and every line kept as escaped text.
 * Mail text is not fully under our control, so the renderer never throws on
 * content. A trailing `--` + signature paragraph becomes the footer.
 */
export function renderMailHtml({
  text,
  locale,
  actionUrl,
  jsonLd,
}: {
  text: string;
  locale: SupportedLocale;
  /**
   * The URL the sending code put on its own line of `text`. Only the first
   * line equal to it becomes the button; unset renders no button.
   */
  actionUrl?: string;
  /**
   * Optional schema.org object embedded as ONE
   * `<script type="application/ld+json">` in `<head>` (the machine-readable
   * shadow of the text — Google's email-markup shape). Unset leaves the
   * output byte-identical to the jsonLd-less render.
   */
  jsonLd?: Record<string, unknown>;
}): string {
  const { paragraphs, footer } = parseMailText(text);
  const blocks: string[] = [];
  let pending: string[] = [];
  let buttonPlaced = false;
  const flush = () => {
    if (pending.length > 0) {
      blocks.push(paragraphHtml(pending));
      pending = [];
    }
  };
  for (const paragraph of paragraphs) {
    for (const line of paragraph.split("\n")) {
      if (!buttonPlaced && actionUrl !== undefined && line === actionUrl) {
        buttonPlaced = true;
        flush();
        blocks.push(buttonBlockHtml(line, locale));
      } else {
        pending.push(line);
      }
    }
    flush();
  }
  return documentHtml(blocks, footer, locale, jsonLd);
}
