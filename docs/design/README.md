# matchwire design guidelines v1

Read these UI rules every session. Write permissions, prohibitions and checklists. Tailwind v4 `@theme` and the UI primitives implement this vocabulary. See [ADR-0097](../decisions/0097-the-design-system-is-code-canonical-tailwind-v4-theme-tokens-selective-shadcn-ui-copy-in-no-storybook-five-enforcement-layers.md).

This guide takes precedence over the [design selection record](direction.md) and [brand guide](../brand/README.md) for UI rules. The brand guide governs logo and symbol use.

[Follow a candidate’s reply through the design system](system.md) to see how colour and keyboard focus work together.

## 1. Principles

1. Only merged code and this guide are authoritative. Use Figma only for exploration (ADR-0097).
2. Give every screen light, spacious cards that people can scan. Keep controls quiet so the data guides the decision.
3. Use the four brand colours and §4 semantic colours. Derive neutrals from translucent ink and paper. A human must approve a change to §4 before adding a hue.
4. Reserve amber and the highest saturation for human decisions (§9).
5. Pair meaningful colour with text and a shape (§12).
6. Submit in-page saves and state changes with a fetcher. Reserve navigation submissions (`<Form>`) and their full-screen progress scrim for page changes or redirects to another destination. Confirm completion with a Toast (§8). Show refusals in a Banner or inline.
   - When `navigate` or `Link` switches views on the same route (`?tab=`, `?page=`, `?logPage=`, `?owner=`), suppress the scrim with `inPageMoveOptions()` or `inPageMoveLinkProps()` in `lib/in-page-move.ts`. Set `aria-busy` on `TabsContent` or `InPageLens` and show inline progress after the delay (§8, D-233, D-238). The members search (`?q=`, `?role=`) navigates this way instead of submitting its form, because the scrim would take the focus and the letters from the person typing (D-478). Leave the scrim in place wherever local feedback is missing.
   - When someone moves or closes `ListDetailPanel` via Esc, Close, `j`/`k`, Previous, Next or a person link on a card, render the destination immediately. Mark the move with `panelHandMoveState()` in `lib/panel-hand-move.ts` to suppress the scrim. Add no wait indicator since the result is visible (D-383).
   - If the router has yet to receive the panel action or a refresh is in flight, a list row link also shows that row immediately. Push the link into history exactly once when the read returns. Leave this move unmarked (D-390).

## 2. Layout

Place routes inside the app shell with header navigation and content. Choose one of the nine page types below for each new route (§13).

**Page frame.** Follow `OrgPageFrame` and `jobs.tsx`. Use `<main className="mx-auto w-full max-w-shell p-6">` (1400px outer limit from `--container-shell`, 24px padding throughout) and always nest `<div className="mx-auto w-full max-w-shell">` inside it. A single layer loses content width to padding. Avoid the old `px-4 py-6 pb-16 lg:px-8`.

Use `max-w-shell` on both sides for every canvas. Align lists, details, decisions, schedules, reports and settings with candidate home, profile and preferences and employer home and company pages. Keep edges fixed across routes. Set columns inside the canvas, including decision rails, fixed list rails and 720px reading columns (`minmax(0,720px)`, `max-w-form`). Never introduce type-specific widths such as 1280/1180/1080. With a fixed 380px rail, widening from 1180 to 1400 gives the working column all the extra space (780 to 1000px).

**Job tabs.** Employers alone have overview `/jobs/:id`, selection `/pipeline`, posting `/brief`, notes for the agent `/tell` and settings `/settings`. Match `/jobs` so the frame and left edge stay fixed. Only the owner and their AI agent read the private note. Exclude it from publication and matching. Give it a 720px reading column with job highlights on the right. In settings put a 220px contents rail to the left of the body. At 980px and below turn it into a chip row. Select with `?panel=` and follow `JOB_SETTINGS_PANELS` order exactly.

**Side rails.** In two columns place the rail on the right for work, lists and detail, on the left for settings. Stick it 20px below the fixed shell bar using the height the bar publishes (§12). Never set a local bar height. Publish only rail height (`lib/page-rail-height.ts`). CSS (`page-rail`, `app.css`) lets rails too tall to fit scroll with the page so the bottom remains reachable. While focus or the pointer stays inside, defer all height updates until both leave so the active control stays in view.

For decisions measure from the top through the bottom of the action box. If the actions cannot fit, scroll normally. If the whole rail fits, stick it all. If only the actions fit, keep them visible and let the rest scroll behind them to the end (`decision-rail`, `app.css`, D-371, D-377, D-380).

**Shell.** Only backgrounds and borders of header and secondary navigation span the viewport. Align contents with `<main>` using `max-w-shell` and 24px padding so the lockup stays aligned with the heading. When the right group (Jump to job, name pill, ≡) runs out of space, truncate the name with … first, eventually leaving only avatar and ▾. In wide layout wrap top navigation only if still necessary (D-303).

| Page type                    | Purpose                                                                                                                                                                                        | Layout                                                                                                                                                                                          |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| List with facets             | Scan a collection and record impressions (ADR-0072). Only candidate job search has search facets, chips and counts (§6). Employers scan the pool or queue without candidate search (ADR-0134). | Sparse cards with limited information and a left facet rail.                                                                                                                                    |
| Detail with actions          | Read one entity and act in place. Apply disclosure gates and masking (§7).                                                                                                                     | Spacious cards with one primary action at top right or end.                                                                                                                                     |
| Decision                     | Finish one decision when a queue card is insufficient. Keep evidence (comparison, history, materials) beside actions using the sticky rules above (§9②).                                       | `DecisionFrame` with `PageHeader` outside the grid, body 2fr and sticky rail `minmax(300px,1fr)`. Put actions first in one column.                                                              |
| Form                         | Enter, edit or confirm, including destructive two-step confirmation and legal gates (ADR-0082).                                                                                                | One column, labels above fields, refusals as form errors (§7).                                                                                                                                  |
| Messaging                    | Read and write threads and inbox (ADR-0069).                                                                                                                                                   | List and thread. Up to 980px show only the list or the selected thread with a back link (D-224). From 981px with selection show Skip to chat only on focus (D-231). Neutral unread badges (§9). |
| Dashboard                    | Combine aggregates, recommendations and numbers. Write only impressions.                                                                                                                       | Stat card grid (§8) and highlights column.                                                                                                                                                      |
| Settings and administration  | Manage organisations, members, templates and permissions with role gates (ADR-0091).                                                                                                           | Tables or row cards with inline actions.                                                                                                                                                        |
| Entrance                     | Receive visitors and handle access outside normal navigation, including the exceptions below.                                                                                                  | `EntranceFrame` with permanent language and theme controls top right, lockup and one centred `max-w-md` column. Emphasise one primary button. No amber definitions or references (grep).        |
| Authentication and utilities | Sign-out, machine output, 404 and similar pages.                                                                                                                                               | One centred card without decoration.                                                                                                                                                            |

Decision pages include decision detail on both sides (recruiters use `/org/decisions/:kind/:ref`, D-126), candidate detail and the candidate-facing job posting. The queue `/decisions` is a list. Open decision content over lists in a `SlideOver` to avoid navigation. On home and `/decisions?tab=match`, View details on a match opens the posting body without actions. Expand opens the posting. During a decision, stack a job reference as a second `SlideOver` so closing it returns to the decision.

Entrance covers anonymous `/`, `/signin`, `/org/signin` and related reset-password, welcome, org-invite and org-signup pages. Include signed-in gates where navigation is unavailable (`/org/onboarding`, `/legal-notice`, `/org/legal-notice`), the optional two-factor setup of candidate onboarding (`/security-setup`, D-089) and the explicit account creation landing `/welcome` (ADR-0161). Connection consent (`/oauth/consent`, `/org/oauth/consent`) uses the same `max-w-md` column at every width. Its card says which app and which account, what the app views and what it does in the person’s place, and nothing else. One `Switch` before its name adds or removes acting, and the approving button names what it grants. “All permissions” opens a `Dialog` over the card, in two columns from `sm`. Keep the full request of a candidate or a hiring team member within one phone screen (D-494). `EntranceFrame` sets its minimum height with `min-h-dvh` so that a mobile browser’s toolbar does not cover the content.

Pages that open without a session, including the public job list and job pages, link to the operator’s configured policies at the end of their content. An edition module can put one link of its own at the end of that row (D-475).

**Density.** Use 15px body text at 1.7 line height and 20–24px card padding. Radii are 14–18px on cards, 5–6px on inputs and small elements, 999px (full) on chips and pills.

**Page headings.** Use `PageHeader` (`ui/page-header.tsx`). On the left put breadcrumbs only from depth two (`meta`, `fg-muted`, `<nav aria-label={t("ui.breadcrumbs")}>`), a bold `page` title and an optional one-sentence description. Reserve one far-right slot for a page-specific primary action such as a parameterised link that `components/shell/navigation.ts` cannot express. Never duplicate shell links.

Keep sign-out in the shell context menu. Rule 8 of `design:check` rejects `action="/signout"` and `action="/org/signout"` outside it except on shell-free pages: a quiet exit at the foot of `/org/onboarding` and `/security-setup`, one to decline revised terms at `/legal-notice` and `/org/legal-notice`, and one at `/welcome` for anyone who does not recognise the account (ADR-0161).

Use `JobTabsHead` instead on all five job tabs (h1, one state chip and tab rail). Omit breadcrumbs and description because tabs identify location. Use `surface` for the shell header with a `wire-tint` pill for selected primary navigation and `surface-2` for secondary navigation. Each page renders its sole `<main>`. The shell renders none.

## 3. Tokens

Update this table before renaming tokens. Tailwind v4 `@theme` implements these values.

| Token              | light                  | dark                    | Use                                                                                                                                                       |
| ------------------ | ---------------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bg`               | `#fafafa`              | `#12122a`               | Page background (paper)                                                                                                                                   |
| `fg`               | `#1a1a2e`              | `#ececf4`               | Body text (ink)                                                                                                                                           |
| `fg-muted`         | `#4f4f68`              | `#a9a9c4`               | Secondary text                                                                                                                                            |
| `fg-faint`         | `#6b6b83`              | `#8f8fb0`               | Fine print, counts and legends on bg or surface only (§4)                                                                                                 |
| `surface`          | `#ffffff`              | `#191938`               | Cards                                                                                                                                                     |
| `surface-2`        | `#f2f2f6`              | `#1f1f44`               | Secondary surfaces, rails and navigation bars                                                                                                             |
| `border`           | `rgba(26,26,46,.14)`   | `rgba(236,236,244,.16)` | Standard border                                                                                                                                           |
| `border-soft`      | `rgba(26,26,46,.08)`   | `rgba(236,236,244,.09)` | Subtle borders and dividers                                                                                                                               |
| `wire`             | `#4a6cf7`              | `#8ba0ff`               | Shapes, borders and large text only (bold ≥22px or regular ≥24px)                                                                                         |
| `wire-text`        | `#3251d2`              | `#95a8ff`               | Small text and links                                                                                                                                      |
| `wire-solid`       | `#3b5ce8`              | `#8ba0ff`               | Solid button fill                                                                                                                                         |
| `wire-on-solid`    | `#ffffff`              | `#12122a`               | Solid button text                                                                                                                                         |
| `wire-tint`        | `rgba(74,108,247,.10)` | `rgba(139,160,255,.14)` | Tier 1 chips and selection (§5)                                                                                                                           |
| `wire-tint-strong` | `rgba(74,108,247,.17)` | `rgba(139,160,255,.22)` | Strong selection and hover                                                                                                                                |
| `ink-tint`         | `rgba(26,26,46,.06)`   | `rgba(236,236,244,.07)` | Tier 2 chips and neutral surfaces                                                                                                                         |
| `past-wash`        | `rgba(26,26,46,.07)`   | `rgba(0,0,0,.35)`       | Dim past calendar areas with ink in light mode and black in dark mode. Avoid grayscale that turns navy ochre. Use hatching to distinguish imminent slots. |
| `amber`            | `#ff9e2b`              | `#ff9e2b`               | Only the three uses in §9                                                                                                                                 |
| `amber-tint`       | `rgba(255,158,43,.16)` | `rgba(255,158,43,.18)`  | Recorded decision badge (§9)                                                                                                                              |
| `error-text`       | `#b0303c`              | `#f2919c`               | Error text and icons (§4)                                                                                                                                 |
| `error-tint`       | `rgba(176,48,60,.10)`  | `rgba(242,145,156,.14)` | Error background (§4)                                                                                                                                     |
| `success-text`     | `#1a7047`              | `#7fd6a4`               | Success text and icons (§4)                                                                                                                               |
| `success-tint`     | `rgba(26,112,71,.10)`  | `rgba(127,214,164,.14)` | Success background (§4)                                                                                                                                   |
| `star`             | `#d9a400`              | `#f2c94c`               | Only the private interest star uses `text-star`. Keep adjacent text `text-fg`. A star records interest, outside amber decisions (D-153).                  |

Use wire-text for links and smaller text. Reserve wire for shapes, borders and large headings or numbers meeting §12. On paper light wire fails 4.5 (§4). In dark mode keep #95a8ff for smaller text and #8ba0ff for graphics.

## 4. Semantic colours and contrast

The only hues added to the four brand colours are muted crimson for errors and green for success (ADR-0097). Measure AA in both modes. Always provide text and a shape. Put matching `*-text` and an icon or shape on each semantic `*-tint`.

- Use error for typed refusals, form errors and buttons confirming or executing destructive actions. Stay near 355°, clear of orange-red and amber (35°). Use success to confirm completion or agreement.
- Never use these for decoration, chart colours, permanent chip fills or routine attention. Recorded decisions follow §9.
- Use `fg-faint` only on `bg` and `surface` (D-200). A single tint leaves little or no margin in light mode. Use `fg-muted`, `fg` or matching `*-text` on tinted rows including selection and hover, ink badges and success chips.
- The calendar alone uses a 2px crimson line for the current instant. It marks a fact without text, decoration or alert. It has no text pair. Add no other crimson lines.
- Avoid decorative gradients and blurred colour patches. Use patterns only with a matching sample and words in a legend, as for diagonal stripes on imminent appointments.
- Follow §9 for decision records, funnel marks, primary decision actions and proposed appointments. Keep queue counts and navigation neutral. A selected navigation item puts `ink-tint` over `wire-tint`, so use `fg-muted` (D-200).

