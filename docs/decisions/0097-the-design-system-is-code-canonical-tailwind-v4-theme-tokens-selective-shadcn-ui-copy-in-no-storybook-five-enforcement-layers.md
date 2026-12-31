# 0097 — The design system is code-canonical: Tailwind v4 theme tokens, selective shadcn/ui copy-in, no Storybook, five enforcement layers

Status: Accepted (2026-07-05), revised in place 2026-09-05 — the base64 job-log fallback for refused VRT failure artifacts is retired; the artifact upload is the single PNG transport; revised in place 2026-12-11 — real-page pictures are no longer shot in the mobile-dark project; revised in place 2026-12-11 — the settings modal's faces are pictures of its card alone, two faces keeping the whole page; revised in place 2026-12-13 — the retired fallback's history shortened; revised in place 2026-12-19 — real-page pictures are shot in the light projects only, and the tablet-dark project is gone

## Context

matchwire's UI is built and maintained by AI agents in fresh sessions, with one human
maintainer deciding, not drawing. The brand fixes four colors and the
amber-is-for-human-decisions law (`docs/brand/README.md`); the visual direction is a
human-selected mock proposal recorded in `docs/design/direction.md`. What was
missing is a design **system**: where the canon lives, what tokens and components are
made of, and how rules survive agents that never attended a design review. A
conventional design-tool-centered system (Figma libraries, Storybook, a heavyweight
component framework) optimizes for human designer collaboration — a workforce this
repo does not have.

## Decision

1. **Code is the canon; Figma is non-canonical.** The merged code plus the design
   guideline `docs/design/README.md` are the single source of truth for the UI. Design
   tools may be used for exploration, but nothing in them is binding, nothing may be
   required reading to build a screen, and disagreements resolve in favor of the repo.
2. **Tailwind v4 `@theme` is the token substrate; shadcn/ui is copied in selectively.**
   The guideline's token vocabulary (§3) is implemented as Tailwind v4 `@theme`
   variables — one place where name↔value lives in code. UI primitives are not taken
   from a component dependency: where a shadcn/ui pattern fits, its source is copied
   into the repo (vendored, editable, AGPL-safe); everything else is written in-house
   against the guideline's component vocabulary (§8).
3. **No Storybook.** A running catalog is served by the product itself: a `/styleguide`
   route rendering the primitives in both color schemes, verified by Playwright visual
   regression. Storybook is re-evaluated only when (a) external OSS contributors start
   submitting UI work, or (b) the shared component count exceeds 30 — whichever comes
   first. Until then its build surface, dependency train, and drift risk buy nothing a
   product route cannot.
