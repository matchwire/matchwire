# matchwire brand assets

Use the master SVGs here for the symbol, wordmark and lockup. The career
representative is the person's own connected AI ([product canon](../product-canon.md) §2).
The person and their AI make the judgments. matchwire's LLM never decides
who sees whom. Each person's AI acts within their authorization and the
audit trail attributes every write by a representative AI (ADR-0080).

## Symbol

One period of a square wave joins the peak of the m to the trough of the w.
The pads represent the company's AI and the candidate's AI. The signal carries
structured conditions both ways. A half turn leaves the mark unchanged because
both sides have equal standing. One visible wire conveys transparency. The
open ends leave the final decision to people. The mark works in one color.

## Masters

| File                                                            | Use                                                                                                                                                                                                                                                        |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `matchwire-symbol.svg`                                          | Display cut for 24px and above, stroke 5                                                                                                                                                                                                                   |
| `matchwire-symbol-small.svg`                                    | Below 24px and for favicons, stroke 6.5                                                                                                                                                                                                                    |
| `matchwire-wordmark.svg`                                        | Outlined Sora SemiBold. No font required.                                                                                                                                                                                                                  |
| `matchwire-lockup.svg`                                          | Horizontal monochrome lockup                                                                                                                                                                                                                               |
| `matchwire-lockup-color-light.svg`                              | Light background, symbol `#4a6cf7`, text `#1a1a2e`                                                                                                                                                                                                         |
| `matchwire-lockup-color-dark.svg`                               | Dark background, symbol `#8ba0ff`, text `#ececf4`                                                                                                                                                                                                          |
| `og-image-source.svg`                                           | Self-contained 1200×630 Open Graph card with outlined “Your career, represented.” The tagline already names the category.                                                                                                                                  |
| `og-image-source-ja.svg`                                        | Japanese matchwire.ai card on `#12122a`. The single amber period marks the human decision. The wire-blue line `転職サイトではない、キャリア代理人。` identifies a career representative as distinct from a job board and repeats the site's opening label. |
| `og-image-source-zh-hans.svg` and `og-image-source-zh-hant.svg` | Separate site masters in Noto Sans SC and TC at weight 700. Both follow the Japanese flat paths, four colors and category line.                                                                                                                            |
| `social-preview-source.svg`                                     | GitHub social preview, 1280×640, “Your career, represented.” for open source                                                                                                                                                                               |
| `banner-light.svg` and `banner-dark.svg`                        | README banners with the same outlined English tagline. Each includes its own background (`#fafafa` or `#12122a`) because `<picture>` follows the OS theme, which can differ from GitHub's.                                                                 |

Monochrome versions inherit `currentColor`, including the docs navigation
lockup in `apps/docs/components/matchwire-lockup.tsx`. This covers black and white.

## Usage

- Leave 25% of the symbol height clear on every side. Minimum sizes are
  16px for the symbol and 18px high for the lockup. Use the small cut below 24px.
- Rotate only by 180°. Keep the proportions and pads fixed to preserve symmetry.
  Never distort the mark or add gradients, shadows or outlines.
- Use only ink, wire or white for the logo. Reserve amber for decisions.
- Always write matchwire in lowercase. Use the outlined wordmark as supplied.
  Sora SemiBold (SIL OFL) needs no bundled font. Keep the system stack
  (Hiragino Sans or Noto Sans JP) for Japanese UI and documentation.

## Colors

| Name  | Light     | Dark      | Use                                                                         |
| ----- | --------- | --------- | --------------------------------------------------------------------------- |
| ink   | `#1a1a2e` | `#ececf4` | Text and monochrome logo                                                    |
| paper | `#fafafa` | `#12122a` | Background                                                                  |
| wire  | `#4a6cf7` | `#8ba0ff` | AI and mechanisms, links, primary buttons and symbol                        |
| match | `#ff9e2b` | `#ff9e2b` | Primary actions that enact a person's decision and records of that decision |

The main call to action on a site or page qualifies when the visitor makes
the decision. Never decorate with amber. Use fills, dots and button backgrounds
with ink text. Fine amber text on white gives only about 2.1:1 contrast.
The 2026-07-10 ruling places these colors in the default theme. Keep public
promises about who decides. Colors may change.

### Self-hosted overrides (ADR-0123)

Set `MW_BRAND_WIRE`, `MW_BRAND_WIRE_DARK`, `MW_BRAND_BG` and `MW_BRAND_BG_DARK`
as `#rrggbb` only (see `.env.example`). The server injects these values into
the web UI at runtime. To update static favicons, PWA icons and the Apple
touch icon from the committed defaults, run `pnpm brand` with the same
environment. Operators must check WCAG contrast. Amber stays fixed.

The 2026-07-25 decision as revised on 2026-07-28 keeps these settings
permanently free in AGPL core across tiers. The revision withdrew the plan
to move them to `packages/ee`. There is no white labeling or name or logo
replacement feature.

## Regenerate derived files

Use a 48-unit grid with circular corner fillets of radius 4. The display
and small cuts use strokes 5 and 6.5 and pad radii 3.2 and 4.2 respectively.
Check that each coincides with itself after a half turn.

```sh
pnpm brand   # node scripts/generate-brand-assets.mjs
```

Generate these outputs from the masters. Never edit them by hand.