Record every new WCAG pair here. Read layers from left (top) to right (base), composite from the base up in sRGB without rounding channels and compare unrounded contrast with 4.5 for body text or 3 for large text. Round only for display (8-bit background hex and two decimal places for ratios). A passing ratio grants no exception to token rules. Historical samples are for comparison only.

| Mode  | Foreground    | Background                   | Resolved background | Ratio   | Use                  |
| ----- | ------------- | ---------------------------- | ------------------- | ------- | -------------------- |
| light | fg            | bg                           | #fafafa             | 16.34:1 | Body                 |
| light | fg            | surface                      | #ffffff             | 17.06:1 | Body                 |
| light | fg-muted      | bg                           | #fafafa             | 7.59:1  | Body                 |
| light | fg-muted      | surface                      | #ffffff             | 7.92:1  | Body                 |
| light | fg-faint      | bg                           | #fafafa             | 4.96:1  | Body                 |
| light | fg-faint      | surface                      | #ffffff             | 5.18:1  | Body                 |
| light | wire-text     | bg                           | #fafafa             | 6.20:1  | Body                 |
| light | wire-text     | surface                      | #ffffff             | 6.48:1  | Body                 |
| light | error-text    | bg                           | #fafafa             | 6.03:1  | Body                 |
| light | error-text    | surface                      | #ffffff             | 6.30:1  | Body                 |
| light | success-text  | bg                           | #fafafa             | 5.83:1  | Body                 |
| light | success-text  | surface                      | #ffffff             | 6.08:1  | Body                 |
| light | wire-text     | wire-tint+surface            | #edf0fe             | 5.71:1  | Body                 |
| light | wire-on-solid | wire-solid                   | #3b5ce8             | 5.41:1  | Body                 |
| light | bg            | fg                           | #1a1a2e             | 16.34:1 | Historical selection |
| light | fg            | amber-tint+surface           | #ffefdd             | 15.19:1 | Body                 |
| light | wire-text     | rgba(74,108,247,.14)+surface | #e6eafe             | 5.43:1  | Historical tint      |
| light | wire          | bg                           | #fafafa             | 4.21:1  | Large text only      |
| light | amber         | bg                           | #fafafa             | 1.98:1  | Prohibited text      |
| light | #ffffff       | error-text                   | #b0303c             | 6.30:1  | Body                 |
| light | #ffffff       | success-text                 | #1a7047             | 6.08:1  | Body                 |
| light | error-text    | error-tint+bg                | #f3e6e7             | 5.17:1  | Body                 |
| light | success-text  | success-tint+bg              | #e4ece8             | 5.06:1  | Body                 |
| light | fg-muted      | ink-tint+wire-tint+surface   | #e0e3f2             | 6.22:1  | Body                 |
| light | fg-muted      | ink-tint+surface             | #f1f1f2             | 7.04:1  | Body                 |
| light | fg-muted      | ink-tint+surface-2           | #e5e5ea             | 6.31:1  | Body                 |
| light | fg-muted      | success-tint+surface         | #e8f1ed             | 6.87:1  | Body                 |
| light | fg-muted      | wire-tint+bg                 | #e8ecfa             | 6.71:1  | Body                 |
| light | fg-muted      | ink-tint+bg                  | #ededee             | 6.75:1  | Body                 |
| light | fg-muted      | wire-tint+surface            | #edf0fe             | 6.99:1  | Body                 |
| light | fg-muted      | wire-tint+surface-2          | #e1e5f6             | 6.30:1  | Body                 |
| dark  | fg            | bg                           | #12122a             | 15.60:1 | Body                 |
| dark  | fg            | surface                      | #191938             | 14.44:1 | Body                 |
| dark  | fg-muted      | bg                           | #12122a             | 7.99:1  | Body                 |
| dark  | fg-muted      | surface                      | #191938             | 7.40:1  | Body                 |
| dark  | fg-faint      | bg                           | #12122a             | 5.87:1  | Body                 |
| dark  | fg-faint      | surface                      | #191938             | 5.43:1  | Body                 |
| dark  | wire-text     | bg                           | #12122a             | 8.14:1  | Body                 |
| dark  | wire-text     | surface                      | #191938             | 7.53:1  | Body                 |
| dark  | error-text    | bg                           | #12122a             | 8.12:1  | Body                 |
| dark  | error-text    | surface                      | #191938             | 7.52:1  | Body                 |
| dark  | success-text  | bg                           | #12122a             | 10.52:1 | Body                 |
| dark  | success-text  | surface                      | #191938             | 9.74:1  | Body                 |
| dark  | wire-text     | wire-tint+surface            | #292c54             | 5.90:1  | Body                 |
| dark  | wire-on-solid | wire-solid                   | #8ba0ff             | 7.48:1  | Body                 |
| dark  | bg            | fg                           | #ececf4             | 15.60:1 | Historical selection |
| dark  | fg            | amber-tint+bg                | #3d2b2a             | 11.32:1 | Body                 |
| dark  | fg            | #17173a                      | #17173a             | 14.65:1 | Historical surface   |
| dark  | amber         | bg                           | #12122a             | 8.88:1  | Dot or border only   |
| dark  | error-text    | error-tint+bg                | #31243a             | 6.45:1  | Body                 |
| dark  | success-text  | success-tint+bg              | #212d3b             | 7.98:1  | Body                 |
| dark  | fg-muted      | ink-tint+wire-tint+surface   | #37395f             | 4.78:1  | Body                 |
| dark  | fg-muted      | ink-tint+surface             | #282845             | 6.21:1  | Body                 |
| dark  | fg-muted      | ink-tint+surface-2           | #2d2d50             | 5.69:1  | Body                 |
| dark  | fg-muted      | success-tint+surface         | #273347             | 5.52:1  | Body                 |
| dark  | fg-muted      | wire-tint+bg                 | #232648             | 6.36:1  | Body                 |
| dark  | fg-muted      | ink-tint+bg                  | #212138             | 6.82:1  | Body                 |
| dark  | fg-muted      | wire-tint+surface            | #292c54             | 5.80:1  | Body                 |
| dark  | fg-muted      | wire-tint+surface-2          | #2e315e             | 5.33:1  | Body                 |

The error and success tints use `bg` as the sample base. Both also pass on `surface`. The eight `fg-muted` stacks per mode include badges on selected navigation items and counts on selected settings tabs (`wire-tint+surface-2`, D-206). See `apps/web/app/design-accessibility-contract.test.ts` for both the passing pairs and `fg-faint` failures (D-200).

## 5. State chips

Use the labels for the active language from `apps/web/app/components/candidacy-labels.ts` (ADR-0089). Distinguish states with text and shape. Colour reinforces them.

| `CandidacyState`   | English label     | Treatment    | Marker    |
| ------------------ | ----------------- | ------------ | --------- |
| `applied`          | Selection started | Neutral      | ○ outline |
| `screening_passed` | Screening passed  | Neutral      | ○ outline |
| `interviewing`     | Interviewing      | Neutral      | ○ outline |
| `offered`          | Offered           | Highlight    | ● wire    |
| `accepted`         | Accepted          | Record       | ● amber   |
| `converted`        | Hired             | Highlight    | ● wire    |
| `withdrawn`        | Withdrawn         | Quiet ending | None      |
| `declined`         | Passed            | Quiet ending | None      |

- Neutral uses `fg` on `ink-tint`, highlight uses `wire-text` on `wire-tint`, record uses `fg` on `amber-tint` with an `amber` border. Quiet endings have `fg-muted`, `border-soft` and no fill.
- Show the five ACTIVE funnel stages in order `applied` → `screening_passed` → `interviewing` → `offered` → `accepted`. Keep numbers and labels neutral. Only the last dot is amber (§9①).
- Tier 1 opportunity attributes (intent, desired salary) use highlight, the saturation ceiling for fills. Tier 2 general attributes (skills) use neutral.
- Take intent bands, verification, disclosure and other labels from their modules (§11). Assign each new state to one of the four treatments before implementation.
- Animate only work in progress (`Skeleton` awaiting data, `Spinner` sending, navigation feedback). Never pulse or blink static or permanent states. Add no dots or pills solely to signal inactivity. The markers above distinguish states.

## 6. Counts

Keep all three forms neutral. Use `fg-faint` on paper or `surface`, `fg-muted` on tints including `ink-tint` navigation badges (§4, D-200). Never use amber (§9).

1. Show the static distribution beside each facet option as `Label (N)`.
2. While someone edits filters, float a live pill with the resulting total only where SQL can count it, such as candidates matching a job’s structured criteria. Exclude free text leading to top-k results. Wait for the ADR-0100 loader migration on `/search`. Omit counts from candidate preference editing since near-zero inventory discourages entry.
3. In filter and browse headers show the number of matching candidates or jobs before applying display caps. RAG top-k has no total. Show the number displayed in the same position and colour, as in “Showing top 10 jobs”. At zero, show the zero count so readers can adjust their filters and use `EmptyState` to suggest a next step.

Match `recordImpressions` exactly to displayed results (ADR-0072). Totals and live counts are aggregates and generate no impressions.

## 7. Masking

For values behind disclosure gates (ADR-0067), give a placeholder, a short reason and any disclosure condition.

- Use “Anonymous candidate” for names and “Private” for values. Never use symbols such as `***` alone.
- Name the private fields and state when they become visible. For example, “Name, title, and summary are private. They are disclosed as the selection progresses, at the stage the person has set.”
- Preserve stable typed refusals at the enforcement point. Map them to copy through label modules such as `APPLICATION_REFUSAL_LABELS`. Add no information about internal reasons or whether anything exists.
- Show an inline form error. Never return 500 for a refusal.

## 8. Components

Use these reserved names. Finalise APIs at implementation.

### Chips and summaries

- **`CloseButton`** is the single close control in `Dialog`, `Sheet` and `Toast`. Use `Button variant="ghost" size="sm"` (Button owns `.coarse-hit-height`), `CloseIcon` and visible `common:ui.close` (“× Close”). The visible word alone names it. Omit `aria-label`. Callers supply `data-testid`, colour and placement (D-237).
- **`Chip`** uses §5 attribute tiers. Supply `onRemove` and `removeLabel` to append `ChipRemoveButton` with glyph and visible `common:ui.remove` (“× Remove”). The accessible name “Remove {name}” includes the word. Apply `.coarse-hit-target` to the control itself for 44×44 on coarse pointers. Grow the chip to 44 and separate rows with gap. On fine pointers use height 16 and word width (D-209, D-234). Search conditions (`search-chip-remove-*`) and profile skills (`skills-remove-*`) style their own pills and use `ChipRemoveButton` directly (D-237). Keep the fixed remove label `shrink-0 whitespace-nowrap`. Wrap the skill row so tag and remove control move together below the name when necessary (D-351). Removable chips wrap long names fully inside, keeping Remove at its natural width on the right without caller `wrap`. Apply the same to condition pills (D-355).
- **`StateChip`** follows the §5 text and shape table.
- **`VerificationBadge`** uses `verification-labels` for verified, needs review and self-reported. Only verified with method and date is an `ExplainChip` button revealing both. Others are static and outside Tab order (D-327).
- **`StatCard`** pairs a label and large number with optional deadline or denominator on `/report`.
- **`FunnelStrip`** shows stages across the selection funnel with labels, numbers and notes. Reserve amber for the decision stage.
- **`FilterPill`** shows an applied filter on `wire-tint` with “× Remove”. Customise only the colour of `ChipRemoveButton`. Name it “Remove this filter” and provide 44×44 on coarse pointers (D-209, D-234).
- **`LiveCountPill`** floats during editing (§6.2). **`MaskedField`** pairs placeholder and reason (§7).
- **`EmptyState`** explains zero results or missing setup and offers a next step. Inside cards and dialogs suppress the dashed border with `frame={false}` (D-469). Optional `visual` takes only decorative aria-hidden glyphs using existing tokens. Words carry the meaning.

### Banner and failures

Show typed refusals, form errors and success confirmations inline in `Banner` with an icon or marker (§4). Use `RouteErrorContent` for full-page route errors and the same `ErrorFace` for inline absence or denied access (D-201).

Catch failed action and fetcher writes in route `clientAction`. Preserve input and offer retry beside an inline Banner. Apply to every `action` route and justify exceptions in `write-transport-coverage.test.ts` (D-248). For 413 preserve input the same way but show `common:error.sendTooLarge` and omit retry. Reduce the payload and use the original submit button. Reserve route `ErrorBoundary` for failed page navigation reads and definitive thrown server 4xx responses other than 413.

Catch interrupted component reads in the destination `clientLoader` (`guardRead`). Keep the page, open container and input. Replace No matches in suggestions with one `common:error.readFailed` line. Where content is missing in a dialog or tab, use `ReadFailedBanner` (one Banner with that line and one Reload action, as in Jump to job).

