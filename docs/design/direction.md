# Visual direction

On 2026-07-05, the maintainer chose **A, an airy card layout that readers can scan quickly**.
The agent produced three proposals. A person made the final choice, as with the
amber rule in the [brand guide](../brand/README.md).

We compared light and dark versions of two screens for each proposal.
Screen S lists candidates. Screen J shows a job and its hiring funnel.
The choice shaped the shared controls, app shell and route migration.
This record describes the proposals. The [design guide](README.md) sets
the current rules for the design system (ADR-0097).

## What the three proposals shared

1. **Palette.** We used the four brand colors and their shades and tints.
   They are ink navy `#1a1a2e`, paper `#fafafa`, wire blue `#4a6cf7` and
   match amber `#ff9e2b`. Varying the opacity of ink navy gave us neutral
   shades. The guidelines would define colors for errors and successes.
2. **Dark mode.** We designed a dark palette with a `#12122a` background,
   `#ececf4` text, `#8ba0ff` wire blue and unchanged amber. Surfaces use
   slightly lighter navy shades from `#17173a` to `#1e1e44`. Borders use
   translucent text color. We studied japan-dev for light mode and TokyoDev
   for dark mode.
3. **Amber marks a human decision.** Screen J uses amber twice for the
   accepted state, once on the funnel dot and once on the record badge.
   Both have text labels. Screen S has no amber. We kept amber out of
   selection and hover states, tabs, links and decoration.
4. **Wire blue for text.** Standard wire blue on paper measures 4.21:1,
   below the AA threshold of 4.5:1 for small text. We used `#3b5ce8` for
   wire-text and wire-solid, and kept `#4a6cf7` for shapes, borders and
   large numbers (22px and up). In dark mode a single `#8ba0ff` token
   gives 7.48:1 even for text. We proposed two steps, equivalent to
   wire-500 and wire-600, for the design guidelines.
5. **Sample data.** Each proposal showed the same six fictional candidates,
   one anonymous, and the same Senior Backend Engineer job (J-102).
   The funnel showed 12 applications, 8 past screening, 5 interviewing,
   2 offers and 1 acceptance. We used no personal data or names of real
   people, companies or reference services.
6. **Product terms.** All three proposals took labels from the implementation.
   The following descriptions give their meaning in English. The guidelines would
   settle the final wording in the rules for status chips.
   - `intent-labels.ts` (ADR-0084) distinguishes people staying put, those
     open to the right offer and those actively looking.
   - `verification-labels.tsx` distinguishes verified information,
     information that needs review and self-reported information.
   - `consent-labels.ts` (ADR-0067) labels anonymous publication.
   - `candidacy-labels.ts` (ADR-0089) supplies the five funnel stages above.
7. **Filtering and disclosure.** Following ADR-0093, we excluded protected
   attributes and proxies such as age, gender and nationality. Each sidebar
   always explained that filters cover only job requirements. As on BizReach,
   we masked anonymous candidates' details and explained the reason. One
   sentence gave the current disclosure level and the conditions for disclosure.
8. **Count badges.** Navigation counts, including pending decisions, used a
   neutral color. We left the question of amber for counts to the semantic
   color rules in the first guidelines.

## A. Space for scanning (japan-dev)

A bright, spacious console gives each candidate a card. As on japan-dev,
limiting the details on each card lets readers scan quickly and focus on the
candidate.

- **Density.** We prioritized readability per candidate. The base font is
  15px with a line height of 1.7. Cards have 20–24px padding and 14–18px radii.
- **Chips.** The top tier covers job search intent and desired pay.
  It uses wire text on a 10% wire tint. General attributes such as skills
  use a 6% ink tint. Verification badges have a wire outline. Capping
  saturation at the first tier leaves amber easy to distinguish.
- **Selection.** Selected facets use a filled blue checkbox, blue text and
  a count pill. Active filters and navigation items use pale blue pills.
- **References.** We drew on japan-dev cards and facet counts (§2.5),
  LinkedIn's Set alert (§2.2-2) and BizReach's explanations of masked fields
  (§2.3-2). We adapted the live count in Tenshoku Draft's sticky footer
  (§2.4-4) into a floating pill.

## B. Dense controls (BizReach)

Tables, segments and bulk actions help hiring teams compare many candidates
on a single screen. Reversed navy colors and dividing lines carry the brand.

- **Density.** The layout spans 1440px. It uses 13px text, a line height
  of 1.55, 40–44px rows and 4–6px radii. Screen S always shows checkboxes,
  a bulk action bar and filters for all, new and unread candidates.
- **Chips.** Both tiers use outlines without fills. The first has a wire
  outline and wire text. The second has a neutral outline. Filled areas
  distinguish selections in reversed navy from decisions in amber.
- **Selection.** Selected segments and navigation items use paper text
  on ink navy. Dark mode reverses the pair. This inversion serves the
  same purpose as the gold tabs on Tenshoku Draft (§2.4-5).
- **References.** BizReach informed the funnel strip, segments, bulk actions
  and compact quota display (§2.3). Tenshoku Draft informed the status tabs,
  saved search names and sticky footer (§2.4). LinkedIn's two panes informed
  the density (§2.2-1). Our routes still use separate pages.