4. **Design conformance is enforced in five layers**, each with an owner:
   ①token lint — styles must come from the `@theme` tokens; ②component API —
   primitives encode the rules so misuse does not compile; ③agent input — the
   guideline itself, short enough to read every session, wired from `AGENTS.md` and the
   spec template's Design compliance section (this decision); ④runtime verification —
   the `/styleguide` visual regression plus design conformance in `verify` browser
   checks (ADR-0057); ⑤review — the review skill flagging guideline violations and
   the design and VRT 🟡 items in `.claude/REVIEW.md`.

   Layer ① as completed (migration waves 1–4): "styles are token-origin
   only" is now **fully enforced with zero exception files**. The profile editor's legacy class
   vocabulary (`.page`, `.error`, `.saved`, … — 14 names) had its `app.css`
   `@layer base` definitions deleted outright (only the `:root`/`body` document base
   rules remain, plus the `@theme` tokens), and `design:check` rule 6 keeps the names
   enumerated with an **empty** `LEGACY_CLASS_ALLOWLIST`: every file, existing or new,
   is born clean, and a className reference to any of the names fails CI. Re-adding an
   allowlist entry is no longer a migration seat — the classes have no definitions to
   render — so the set stays empty.

   Layers ④⑤ as shipped: layer ④ is (a) the merge-blocking `vrt` job in
   `.github/workflows/ci.yml` (the fan-in job `check`, the
   context the ADR-0078 ruleset requires server-side, waits for `vrt` and is red when
   `vrt` failed or was cancelled, ADR-0227; listing `vrt` in the ruleset by name would
   take the fan-in's place; for a stack the merge gate also refuses a red row, ADR-0007) — a separate Playwright config
   (`apps/web-e2e/playwright.vrt.config.ts`, no globalSetup; the dev server boots on
   dummy env, no Postgres/Redis) captures every `/styleguide` section in the shared
   list (`apps/web-e2e/helpers/styleguide-sections.ts`, `SECTIONS`) × {light, dark}
   at 1280×720 plus 2 mobile full-page smokes at 390×844
   (`tests/vrt/styleguide.vrt.spec.ts`, `just test-vrt`) against baselines committed
   under `apps/web-e2e/tests/vrt/__screenshots__/`. A section is shot on a page that
   draws it alone (test-only CSS stops drawing the rest of `main`), so its picture
   does not depend on what stands above it: a section's place in the full page has
   a fractional part, and a fraction of a pixel repaints glyph edges and 1px rules. The comparator carries two
   tolerances: `maxDiffPixels: 0` (one counted pixel fails the shot) and a per-pixel
   colour-distance `threshold` of 0.05 (`helpers/vrt-comparator.ts`, max YIQ delta 88;
   Playwright's default of 0.2 allows 1409), so one token step of auxiliary text —
   `fg-faint` → `fg-muted`, YIQ distance 326 (dark) to 393 (light) — is a counted
   difference while render jitter of ≤5/255 per channel is not. Baselines are **Linux(CI)-rendered
   only** (darwin/win32 refused by `.gitignore` + a tracked-files guard test) and they
   change **only as PR commits sourced from the failed run** — CI never
   writes baselines back; storage is plain git until `__screenshots__` exceeds ~50MB
   cumulative, when LFS/shallow-history is re-evaluated here. The red that a UI
   change draws on purpose fails the required `check`, so that PR cannot merge until
   its baselines are in and `vrt` is green on its head. The failed run's
   PNGs travel as the failure artifact (`vrt-failure-<attempt>`, 3-day
   retention) into the same operator-committed PR-diff flow — never a CI
   write-back. That upload is the ONLY PNG transport. A base64 job-log fallback for refused
   uploads ran from 2026-08-08 until its removal on 2026-09-05; a refusal
   is a billing-side event the maintainer's Actions spending limit solves, and
   while it lasts baseline harvest waits for the month to roll over. **Primary diagnosis is not the PNGs: it is
   the text summary the vrt test step itself prints** — a
   `--- VRT DIFF SUMMARY ---` block listing `status pixels ratio snapshot` per
   failed shot (also appended to the job summary), so "what moved, and by how
   much / was this even a visual failure" survives an artifact store that is
   refusing every upload. The PNG artifact is the **secondary** route, needed
   only to re-take a baseline. And (b) the fixed
   design-conformance checklist the `verify` judge scores for UI-touching changes
   (the `verify` skill). Layer ⑤ is the review skill's §13 machine-checkable
   sweep (the `review` skill) and the two 🟡 design items in `.claude/REVIEW.md`;
   the VRT item reads the baseline PNG diff itself, not an intent line in the PR body.

   Pinning font selection makes the Linux baseline's rendering identity explicit and independent of
   Playwright worker allocation. `test:vrt` is the single local/CI entrypoint: on Linux
   its launcher applies a repo-owned, process-local fontconfig that strongly aliases
   only `Noto Sans JP` to the installed `Noto Sans CJK JP` family, then verifies the
   package's installed state and its exact version, fontconfig family/file resolution,
   and Chromium's actual platform family before the full suite. A focused CDP probe
   renders the same CJK sample across a runtime-derived `K` workers and again with `K+2`
   test slots; every raw PNG hash and platform family must agree across both runs.
   macOS/Windows remain advisory and never pretend to satisfy this Linux contract. The
   `fonts-noto-cjk` version the committed baselines were rendered with is **pinned** in
   `VRT_FONT_CONTRACT.packageVersion` and asserted by exact string match before Chromium
   starts: the same package, family, and file can still ship different glyphs
   across versions, and a glyph absent from every baseline would otherwise drift
   invisibly. The lane installs the version `.github/actions/noto-cjk-font` pins by
   checksum (ADR-0040), so a mismatch fails by name in the PR that moved one of the two
   pins without the other, instead of landing as an unexplained baseline diff on an
   unrelated PR; recovery is re-taking the baselines under this ADR and moving both pins
   in that same PR. A pixel change still follows the failure-artifact
   flow above and may be collected only after two independent fixed-environment runs
   produce identical SHA-256 manifests. The one exception is a shot whose two files
   differ in bytes but look alike: either file may be committed, and `vrt` on that
   head is then the second run that has to agree with it. Three PRs ran `vrt` a
   third time, and in each a pair of runs differed only in pixels the comparator
   does not count.

   **The harvest stays on CI.** A trial used a Linux container on a
   maintainer's machine to reproduce the CI runner. Its output differed
   from the runner's, so it could not replace CI for baseline capture.
   Ten committed baselines spanning all four projects were deleted and re-taken in
   `mcr.microsoft.com/playwright:v1.61.1-noble` — once under `--platform=linux/amd64`
   on Apple Silicon and once natively on arm64 — carrying the `fonts-noto-cjk` version
   the pin names and the fontconfig this layer applies. Zero of ten reproduced CI's
   bytes on either arm. Four differed in DIMENSION (a styleguide section 849×339 →
   849×338, the mobile full-page smoke 390×13301 → 390×13172), which puts the family on
   METRICS rather than antialiasing; the six that kept their dimensions differed on
   0.55–9.3% of their pixels at channel deltas up to 230, too large for AA rounding and
   consistent with the same cause. The CPU was not the variable — six of the ten were
   byte-IDENTICAL between the emulated x86-64 arm and the native arm64 one, and the
   other four differed between the arms by at most 1 in a channel — two of them landing
   on the very same wrong dimension, 390×13172, and the other two deviating from CI over
   bounding boxes that differ only in their right edge (x=36..1207 against x=36..1240,
   identical y range) with diff pixel counts within 1% of each other. The leading
   candidate is the FONT ENVIRONMENT the container inherits, which this layer's contract
   does not reach: the runner carries 124 fontconfig entries to the image's 80, the DejaVu
   family, Lato, Liberation Sans Narrow and Ubuntu Console being runner-only, so every
   glyph and every CSS fallback outside the ONE family `VRT_FONT_CONTRACT` strongly
   aliases resolves through a different chain on the two sides. Its mechanism is the one
   the effect has — the deviation moves line-box height, which is what font selection
   does — but it is NOT the only difference measured, and the next attempt must not read
   this as an elimination. Several of the inputs compared differ. The font set does. So
   do the CPU features, which the runs pinned above additionally weigh against from CI's
   own side: their hosts split two `GenuineIntel` to two `AuthenticAMD` and all four
   report `392 passed`, with `run-vrt.ts`'s before/after manifest witnessing
   `changed=0` — though that green licenses only "inside the comparator's tolerance",
   never byte-identity, since the config sets `maxDiffPixels: 0` beside the per-pixel
   `threshold` of 0.05 described above (max YIQ delta 88); what makes it enough here is
   that the local deviations exceed that tolerance by orders of magnitude. And so does glibc —
   `2.39-0ubuntu8.6` on the runner against `2.39-0ubuntu8.7` measured in both local
   arms, a gap the arm-to-arm agreement therefore cannot rule out. `fontconfig`,
   `libfreetype6` and `libharfbuzz0b` carry identical versions and both sides run
   Playwright 1.61.1's Chromium, while the image additionally carries a
   `libharfbuzz-icu0` the runner does not. About any input outside that comparison this
   ADR claims nothing — including whether it was sampled. Both sides pass the pin
   identically, which is the finding: the contract pins one family and one package
   version, never the fallback set. Timing agreed independently — CI's `vrt` job runs
   end to end in 5m00–5m22s, of which the 390-shot VRT step is 3m06–3m25s, while the
   emulated ten-shot subset alone took 5m26s.

   What a future attempt must prove is not the equivalence of ONE machine but the
   equivalence of EVERY machine that harvests, and the two-run gate above does not
   carry that. Its force today comes from CI being a single fixed environment; move
   the harvest local and both runs move with it, so their agreement testifies that the
   SHOT is deterministic and says nothing about whether that machine renders what CI
   renders — the gate keeps its name while what it watches is swapped out, and Docker
   Desktop, Rosetta and macOS all update underneath it. So environment equivalence is
   a precondition to be proven per machine and per run, never a property proven once:
   a local harvest route may ship only with a preflight in the shape
   `vrt-font-preflight.ts` already uses for the font package — re-take a few
   already-committed baselines first, compare bytes, and REFUSE to harvest on a
   machine that does not reproduce them, naming which baselines diverged and how to
   recover.

   The accessibility check extends layer ④ with a permanent axe smoke in the same merge-blocking
   `vrt` job. It does not own another fixture universe: `helpers/vrt-inventory.ts`
   is the one inventory for the stable candidate/staff URLs, storage states, seed
   functions, and light/dark × desktop/mobile projects used by both VRT and axe;
   axe reuses VRT's global setup, real servers and the one browser definition per
   project. The scan waits for hydration, busy states, dialogs (a modal face settles
   on exactly one), toasts, fonts, and animations to settle, then applies WCAG
   2/2.1/2.2 A/AA axe rules to every stable face in all four projects. Its
   line-oriented baseline records impact, rule, DOM target, scan target, theme,
   viewport, and the issue that tracks the repair. Runtime comparison fails both new
   findings and stale entries, while a git-parent ratchet forbids additions and
   permits removals only — so a face that carries a finding joins the inventory (or
   that viewport of it) in the PR that fixes it, never with a ledger line. A green axe run is an automated
   regression signal, not a WCAG-conformance claim; keyboard and assistive-technology
   verification remain human/browser work under the design checklist.

   **The real-page pictures are shot in light only.** A page
   picture (`tests/vrt/pages.vrt.spec.ts`, `tests/vrt/legal-notice.vrt.spec.ts`)
   is taken in the light projects alone: at desktop, at mobile, and at tablet
   for the pages that opt in. Every page test carries `VRT_PAGE_SHOT_TAG`
   (`helpers/vrt-projects.ts`), and `playwright.vrt.config.ts` gives every
   project whose theme is dark a `grepInvert` on it, so desktop-dark runs the
   styleguide's sections alone and mobile-dark runs the styleguide's mobile
   full-page smoke alone. There is no tablet-dark project, because no test
   would run in it. The styleguide keeps its pictures in the four desktop and
   mobile projects, and axe keeps scanning the same four. The EE lane reads
   the same projects, and its page tests carry the tag too, so no dark project
   shoots an EE page either. This replaces the earlier decision on question 10
   of the test reduction review to keep every picture. The archived record
   preserves that decision.

   The reason is that the dark scheme is made of tokens alone. Product code
   has no Tailwind `dark:` variant, every `@theme` colour is a `light-dark()`
   pair or one value for both schemes, the hand-written rules after `@theme`
   carry no raw hex, `rgb()` or `color-mix()` (colour enters only as
   `var(--color-*)` or a Tailwind token name), and no `@media` or `@container`
   switches a colour. A dark value is therefore the same at every width and on
   every page, and it reaches a picture through the styleguide: the colour
   tokens section (`sg-tokens`) draws a swatch of every `light-dark()` token
   but `amber-tint`, whose writers `design:check` rule 4 (`AMBER_ALLOWLIST`)
   confines to the human-decision components, and the styleguide draws those
   components (`sg-button`, `sg-state-chip`). The light pictures see layout
   and copy, axe's dark scans see contrast, and rule 5 (`checkCanonSync`)
   turns red by name when only one side of a token's dark value moves.

   The history agrees. Across the 461 commits that rewrote a baseline before
   the removal of mobile-dark page shots, a page's mobile-dark picture was rewritten 1,982 times, and only 5
   of those rewrites came without the same page's mobile-light picture in the
   same commit; three were `4fed88a84`, where desktop-dark moved
   too, and the other two (`60bc9eadb`, `4d2c89426`) were render jitter of a
   few pixels. Across the 517 commits that rewrote a baseline before the remaining
   dark page shots were removed,
   a page's desktop-dark picture was rewritten 2,468 times, and only 5 of
   those rewrites came without the same page's desktop-light picture. One was
   `d1209176e`, which rewrote `page-job-switcher` when the
   comparison threshold was lowered to 0.05; three were `4fed88a84`, the same
   8 pixels of glyph-edge jitter; and one was `06681bd99`, where a
   fix stopped selecting the job switcher's first row, so the row's
   `ink-tint` ground disappeared. That last one was a real change of 19,164
   pixels that only the dark picture saw; it was intended, not a regression,
   and the light baseline still draws the old ground and passes.

   Before each set of pictures was deleted, breaks were run through CI on
   throwaway pull requests. Each break that moves a colour moved the §3 table
   to the same value, so `design:check` stayed green and only the pictures and
   axe could see it. For the mobile-dark pictures:

   | Break (run)                                                                                           | desktop-dark page | desktop-dark styleguide | mobile-dark page | mobile-dark styleguide | axe dark (desktop / mobile)                     |
   | ----------------------------------------------------------------------------------------------------- | ----------------- | ----------------------- | ---------------- | ---------------------- | ----------------------------------------------- |
   | P1 `fg-muted` dark `#a9a9c4` → `#55556b`, a token with a swatch (48586137955)                         | 127/127           | 19/37                   | 126/127          | 1/1                    | color-contrast on 88 / 88 faces (1,651 / 1,094) |
   | P2 the dark-only `--shadow-card: none` and `.shadow-card` rules removed (48586159433)                 | 0/127             | 0/37                    | 0/127            | 0/1                    | 0 / 0                                           |
   | P3 `past-wash` dark `rgba(0,0,0,.35)` → `rgba(255,255,255,.35)`, a token with no swatch (48586188061) | 2/127             | 0/37                    | 2/127            | 0/1                    | 0 / 0                                           |

   Every page whose mobile-dark picture went red had its desktop-dark picture
   red in the same run, and no light picture moved. P2 moved nothing anywhere:
   the card shadow's ink at 5–6% opacity is less than one level per channel
   over the dark background, so the rule has no pixel to lose. P3 showed the
   one break that only page pictures saw, a token with no swatch, so the desktop and tablet trial
   first added the `star` and `past-wash` swatches to `sg-tokens` and then ran
   these breaks for the desktop-dark and tablet-dark pictures:

   | Break (run)                                                                              | desktop-dark page | desktop-dark styleguide | mobile-dark styleguide | tablet-dark page | light pictures | axe dark |
   | ---------------------------------------------------------------------------------------- | ----------------- | ----------------------- | ---------------------- | ---------------- | -------------- | -------- |
   | P-wash `past-wash` dark `rgba(0,0,0,.35)` → `rgba(255,255,255,.35)` (50449694932)        | 2/127             | 1/37                    | 1/1                    | 0/1              | 0              | 0        |
   | P-star `star` dark `#f2c94c` → `#8ba0ff` (50449708697)                                   | 2/127             | 1/37                    | 1/1                    | 0/1              | 0              | 0        |
   | P-amber `amber-tint` dark `rgba(255,158,43,.18)` → `rgba(139,160,255,.18)` (50449720737) | 10/127            | 2/37                    | 1/1                    | 0/1              | 0              | 0        |
   | P-ink the `bg-ink-tint` ground removed from the consent page's account box (50449734027) | 3/127             | 0/37                    | 0/1                    | 0/1              | 0              | 0        |

   P-wash and P-star reddened `sg-tokens`, and P-amber reddened `sg-button`
   and `sg-state-chip`, so every colour token's dark value now reaches a
   styleguide picture. P-ink reddened only the desktop-dark pictures of the
   three consent pages. It changes no token value, so neither the styleguide
   nor axe can see it, and the light pictures cannot either: the comparator
   (`helpers/vrt-comparator.ts`) counts a pixel only when its YIQ distance
   exceeds 88.0, and the removed ground measures 83.9 in light (`(242,242,243)`
   on white) against 110.4 in dark (`(40,40,69)` on `(25,25,56)`).

   The maintainer decided on 2026-12-19, with the P-ink result in hand, to
   delete the pictures anyway and to keep this as the hole that remains: a
   surface of `ink-tint` appearing on a page or leaving it, over a white
   surface, is seen by no picture. The same arithmetic leaves a `surface-2`
   surface appearing on the page background (`bg`) unseen, about 30 in light
   against about 115 in dark. The other faint tokens (`wire-tint`,
   `error-tint`, `success-tint`, `amber-tint`, `border-soft`) clear the light
   threshold. The history above holds one such change in 517 commits, an
   intended one, and the deleted baselines stay in git. Lowering the threshold
   to 0.045 or darkening the light `ink-tint` would close the `ink-tint` hole
   at the price of rewriting stale light baselines or changing the design
   canon; neither was taken.

   What guards the hand-written rules' colours is this: today they hold no
   raw colour, so colour reaches them only through `@theme` tokens, whose
   values rule 5, the styleguide's swatches and the light page pictures
   watch. No rule stops a raw colour being written into `app.css` (rule 1
   reads `.ts` and `.tsx` only), and a raw colour written inside a rule bounded
   by the dark scheme is seen by a picture only where the styleguide draws
   what the rule styles; axe's dark scans still see the contrast it moves.

   **The settings modal's faces are pictures of its card alone, except two
   (2026-12-11).** Of the 28 page entries that open the settings
   modal, 26 shoot the modal's card (`dialog-wide-card`) as one element
   captured alone (ADR-0194 rule 6): the card's box at desktop, 896×640 laid
   out on a half pixel that the capture rounds outward, and the whole 390×844
   screen at mobile. The candidate's account tab over `/privacy`
   (`settings-modal-account`) and the staff account tab over `/company`
   (`staff-settings-modal-account`) stay whole-page pictures, the two that see
   the scrim over the page under it; both pages also have their own picture.
   The page under the card was 60.5% of those pictures' area at desktop and
   44.6% at mobile, and of the 1,422 rewrites of the 84 pictures in 99
   commits, 487 (34%) changed only outside the card, 423 (30%) only inside it
   and 512 (36%) both. The four corners outside the card's rounded border
   (about 55 pixels each) would show the page through the scrim; 10 of the
   940 desktop rewrites changed only there, all in `869ad5aeb`, and with a date on
   the page under one the card would turn red daily, so the capture hides the
   page rather than keep them. A tab taller than the card scrolls inside it:
   neither the whole page nor the card shows the part below, and the faces
   that need their last rows scroll the tab to its end before the shot.

Recorded with this decision: the guideline's **semantic-color exception** — a minimal
two-hue palette (error red-family / success green-family) as the sole exception to the
brand's four-color rule, under the conditions fixed in the guideline §4 (low
saturation, measured WCAG AA in both schemes, mandatory shape+text redundancy, no
decorative use). Selected by @yujiosaka, 2026-07-05 (design approval); values and
measurements live in the guideline, which is the canon for future changes.

## Alternatives considered

- **Figma as canon** — the industry default; rejected because the builder population is
  agents: a binding artifact outside the repo is invisible to every session, drifts
  silently, and demands a license and export pipeline for a designer we do not employ.
- **Adopting a component library as a dependency (MUI/Mantine/Chakra, or shadcn/ui via
  registry updates)** — faster to first screen; rejected because the four-color +
  amber-law identity means overriding a theme everywhere it matters, upgrades become
  re-audits of the overrides, and the AGPL core should not lean on a large UI
  dependency it cannot freely reshape. Copy-in keeps the code ours and diffable.
- **Storybook now** — the standard catalog; rejected because with zero external
  contributors it duplicates what a `/styleguide` product route does under real app
  CSS, while adding a second build system to keep green. Concrete re-evaluation
  triggers are part of the decision so this stays a posture, not a dogma.
- **Fewer enforcement layers (guideline only, or lint only)** — cheaper; rejected
  because agents forget prose (needs lint), lint cannot see semantics like "amber only
  for human decisions" (needs component APIs and review), and none of those catch
  rendered-pixel drift (needs the visual catalog). The layers exist because each one
  fails alone.

## Consequences

- Every UI-affecting change has one reading path: `AGENTS.md` → `docs/design/README.md`
  (+ this ADR) → tokens/primitives in code; specs declare design conformance or N/A.
- All five layers are live: ① `design:check` (fully enforced since the four
  migration waves — legacy definitions deleted, rule 6 allowlist empty, every route
  born-clean), ② the primitive layer + `/styleguide`, ③ the guideline
  wiring, ④ the `vrt` CI lane + the `verify` design checklist,
  ⑤ the review/REVIEW.md wiring.
- Copy-in means we own bugfixes for vendored primitive code; acceptable at this
  component count, revisited by the same trigger as Storybook (>30 shared components).
- Changing the visual language later (new hue, new density) is an edit to the guideline
  and this ADR — a human decision with provenance, never an ad-hoc PR side effect.