- In settings on either side replace `Skeleton` on initial failure. After a refresh keep content and show the banner above. Stick it to the top of the tab area from viewport height 30rem, otherwise scroll it with content (D-334).
- Keep list panels open. Replace the body with the banner without progress and keep header navigation. On refresh retain content and place the banner directly below the sticky header in its persistent notice area. Put action refusals and interrupted sends there too. Clear on moving to another person or closing. Ignore adjacent prefetch failures across candidate, decision and matched job panels (D-319).
- In decision card conversation and scheduling panels replace messages or calendar without progress or missing-chat copy. On refresh retain data and use the header notice area (D-334). Fail silently while closed and reload once on reopening. Apply the same to the proposal job picker. Replace rows without loading copy, then retain rows and checks under the banner on refresh failure.
- In the job reference panel replace content without progress or missing-job copy. Ignore prefetch and closed failures and retry once on opening. Silently retain existing content on refresh failure because the panel is read-only.
- In assessment details show the banner below the title in place of content without loading copy. After requesting a résumé retain content and use the header notice area on failure (D-334). Release the read on close. Changing only `?open=` refreshes neither top navigation nor page.
- For posting editor counts use the same line and retry in place without red. Ignore occupation suggestion and preference recount failures.
- For external availability events use the connection slot without a banner. Report inability to load Google events with retry. Discard even partial weeks. Silently retain an already displayed week on refresh failure. Report disconnected Google calendars without an action for expired grants (D-445). The decision schedule’s three-day table uses the same toolbar slot only for these two messages. Omit it on complete success or absent connections. Never announce connected or unconnected (D-447).
- For proposal checks use a neutral note with no action explaining that the candidate’s availability could not be checked and the proposal may proceed. Announce in a persistent `role="status"` in the same position. Silently retain an existing answer for the same time on refresh failure.
- Ignore failed automatic reads every 15 seconds on match card pages or every 5 seconds during document or import processing on profile, company and posting pages. Preserve page, overlays and inputs until the next tick. For simultaneous reads with content already visible (job picker, conversation, scheduling, list panels, settings, posting counts and suggestions), retain content including the count for unchanged criteria. Leave existing banners untouched. Still report empty initial reads and requested reads (open, reload or post-action). All current components and timers are covered. Register additions with their issue in `read-transport-coverage.test.ts` (D-295).

### Controls and cards

- **`Button`** offers solid, outline, ghost and danger. Only `intent="human-decision"` permits amber (§9). Only `ButtonLink` (`Link` plus `buttonVariants`) gives links this appearance. Never hand-style `<a>`. Match adjacent inputs, selects and suggestion fields. Body rows take `size="control"` (fine 41.5, `min-h-control-body`), compact rows `size="control-compact"` (38.95, `min-h-control`). These are minima. Grow downward when text wraps. Both use `text-meta` and 44 on coarse pointers (D-342).
- **`Field`** groups label, control, hint and inline error (§7). Keep identified hints and errors outside `<label>`. Reference both via `aria-describedby` and set `aria-invalid` on error. For radio and checkbox groups reference from the `RadioGroup` fieldset and omit `aria-invalid` because group disallows it. Use one visible “Required” as a separate word inside label or legend (“Job title Required”). Omit both `aria-required` and native `required` (D-215).
- **`FormErrorSummary`** receives focus at the form top on save, create or publish failure (`Banner variant="error"`, `role="alert"`, `tabIndex=-1`, wire ring). Use `common:form.errorSummaryHeading` for the count, as in “2 fields need a correction”, and link every field name and message including inline errors. Avoid jumping directly to the first invalid field. Give single-sentence refusals the same focusable box (D-215).
- **`Input` and `Textarea`** use tokens and an `invalid` error border. Set `.coarse-hit-target` on the field for at least 44 on coarse pointers and `h-control` on fine (41.5 or compact 38.9, D-211). Use only these two heights. Calendar slot cards and imminent appointment fields use compact (D-349). Match adjacent buttons and selects to fields (D-342).
- **`Select`** keeps native behaviour with `appearance-none`, custom arrow and Input heights. Beside a body input give compact selects `rowHeight="body"` (41.5 with `text-meta`, D-342). Wrap the full selected option and grow downward from the shared minimum only when necessary. Reserve fixed-height `oneLine` for year and month selects sized to their longest option (D-332, D-381, D-328). Put `.coarse-hit-target` on the select for at least 44 coarse and keep the arrow vertically centred (D-211).
- **`Checkbox` and `Radio`** group under `RadioGroup`. Keep inputs 16×16 inside clickable labels (`.coarse-hit-target`, 44×44 coarse). Wrap standalone `aria-label` checkboxes in a textless label (`<testid>-target`, D-207).
- **`Switch`** uses `role="switch"`, `aria-checked`, knob position and track (`wire-solid` on, `ink-tint` off). Respect reduced motion and §12 rings. Centre the 36×20 track inside a textless internal `htmlFor` label (44×44 coarse, D-064). For instant saves only the pressed switch receives both `busy` and `disabled`. Dim it and retain focus with `aria-disabled="true"` and `aria-busy="true"` without native `disabled`. Discard presses through the shared Button handler and move the knob only after success (D-397). For form submission supply `name` to render a native checkbox with `role="switch"`. Derive the same visuals from checked state so toggling and submission work without JavaScript. Send `on` under `name` only when checked, as for also using an SMS number for contact.
- **`Card`** uses surface, radius-card, no shadow and padding md 20 or lg 24. `CardTitle` takes `as` (default `h2` below `PageHeader` or `JobTabsHead` h1). Use the next level under h3 or deeper, such as `h4`, and `h1` for the sole heading in `EntranceFrame`. Keep card-title styling (§10) across levels.

Avoid nested rounded boxes with their own background or border inside cards and dialogs. Treat `SlideOver` as page space where ordinary cards follow this rule. Separate with space, dividers and typography. Follow D-469 for list rows. Exclude inputs, buttons, chips, `Banner`, masked fields, `Confirm`, message bubbles, click-to-copy values, import and rewrite draft rows, input illustrations and option tiles. Retain approved boxes for individual company facts and open profile forms (D-159), terms consent rows and bars (D-085). Classify other boxes the same way before changing them (D-468, D-471, D-473).

### Navigation and references

- **`Meter`** clamps a wire bar to 0..100. Pass through a variable without arbitrary values.
- **`Table`** supports scanning, row selection and `BulkActionBar`.
- **`Tabs`** uses Radix with counts and controlled URL support. When a `?tab=` change reruns a loader, use `navigate(href, inPageMoveOptions())` to suppress the scrim. Update `Tabs value` immediately. Put `aria-busy` and the delayed `Spinner` overlay (`tab-pending`) on the one rendered `TabsContent`. Keep `TabsList` and triggers free of `disabled` and `aria-busy` on both decision views (D-233).
- Share `UNDERLINE_TAB_*` in `ui/tabs.tsx` for the list frame, trigger metrics and selected appearance across all underlined tabs including `JobTabsHead`. Default to `manual` activation (D-252). Arrow, Tab or VoiceOver cursor focus leaves selection unchanged. Enter, Space or click selects. Override with `activationMode="automatic"`. Apply `.coarse-hit-target` through shared constants on both `TabsTrigger` variants, `LinkTab` and `JobTabsHead` for 44 high coarse triggers with unchanged fine dimensions (D-207).
- **`LinkTabs`** in `ui/tabs.tsx` is mandatory for same-route `?tab=` links without `TabsContent`. Radix would set `aria-controls` to missing IDs (axe `aria-valid-attr-value`). Use `<nav aria-label>` with `LinkTab` (React Router `Link`, `aria-current="page"`, matching `data-state`, faint `count`). Move between links with Tab as in `JobTabsHead`. For loader reruns give each link `{...inPageMoveLinkProps()}` and wrap range, list and pager or their empty replacement in one `InPageLens` (`components/in-page-lens.tsx`) below the links. Use `aria-busy` and delayed `InPagePending` (`tab-pending`, shared with `TabsContent`). Include `useInPageTabMove`’s `pendingTab` in `current` so the underline moves instantly for jobs, messages and assessment request pills (D-238).
- **`JobTabsHead`** (`components/job-tabs-head.tsx`) contains the job name as `page` h1, one status chip from the list’s `jobsTabOfRow` logic (published, draft, closed or filled) and five links in `<nav aria-label>`. Separate routes take `aria-current="page"`, matching `data-state` and `UNDERLINE_TAB_*` without a Radix `tablist`.
- **`Pagination`** uses numbered internal links for offsets. Above the list use `PaginationRange` from the same module (“{from}–{to} of {total}”, `common:pager.range`, absent at zero). Put the pager below. Apply to candidate pages, employer jobs, decisions, members, pending invitations, ended selections, messages, assessment requests and anonymous public jobs (D-155, D-180, D-181, D-182, D-183). With `TabsContent` or `InPageLens`, set `inPageMove` on numbered links to use container `aria-busy` without scrim (four decision lists, jobs, messages and assessment requests, D-238). Preserve scroll behaviour. Main lists return to the top. Keep `preventScrollReset` separate.
- **`StarMark`** is a private interest `Button ghost sm` (“☆ Save” or “★ Unsave”, D-153). Give only the star `text-star` and words `text-fg`. Align right in the job title row on search cards, postings (`PageHeader` actions) and match cards. Name the next action without `aria-pressed`. Explain privacy in a tooltip and sr-only `job.starNote`. Toggle immediately through writes and revalidation. Once settled, write the final visible state once only if different from the record. Use only `aria-busy` during writes without disabling or spinning (D-388).
- **`PageHeader`** follows §2. Keep `title` to h1 text alone. Place chips, counts and notes in sibling `titleAside` on the same row as in `JobTabsHead`. Give breadcrumb links 44×44 coarse targets (`STANDALONE_LINK_CLASSES`, D-212).
- **`PersonChip`** shows a 20px avatar and full display name without an honorific in owner columns and recipient rows. Keep static. Wrap names without ellipsis. Only table row headings stay on one line (D-310).
- **`RefChip`** (`PersonRefChip` or `JobRefChip`) opens full person details or a job reference in a SlideOver from a decision heading. Use a transparent `<button>` with `aria-label` “Open {name}'s details” or “Open the details of {title}”, wire hover and focus-visible ring. Draw the rounded bordered pill on the inner `<span>`. Match the pill on fine pointers and provide 44×44 coarse targets (D-207).

### Dialog, Sheet and SlideOver

**`Dialog`** centres confirmations and details with Radix focus trapping, Esc and overlay dismissal. All modals use `CloseButton` (“× Close”, `dialog-close`) at `top-3 right-3` (44×44 coarse at `pointer-coarse:top-2 right-2`, D-207, D-237). Reserve `pr-28` on `DialogTitle` itself for the control, offset and 8px even without `DialogHeader`. Limit default dialogs to `max-h-svh`. Scroll the entire card internally with `overflow-y-auto` including title and close, both visible initially. Leave fitting cards and scrollbars unchanged (D-283). On dismissal restore focus to `Trigger` or, if absent, the element focused on opening. Apply also to Sheet and SlideOver (§12, D-361).

Reserve `variant="wide"` for settings on both sides (`settings-modal-shell.tsx`). Use full screen below sm and 896px by fixed `min(44rem,100svh-5rem)` from sm. Leave the shell unpadded. Callers render header, left rail (`surface-2`, selected `wire-tint` pill) and scrolling panels. Keep `ReadFailedBanner` first in the scrolling `TabsContent` with surface background. From 30rem viewport height use `sticky z-10` and reserve the measured sticky height for focus targets in `settings-tab-area`. Only `settings-tab-notice` in `app.css` controls the layout (D-334). From sm, clicking the margin closes like Close or Esc. Inside clicks and presses starting inside and ending outside leave it open (D-292).

**`Sheet`** is a `max-w-sm` edge drawer for mobile navigation only. Use the same CloseButton placement and anchor (`sheet-close`) and `pr-24` on `SheetTitle` (D-237).

**`SlideOver`** stacks work panels on the right. Default to `max-w-2xl` from `md`. Below `md` keep the panel and fill the screen without navigation. Control open via props. Callers wire URLs. Esc removes one layer from the top. Show fetcher read progress only beyond the delay budget. Navigation has a separate 150ms scrim delay. While reads run, `ListDetailPanel` navigation and close immediately show the new subject and position or closed state. Let the URL catch up after the read without a scrim (D-383).

- Give the sticky header two outlined text controls at the right, optional Expand (`expandHref` to the same subject’s page in the same tab) and Close. Never use an icon alone. Until the name arrives show the opened type as heading. Keep a red `Banner` for existing content in the last sticky `notice` row (D-319).
- Measure the band itself. From 35rem (560px, including a 575px band in `max-w-xl`) put content left and buttons top right. Below that, right-align buttons above a full-width name and Previous/Next row. Omit `panel-band` summary because the first card contains the facts. Both tab orders run Expand, Close, Previous, Next (D-293).
- Below 30rem panel height (480px, landscape phones or 400% zoom), stick only buttons, position, Previous/Next (`actions`) and notice. Fit controls on one row or put buttons above. Scroll the name (`children`) immediately below and omit summary. Keep one document order of buttons, `actions`, `notice`, name. Only `slide-over-band*` in `app.css` changes layout (D-329).
- Below both 15.5rem height (248px) and 35rem sticky width (1280×720 at 400%, or 320×180), panels with position and navigation stick only Previous/Next left, Close right and notice. Scroll position left and Expand right just below the name. Give both two slots, in the sticky box and after the name. CSS shows only one each. Pass `position` separately. Tab through Close, Previous, Next, Expand (D-385).
- Reserve exactly the sticky height measured by `SlideOverHeader` for destinations reached by keyboard, typing or script. Avoid caller `scroll-mt-*` offsets (D-336).

### Menus and disclosure

**`DropdownMenu`** uses Radix for shell context and row or card actions. Keep primary navigation separate. Put frequent theme and language switches directly inside the menu only. Reserve avatar, notifications, connections, password, export and deletion for settings.

- For two-step confirmation use unstyled `DropdownMenuItemSlot` for confirm and cancel so arrows reach both. Focus Cancel first as in Confirm. Reference the note from confirm with `aria-describedby`. Menus consume Tab. Use arrows, Home/End and Enter/Space (D-204). Ignore Enter and Space repeats from opening until a fresh press selects the first item. Handle locally in `ui/dropdown-menu.tsx` without `ui/press-repeats.ts` (D-416).
- Trigger row actions with “⋯ Actions” (`Button ghost sm`, accessible name “Actions for {name}”, D-234). Always show text. Cap dimensions centrally at Radix’s measured available width and height. Callers never widen the menu. Keep intrinsic width when smaller.
- In the candidate room use one full-width Add to pool trigger with a down arrow on the right under “On hand”. The visible label names it. Show destinations only on opening and add on selecting a pool. Only this list matches trigger width with the shared minimum. Wrap user names fully (D-379). In the account menu wrap name, email and organisation only at maximum width without truncation (D-312).