## C. Contrasting densities

A compact table on screen S supports comparison. Spacious cards on screen J
give readers room to make decisions. A single wire connects the funnel
stages, reusing the pulse motif from the brand guide.

- **Density.** Both screens use 14px text. Screen S has 52px rows and no
  bulk actions. Screen J has 16–22px of card padding.
- **Chips.** The first tier uses a 14% wire tint, the second a 7% ink
  tint. The first tier sets the saturation limit.
- **Selection.** Facet pills, segments and navigation items use white text
  on solid wire blue. Dark mode uses ink navy on pale blue. This gives
  selection the strongest emphasis of the three proposals.
- **References.** We simplified the BizReach table (§2.3-4), used japan-dev
  spacing for details (§2.5-1) and adapted its facet counts (§2.5-2)
  into pills. The funnel line comes from the brand guide's single wire.

## Measured contrast (WCAG AA)

For each pair we added 0.05 to each relative luminance and divided the
lighter result by the darker one. All pairs used for body and small text
meet or exceed 4.5:1.

| Mode  | Pair                                                           | Ratio   | AA(4.5)                                     |
| ----- | -------------------------------------------------------------- | ------- | ------------------------------------------- |
| light | Body ink on paper (#1a1a2e / #fafafa)                          | 16.34:1 | ✓                                           |
| light | Body ink on white surface (#1a1a2e / #ffffff)                  | 17.06:1 | ✓                                           |
| light | Secondary fg-muted on paper (#4f4f68 / #fafafa)                | 7.59:1  | ✓                                           |
| light | Secondary fg-muted on white surface (#4f4f68 / #ffffff)        | 7.92:1  | ✓                                           |
| light | Small text fg-faint (counts) on paper (#6e6e87 / #fafafa)      | 4.74:1  | ✓                                           |
| light | Small text fg-faint on white surface (#6e6e87 / #ffffff)       | 4.95:1  | ✓                                           |
| light | Link/chip wire-text on white surface (#3b5ce8 / #ffffff)       | 5.41:1  | ✓                                           |
| light | Link wire-text on paper (#3b5ce8 / #fafafa)                    | 5.18:1  | ✓                                           |
| light | wire-text on wire-tint 10% (#3b5ce8 / #edf0fe)                 | 4.76:1  | ✓                                           |
| light | wire-text on wire-tint 14% (#3b5ce8 / #e6eafe)                 | 4.52:1  | ✓                                           |
| light | Button text white on wire-solid (#ffffff / #3b5ce8)            | 5.41:1  | ✓                                           |
| light | B selection paper on ink (#fafafa / #1a1a2e)                   | 16.34:1 | ✓                                           |
| light | Accepted badge ink on amber-tint 16% (#1a1a2e / #ffefdd)       | 15.14:1 | ✓                                           |
| light | (Reference) Standard wire text on paper (#4a6cf7 / #fafafa)    | 4.21:1  | Large text only (22px+), AA 3.0 ✓           |
| light | (Unused) Small amber text on paper (#ff9e2b / #fafafa)         | 1.98:1  | Brand guide prohibits this in all proposals |
| dark  | Body on background (#ececf4 / #12122a)                         | 15.60:1 | ✓                                           |
| dark  | Body on surface (#ececf4 / #191938)                            | 14.44:1 | ✓                                           |
| dark  | Body on surface (#ececf4 / #17173a)                            | 14.65:1 | ✓                                           |
| dark  | Secondary on background (#a9a9c4 / #12122a)                    | 7.99:1  | ✓                                           |
| dark  | Secondary on surface (#a9a9c4 / #191938)                       | 7.40:1  | ✓                                           |
| dark  | Small text on background (#8f8fb0 / #12122a)                   | 5.87:1  | ✓                                           |
| dark  | Link/chip wire on background (#8ba0ff / #12122a)               | 7.48:1  | ✓                                           |
| dark  | Link wire on surface (#8ba0ff / #191938)                       | 6.93:1  | ✓                                           |
| dark  | Button text ink on wire (#12122a / #8ba0ff)                    | 7.48:1  | ✓                                           |
| dark  | B selection ink on paper (#12122a / #ececf4)                   | 15.60:1 | ✓                                           |
| dark  | Accepted badge text on amber-tint 18% (#ececf4 / #3d2b2a)      | 11.33:1 | ✓                                           |
| dark  | (Reference) Amber dot/border on background (#ff9e2b / #12122a) | 8.88:1  | ✓                                           |

The amber rows show representative composites. The proposals used 15–18%
amber on backgrounds and surfaces. Each combination comfortably passed AA.

## Selection record

On 2026-07-05, the maintainer chose **A** over the dense enterprise
layout in B and the mixed layout in C. Its light touch worked equally well
for hiring teams and candidates.

## Follow-up work

- The first guidelines and the design system ADR would incorporate A.
  That work covered semantic colors for errors, successes and count
  badges, status chips and final funnel labels, count formatting, standard
  wording for masked fields and the two wire tokens described above.
- The plan was to apply A to UI primitives, the app shell and all 40 routes
  during migration.