- `apps/web/public/` holds `favicon.svg`, `favicon.ico`, `apple-touch-icon.png`,
  `og-image.png`, `icon-192.png`, `icon-512.png` and `icon-512-maskable.png`.
  `apps/docs/app/` holds `icon.svg` and `favicon.ico`.
- TSX logos import `brand-geometry.generated.ts` in `apps/web/app/components/`
  or `apps/docs/components/`. Never hand-code the geometry. CI runs `pnpm brand:check`.
- Upload PNGs from `exports/` manually. Use `github-avatar.png` for the
  GitHub organization (G1), `mcp-icon.png` for the MCP registry (R2),
  `oauth-app-icon.png` for Google and Meta OAuth consoles (1024×1024, Meta's
  minimum), and `social-preview.png` for the repository (G2, 1280×640).

On 2026-08-16, sharp's PNG encoding changed both 836-byte ICOs from byte 101
onward. Everything else reproduced exactly. For Open Graph work, restore
only that unrelated drift as shown below. Check for local edits first.

`apps/web/public/og-image.png` is the English card, identical to
`exports/og-image-en.png`.

### Typeset a new Open Graph tagline

The masters contain outlined `<path>` elements. Install HarfBuzz with
`brew install harfbuzz` (`hb-shape` and `hb-subset`, tested on 11.2).
`scripts/typeset-og-tagline.mjs` downloads Google Fonts' Noto Sans JP, SC or TC
variable font (SIL OFL 1.1) via `--font jp|sc|tc` (default `jp`). It pins the
commit and SHA-256, caches in ignored `.cache/brand-fonts/` and names static
instances by font key and master digest. Network access keeps this outside
`pnpm check`.

**First reproduce an existing line within 0.50px maximum absolute error.**
If calibration fails, stop and check the font and layout records. Never
substitute a similar font.

```sh
# Calibrate the Japanese category line (line 8).
node scripts/typeset-og-tagline.mjs --text '転職サイトではない、キャリア代理人。' \
  --size 30 --baseline 516.17 --origin 330 \
  --calibrate 'docs/brand/og-image-source-ja.svg#8'

# Calibrate the Simplified Chinese category line.
node scripts/typeset-og-tagline.mjs --font sc --text '不是求职网站，而是你的职业代理人。' \
  --size 30 --baseline 515.71 --origin 345 \
  --calibrate 'docs/brand/og-image-source-zh-hans.svg#8'

# Set the Japanese tagline about having an AI represent your career.
node scripts/typeset-og-tagline.mjs --text 'あなたのキャリアに、代理人AIを。' \
  --size 44 --baseline 435 --center 600 --amber-last

# Replace lines 5 and 6 with the two output lines. Match line 1's <title> to og.title.
pnpm brand && git checkout -- apps/web/public/favicon.ico apps/docs/app/favicon.ico
```

| Line                   | Font at weight 700 | Size | Baseline | Position                                            |
| ---------------------- | ------------------ | ---- | -------- | --------------------------------------------------- |
| Japanese tagline (5–6) | Noto Sans JP       | 44   | 435      | Center ink at x=600, x=265.49..934.51, width 669.02 |
| Japanese category (8)  | Noto Sans JP       | 30   | 516.17   | Fixed origin x=330                                  |
| zh-Hans tagline        | Noto Sans SC       | 50   | 435      | Center x=600, x=292.08..907.93, width 615.85        |
| zh-Hant tagline        | Noto Sans TC       | 46   | 435      | Center x=600, x=263.58..936.43, width 672.85        |

Fit the ink within x=259..941 (width ≤682, the historical Traditional Chinese
limit). Widths across locales ranged from 582 to 682. Keep the baseline at
435 for consistent spacing and center at x=600 as both Chinese cards do.
Reduce size for longer text. The Japanese example has 15 full-width and
two Latin characters. Size 45 gives width 684.22 and fails.

Change only lines 1, 5 and 6 for ordinary copy updates. Keep lines 2, 3, 4
and 8 (background, symbol, wordmark and category where present) byte-identical.
Keep the final `。` as the only amber `<path fill="#ff9e2b">`, separate
from the text in `<g fill="#ececf4">`.

### Chinese masters

On 2026-08-23 the team chose to reset both taglines. None of five fonts
matched the old fixed 50.00px advances within 0.50px (best error 3.75px).
The category lines calibrated at 0.00px and 0.01px with the fonts above.
Both masters now use nine flat content lines like the Japanese and English
cards. The background, symbol and wordmark came byte for byte from the
Japanese card and each category line from the old Chinese card.

Specify `--font sc` or `--font tc` with `--weight 700 --baseline 435 --center 600 --amber-last`.
Use the table sizes. For new text measure the largest integer size up to 50
that fits. Simplified Chinese fits at 50. Traditional Chinese fails at 47
(x=256.27..943.74, width 687.47).

### Check for stale files

`pnpm brand` records SHA-256 for 12 files in `scripts/brand-og-digests.json`
(master, export and app PNG per locale). `pnpm brand:check` runs in `pnpm check`
and compares files to those hashes to catch missed regeneration. Re-rendering
on Linux x64 could produce false failures because the committed PNGs came
from macOS arm64 and byte equivalence across platforms is unproven.
`scripts/brand-og-ledger.mjs` parses each SVG as XML and requires exactly one
direct `<title>` equal verbatim to that locale's `og.title`.