**`ThemePill`** matches `LocaleSwitcher` in `EntranceFrame` and `PublicChrome` with a line icon, current theme and ▾. Name it “Theme: {mode}” (`shell:theme.pillLabel`). Open the shell’s three-option `ThemeSegment`. Use the root loader cookie via `InitialThemeContext` for first paint matching SSR (D-234, D-467).

**`Popover`** anchors a non-modal surface including small forms such as reason pickers. Esc or outside click dismisses and returns focus to the trigger.

**`ExplainChip`** opens one explanatory sentence in a Popover on touch, click, Enter or Space. Hover and focus alone do nothing. Keep focus on the chip throughout and after Esc. Outside press also dismisses. Use the RefChip button wrapper without extra text (44×44 coarse, intrinsic fine, D-207), `shrink-0` in rows (D-351). Use for provenance and `VerificationBadge`. Keep unexplained labels plain `span`. Avoid hover/focus-only `Tooltip` because touch cannot reach it (D-327).

**`Disclosure`** replaces raw `<details>` and manual `aria-expanded`. The label and rotating chevron trigger wires `aria-expanded` and `aria-controls`. Control open for URL state. Default triggers without `asChild` own `.coarse-hit-target` at 44 high coarse and `p-0` text size fine (D-208). To retain closed content use `forceMount` on `DisclosureContent` and caller CSS. Keep `role="alert"` in `SlideOverHeader` notices out of `display: none` even closed (D-358).

**`Confirm`** toggles idle and armed inline. On arming focus Cancel first. Esc or Cancel returns to the trigger. Use D-245 timing for both. Name `role="alertdialog"` with the question or render a plain strip without one (D-246). Child Button variant controls colour. At the right of `min-w-0 flex-1` list text put the armed strip on a full next row (`className="w-full"`) without squeezing text. For tables use CSS grid with `contents` on `thead` and `tbody`, subgrid rows and the fourth cell spanning the next row without shrinking names or dates (D-190).

**`ConfirmPopover`** handles irreversible actions without moving layout through a portalled Popover. Prefer Confirm where space allows. Children supply second-step form and confirmation with Button variant colour. Cancel and Esc restore trigger focus. Outside click only closes. Pass trigger text (“Pass” or “Delete”) as required `label` for `aria-label` on `role="dialog"`.

**`OtpInput`** takes six single digits, advances automatically, goes back on Backspace from an empty slot and distributes six pasted digits. Parent owns one digit string. Label each “Verification code digit {n}” via `aria-label` and set `autocomplete="one-time-code"` only on the first (D-024). Supplying `name` gives every field that name so without JavaScript six native fields submit in order for `joinedOtpCode` on login confirmation and SMS setup. Coarse height 44 (`.coarse-hit-height` only) retains width 36 and gap 6 (D-230).

### Inline progress

**`Skeleton`** previews missing data with neutral `ink-tint` rectangles to avoid blank frames, as in settings tabs. Pulse minimally and stop for `prefers-reduced-motion` (§12). Use `Spinner` separately for progress. Stop showing placeholders on failed reads and replace them with `ReadFailedBanner` in settings (D-295).

`Button busy` sets `aria-busy` and `Spinner` independently of disabled. For rows and cards outside buttons pair Spinner with container `aria-busy`. In `TabsContent` and `InPageLens` place `InPagePending` first (`sticky z-10 h-0`, `tab-pending`). Set `top` to the measured lower edge of `shell-header`. Keep Spinner below the header at the right edge while the container is visible. Avoid `space-y-*` on that container and overflow-clipping ancestors before document scroll (D-242).

- Pass `useInPageSave`’s `busy` or `fetcher.state !== "idle"` to both `busy` and `disabled` on the submit button. Disable fields and confirm in one Toast sentence (§1.6).
- If `Input`, `Select` or `OtpInput` has focus when disabled (Enter submission or instant selection), shared `ui/held-field.ts` dims it with `aria-disabled="true"` and retains focus. Block editing and form Enter. Apply HTML `disabled` when focus moves. Callers pass only `disabled` (D-409). For instant selects keep D-363(3) restoration to the submitting control if focus drops (D-397).
- A Button receiving both props retains focus, dims via `aria-disabled="true"` without native disabled and discards presses. Keep native disabled for ordinary non-spinning buttons (D-393). Only the submitting button spins. Correct any missing spinner. Disable siblings without spinning and keep the active button outside disabled `fieldset` scope. Only the submitting instant Switch takes both props and retains focus with `aria-busy` and no spinner. Other disabled switches stay natively disabled.
- When a focused action becomes the current state (conversation handling), keep only that button focused and dim until focus moves, using `keepsFocus` and `disabled` without spinner (D-395). Apply the same when Previous or Next reaches an endpoint in availability, company team calendar or list panels (D-461).
- Import row Retry has no spinner slot. Only the pressed `RetryHand` takes `aria-busy`, `aria-disabled="true"`, `HELD_FACE` and `useHeldPress` to keep focus and discard presses. Disable other retries natively. Focus the row status chip if the response replaces the row. Keep focus on restored Retry after interruption or refusal leaving failure unchanged (D-437, D-463).
- Immediate results (removing a filter row or clearing occupation input before the response creates a chip for Add as typed) skip busy styling and send further presses in order (D-392). Stars follow D-388.
- Serialise writes carrying or advancing one document version across paths in this tab (`lib/write-turn.ts`). Include company saves, links, applying import drafts, deleting and undoing facts, posting saves and publication with internet listing, and job agent notes with company default rows. While awaiting response and reload, let one further pressed action wait with its sending appearance. Reject additional presses. Send once with the page’s then-current version after completion (D-424, D-431).
- Queue versioned banner retries too (`useResendTurn`, D-449). Only the banner action spins and retains focus while waiting. If an earlier answer removes the banner, move focus to the original submit button. Disable banner retry during a save on that path or while a write waits.
- Serialise within each path too. While fact deletion or undo runs or waits, disable other row deletes without spinners. Only a focused one retains focus through `keepsFocus`. Send a Toast undo after the preceding answer (D-427).
- Company saves cover organisation name, introduction, facts, adding and removing links and aliases. Queue one other form press until the previous answer and send once. Show sending on controls with spinners only. Row deletes have no sending appearance. Delete a link only if the same link still occupies that row. Discard repeated submissions of the active form. A newly opened form’s Save spins only when pressed (D-446).
- Where a reply bubble or one-time key appears in place, the result confirms completion. Omit Toast and announce start and finish in an sr-only `role="status"` via `useSendAnnouncer` in `ui/send-status.tsx` (“Sending your reply.” and “Your reply was sent.”, D-247).

### Unsaved changes and notifications

Wrap the route with **`ProfileDirtyBoundary`** (`components/profile-dirty-state.tsx`). Register editor scopes through `data-profile-dirty-scope` capture or `markDirty`. Only dirty sections show a tier 1 `Chip` “Editing” (`profile:editor.status.editing`) beside the heading via `EditingChip` or `editingScopes` on `SectionStatusChip` or `JobTabsHead`. Use native prompts (`useBlocker` and `window.confirm` for router moves, `beforeunload` for document navigation). Avoid inline Confirm and Dialog. Skip prompts for opening, closing or switching tabs in same-page overlays such as settings (`isOverlayOnlyMove`, D-338).

Through `useScopeSend` call `markSaving` on dispatch, `markSaved` on success and `markFailed` on refusal. Keep submit `busy` and `disabled` if the form stays open. If an answer would open an editor (Edit and apply for company imports), preserve another editor opened during the wait or marked dirty. Keep the draft applied without prompting or opening its editor (D-421). Share across candidate `/profile` and employer brief, tell, company/tell and company (D-222).

**`Toast`** confirms completion only for success and has no amber variant (§4). See [When to offer Undo](#when-to-offer-undo) for the action and its timing. Put `CloseButton` (`toast-close`) in flow at far right with `text-current` and wrap the title in remaining width (D-237). Use the highest layer (D-240), 16px from bottom and right, max width 320px. Shrink with 16px both sides on narrower screens (D-280). Open Dialog, Sheet or SlideOver receives Esc even with a new Toast. Leave Toast until timeout (D-365).

### When to offer Undo

Use the same class for the same action on every screen. Choose the row from the server’s response. A card can change between display and submission. For example, the server may say that interest is now mutual or that a pass answered a proposal (`final: true` on a match card). A refusal or an interrupted request gets no completion Toast.

Only **Undo** rows get `common:action.undo` for `UNDO_TOAST_MS`. For **Separate**, another action can change the outcome later. A **Final** action cannot be reversed. Omit the Undo button in both cases. In history, name the outcome, such as “Cancel confirmed schedule”. Mention history in a Toast only when the person who acted gets a history entry.

| Who          | Action and result                                                                                | Class    | Effect or next step                                                                                          |
| ------------ | ------------------------------------------------------------------------------------------------ | -------- | ------------------------------------------------------------------------------------------------------------ |
| Candidate    | Save a job                                                                                       | Separate | Remove the star.                                                                                             |
| Candidate    | Remove the star on a list or job page                                                            | Undo     | Save the job again.                                                                                          |
| Candidate    | Express interest on a match card or job page while interest remains one-sided                    | Undo     | Withdraw interest. This also reopens any card that the interest closed.                                      |
| Candidate    | Pass on a match without an open proposal                                                         | Undo     | Reopen the card in its original position.                                                                    |
| Candidate    | Express interest that makes interest mutual, including on terms independent of a job             | Final    | Neither party can undo mutual interest.                                                                      |
| Candidate    | Express interest again after withdrawing from the job's selection                                | Final    | The company is told and can propose an interview. The earlier withdrawal stays on record.                    |
| Candidate    | Pass on a proposed job or terms                                                                  | Separate | The company can propose again if eligible. The candidate cannot undo the pass.                               |
| Candidate    | Agree to proceed on recorded terms                                                               | Separate | Withdraw in chat.                                                                                            |
| Candidate    | Choose an interview time                                                                         | Undo     | Send `declined` for the chosen slot alone while it is still proposed. Other declined slots stay declined.    |
| Candidate    | Decline all times                                                                                | Separate | Change individual answers in history while the slots are still proposed. Confirmed slots reject new answers. |
| Staff        | Confirm an interview                                                                             | Undo     | Cancel that interview before it starts. The confirmation stays on record.                                    |
| Staff        | Propose or replace interview times                                                               | Separate | Withdraw a proposed time or propose new times.                                                               |
| Either party | Cancel a confirmed interview before it starts                                                    | Final    | Cancellation stands. Staff can propose new times. Once the interview starts, neither party can cancel.       |
| Candidate    | Continue after an interview                                                                      | Separate | Withdraw from selection.                                                                                     |
| Candidate    | Withdraw from selection, including on agreed terms                                               | Final    | The selection ends.                                                                                          |
| Candidate    | Share a requested document                                                                       | Separate | Revoke access separately. Staff may already have read the document.                                          |
| Candidate    | Share a name or contact details                                                                  | Final    | The candidate cannot withdraw them.                                                                          |
| Candidate    | Decline a material request or recorded terms                                                     | Final    | The answer stands.                                                                                           |
| Staff        | Pass on a matched candidate                                                                      | Undo     | Release the pass. This is also possible later on the candidate detail page.                                  |
| Staff        | Send a proposal                                                                                  | Final    | The proposal stays on record.                                                                                |
| Staff        | Leave the matched job unchecked when proposing another                                           | Separate | Release the pass on the omitted job from candidate details.                                                  |
| Staff        | Advance selection or record a passing interview result                                           | Separate | Staff can later decline the candidate. Recording acceptance is final.                                        |
| Staff        | Decline a candidate or release a decline                                                         | Separate | Release the decline from candidate details or record a new decline.                                          |
| Staff        | End selection in chat on agreed terms or a job with mutual interest before an interview proposal | Separate | Proposing an interview again starts a new selection.                                                         |
| Staff        | Record acceptance or a hire                                                                      | Final    | The record stands.                                                                                           |
| Either party | Send a reply                                                                                     | Final    | A sent message cannot be recalled.                                                                           |
| Candidate    | Delete a profile entry or private condition                                                      | Undo     | Restore the deleted entry or condition.                                                                      |
| Staff        | Delete a company fact, evaluation aspect or job condition                                        | Undo     | Restore the deleted item.                                                                                    |
| Staff        | Delete a company link                                                                            | Separate | Add the link again.                                                                                          |
| Either party | Replace text with a rewrite or redraft                                                           | Undo     | Restore the previous text in the editor. Skip the Toast in draft mode.                                       |
| Staff        | Duplicate a job into a draft                                                                     | Undo     | Discard the copy only while it remains unchanged, unpublished and free of candidacies and interest.          |
| Staff        | Remove a person from a pool                                                                      | Undo     | Add the person back.                                                                                         |
| Staff        | Delete a pool or revoke an invitation                                                            | Final    | A new pool or invitation cannot restore the original.                                                        |
| Staff        | Change a member’s role                                                                           | Separate | Change it again. Access changes immediately.                                                                 |

**Current gap in chat.** Staff should get Undo immediately after confirming an interview (D-139). Decisions and the hiring pipeline offer it. In chat, the Toast currently has no Undo button. Staff can still use Cancel beside the confirmed time before the interview starts. Cancelling is final on every screen.

For an unlisted action, check the success response and when the server accepts the reverse action. Compare every screen with its tests and the [design decisions](decisions.md). If they disagree, keep the current behavior and ask a maintainer to resolve the difference before changing it.

### Authentication

- **`SendCompletion`** in `components/auth/` covers every authentication email send. Collapse the form and separately render the sent state even without JS. Echo only the entered address regardless of account existence. Include a contextual note, resend with 60-second countdown (plain submit without JS), delivery help and an address correction link. Compose success with Banner (§4) without manual colours.
- **`TwoFactorSetup`** in `components/auth/` covers TOTP in staff security settings and `/org/onboarding`. Keep QR modules black on white across themes with `role="img"` and `<title>`. Under Cannot scan in Disclosure offer only a Base32 key grouped by four and copy. Never display the otpauth URI. Verify six digits. Carry only the opaque server seal hidden. The failure response returns its contents so the same QR and key stay. Show `Field` error with `role="alert"` below the code without a top banner (D-192). `TwoFactorBackupCodes` offers one-time codes with copy and download via a `data:` anchor working without JS. Expand by default on mandatory onboarding and collapse in optional settings.

### Search and values

**`TermCombobox`** searches a resource route. Clear input after multiple-choice picks. In single-value mode the field holds the value. Offer creation only without an exact normalised key match. Default `createPosition` after results. Only occupations put it first.

- Guard IME confirmation Enter. After typing rest on the first hit for arrow navigation. Before typing (including single-value focus opening and empty rows), select nothing and omit `aria-activedescendant`. Down selects the first hit. Enter without selection inserts nothing (D-454). Only organisation, company and employment company names use `restOn="input"` until Down. Enter preserves the typed name and closes (D-340).
- Beyond 256 characters (SHORT, ADR-0153, `lib/suggestion-query.ts`), skip lookup to avoid a definitive route 400 reaching the page boundary. Render like zero matches with creation, caller empty copy or a closed list. Leave field length unrestricted and report excess length on write (D-439).
- Use `ComboboxInput` with Input styling and 44 coarse (D-211). Keep disabled focused inputs dim and focused, including occupation limits and adding skills during submission (D-417).
- Tab goes directly to the next control. Use arrows for options and scroll the list and, if necessary, page the shortest distance to reveal the active option. Opening or editing alone never scrolls. Pressing padding or scrollbar retains input focus and leaves the list open (D-341).
- Open directly below at field width. Only `OrgNameField` for organisation and company names keeps field and Save together in one row at every width and opens below at row width without covering Save (D-339).

**`OccupationCombobox`** uses TermCombobox with one tier 1 `{ id, name }` chip style for selected and newly added occupations. After settling put Add as typed above matches for missing terms. Highlight and plain Enter target the first dictionary hit. Up reaches creation. Show names without subtitles and only “Not limiting by occupation” in the empty chip position without notes (D-114, D-117, D-142).

**`OrganizationSearchCombobox`** uses TermCombobox with capped `/api/organizations` results. Store selected organisation ID in a hidden field. Clear selection on editing.

**`OfficeFrequencyRange`** always returns a range over six levels. Press a single selected level again to restore all without a reset button. Buttons own `.coarse-hit-target` for 44×44 coarse and unchanged fine dimensions (D-208). **`SalaryRows`** derives desired salary currencies from work locations. **`LocationPicker`** selects country then region.

**`PairList`** renders a `<dl>` with one `Pair` per heading and value. From 384px in `@container` use 1:2 columns and keep headings at least as wide as the longest word. Below 384px stack with 4px gap and 12px between pairs. Wrap headings inside their column and values anywhere. Use for job conditions and the 12 statutory preview items in the editor (D-285).

### Layers

Within each layer follow DOM order (opening order for Radix portals). This table mirrors `LAYER` in `apps/web/app/components/ui/layers.ts`. For `fixed` and Radix `Portal` surfaces pass `LAYER` to `cn()` after caller `className` so tailwind-merge preserves the assigned layer. Avoid literal numbers. `ui/layers.test.ts` checks `fixed` with `z-<n>` per JSX `className={…}`, `cn()` or `clsx()` expression across all literal spans, ternary branches and arguments. Variables fall outside the check (D-240).

| Constant      | Class  | Use                                                                                                                                                                                                                                     |
| ------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LAYER.toast` | `z-60` | Toast above every modal and overlay. Keep bright and clickable through inline `auto` on the Radix DismissableLayer root overriding body `none`.                                                                                         |
| `LAYER.layer` | `z-50` | Dialog, Sheet, SlideOver, DropdownMenu and Popover content and navigation scrim. Keep literal `focus:z-50` on skip links because variants fall outside the check.                                                                       |
| `LAYER.scrim` | `z-40` | Dialog, Sheet and SlideOver `Overlay`.                                                                                                                                                                                                  |
| `LAYER.shell` | `z-30` | Sticky shell header. Keep rank but unstick below 30rem height during onboarding steps and 15.5rem elsewhere (D-367, D-384). Include availability bottom sheet (`fixed` below `md`).                                                     |
| `LAYER.float` | `z-10` | `LiveCountPill` with `pointer-events-none`.                                                                                                                                                                                             |
| Literal       | `z-10` | Sticky bottom bars (onboarding footer flows at page end below 30rem height, D-367), SlideOver header and sticky settings notices.                                                                                                       |
| Literal       | `z-40` | `absolute` TermCombobox results above the header. Close on blur unless focus returns first (D-356). Keep the last answer while refreshing identical text (D-357). Skip with Tab, avoid blur inside and reveal arrow selections (D-341). |

Use `isolate` on the availability calendar column grid (D-352) as in the schedule panel body (D-334). Inside compare hatching and past areas `z-20`, slots and interviews `z-30`, current time and agreed frames `z-40`. Outside cards, three callouts, narrow bottom sheet and shell header sit above everything inside even at `z-30`.

`navigation-progress` sits directly under body at modal rank below layers left open. Whether to raise it above modals remains open.

## 9. Amber

Reserve `amber` for human decisions under the brand guide.

1. Mark a recorded decision on a badge, the final funnel dot or a history entry.
2. Use it on the decision card’s primary button when a person decides there.
3. Show an interview awaiting the viewer’s decision as a proposed calendar block. Use `amber-tint`, `amber` border and `fg` with “Interview (proposed)” or “Proposed” on narrow blocks or when the name cannot fit (D-318, D-323). Decide in selection. This exception covers only the scheduled block.

Never use it for selection, hover, tabs, links, decoration, count badges, pending counts, charts, alerts (§4) or in-progress chips. Always name the recorded state, such as “Accepted”. Avoid fine amber text on white or paper (about 2:1). Use `fg` on `amber-tint` for text. Where a screen or module has no amber use, verify by grep that it contains zero amber token definitions or references.

Describe rulings, questions, specs and mockups by roles such as primary action, secondary action, link or decision record. Ask people to choose between concrete mockups. Never ask where a colour should go. Instance accents can vary (ADR-0123). Name colours only for the mechanical grep check. Reserve abstract questions for irreversible choices that mockups cannot show.

## 10. Typography and spacing

Use the Japanese system stack (Hiragino Sans or Noto Sans JP family). Reserve Sora for logos and wordmarks. Use only these sizes.

| px   | Use                                                                                                                                                                                            |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 11   | Minimum for legends and units                                                                                                                                                                  |
| 12.5 | Notes and supporting copy (`sub`)                                                                                                                                                              |
| 13.5 | Metadata, chips and supplementary table text                                                                                                                                                   |
| 15   | Body at 1.7 line height                                                                                                                                                                        |
| 16.5 | Subheadings, card titles and bold candidate section headings (D-111)                                                                                                                           |
| 19   | Settings modal sections on both sides, entrance headings (`consent-card`, `legal-revision-card`) and selected employer headings and numbers. Never use for candidate section headings (D-111). |
| 22   | Bold page titles. Bold text from 22px may use `wire`.                                                                                                                                          |
| 26   | Large numbers in `StatCard` and funnels                                                                                                                                                        |

- Use a 4px grid (8/12/16/20/24…), card padding 20–24px and §2 radii.
- Keep `m-0`, `mb-0` and `my-0` off direct children of `space-y-*` and `m-0`, `mx-0` and `mr-0` off those of `space-x-*`. Preflight already zeros margins so these only cancel `space-*` spacing (`pnpm space-y:check`, ADR-0238).
- Avoid `text-transform`, uppercase conversion and monospace on small labels. Never repeat a heading in a label above it. A small label may serve as the only heading of a card or section.
- In dark mode use `#12122a` and a lighter surface (§3). Replace light-mode shadows with borders.

## 11. Copy and tone

Write for Japanese first and prepare for localisation. Centralise copy in `apps/web/app/components/*-labels.ts(x)` outside components. Follow `candidacy-labels`, `intent-labels`, `verification-labels`, `consent-labels` and peers exactly for product vocabulary and state names.

- In Japanese use polite verb endings (`です` and `ます`) for explanations, errors and empty states. Use short noun endings on labels, headings, chips and table cells.
- In Japanese omit ASCII spaces around Latin letters, digits and substitutions like `{name}` (for example, `AA実測` for an AA measurement and `選択中{selected}人` for a selection count). `pnpm i18n:check` enforces this in the Japanese catalogue.
- Use at most one dash, parenthetical, colon or arrow separator per string and only between names or values. Examples include page title and product, name and state, field and value, example label and example, before and after values or two menu levels. Count `(e.g. …)` as one. Never insert an explanation or join a sentence this way.
  - Split an error and its remedy into two sentences. “The company information was changed somewhere else. Reload the page and try again.”
  - Move guidance to a separate element and catalogue key. For instance, put the muted hint “all that apply” beside the field label.
  - Integrate the reason into the sentence. “Not usable for automation yet, because it needs items we do not support.”
  - Include the object in the sentence, as in “Deleted {name}.”
- See [Language review](../i18n-glossary.md#language-review) for English dash types and allowed parentheses and colons, and Chinese `——` and full-width characters. See `docs/i18n.md` for adjacency and coverage limits. `pnpm i18n:check` rejects the following.
  - Japanese rejects a sentence on either side of a dash, parentheses after or around a sentence and a colon after a sentence.
  - English rejects two dashes or a sentence ending in `.`, `!` or `?` on either side.
  - Both Chinese catalogues reject multiple dashes, `。` `！` `？` `!` or `?` on either side, missing ASCII space on either side or a colon in the same sequence. Reject opening parentheses or colons immediately after `。` `！` `？` and parentheses whose contents end in those characters. Reject ASCII `(` `)` `:` `,` `;` `?` `!` beside Han characters or full-width punctuation.
- In empty states name only items known to be missing. State conditions before recommending actions.
- Read heading and body together. Remove previews of conclusions and repeated explanations. Correct a misconception by negating and restating only when it changes a decision, such as identifying a provider.
- Replace implementation names and metaphors with words you would use while showing the screen. Say what cannot be done and what to do next without disclosing internal reasons or existence (§7).
- In Japanese, choose a natural expression of ownership such as `自分の` (one’s own), `いつもの` (usual) or `手元の` (on hand). Avoid literal second-person possessives such as `あなたのAI` (your AI).
- Write public copy in operational terms. Omit prelaunch caveats like “before launch”. Give concrete facts such as a filing receipt number. In existing email, legal notices and public pages replace only inaccurate words and sentences. Add no explanation or length.

## 12. Accessibility requirements

Measure each new text and background pair and record it in §4. Require **AA 4.5:1** or higher for body text and **3:1** or higher for large text. Count only bold text at 22px or larger and regular text at 24px or larger as large. This is more conservative than WCAG.

### Visible focus

Give every interactive element a visible 2px focus ring in a wire colour. Never remove it with `outline: none`.

- While a `Button` spins during submission, block activation and retain focus and the ring so the user keeps their place (§8, inline progress, D-393). If the action becomes the current state and stays unavailable, as with conversation status, keep focus and the ring until the user moves away. Then remove it from the Tab order (D-395).
- Apply the same rule to Change in the sharing policy for materials. Only the activated action spins. The view remembers which action had focus at activation and keeps focus and the ring there after success until the user moves away (shared `ui/kept-hand.ts`, D-408).
- Keep focus and the ring when success disables Resend on the confirmation screen, Propose N selected in the candidate room (detail page and side panel beside the list), or Add under companies to exclude in settings (D-413). Bulk import in the import rail and materials shelf spins during submission and retains focus and the ring even after success clears the queued rows (D-437). Previous and Next do the same on reaching either end of the availability calendar, the team table in the company calendar or the panel beside a list (D-461).
- When a focused action clears its field and disables itself without submitting (Add for URLs and pasted text in the import rail), focus the cleared field. Suppress repeated Enter events there until keyup (D-408).
- Keep focus and the ring on a `Switch` that submits immediately and cannot be activated again during submission (D-397). Do the same for a focused field that becomes unavailable during submission (D-409).
- These unavailable controls dim to 50% while focused. Draw just the ring in `fg` instead of `wire` so that it still contrasts 3:1 with the background after dimming. Keep the same thickness and offset (shared `HELD_FACE` in `ui/cn.ts`, D-400).

### Keyboard operation

Make every action possible by keyboard. Support Esc/Enter to dismiss modals and remove pills.

- One Esc closes a `Dialog`, `Sheet` or `SlideOver` even if a Toast appeared over it later. Leave the Toast open (shared `ui/overlay-escape.ts`, D-365).
- With or without a Toast, keep the overlay open when Esc in a field cancels Japanese IME composition or closes an open suggestion list. Cancelling composition also leaves a `Popover`, `ConfirmPopover` or inline `Confirm` open (same helper, D-368). Treat an unmarked Esc from the same keypress after composition ends the same way (Chrome redispatch and Safari event order). Keep item editing cards and calendar drafts open too (D-430).
- Moving focus to a tab leaves selection unchanged. Default Radix `Tabs` to `manual`. Select with Enter, Space or a click (D-252). In a menu, → opens and enters an inline group such as Language. ← closes it and returns focus (D-251).
- Give navigation count badges no live region. Read the count only when the cursor arrives, as part of the link name, with the item name once (“Home 2 pending items”). Leave count changes silent. Announce completion through a Toast or the D-247 submission announcement (D-250).
- Keep interactive elements separate. In a row with buttons, make the edit button and adjacent handle siblings and keep `role=button` off the row (axe `nested-interactive`). Wrap static text such as connection URLs with `break-all`. Avoid scroll regions and extra `tabindex=0` stops for text (axe `scrollable-region-focusable`).

### Focus after submission

When submission changes the view through a redirect to another pathname or navigation marked by `landingOptions()`, focus the destination heading (`[data-landing]`, falling back to h1) to announce the new location (`landing-focus.tsx`, D-244). Use `tabIndex=-1` and `outline-none` because the heading is noninteractive. For responses on the same pathname, leave field errors and subsequent steps to `FormErrorSummary` and the fields. Focus the field that the next step supplies, as in the password and verification code steps of hiring team sign-in.

The third branch of `landing-focus.tsx` handles navigating submissions across the app, excluding GET and fetcher submissions (D-411).

1. Use the page heading as a fallback only if the response removes the activated control or the field where the user pressed Enter and focus remains on `body` or a detached element two cycles after the response. Each cycle runs `requestAnimationFrame` followed by `setTimeout(0)`.
2. If the navigation overlay still holds focus, check for its removal every two cycles up to 30 times. After removal or the 30th check, wait another two cycles before deciding. As it leaves, the overlay restores focus to a surviving element such as the next step's field, falling back to `body`. The extra cycles let the destination container waiting for the same overlay take focus first (D-458).
3. Preserve any focus already set by a more local rule after its own delay. This includes `FormErrorSummary`, the destination container, a section or region, a restored opener, focus restored by an overlay and the trigger of a confirmation.

For sign-in, registration, starting setup, accepting invitations, resetting passwords and granting connection consent, only the submitting action spins and keeps focus during its own request. If the request fails or is interrupted, keep focus there when the action becomes available again. Simply disable other actions in the form (D-411). Ordinary `Link` navigation leaves focus on the activated element.

### Focus when an answer replaces an action

When the card stays and a sentence replaces the activated control, focus the sentence to announce the answer (`ui/answer-in-place-focus.ts`, D-396). Examples include candidate proposals independent of a job, facts to add to a profile, Stop sharing in a company row on the materials shelf and Retry in a failed import row. In the last two cases the status chips “Stopped” and “Waiting” serve as the sentence (D-436, D-437).

- Give the sentence `tabIndex=-1` and `outline-none`. It has no ring or Tab stop. Leave the next action (Open chat or View in profile) for the next Tab.
- Move focus only if the action had focus at activation. Respect focus that the user moved while waiting and leave controls inside an open overlay alone. The activated control spins and keeps focus until the response (D-393). If the whole card leaves, focus the surrounding region (D-376).
- Remember activation even after rejection or interruption. If another path replaces that row with an answer while the user remains on the control, focus the sentence. Clear the record only when focus is elsewhere as the sentence appears or on the next activation. It never times out.
- Focus the sentence even for a local action such as matching an existing skill spelling during import review. Undoing that change removes both the sentence and the undo action. One cycle later, if focus is on `body`, focus the card name (`tabIndex=-1`, `outline-none`). Tab then reaches the restored action (D-405).
- Choosing a recommended occupation removes the button, or the entire row at the limit. Focus the resulting chip (`tabIndex=-1`, `outline-none`). Tab then reaches its remove action (“× Remove”, D-417).

### Focus when an action disappears

When a response removes a submit control in a section of an open overlay such as settings, focus its section after the same delay as opening an overlay (`OVERLAY_OPEN_FOCUS_DELAY`). Do this only if focus is on `body` or the overlay container. The section may advance to the next step, lose a row or rebuild its form (`watchHandPressedInSection` in `ui/answer-leave-focus.ts`, D-403).

- If the section also disappears, apply the same condition to the innermost surviving enclosing region (the tab content in settings). Revoking the last connected AI removes the section because an empty list has no heading. The section watcher itself follows the same order as the card watcher (D-419).
- Name the `section` with its heading and apply `LIST_FRAME_PROPS` and `outline-none`, as for list sections. Announce the section name without a ring or Tab stop. Let the next Tab reach the first control in the new content. Never jump straight to an action.
- If the action remains after a rejection, an in-place save or passkey registration, leave focus on the same element after it spins (D-393). Respect focus that the user moved while waiting. Start the same watcher for form submissions and direct presses. For the opener and Cancel in a section, follow the inline editing rules below (D-404).
- D-403 and D-414 list the actions. Include unregistering a browser under push notifications and submitting from the phone number row in Account. For that headingless row, focus the wrapper with `role="group"`, `aria-label` naming the phone number field, `LIST_FRAME_PROPS` and `outline-none` (D-414). For the three actions in SMS two-factor authentication, D-414 adds only the spinner. D-403 still governs focus in settings.
- Three confirmations stay open until the response. Focus the region named by its heading when revoking a connected AI on either side, disconnecting an external source on the hiring side or sharing now under sharing with this company in the selection room and conversations. Skip the replacement Connect action after disconnection (D-419).
- In Settings → Connections → Calendar on either side, the region named by its heading survives even the last disconnection. Tab then reaches the first remaining row's action or Connect Google Calendar. Only the activated Disconnect spins. Disable the others in that section. Send one request per activation (D-426).
- Use the same watcher for page sections such as proposed brief revisions and reconfirming company defaults in job details. The section survives when a completion banner replaces the panel. If there is no section and the response replaces the whole view (the room after successful republication), focus the page heading after the same delay only if focus is on `body` (`watchHandPressedOnPage`).
- Entry screens cannot include `ui/answer-leave-focus` in their dependency closure. When a navigating submission removes the entry action, the third branch under focus after submission moves focus to the same heading.
- If only the label changes, keep a single element and retain focus there. This applies to excluding a company-wide talking point for one job and restoring inheritance (D-406).
- If the response rebuilds the component with the same action in the same place (Save in job details), restore focus to the rebuilt action in the same commit without waiting a cycle. Require focus on the original action at activation and no other focus at rebuild. Ignore repeated Enter until keyup (`ui/rebuilt-hand-focus.ts`, D-415).

For registration confirmation emails, email links and reset links, `SendCompletion` focuses its container one cycle after appearing if nothing else has focus. Registration can return under a navigation overlay. While that overlay holds focus, check each cycle until it leaves the page. Wait one more cycle and focus the container if nothing else has focus. Respect focus set by the user or restored by the departing overlay. Wait at most 60 cycles. If the overlay still has focus then, focus the container (D-458).

Use a `section` named by the sentence that identifies the recipient (“We sent an email to {email}.”), with `tabIndex=-1` and `outline-none`. Announce the recipient without a ring or Tab stop. Tab reaches the action to correct the address. Use the container even for reset links, whether submitted through navigation or a fetcher (D-411).

### Focus after removing a chip or row

When Enter or Space on a focused remove button removes a selected `Chip`, focus the next chip row, falling back to the previous one (`ui/chip-remove-focus.ts`, D-422). The consumer applies `CHIP_SEAT_PROPS` to that noninteractive row (`tabIndex=-1`, `outline-none`, no ring or Tab stop). Tab then reaches its remove button. Focusing that button directly would let held Enter remove every chip.

- When none remain, focus the field that adds values. Use the suggestion field for occupations, skills and qualifications, the country picker for locations and countries, and the Add picker for assignees and interviewers. Block repeats of Enter or Space until the pressed key comes up (`ui/press-repeats.ts`). Require the consumer to supply `addField` with `onRemove` on `Chip`. Never infer the field from page order.
- Move focus in the same cycle as removal so no frame paints with focus on `body`. Use `preventScroll`. Leave focus alone for mouse or touch even if the browser focuses the button, when the button lacked focus at activation, when removal failed (such as a required last chip), or when another element has focus at removal.

**Profile skills (D-425).** These chips use `ChipRemoveButton` directly with the same helper. Hide the chip immediately and focus the next chip, the previous chip or Add skill, in that order. Tab reaches the chip name for editing. Key each chip by a local identifier assigned on appearance (`useSeatKeys`) that survives adjacent removals and renaming. Avoid positional keys. After revalidation the focused chip still represents the same skill. Keep focus there even if rejection restores the removed chip.

**Search filters (D-425).** Removing a chip changes the URL and the chip leaves when data returns. Use the `landingOptions` marker from the submission rule only for keyboard activation with focus. When navigation settles, if focus is on `body` or the pagination overlay, focus the visible filter row named by “Conditions:” (`role="group"`, `tabIndex=-1`, `outline-none`). Use that same row even when the overlay appeared. Tab reaches the first remaining remove button or, with no chips, the band toggle.

- Restoring preferences removes all overrides and the action itself. Use the same marker and conditions to focus the filter row. Tab reaches the band toggle (D-433).
- Removing the keyword from a zero-result state removes the entire empty state. Under the same marker and conditions, focus the cleared keyword field for immediate typing. Enter submits searches, so keep Enter or Space repeats out of the search form until keyup (`ui/press-repeats.ts`). Tab reaches Search. Leave modified presses to the link (D-434).

**Evaluation options (D-423).** Use the chip helper for unsaved option rows in the criterion editor. On keyboard deletion, focus the next row, the previous row or the field for adding options, in that order. Leave mouse and touch alone. Give each row `role="group"` and a numbered name (“Option {n}”). Tab reaches the reorder handle with two or more options or the option field with one. The helper requires stable row identifiers. Positional keys would reuse a deleted first or middle button for the next option, allowing held Enter to continue deleting. Stable identifiers also keep focus on the moved row's handle across successive arrow presses for any distance.

**Company facts (D-425).** Use the same helper. Keep watching until Delete and its row disappear on response. While queued or submitting, the action spins, retains focus and blocks repeat activations including key repeats (D-393). After removal, focus the next fact row, the previous one or Add fact. Name the `role="group"` row by its field name. Tab reaches Edit. Use the same `useSeatKeys` identifiers as skill chips so saving a renamed field preserves the row element and the restored Edit retains focus. On rejection keep focus on the activated action. For staged row deletion, follow D-437 below.

### Submission announcements

For actions such as Reply that have no completion Toast, keep the sr-only `role="status"` region from `useSendAnnouncer` mounted in the form. Announce the start on acceptance and completion on that submission's own success. Mounting only during submission misses the first sentence. Recreate the `<span>` for each announcement. On failure clear the status text and let the existing `role="alert"` announce the error once (`Field` error or `Banner variant="error"`, D-247).

### Opening an overlay

For `Dialog`, `Sheet`, `SlideOver` and `ConfirmPopover`, shared `ui/overlay-open-focus.ts` moves focus one cycle after display (`requestAnimationFrame` followed by `setTimeout(0)`). Focus the first interactive element excluding links, Cancel in a `ConfirmPopover`, or the explicit `openFocusTarget` (D-245). Avoid the heading because entering the dialog already announces its name.

- An inline `Confirm` uses the same delay to focus Cancel when armed and restore the trigger after Cancel or Esc (D-246). If acceptance collapses the confirmation with focus inside, without Cancel or Esc, wait that cycle plus one task. Restore the trigger if focus is still unclaimed. If its own submission disables it, restore it when available without scrolling back over the user's scroll position (D-435).
- Watch the restored trigger as described below, including triggers restored by a `ConfirmPopover` or row menu. If the response removes it, focus its region or the page destination. Block held Enter repeats on the restored trigger until keyup (D-410).
- From the instant any of the four overlays or `Confirm` opens, block repeats of the opening Enter or Space everywhere until keyup or a fresh press. Protect the opener during the delay and the destination after it. Avoid submitting a field, inserting a newline or activating a button. Use the single helper in `ui/press-repeats.ts`. A `DropdownMenu` implements its own copy that ignores Enter and Space repeats directed into the menu from opening until a new press. Otherwise the language and theme menus would load the shared helper on every signed-out page (D-416).
- In `ListDetailPanel`, target enabled Previous, then enabled Next, then the default Close (D-293).
- When Original in a matching criterion opens the job reference panel with data already available, target that criterion's section. Show it in the first frame and focus it one cycle later. If data arrives later, use Close initially and move focus to the section on arrival (D-337).

### Closing an overlay

When a `Dialog`, `Sheet` or `SlideOver` appears, remember the focused element and its closest ancestor with `role="tabpanel"` or `role="dialog"`. Exclude the transient `navigation-progress` overlay. Use shared `ui/overlay-close-focus.ts` on close (D-361).

1. Run the consumer's `onCloseAutoFocus` first. If it prevents the default, let it choose the target. Completed invitations focus the tab (D-244), settings always return to the account menu and the right panel returns to its opener.
2. Otherwise return to `Trigger` as usual. If it did not take focus, restore the remembered element. This covers URLs, contextual actions and ordinary buttons without a `Trigger`. When there is a remembered element, respect focus moved by the user between close and restoration, even with a `Trigger`.
3. If the remembered element vanished or refused focus, try its remembered region. Announce the list tab name or underlying dialog title. Tab starts with the remaining rows. For nested overlays use the underlying dialog if it contained the opener. If the region is absent, gone, unable to take focus or behind an open overlay, try the page destination.
4. If nothing took focus and it remains on `body`, use the page destination even without a remembered element (opened from `body`, a URL or a link on another page). Focus `[data-landing]` or the first h1 without scrolling, as after submission. Announce the heading and let Tab begin in the page content. Skip this fallback when another overlay remains open, closing changed the page or the page has no target (D-372).

Watch whichever element received focus, including custom targets, triggers, remembered elements, regions and headings. Stop when focus moves elsewhere or returns to `body` while the element remains. If the element leaves with its row, wait `OVERLAY_OPEN_FOCUS_DELAY`. Only if focus remains on `body` or the overlay container enclosing the region, try the region and then the page destination. Respect focus set during the delay and skip restoration if the page changed. Watch the new target in turn. Existing tab panels and dialog containers accept focus without extra attributes (D-373).

Losing focus because the element gained HTML `disabled` during its own submission counts as temporary. Keep watching. If it leaves, use the same order. When enabled again, restore it without scrolling only if focus is still unclaimed. Stop if the user focuses another element while it is disabled (D-420).

### Watching cards and rows

Start the same watcher for actions on list cards or rows without an overlay. Before hiding a card, `useDecideSend`, `useEmployerDecideSend` and the proposal submission for matched candidates call `ui/answer-leave-focus.ts` (D-376).

- Remember the action focused at activation and its nearest region. Identify its card or row by the outermost `article` or `li` between them. One cycle after the card or row leaves, if focus is still on `body`, focus the region or, if it also left, the page destination.
- If only the action leaves and the card displays the answer in place (Interested on a proposal independent of a job, or fact confirmation), let the in-place rule handle it (D-247). Keep watching when disabling a pending control drops focus to `body`. Stop if the user moves to another element while the card or row remains.
- Skip activation with focus on `body`, actions inside open overlays that manage their own focus and actions without a region such as standalone decision pages covered by submission focus. Count actions in a floating `ConfirmPopover` at their opener's location.
- Include named list sections. Apply `LIST_FRAME_PROPS` (`tabIndex=-1` and `data-list-frame`) and `outline-none` to the `section`. Like a heading it needs no ring or Tab stop. Leave tab panels and overlay containers unchanged. Include sections by type on Home, decisions and the matched candidates area in a job room, and profile links for candidates (D-399). Return here too when a panel closes and the opener's row then leaves.
- Remember all nested regions from inside out. One cycle after removal, use the innermost survivor. In candidate import review, focus the section if cards remain (a `role="group"` named by its heading), then the review container (a `section` named by `aria-label`), then the page destination (D-405).
- Include company introduction, facts and links and the sections and container for job import review. Within company facts and links, use the box containing drafts, conflicts and bulk actions as the inner `role="group"`, named Import review for screen readers only. Focus it while drafts remain, otherwise the section. Tab begins with remaining drafts (D-407).
- When the response removes a restored confirmation trigger, include the single sign-on card in organization authentication and the application intake card in job settings (each a `role="group"` named by its heading), plus the next actions section in the case room (D-410).
- In the import rail, focus the `section` named by `aria-label` when Delete disappears with a registered or staged row. Use the shelf section on the materials shelf. Give staged rows individual keys so the next row never inherits the pressed Delete (D-437).
- Where losing a confirmation action would focus the page destination, add a region only if all three conditions hold. In measurement, the next Tab scrolls the original location offscreen or returning there takes more than 10 Tabs. The section survives the response. It already has a visible heading naming it. This covers the publication card in job details (`role="group"`), excluded companies in privacy, recording a pass in the candidate room, interview scheduling in conversations and the profile materials shelf. Use the page destination if the whole section disappears (D-420).

### Key repeats and announcements on close

Use `ui/press-repeats.ts` as for inline forms, inline confirmations and the import rail. Suppress repeats of the closing Enter everywhere until keyup or a fresh Enter. This prevents reopening from the restored opener regardless of destination, whether Enter closed from a field, an internal button or Close. Allow a fresh Enter after mouse or Esc dismissal (D-412). Apply the same protection to both confirmation and cancellation in a `ConfirmPopover` (D-420).

- Red error banners (`Banner` with `role="alert"`) that appear behind an open overlay or as it leaves must render again exactly once after the page settles. Include the closing interval and the render that completes a submission or load active at close. Wait for loading to finish and for one second after each focus move since removal, as for Toast text. Render again within three seconds of overlay removal or banner insertion. For banners inserted at close, omit `role` until that second render without changing appearance. Otherwise readers may announce only the restored focus or announce an early banner twice (D-370, D-442).
- Defer this render while focus is inside the banner or an overlay opened from it remains open. Rendering would remove that focus or overlay. Once interaction leaves the banner and focus stays still for 250ms, render again once (D-386).
- For a Toast created during an overlay or at close, show the box immediately. Write only its sentence into the invisible `role="status"` region present from the start in `Toaster` after overlay removal and one second of stable focus. Use 250ms if the overlay stays open. Radix announces Toasts unrelated to overlays (D-440).

### Inline editing

Apply `entry-form-door.ts` to forms that open in place of an opener without opening another overlay. These include profile entries such as work, education and skills, bulk skill entry, import review editors sharing the same shell, company introduction and facts, company and job talking points, evaluation criteria, the job picker opened by Propose a job in conversations, and phone changes and recovery code regeneration inside settings.

**Opening (D-401, D-402, D-404, D-418).** Wait `OVERLAY_OPEN_FOCUS_DELAY` after appearance. Move focus only if it remains on `body`, the containing dialog (which can take focus when the opener disappears), or the element focused when the form appeared.

- Focus the first enabled input, select, checkbox or text area. Skip buttons and links. Skip formatting tabs for the introduction body, use the country code selector for phone changes and the password field for recovery codes. Without any usable field, focus the first enabled button (Cancel when there are no jobs to pick).
- Respect focus moved during the delay. If a response opens the form later (Edit and apply for imported company introductions and facts), use the element focused at activation instead of at appearance. Preserve moves to other fields or actions during the request.
- Block repeats of the opening Enter from reaching the form until keyup or a new press. Skip forms present without activation, including phone entry before registration of a number and recovery code forms rendered again after another action.

**Closing (D-399, D-402, D-404).** After saving, submitting, cancelling or pressing Esc, wait `OVERLAY_OPEN_FOCUS_DELAY`. Restore the original opener only if focus remains on `body` or the dialog containing the opener. Respect intervening focus changes. Discard restoration if another form opened and stayed open.

- Return to Edit on the original row, the section's Add action, Propose a job, or Change or Regenerate in settings. If deleting an evaluation criterion removes its opener, focus the section's Add action. Avoid the adjacent opener that inherited its index. When overriding job talking points, keep the form open while Save override spins. Close and restore focus only on success (D-406).
- In both settings forms, Cancel restores the opener. Sending a phone verification code or regenerating recovery codes successfully advances to a step without an opener. Skip restoration. For recovery codes, opening or cancelling ends any earlier action watcher. Only section focus (D-403) applies after successful submission.
- Cancelling import review edits restores Edit and apply on the same card. Saving starts the card watcher because success removes the card. Use the section, the review container and the page destination in order (D-405).

### Keep focus visible while scrolling

- Where content scrolls beneath a sticky element (the right panel header or settings tab notices), set `scroll-padding-top` on the scroller to the element's measured height. Avoid fixed guesses and viewport fractions. Extra padding makes visible fields jump during typing (D-334, D-336).
- Have the shell header, footer and public job bottom bar pass their own heights to the document. Reserve those heights at the top and bottom. Leave elements inside sticky bars in place. A targeted section supplies only the gap below the bar. Keep a fixed allowance for bar height only until measurement arrives (D-369).
- During onboarding, release both shell bars below 30rem viewport height and reserve no space. When a footer notice appears, scroll the activated button into view once (D-367). After onboarding, release the normal shell header only below 15.5rem. Reserve no space then and scroll its contents normally (D-384).
- Document scrolling cannot move elements inside a sticky side rail through padding alone. Keep rails that fit visible between bars. At the page bottom the column end may push the top just under the header. Release taller rails to scroll normally. If a rail grows and stays sticky during interaction, focusing a lower element beyond the available space makes the browser scroll to the page bottom. The column end then pushes the rail into view (§2, D-371).
- While only the actions stick in a decision rail, apply `scroll-margin-top` to elements scrolling behind them. Include the action height measured by the rail and the gap to the bar. Reserve it only while the actions alone stick (D-380).

### Structure, labels and symbols

- Give each view exactly one h1 through `PageHeader`, `JobTabsHead` or `CardTitle as="h1"` on an entry card. Descend one level at a time. `CardTitle` defaults to h2 and takes `as` for nesting. Put only title text inside h1. Place chips and counts alongside in `titleAside`.
- Name each `role=dialog` from the instant it opens, including loading, error and missing data states. Use `DialogTitle` for `Dialog`, `label` for `ConfirmPopover` and `SlideOverTitle` for `SlideOver` (D-319).
- Give every input a visible label through `Field`, or use `aria-label` when its purpose is visually obvious, as for toolbar search and Select.
- Pair every meaningful colour with text and shape (§4, §5, §9). Include visible words with action icons. Avoid buttons showing only a star, arrow or ×. Include the visible words in the accessible name (WCAG 2.5.3, D-153).
- Exclude characters with Unicode property `Extended_Pictographic` from displayed text. Characters such as ☀, ⚠ and ↔ can become colour emoji on some devices. Use stroked SVG icons from `ui/icons.tsx`. The markers ✓, ✗, ○, ★, ✦, →, ←, ↑ and ↓ lack that property and may accompany words (§5).

### Target sizes

For coarse pointers give buttons, links, tabs, menus, options, switches, chip removal buttons and handles at least 44×44 CSS px with `.coarse-hit-target`. Apply it directly to text inputs too (D-211). Exclude inline links in prose. Preserve visual density and keep adjacent targets separate.

- The shared `Button` face uses only `.coarse-hit-height` for 44px height. As with a mouse, its longest word and padding determine width. Never shrink below the word in a row. The census checks the 44px width (D-296).
- The six one-time code boxes are an exception at 44px high and 36px wide (`.coarse-hit-height`, D-230). Divide the weekday row on a slot card equally among seven textless outer boxes 44px high. Allow widths below 44px only when the inner row is narrower than 308px (`.coarse-hit-height` and `pointer-coarse:flex-1`, D-282).
- Calendar availability and interview blocks require only the 44px minimum width because their height represents duration (D-282). Avoid buttons for displays with no action. Read-only calendar blocks in the decisions scheduling panel expose type, date and time, skip Tab and have no target minimum (D-284).
- Apply `STANDALONE_LINK_CLASSES` from `ui/cn.ts` to standalone text links including breadcrumbs, back, view all, openers, step rows, link rows and contacts (D-212).
- For both rows of wide shell navigation, use a 44×44 `<a>` containing a single `<span>` pill the same size as for a mouse. Only on touch, surrender the lower bar's vertical padding to the target (`pointer-coarse:py-0`, D-300).
- With fine pointers the target equals the visible box. On desktop meet WCAG 2.5.8 (24×24 or spacing for 24px diameter circles, axe `target-size`). The axe census in `targets.axe.spec.ts` lists remaining exceptions with owning issues. The list can only shrink (D-064, D-207).
- The touch census checks ja at width 390, then en at 320, 1024 (wide navigation) and 768 with expanded text spacing. None of the three English checks allows exclusions (D-296, D-300).
- The census sees only initial content. For options revealed by interaction (current versus imported values in import review, reasons for passing), the end-to-end journey switches the open page to touch. The table in `option-row-touch.ts` checks rows at least 44px tall, marker and text vertically centred together and marker beside the first line (D-344).
- Journeys showing explanatory chips absent from seeded accounts (source and Verified with method and date) use the same approach. The table in `explain-chip-touch.ts` checks buttons at least 44×44, chip faces inside buttons, no overlap with adjacent targets and identical button and face boxes with a mouse (D-327).

### Reflow and containment

Keep text inside columns and boxes and buttons and links inside their containers even at width 320 and with WCAG 1.4.12 text spacing (line height 1.5, letter spacing 0.12em, word spacing 0.16em).

- Use `PairList` (`ui/pair-list.tsx`) for label and value lists. Keep the label column at least as wide as its longest word. Stack values below labels when the container is narrower than 384px. Use container width throughout these rules.
- Stack each pending invitation in organization settings below 672px of table container width. In columns, keep headings, roles, dates and chips on one line. Only email shrinks (D-350).
- For rails that never reach 384px even on wide screens (automatic sharing in privacy and the conditions status area), omit `PairList` and keep pairs side by side. Preserve the label's minimum width, allow up to half the row and wrap inside it (D-287).
- Keep the name column intact beside numbers in report funnels. Move the numbers together to the next line if necessary (D-288). Where labels size a table column by content (motivation and preferences in a candidate room), cap it at half the container and stack values below labels under 256px (D-290).

**Panels.** Change layout based on height only when sticky content would crowd out the reading area.

- In a narrow sticky `SlideOver` header, stack controls and name on separate rows so the name uses the full width. At 320×568 the header occupies at most half the viewport height (`tests/axe/panel-band.axe.spec.ts`, D-293).
- Below 30rem (480px) panel height, keep only Expand, Close, position, Previous, Next and notices sticky. Scroll the name with content. Without notices the sticky portion takes at most half the viewport at 844×390, 667×375 and 320×256, and at most two thirds at 320×180. Keep Close fully visible even at the bottom (same spec, D-329).
- If that sticky box is also narrower than 35rem (560px), as at 400% zoom at 320×256 and 320×180, collapse notices into one line. Truncate the red box text to one line with Details (`Disclosure`) and the remaining count `(+1)` on the right. Details reveals Reload and all notices. Cap the sticky box at the viewport bottom and allow internal scrolling when necessary. Keep Close visible even when expanded. Collapsed height stays constant regardless of count and within two thirds of the viewport at 320×256. Keep even collapsed notices on the page with `role="alert"` so readers announce the full text on arrival (`tests/axe/panel-notice.axe.spec.ts`, D-358).
- In connection consent, keep the card for a full request of a candidate or a hiring team member within the screen at 360×668, 375×667, 390×664, 393×659 and 1366×650. Keep the open permission list inside the screen, with its two parts side by side from 640px and stacked below. `tests/axe/consent-scopes.axe.spec.ts` checks both in both realms (D-494).

### Calendar layout

- Size the time axis to its widest label with a 44px minimum. Only when an availability block has less than 60px inside, stack start and end on two lines and omit the locale’s range separator. `tests/axe/decision-calendar.axe.spec.ts` opens the decision calendar panel (D-298).
- Where an interview overlaps availability, give proposed interviews opaque backgrounds. Centre the availability time in the longest uncovered interval and omit it unless every line fits. Keep the time in the accessible text and popover. `tests/axe/calendar-overlap.axe.spec.ts` checks the candidate page (D-301).
- Without an interview, show only whole lines from the top, starting with the start time. Show nothing if no line fits. Let CSS use box and line heights to decide the count, avoiding thresholds in minutes or width (D-304).
- Below 60px of inner width, remove horizontal padding from times and interview names and centre them across the space inside the border. Keep each time unbroken. At every width show only whole lines of interview names from the top. In narrow blocks use a short distinguishing label (“Proposed” or “Confirmed” for candidates, the candidate name for hiring teams). Always give the full name, date and time in accessible text and popovers. `tests/axe/calendar-page-slots.axe.spec.ts` checks recruiter availability times and `tests/axe/calendar-overlap.axe.spec.ts` checks candidate interview names (D-318).
- Even in wider blocks, prefer the short label when available if the full name cannot fit vertically. Measure an invisible copy at the name box's width. Update the displayed text without reloading when width, language, letter spacing or font changes (D-323).

### Wrapping text and chips

By default `html` in `app.css` uses `overflow-wrap: break-word` to split only words too long for the line. New headings, paragraphs and values need no wrapping class. Reserve `wrap-anywhere` for values whose columns may shrink below a word's width. Keep it off rows that move items to another line (D-308).

- In rows, wrapping rows, grid columns and content-sized boxes (bubbles, `inline-flex` links and wrapping chips), apply `wrap-anywhere` directly to the element showing a user-entered name, title or body. The consumer supplying the value applies it. Leave shared defaults unchanged. Only when a `flex-1` name column pushes actions down if a word cannot fit (D-299, D-307), use `max-w-full` on the column and omit `wrap-anywhere` (D-309).
- Keep chips with user-entered names whole while they can fit on a fresh line. Wrap the name inside only if the chip alone exceeds the row. Include `PersonChip`, job assignees and interviewers, decision recipients, `SkillChip` and pool type chips containing job names. Truncate only when activation reveals the full text (`PersonRefChip`, `JobRefChip` and names in the top bar). Keep existing table row headings (D-310, D-317).
- In candidate rooms and panels keep skill chips with verification badges and saved evaluation criteria with answers together when possible. Otherwise move the whole badge or answer down. Wrap inside an item only when it alone exceeds the row. Apply the class to the value itself for verification claim names too (D-320).
- Use the same layout for saved criteria and answers shown to the requester on the evaluation request page. To align answers right, give the heading `flex-auto`. With `flex-1` an answer slightly shorter than the row squeezes the heading into a narrow column instead of moving down (D-322).
- Apply the same value rule after clicks or typing, including pool names and deletion prompts, permanent personal data deletion, suggestion Add rows, import review headings and values, and addresses invited under another role. End-to-end tests insert a long word into each open state outside the reflow suite (`apps/web-e2e/helpers/typed-value-fold.ts`, D-311).
- Shared `Confirm` handles its own question with `wrap-anywhere`. Callers omit wrapping classes for it. In `TermCombobox` keep the name and hint together when possible. Otherwise move the hint below the name. Both can wrap internally. A confirmation beside a chip (revoking material sharing) takes its own line only while open. Apply the class directly to import option headings, link names and hosts, material request headings and headings in candidate panels opened from a list and in candidate rooms (D-316).

### Materials and requests

- In privacy, stack the company name, chip and job button below 576px of row container width for companies receiving shared information. Wrap chips within the column and material names anywhere. The reflow suite explicitly checks viewport width 981 just after the right rail appears (D-302).
- Wherever prose includes user-supplied material names or filenames, allow breaks anywhere even in uninterrupted names. Include log rows, shared materials in rooms, import sources and failure messages, and material selection on decision cards. Pass wrapping from the caller and preserve `Banner` defaults (D-305).
- Show full names in place on the candidate materials shelf and registered hiring-side import rows. Avoid ellipses and hover-only or selection-only access that touch users cannot reach. Shelf names use `wrap-anywhere` within their column beside Delete. In registered rows, if name, status and Delete cannot fit together, move status and Delete together to the right below the name. Use `max-w-full` for the full row width and omit `wrap-anywhere` there. End-to-end tests replace names with uninterrupted words at width 320 and check containment and no overlap with neighbours (`shelf-material-name` and `rail-registered-name` in `apps/web-e2e/helpers/typed-value-fold.ts`, D-327).
- Wrap both preview buttons and plain material names in `/privacy` and names under sharing with this company in candidate rooms. Preserve the `/privacy` layout. At widths of 640 or more let names grow vertically within the 150px heading column. Grow the button with the name, align wrapped text left and apply `wrap-anywhere` to the name inside. Plain names rely on document defaults in the fixed column. In rooms let long names take their own line at full width with `max-w-full`. On both open views the reflow suite substitutes an uninterrupted word. Three container-specific entries in `PLANTED_WORD_ROWS` check containment, no overlap and no clipping by the box containing the word (D-330).
- In decision cards wrap the entire material option name beside the vertically centred selection mark. Apply only `wrap-anywhere` to the name and `.coarse-hit-target` to the row's `label` for touch height 44. The `decisions` journey checks `decision-material-option-name` in `TYPED_VALUE_FOLD_ROWS` (D-331).
- On the hiring side wrap names fully in the candidate room's own materials and the résumé row in the evaluation details panel. Apply only `wrap-anywhere` to both names. In the panel wrap within the column beside vertically centred Open and Download links. In the room group the file icon with the name, wrap inside the group and centre the icon vertically against the name so it cannot remain alone above. The `evaluation-requests` journey seeds one shared material for the candidate and checks `room-material-name` and `evaluation-panel-material-name` in `TYPED_VALUE_FOLD_ROWS` (D-333).
- Render staged files, URLs, pasted text and documents from connections with one component. Wrap full names with only `wrap-anywhere` in their column beside vertically centred Delete. Leave 8px between rows. With 10 staged items at width 320 the `import` journey checks wrapping with `rail-staged-name` in `TYPED_VALUE_FOLD_ROWS`. The same test checks that Delete remains beside the name and rows stay 8px apart. It does not check vertical centring. Wrap full search result names inside row buttons in the connected document picker. The axe suite opens it on a second server with an import source client (`dialog-fit.axe.spec.ts`, D-335). These wrapping rules supersede all single-line truncation cases for material names in D-305(4).
- In hiring-side candidate rooms show the entire type and description for requested and planned items under sharing requests. Allow all 1,000 characters without line limits or a separate expansion control. Use only `wrap-anywhere` on the text. If it exceeds one line, give it the full width and move status and date below. The `staff-form-validation-locale` journey seeds one request and one declaration at the field limit and checks `room-request-name` and `room-declaration-name` in `TYPED_VALUE_FOLD_ROWS` (D-343).
- Keep the planned request chip (“Request planned: {stage}”) whole if it fits on any line. Only if wider than a row, wrap between words with `wrap` on `Chip`. Omit `wrap-anywhere` for catalogue text. The same journey inserts the longest English translation at width 320 with normal and expanded spacing. `room-declaration-planned-tag` in `CATALOGUE_TAG_ROWS` checks chip containment, no content wider than its box in the section and no horizontal page scrolling (D-348).
- For cards on the materials shelf keep the response policy and sharing count (“Permission for 2 companies”) together on the chip if possible. Otherwise move the whole count sentence below the policy. Only if it alone exceeds the chip, break once before the number. Keep number and unit together by splitting at the first digit into two unbreakable parts at render time. Preserve translations. Seed data lacks chips with recipients, so the test adds a sharing record to pasted material and inserts the longest English text at width 320 (`expectCountSentenceWhole` in `apps/web-e2e/helpers/typed-value-fold.ts`, D-325).

### Selects and forms

- For work, education and awards on profiles, size the month selector to its longest option with an 80px minimum. Keep it from shrinking while its container is wider than the selector. Show “Month” in full. Give the year 96px when the pair fits. Otherwise shrink the year only as far as its longest option allows. If necessary move the month below the year on the left. Preserve the Japanese and Chinese boxes, which fit together even at width 320 (D-328).
- The end-to-end test sets width 320 while the work form is open (`expectOpenedFormFits` in `apps/web-e2e/helpers/typed-value-fold.ts`, D-321). Check that every option fits its text box in every select in the open form. Measure text in the same font because clipping in a select leaves `scrollWidth` unchanged. Insert “Year” and “Month” from the English catalogue into the four date selectors (D-328).
- By default shared `Select` wraps the selected option in full. Keep its original height for one line. Grow downward only when necessary and keep the arrow vertically centred. User-supplied options have no length bound, including degrees and programmes, jobs, assignees, evaluators and work history names. Only years and months use `oneLine`, sized to their longest option.
- At every checkpoint on open views, the reflow suite checks all visible selects. For wrapping selects display each option too long for one line and check sufficient height for all its text. For single-line selects check every option fits its text box on one line (D-381).
- Apply the same height check to wrapping selects in open forms. Journeys run in Japanese, so insert the longest English catalogue options into the selected employment type and the empty degree or programme option. The journey opening both work and education checks education in place. The browser engine determines wrapping in closed selects. Only Chromium has been checked. Safari and Firefox remain unverified. Engines without wrapping still clip text (D-332).

### Buttons and tabs

- In work achievements and the basic profile introduction, keep the heading left and the polish button (“✦ Polish”) right while they fit. Otherwise (English at width 320) move the whole button to the left below the heading. Keep it on one line. The same check substitutes English text in the open work form's heading and button at width 320 with normal and expanded spacing. Check that content fits its boxes and each inserted label stays on one line (D-324).
- In the company introduction editor use reverse wrapping. Keep tabs left and the polish button right when they fit. Otherwise (Japanese and English at width 320) move the entire button above the tabs at the right edge. Keep tabs on the rule and avoid mid-word breaks in both. After activating Edit, the end-to-end test checks the rendered labels and substituted English labels. Check single-line tab labels, tabs on the rule, button containment, no clipping by the tab group and no overlap between tabs and button (D-326).
- Callers apply `whitespace-nowrap` to short fixed labels (job body Save, Rewrite, Polish, import Add and pending invitation Actions). Leave shared `Button` wrapping long labels between words by default. Let the instructions field and Rewrite wrap as a row. Do the same for the evaluation comment heading and Polish. Keep the button right when it fits and move it intact to the left below otherwise. At every checkpoint in five named views, the reflow suite checks the layout directly, independent of text width. Buttons in `ONE_LINE_BUTTON_ROWS` must have `white-space` set to `nowrap` and one line of content. Wrapping rows must have `flex-wrap` set to `wrap` with the button right on the same line or left below (D-346).

The reflow suite checks for content wider than its box across each entire stable page. Record existing overflowing checkpoints in the exceptions table with the issue that owns each fix. The table can only shrink (D-285, D-286).

### Preferences and regression checks

Follow `prefers-color-scheme` and provide a manual toggle. Respect `prefers-reduced-motion`.

In CI, `pnpm --filter @matchwire/web-e2e test:axe` scans stable candidate and recruiter views in light and dark on desktop and mobile using the same canonical seeds, sessions and URLs as VRT. Record one finding per baseline row with severity, rule, DOM target, scan target, theme, viewport and the `#<n>` issue. Allow only deletions. Fail on new findings and on missing targets or findings. The PR fixing a finding adds the affected view or viewport to the same scan matrix. A passing axe run establishes freedom from regressions only within automated coverage. Check keyboard operation, VoiceOver, reading order and dynamic announcements manually (ADR-0097).

## 13. Pre-PR checklist

Check every UI PR against this list and the design rules stated in the public [Behavior section](../../.github/PULL_REQUEST_TEMPLATE.md#behavior). For changes outside the UI, explain why Design compliance is N/A. Maintainers also record the declaration in each spec's Design compliance section.

- [ ] Add no hue or hex colour outside the four brand colours and two semantic hues (§4).
- [ ] Limit amber to the three uses with words. Grep unused modules for definitions and references (§9).
- [ ] Keep display names and state vocabulary in label modules (§11).
- [ ] Keep explanations out of dashes, parentheses, colons and arrows. Separate names or values only once per string (§11).
- [ ] Distinguish meaning and state with words and shapes (§5).
- [ ] Remove common AI-generated patterns. Check small uppercase, monospace or repeated labels (§10), idle motion and dots (§5), decorative gradients (§4), nested boxes in cards and dialogs (§8 Card) and characters rendered as emoji (§12).
- [ ] Record new WCAG AA text and background measurements in §4 (§12).
- [ ] Use the three count formats without amber or semantic colours (§6).
- [ ] Mask with placeholder and reason without adding to stable messages (§7).
- [ ] State each new route's page type (§2) in the PR's Behavior section. Maintainers also include it in the spec.
- [ ] Use outer `max-w-shell p-6` and one inner `max-w-shell` canvas everywhere on both sides. Keep columns and reading widths inside (§2, `design:check` rule 10).
- [ ] Use §10 sizes and the 4px grid. `--text-*: initial` removes values for `text-xs` through `text-9xl` (rule 12).
- [ ] Translate mock `@media (max-width: 980px)` to `max-[981px]:` because `max-[N]:` excludes N. Match numbers in complementary `max-[…]:` and `min-[…]:`. Rule 13 catches a 1px mismatch within one file.
- [ ] Use `wire-text` for smaller text (§3).
- [ ] Use `Banner` for error and success and `EmptyState` for empty views. Avoid handwritten semantic classes (rule 7).
- [ ] Give PageHeader at most one primary action without shell duplicates. Keep sign-out in the shell menu except on `/org/onboarding`, `/legal-notice`, `/org/legal-notice`, `/welcome` and `/security-setup` (§2, rule 8).
- [ ] Use fetcher and Toast for in-page settings and saves. Reserve scrims for navigation (§1.6). Pass `busy` and `disabled` to submit and `disabled` to fields. Let shared controls retain disabled focus without local `readOnly` or state. Immediate-result actions skip sending visuals and queue presses in order (§8).

## 14. Mockups and design issues

Start from what a person feels and needs in the situation.

- Read the full relevant implementation, schemas, shipped components, `decisions.md` and `docs/product-canon.md`. Describe the person’s situation and needs before drawing. When delegating, give the scene and circumstances, relevant canon, guidelines and rulings, then your understanding. Avoid component shopping lists.
- Include only elements with a use case. Convey rules and meaning through names, structure and data. Remove dead elements and things that have yet to happen. Reuse components and vocabulary. Verify every UI noun against code.
- Check what the system can derive before asking someone to list it. Base empty states and scale on canonical data and established page patterns. Show key facts structurally.
- Treat feedback as an example of a broader rule. Apply it throughout and inspect the entire design against your criteria before presenting. Take responsibility for quality. Cancel if you cannot fund a thorough pass.
- Explain decisions through who sees what, what they do and what happens. Keep implementation details subordinate or in implementation issues. Include the split and landing order in the design ADR.
- A handoff marked canonical or approved carries no approval by itself. Require recorded maintainer words before treating a choice as settled in an issue or PR.
