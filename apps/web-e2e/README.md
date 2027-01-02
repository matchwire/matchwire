# @matchwire/web-e2e

[Project](../../README.md) · [Web app](../web/README.md) · [Development](../../docs/development/README.md)

Real-browser product journeys, visual regression, and accessibility checks.
These journeys run against the actual app and a dedicated PostgreSQL database. Seeded
browser tests do not by themselves verify external model, SMTP, or OAuth services.

The [default checks](../../docs/development/README.md#check-a-change) run
helper tests that launch Chromium even if you skip the journeys. They use
the same Playwright browser as the journeys. The
[UI exploration tests](#ui-exploration-browser) use a separate
`quality-playwright` browser.

## Run the lanes

Install dependencies, start local infrastructure with `just up`, and build the
app's workspace dependencies. Stop a dev server occupying this checkout's web
port before running the browser lanes.

```bash
pnpm turbo run build --filter=@matchwire/web^...
pnpm --filter @matchwire/web-e2e exec playwright install chromium
just test-e2e
just test-vrt
WEB_E2E_PORT=$(node scripts/dev-ports.mjs web) pnpm --filter @matchwire/web-e2e test:axe
```

The `just` commands supply `WEB_E2E_PORT` from the checkout's port calculation.
The Playwright configurations own their app servers. Direct package scripts
default to the harness's standard port unless you supply the variable.

`MW_E2E_WEB_SERVER=prod` selects the production web bundle for the E2E lane;
run `pnpm build` first. Every PR revision (including each stack layer) starts
the full E2E suite and the independent fixed MCP/UI journey through `e2e.yml`,
except that the release PR's head skips the full suite (ADR-0041); a newer push
to the same PR cancels the run on the revision it replaced.
Manual `workflow_dispatch` uses the same suites; there is no nightly duplicate
or label opt-in. Reproduce the production E2E lane locally with:

```bash
pnpm build
export DATABASE_URL=postgresql://matchwire:matchwire@localhost:5432/matchwire
export WEB_E2E_PORT=$(node scripts/dev-ports.mjs web)
pnpm --filter @matchwire/web-e2e db:prepare
MW_E2E_WEB_SERVER=prod pnpm --filter @matchwire/web-e2e test:e2e
```

The dev lane's per-test and assertion timeouts are three times the production
lane's, from one definition ([helpers/lane-budget.ts](helpers/lane-budget.ts)):
the dev server compiles routes on demand, and a busy machine stretches short
tests past the production budget, which fails `chromium` and leaves the serial
chain behind it unrun. The production lane keeps Playwright's defaults, so CI is
unchanged. A test's own `test.setTimeout` does not scale with the lane. Measure a
walk's duration against its budget on the production lane
(`MW_E2E_WEB_SERVER=prod`), not on the dev server.

Every lane of `playwright.config.ts` reads the production indexing policy,
whichever server it boots: a listed job's response carries no `X-Robots-Tag`, and private routes
carry `noindex`. The lanes pin the deployment from one definition,
[helpers/deployment.ts](helpers/deployment.ts), instead of inheriting it from
the dev server's `NODE_ENV` or the machine's environment.

The production bundle counts password sign-ins, sign-in links, sign-ups,
password changes, password resets and the requests for a verification or
reset mail by client address, and every browser of a lane reaches its server
from one address. A walk that signs in or signs up therefore sends from an
address of its own
(`isolateRateLimitBucket`, [helpers/rate-limit.ts](helpers/rate-limit.ts)):
`signIn`, `signInStaff` and `staffSignInWalk` draw one before each walk, and a
spec that fills the sign-in or sign-up form itself calls the helper in a
`beforeEach` or before the walk, and again for a browser context it opens
itself.

One lane of `playwright.config.ts`, the `calendar-connected` project's, boots
with a calendar connector client. Its values are made up
([helpers/calendar-connector.ts](helpers/calendar-connector.ts)), and the
pinned lane holds the same two variables empty, so the settings specs keep
reading a deployment with no calendar integration. On that lane
`tests/calendar-connected.spec.ts` walks the two availability calendars of a
connected person whose read of external events is cut off, whose Google does
not answer, and whose connection has expired — and the same person's decision
panel, opened from a schedule card, whose 3-day grid says the last two. The walk never reaches the
calendar provider: the lane's server loads
[helpers/calendar-provider-preload.ts](helpers/calendar-provider-preload.ts),
which answers Google's free/busy and token endpoints by the seeded row's
access token (events, a 503, or a 401 with the refresh refused) and refuses
and records any other host. The web app's `start` script assigns
`NODE_OPTIONS` itself, so the lane's command is that script with the file
added to the assignment (`calendarLaneCommand`). The walk fails if any request
leaves the lane's server or the server refused one. The lane shares the
pinned lane's database.

No lane server of `playwright.config.ts` or `playwright.vrt.config.ts` (the
accessibility lane reads the second) fetches a host that is not loopback. Each
server reads its proxy from the environment, and the proxy is a closed
loopback port, so a fetch the product makes to a host a person wrote — a link
row's icon — is refused at once and the product takes the failure path it
already has. Loopback stays direct: the embedding and LLM stub, the object
store and the database answer as before. The pin is one definition,
[helpers/outbound.ts](helpers/outbound.ts), spread on every server. It closes
`fetch` and requests on Node's default `http` and `https` agent; a client that
brings its own agent or dispatcher, and a raw socket, are not routed.
Node marks reading the proxy from the environment as experimental and prints
one warning per server at boot.

The in-page lens counters in `helpers/tab-moves.ts` wait for every observed
lens request to terminate before comparing the control round with its latency
budget. A successful HTTP response followed by `net::ERR_ABORTED` retains its
finite response-start/end timing: the router may cancel a stream after its data
lands. The caller still asserts the expected URL, idle panel and contents.
Other network failures, absent timings and rounds without a measured read fail
the observation; they never stand in for a zero-duration read. Reset also waits
for the previous round, so its late response cannot enter the next sample.

## Walks on the production lane only

`tests/offline-unloaded-code.spec.ts` runs on the production lane only
(the dev lane skips it): the app reads code ahead — its routes without a
page, and every route of the role on screen — in a production build alone
(`docs/decisions/0261`). It cuts the line
with `context.setOffline`, which stops code files as well as data — aborting
`.data` requests, as the other transport walks do, would let the code through
— and each walk needs a fresh context, whose browser cache holds a route's
code only because the app read it ahead.

`tests/slot-fit-read-failure.spec.ts` walks the two propose forms when the
read of their per-slot word is cut off. Its two walks that cut the line run
on the production lane only, for the same reason: the word's route is first
used with the line down, and only a production build has read its code
ahead. Its walks that fail that one read alone run on both lanes.

## Database isolation

[helpers/db.ts](helpers/db.ts) derives `mw_e2e_<port>` databases from the
connection host and port. Separate auth/configuration lanes have additional
port-derived databases. [helpers/prepare-db.ts](helpers/prepare-db.ts) applies
migrations, installs the queue schema and BM25 index, and truncates fixture
tables. **These are disposable test databases.** Never adapt that reset helper
to an ordinary development or production database.

The stateful journeys run as a serial chain in two columns. The first column
runs on the pinned lane's server and database, behind `chromium`; the second
runs on the second pinned lane — a server with the pinned lane's environment
on its own port and its own `mw_e2e_<port>` database — behind its own
`bootstrap-second`. One project of each column runs at a time, so both workers
stay busy, and neither column sees a row the other wrote.
[playwright.config.ts](playwright.config.ts) lists the two columns and the
eight things their order carries: seven are states no earlier project on the
database may have left, and one is a row an earlier project leaves —
`decisions-matched` reads the decision log's list, which is drawn only because
`evaluation-requests` seeded a record, so the two run on one database in that
order. A spec does not name its database: `withDb` and the seed
helpers read the running project's column
(`pinnedDatabaseUrl` in [helpers/db.ts](helpers/db.ts)), so a spec moves
between the columns by its project's place in the config alone.

`db:prepare` prepares the E2E databases before a production app starts. Local
E2E global setup also prepares them. For residue management, see `just
e2e-db-sweep` and [scripts/db-sweep.ts](scripts/db-sweep.ts).

## VoiceOver walk

[`voiceover/`](voiceover/README.md) holds a measuring instrument a person runs
on a Mac: it turns VoiceOver on, drives the app in a headed browser, and
records what VoiceOver said after a scene. It is not a lane — no CI job and no
`pnpm` script runs the walk, and `playwright.config.ts` does not see its files
(`docs/decisions/0270`). How the walk counts a reading is a pure function with
its own unit test (`voiceover/timeline.test.ts`), which this package's `test`
script runs.

## Real Japanese input walk

[`real-ime/`](real-ime/README.md) holds a second instrument a person runs on a
Mac: it types through the macOS Japanese input method into a browser it
started, and records the key and composition events that reached the page.
Like the VoiceOver walk it is not a lane — no CI job and no `pnpm` script runs
it, and `playwright.config.ts` does not see its files (`docs/decisions/0270`).

## Run one spec

Filter with `--grep "<title>"` (pnpm consumes `-g` as its own flag). Stateful
journeys run in an ordered chain, so a single project needs its seed project
too: `--project=bootstrap --project=<X> --no-deps --workers=1`, or
`--project=bootstrap-second` for a project of the second column. A
`Cannot find module … dist/index.js` at config load means the workspace build
above was skipped. An `mw_e2e_<port>` database another checkout migrated drifts
(`relation … already exists`): drop it (`DROP DATABASE mw_e2e_<port> WITH
(FORCE)` on the Compose database) and run `db:prepare` again.

## Harvest VRT baselines from CI

Setup, screenshots and the inherited axe configuration use `en-US` and `Asia/Tokyo`. The Japanese font probe checks glyph coverage. Dedicated Japanese geometry tests still exercise line breaks.

The PR browser lanes keep their runner, browser and font versions and call no
apt: Chromium's libraries come with the runner image, and the shared
`noto-cjk-font` action installs the two CJK font packages the baselines were
rendered with (`fonts-noto-cjk`, and `fonts-wqy-zenhei`, the fallback for
Japanese in monospace text and, outside the VRT fontconfig, in the sans-serif
stack), from the cache or the Ubuntu pool, once each pinned checksum
matches (ADR-0040). The Noto version and `VRT_FONT_CONTRACT` move in the same
PR. A library
the image lacks stops Chromium at launch and the error names it. A failed font
download is not a reason to replace VRT baselines or weaken the test budget.

Baselines are rendered on CI only (ADR-0097): a UI change opens its PR, `vrt`
fails on purpose, and the PR commits the PNGs. `vrt` is part of the required
`check`, so the PR cannot merge until the PNGs are in and `vrt` is green on
that head. Read the failure from the job's
`--- VRT DIFF SUMMARY ---` block first; a red every open PR shows alike is not
your diff. Download `vrt-failure-<attempt>`: a new shot lands in
`vrt-new-baselines/`, a changed shot as `test-results/<spec>-<project>/<name>-actual.png`,
which becomes `tests/vrt/__screenshots__/<name>-<project>-linux.png`. Commit
only what two independent runs produced byte-for-byte alike, after viewing
every PNG. The second run is `gh run rerun <id> --failed` on the same head, or
the run of a later push that moved no picture. If a shot's two files differ in
bytes but look alike, commit either one without a third run first: `vrt` on that
head compares the committed file with a fresh render. If the shot passes, those
two agree in every pixel `vrt` counts. If the summary lists the shot again, it
still moves, so find the cause instead of committing the other file. When a
rebase conflicts on a baseline, take `main`'s and let CI re-shoot those shots —
the right baseline is main's content plus your change, and only CI renders that.
Before predicting which shots move, name each baseline's subject: the persona
whose seed the VRT spec's URL and `prepare` load — trace from the
`pages.vrt.spec.ts` entry to the
seed function and its callers in `helpers/vrt-seed.ts`, never from an issue's
or spec's line number or the seed row that happens to mention the field,
because two worlds can seed the same field on different people. The market-rate chapter (`seedVrtMarketWorld`) moves Hanako Test's market
counts on `/reports` and the candidate home by forty, which the community
baselines of those pages carry; the market-rate card itself is a fragment of
the EE web bundle, and its pixels are the private side's lane to pin (the
search world's seeker Mirai Ito keeps the saved JPY floor her ▼ is drawn from).

A page picture (`tests/vrt/pages.vrt.spec.ts`) is taken in one place, after
one procedure: open, the entry's own `prepare`, then the wait the axe lane
uses for the reads a face starts after it opens (`settleOwnReads` in
`helpers/own-reads-settle.ts`: the router idle, React's committed tree holding
that router state, three frames with nothing moving — "What the settle waits
for" below describes it and what it cannot see), then the entry's test-only
CSS, then the shot. A face whose reads do not arrive within 15 seconds is a
red naming the entry, and no picture is taken. The entries keep the waits
their `prepare` names — a panel's `aria-busy`, a tab's content — as the record
of what each picture means to show; the procedure's wait is the net under
them, for the entry that names none (the evaluator's candidate panel and the
job brief's fit count had none). The spec holds the procedure on
`desktop-light` by delaying those two reads by 1.5 seconds and reading the
face once, the moment the procedure returns, and by holding one back for good
and requiring the procedure to throw; `helpers/vrt-shoot.test.ts` keeps the
page spec to its one shot. An entry with `subject: "dialog-card"` is a
picture of the settings modal's card alone: the shot captures the card
element with everything beside it hidden, and its masks must sit inside the
card, which must sit inside the viewport, or the shooter refuses it. Two
settings entries, `settings-modal-account` and `staff-settings-modal-account`,
keep the whole page and so the scrim over it (ADR-0097, ADR-0194). A page picture is taken in light
only: at desktop, at mobile, and at tablet where the entry opts in. Every page
test carries `VRT_PAGE_SHOT_TAG`
([helpers/vrt-projects.ts](helpers/vrt-projects.ts)), and the `grepInvert`
that `playwright.vrt.config.ts` gives every dark project leaves desktop-dark
the styleguide's sections and mobile-dark the styleguide's mobile smoke
(ADR-0097). The same gaps stay open as in the axe lane: a read
a timer starts (the job brief's occupation suggestions, which draw nothing
today), a read that does not go through the router (the material thumbnails
and favicons, which the entries and the opener wait for by name), and a
passing run records nothing of what each of the entries waited for. The
styleguide and legal-notice pictures do not go through this wait.

A styleguide section picture (`tests/vrt/styleguide.vrt.spec.ts`) is taken on
a page that draws that section alone: just before the shot, test-only CSS
stops drawing every other child of the page's `main` — the header, the
contents list and the other sections. Where a section stands in the full page
has a fractional part, and a section moved by a fraction of a pixel repaints
its glyph edges and 1px rules; in place, adding or removing one section moved
the pictures of every section below it, and a section added, removed or renamed
moved the pictures of every section on the page when the contents list wrapped
onto another line. Alone, every section starts at the same whole pixel, so
such a change moves that section's two desktop pictures and the two mobile
full-page pictures and no other. The section pictures therefore do not show
the header, the contents list or the space between sections; only the mobile
full-page pictures do, at 390 wide. A rule outside a section that changes the
layout inside it would be drawn in the product page and not in the section
picture; the page has none today.

## Find or change a test

| Location                                                       | Purpose                                                                                                                                                           |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [playwright.config.ts](playwright.config.ts)                   | E2E projects, ordering, servers, production switch                                                                                                                |
| [tests/](tests/)                                               | User journeys; several stateful journeys run in an ordered chain                                                                                                  |
| [helpers/deployment.ts](helpers/deployment.ts)                 | Deployment pin every E2E lane spreads (indexing policy)                                                                                                           |
| [helpers/calendar-connector.ts](helpers/calendar-connector.ts) | Calendar connector postures: empty on the pinned lane, made-up on the calendar lane; the Google stand-in's tokens and the lane's command                          |
| [helpers/session.ts](helpers/session.ts)                       | Candidate/staff test sessions                                                                                                                                     |
| [helpers/candidate-seed.ts](helpers/candidate-seed.ts)         | Candidate scenario fixtures                                                                                                                                       |
| [helpers/job-editor.ts](helpers/job-editor.ts)                 | Brief editor walks (posting specs)                                                                                                                                |
| [helpers/panel-reads.ts](helpers/panel-reads.ts)               | Read latency the decision walks hold: slow or held residents, cold open                                                                                           |
| [helpers/panel-read-failed.ts](helpers/panel-read-failed.ts)   | A list panel whose own read is cut off: it stays open over the list, says so where its content goes, and reads again                                              |
| [helpers/card-read-failed.ts](helpers/card-read-failed.ts)     | A decision card's panel or picker whose own read is cut off, open or closed: it stays, says so in place, and reads again                                          |
| [helpers/page-reread-failed.ts](helpers/page-reread-failed.ts) | A page left open through its own re-read on a clock (15 or 5 seconds), lost twice and then arriving: it stays as it was, says nothing, and the next beat reads    |
| [helpers/list-reads.ts](helpers/list-reads.ts)                 | A list page's own read held until the walk lets it go, counted as it starts and ends, with the scrim counter                                                      |
| [helpers/panel-face.ts](helpers/panel-face.ts)                 | What the list panel shows beside what the URL says, recorded in the page: a hand is drawn before the URL moves                                                    |
| [helpers/tab-moves.ts](helpers/tab-moves.ts)                   | Read latency of an in-page lens move (tab, page, endedPage, owner): delayed reads, the scrim/busy counters and where the pending face stood                       |
| [helpers/idle-socket.ts](helpers/idle-socket.ts)               | A worker lets an idle API request socket go a second before the web server's keep-alive close; E2E and visual configurations call it                              |
| [helpers/slide-over.ts](helpers/slide-over.ts)                 | Radix layers: wait for the upper of two to own Escape; close one and wait for its focus return before a key opens the next door                                   |
| [helpers/totp.ts](helpers/totp.ts)                             | A TOTP code the server is certain to reject                                                                                                                       |
| [helpers/job-skill-terms.ts](helpers/job-skill-terms.ts)       | Stand the public-job skill vocabulary after raw job seeds                                                                                                         |
| [helpers/magic-link.ts](helpers/magic-link.ts)                 | Magic-link seeds for the mailer lanes: token, claim, verify URL                                                                                                   |
| [helpers/vrt-seed.ts](helpers/vrt-seed.ts)                     | Visual test world                                                                                                                                                 |
| [helpers/vrt-market-seed.ts](helpers/vrt-market-seed.ts)       | Market-rate chapter data: floors, quartiles, reply plan                                                                                                           |
| [helpers/vrt-fit-seed.ts](helpers/vrt-fit-seed.ts)             | Find world's criteria and fit report: eight rows of fixed lengths, fixed generation instant                                                                       |
| [helpers/vrt-clock-registry.ts](helpers/vrt-clock-registry.ts) | Clock-dependent rendered surfaces, and the ledger of year-less dates allowed outside a mask                                                                       |
| [helpers/vrt-projects.ts](helpers/vrt-projects.ts)             | The browser each light/dark × desktop/mobile/tablet project renders in (tablet is opt-in per page), and the tag that keeps page pictures out of the dark projects |
| [playwright.vrt.config.ts](playwright.vrt.config.ts)           | Visual regression configuration                                                                                                                                   |
| [playwright.axe.config.ts](playwright.axe.config.ts)           | Accessibility configuration (same projects, stable faces only)                                                                                                    |
| [helpers/handed-lengths.ts](helpers/handed-lengths.ts)         | After a new window size: every bar, and every rail when asked, holds what the product hands over at that size, or the wait is red by name                         |
| [helpers/target-size.ts](helpers/target-size.ts)               | Coarse-pointer census: pressable targets, hit boxes, exemptions, and the width a content-width element owes its own content                                       |
| [helpers/reflow-geometry.ts](helpers/reflow-geometry.ts)       | Reflow lane: page overflow, elements past the edge, 24px fine targets, visible overlaps, content wider than its box                                               |
| [helpers/typed-value-fold.ts](helpers/typed-value-fold.ts)     | Typed values and opened menus on scenes a journey has open: the readings inside the e2e journeys, and their tables                                                |
| [helpers/option-row-touch.ts](helpers/option-row-touch.ts)     | Option rows on scenes a journey has open, read under a touch pointer switched on in place: the 44px floor, the group's centre, the mark's line                    |
| [helpers/explain-chip-touch.ts](helpers/explain-chip-touch.ts) | Chips that open an explanation, read the same way where a journey draws them: 44×44, the face inside its button, no crossing; a skill's pill as a wrapping row    |
| [helpers/touch-in-place.ts](helpers/touch-in-place.ts)         | The switch both use: an open page's pointer made coarse over CDP, and put back                                                                                    |

Read a project's dependency chain before selecting one spec in isolation:
later journeys may rely on an earlier project's state. Follow acceptance
criteria when adding tests. For copy changes, update assertions alongside
the locale catalogs; `pnpm i18n:check` does not verify complete browser behavior.

A toast confirms what the screen shows; it is not the signal that a write
finished. An earlier write's toast with the same words stays up for four
seconds and satisfies the wait before the new request has answered. When the
next step reads the database directly, acts in another tab or context, or reads
the clipboard or an API, wait for that write's response or for text the
loader's revalidation changes (`secondPost` in
[tests/company-conflict.spec.ts](tests/company-conflict.spec.ts)).
When the next step presses the same control again, wait for that control's own
settled signal (`aria-busy` gone, `disabled` or `aria-disabled` gone — `toBeEnabled`
reads both): the toast shows at the
response, and a control that ignores presses while its write is in flight
takes the next one only after the revalidation.

The accessibility configuration runs nineteen specs. `tests/axe/pages.axe.spec.ts`
scans every stable face with the WCAG rule set, with axe-core's
`target-size` rule switched on (WCAG 2.5.8: 24×24 or the 24px-circle spacing
on a fine pointer). On the same opened face it then reads every row that
holds a field beside a button or another field, and requires the two to be
the same height and to start at the same top edge
(`helpers/control-rows.ts`, which also names the row it leaves out and the
two rows the desktop projects must find). It opens nothing, so a row drawn
only after a press is not read. `tests/axe/targets.axe.spec.ts` is the coarse-pointer
census: on the mobile projects it opens every stable face — the same
inventory the rule scan walks, company side and candidate side — in its own
`hasTouch` context and requires every pressable target's hit box to reach
44×44 CSS px and to cross no other target of its layer; on the desktop projects it checks
that a wordless outer target fits its face. The coarse walk then opens the face a second
time, in English at 320 wide, and reads four things there: no target under 44×44, none
crossing another, no content wider than its box, and no element wearing
`.coarse-hit-height` (the shared Button face, whose width under a coarse pointer is its own
content's and not a CSS floor) narrower than its own min-content width. The same page is then
resized, not reopened, to two more stops: English at 1024 wide, the first width that draws the
wide navigation, where no target may be under 44×44 or cross another; and English at 768 wide
under the WCAG 1.4.12 text spacing, where no target may be under 44×44 — a target whose 44 came
from its line height loses it there. The three English stops have
no hold table: a red there is repaired. A named reading opens the staff home under touch, in
English at 1024 wide, and requires each link of the wide navigation's two rows to be a 44×44
box around a pill that stays under 44 high, the lower band to stay within 46, and no two link
boxes to cross. In the same opening it reads the header row's yielding order: the upper row's
links stand on one line with the right cluster inside the row, and stay on one line after the
name in the user-menu pill is swapped for a long one and the count for "99+" — the pill
under the 224 cap a long name otherwise fills, still 44 wide with its avatar and chevron, the
job switcher's word on one line. The same spec opens the candidate consent face under
touch, in English at 240 wide, and requires its two buttons to stack, each as wide as the row. The kinds that do not reach 44 yet
live in `COARSE_TARGET_EXEMPTIONS` (`helpers/target-size.ts`), one row per
kind with the face it matches and the GitHub issue that tracks the fix.
Use `#` followed by a positive issue number with no leading zeros for the
accessibility baseline, target exemptions and reflow exemptions.
The table can only shrink. The fixing PR deletes its row. A row whose selector matches
nothing on its declared face reddens the census, and so does an exempt target
that is one of the kinds the shared parts already repaired, whatever the row's
spelling.
A crossing the census does not redden yet lives in `COARSE_CROSSING_HOLDS`
(same file), one row per face and element with the issue that owns it: on that
face a crossing between the named element and an unnamed one is held, and
nothing else is. That table is shrink-only too, a row whose element is not
on its face reddens the census, and it is empty today.

Estimate what a change adds to this lane by counting openings, not faces or
stops. Three specs walk the whole stable inventory, and between them a face
is opened nine times: four by the rule scan (once per project), three by the
target census (ja and then en on `mobile-light`, once on `desktop-light`) and
two by the reflow lane (ja and en on `desktop-light`); a face that narrows
itself away from a viewport loses the rule scan's and the census's openings
there (four on mobile, three on desktop) and keeps the reflow lane's two. On the fastest
of thirty green `main` runs measured on 2026-12-03 (87 faces,
Blacksmith's 4 vcpu, two workers) the accessibility step took 468 seconds: 36
before the first test (the ledger check, the two dev servers, the global
setup), 380 in the three walks — rule scan 228, census 85, reflow 67 — and 52
in the other sixteen specs. That is about 4.4 seconds of wall clock per
stable face, and per opening, on the same two-worker wall clock, 0.66 seconds in the rule scan, 0.33 in the
census and 0.38 in the reflow lane. So a new stable face costs four to five
seconds, and one more opening of every face — a new walk, a locale or a
project added to an existing one — costs half a minute to a minute. A stop
read on a page that is already open costs little beside the opening: the
reflow lane resizes each opened page through eight stops or more and reads
the five readings at each, and its opening costs 0.38 seconds against 0.36
for the census's `desktop-light` opening, which reads once without resizing. A spec outside the three walks is counted by the
openings it makes itself. These are the fast runner's numbers. Over the same
thirty runs, fourteen hours of `main`, the step took 7.8 to 14.7 minutes
(median 8.9): the runner moves it by minutes where a change moves it by
seconds, so one run's duration cannot show a diff of this size. Read the
accessibility step against the visual regression step of the same job, whose
work changes only when the PR also adds a shot: that day the ratio ran from
0.98 to 1.72 (median 1.39), steadier than either step but still wider than
one face, so compare it over several runs with `main`'s runs of the same
hour. The job
holding both steps stops at `timeout-minutes` in `.github/workflows/ci.yml`.

Every spec under `tests/axe/` that reads a product face opens it through
`openStableTarget` (`helpers/axe-stable-target.ts`) and does not navigate by
itself; `helpers/axe-stable-target.test.ts` walks the directory and reddens a
spec that spells the name `goto` — as an identifier or as a string — and the
three specs that read fixture pages only are named in `FIXTURE_ONLY_AXE_SPECS`
(`helpers/axe-entrance.ts`). That walk reads each spec's own syntax tree: it
does not see a `goto` inside another helper the spec calls, a name assembled
at run time, `reload`, `goBack`, `goForward`, or a navigation asked of the
router inside the page.
The opener returns once six things hold, in this order: the face's settle
element is hydrated; the theme is on the root; the reads the face started
itself have arrived and are drawn; no element says `aria-busy`; no toast is
up; and the dialogs in view number one on a modal face, none elsewhere. It
then switches animations off and waits for the fonts. The first, third and
fourth waits have a 15-second ceiling and the other three Playwright's
5-second default; a read that has not arrived by then is a red, not a scan.

The third wait reads two things. The router the app exposes says whether a
read has arrived: no navigation, no revalidation, every fetcher idle. React
says whether it is drawn: before the page loads the opener plants the DevTools
hook React calls on every commit, and the hook keeps the router state the
committed tree holds; the face is drawn when that is the router's current
state. The provider hands each router state to React in a transition, which
commits up to six frames after the router went idle on a macOS dev server —
frames in which the DOM does not move. Three more frames then have to pass
with no commit, no node or text changed and both readings still true, so that
a read an effect of that commit asks for is waited for too: the job room
panel reads the candidate, then the neighbours, then the job reference, one
after another. The wait carries no list of faces or of loading marks:
twenty-eight of the 87 stable faces read after they open (the six staff
settings tabs, the four tabs of the admin with belongings, the seven
candidate settings tabs, the four tabs of the candidate with belongings, the
evaluator's candidate panel, the new job page on either server and the job
brief page, the decision panel, the candidate room and the job room's panel),
and what is drawn while
such a read is in flight is a skeleton on one, a sentence on another and
nothing on a third. If React's tree stops
showing the router's state where the
hook looks for it — a hook of the provider holding an object with
`navigation`, `revalidation` and a `fetchers` map — no face settles and every
spec that opens one is red at the ceiling.
`tests/axe/settle.axe.spec.ts` holds the wait on `desktop-light`: it delays the
account tab's read and the evaluator panel's read by 1.5 seconds and requires
the content, and neither the skeleton nor the loading sentence, the moment the
opener returns; and it holds the account read back for good and requires the
opener to throw. Those three pass on arrival alone when the checks after the
wait outlast the commit, so the same spec also runs the wait on a fixture
page that holds nothing but its two readings: with the router idle, the wait
does not end while the committed state is an older object, while commits keep
coming or while text keeps changing, and ends once they stop.

The candidate settings tabs are read in two shapes. The seeded candidate's
seven tabs are the shape of a person with nothing yet, on a server with no
mailer, push keys or calendar client: the connections tab is its empty
state, the AI tab has no connection, every email cell and the push section
say unavailable, and the security tab has no passkey and no second factor.
The rows a person with belongings meets are read on four more faces, the
tabs of a second persona who has them (`equipped-settings-*`): the security
tab with two-factor authentication enabled and three passkey rows, the AI
tab with two connected AIs, the connections tab with a live calendar row and
one whose grant died, and the notifications tab with its email and push
switches and the row of a browser that receives push. The last two open on
the lane's second server, the only one that carries a mailer, push keys and
a calendar client — all made-up values; the lane sends no mail and no push
and never reaches the calendar provider. The visual lane shoots the same
four faces, and each shot first requires its rows, so a seed or an
environment that falls back to the empty shape is a red. The security and
notifications tabs are taller than the dialog, so those two shots scroll the
tab to its end, where the rows sit; the three lanes read the whole tab either
way.

The staff settings tabs are read in the same two shapes. The seeded member's
six tabs (`staff-settings-*`) are the shape of a person with nothing yet on
the first server: no passkey and no second factor, the mail-unavailable note
alone on the notifications tab, the unavailable face on the connections tab
and the connect guide alone on the AI tab. The rows a staff member with
belongings meets are read on four more faces, tabs of the organization's
admin (`admin-settings-*`): the security tab with three passkey rows (one
named with a single unbroken word), the AI tab with two connected AIs, the
connections tab with two calendar rows and the organization's two import
sources — of each, a live one and one whose grant died — and the
notifications tab with its email and push switches and the row of a browser
that receives push. The last two open on the second server, which also
carries the two import sources' clients, made-up like the rest: the lane
never reaches Google Drive or Notion. The admin's belongings are seeded
right after his session is captured, because his passkeys and connected AIs
hang off the auth row the sign-in walk creates. The import sources belong to
the organization, so the member's connections tab would list them too — on a
server that carries the sources' clients; the first server pins them empty,
and the member's tab stays in its unavailable face. The visual lane shoots
these four faces the same way: each shot first requires its rows, and the
security, connections and notifications shots scroll the tab to its end.

The same server and the same two organization rows draw the import rail's
external-source column on the new job page, which the first server never
draws. One more face reads it there (`admin-jobs-new-sources`): Google Drive
with its “Reconnection needed” chip and the way to the settings, and Notion with
its pick button. The rule scan, the census and the reflow lane read it; no
picture is taken of it. Opening the page reaches neither source. The row of a
source nobody has connected is not read: the seed has none, and taking a row
away would move the connections tab's pictures. The job brief page draws the
same column from the same part and is not opened on this server.

The rule scan, the census and the reflow lane still do not read what a
press opens on those rows: the revoke confirmation of a connected AI, the
disconnect confirmation of an import source, the delete confirmation of a
passkey in either realm, this browser once it receives push, has refused it or cannot,
a passkey registration under way, and the banner right after a connection is
made. Nor do they read the staff security tab with two-factor authentication
enabled (its backup-code line, and the organization that requires it). A
fault in one of those turns none of the three red.

What the settle waits for ends there. A read a timer starts is not waited
for: the job brief asks for occupation suggestions 300ms after it opens, and
in 3 opens of 3 on a macOS dev server that read began after the wait had
ended. Its arrival touched the DOM and left the page's element and character
counts as they were. A read that does not go through a router fetcher (a bare
`fetch`, an image) is not waited for either; on today's faces every read
that changed those counts went through one. A seed or a face that makes such
a read draw something reopens the gap there. A spec that passes does not
record what its face held when it was read.

The census and the reflow lane compare two targets only inside one layer. An edge band is an
element whose computed `position` is `fixed` or `sticky`, whose box spans the
scrollport's full width and whose top or bottom sits on the viewport's top or
bottom when measured (`EDGE_BAND_TOLERANCE_PX` in `helpers/target-size.ts`
owns the 1px tolerance; both browser-side collectors spell the rule alike), and
which takes the pointer. A target's layer is its nearest band, or the flow; a
target whose box overhangs its band's top or bottom is compared with every
target, the band's and the flow's alike. The band stays drawn over the
content, and content scrolled under it is pressed after scrolling it clear, so
a band's button over a flow field is no crossing. Two targets of one band, two
flow targets, a side rail or toast (not full-width) over content, a
click-through frame, and any target's own size are judged as before.
`tests/axe/edge-band.axe.spec.ts` reads fixture pages with both collectors:
dropping a clause of the rule from both reddens at least one page. Neither
lane measures content a band covers that no scroll can bring clear, or two
different bands' targets over each other.

`tests/axe/crop-dialog.axe.spec.ts` reads one face no stable walk draws: the
avatar crop dialog, which opens only after a file is picked. It opens the
dialog over the staff settings' account tab with a picture drawn in the page
and saves nothing. On `mobile-light`, in its own `hasTouch` context, the
census collector must find exactly the dialog's five targets, none under
44×44 and none crossing another, and a tap on the top edge of the zoom slider
must move its value; on `desktop-light` the slider keeps the browser's own
height. The slot card and the grid's blocks of the availability calendar,
which also open only after an action, are measured in the E2E lane
(`tests/uiux-resilience.spec.ts`).

`tests/axe/dialog-fit.axe.spec.ts` reads the five centred dialogs, which also
open only after an action: the avatar crop, the job switcher, the member
invite, the SSO registration and the import rail's connector picker. Only
`mobile-light` runs it, in `hasTouch`
contexts it sizes itself — 320×568, 844×390 and 390×844 — and it saves
nothing. As opened, each card lies inside the viewport, in the middle of the
visible page, with its close control and any title it draws in view and no sideways
scroll; where the content is taller than the viewport the card scrolls to its last control, and the crop dialog's
cancel closes it from there; at 390×844 no card scrolls. Which faces overflow
is pinned only where the margin is wide: the member invite at 844×390
overflows by 18px on macOS and is read either way. The crop frame is a
square inside the card (narrower than 288 at width 320, 288 otherwise), its
picture fills it at zoom 1, and a 40px touch drag moves the picture 40px. The
test moves the card's scroll position itself; it does not swipe the card, and
it does not open the styleguide's sample dialogs.

The connector picker is opened on the second server's new job page
(`admin-jobs-new-sources`), on the Notion row, and read with a search
answered: six made-up names, two of them long. The seeded Notion row is live,
so a search the server received would be carried to Notion with a made-up
token. The search is therefore answered in the browser: the face's context
ends every request that is not a GET or a HEAD itself, wherever it is
addressed — the search with the made-up answer, anything else cut — and,
apart from that, the spec records every request the context sends; such a
request the context did not end, or any request to another origin, is a red,
read before the rows are waited for. The answer
is the router's flat list, built in the spec, so a changed wire shape draws no
rows and the wait for them is red. With the rows drawn the card is read like
the other four — the picker is pinned as scrolling at 844×390 and as holding
its content at 390×844, and read either way at 320×568, where it fits with
21px to spare on macOS — and twice more. A long name is on two lines or more
and no line of a name leaves its row. With one row chosen, the census's
collector hands back the card's ten targets — the search field, “Search”, the
six rows, “Add {selected} selected” and “× Close” — each 44×44 or more and none
crossing another; a row is compared where the list shows it, because the list
scrolls inside itself once its rows pass 320px, so the rows at its lower edge
are compared by the part that shows. Neither “Add {selected} selected” nor the
rail's “Load everything ({stagedCount})” is pressed.
Not read: the picker in English or under a mouse, the Google Drive card (the
seeded grant is dead, so it cannot be opened), the server's side of the
search, and what a list of twenty rows is like to scroll inside a card that
scrolls too.

`tests/axe/panel-band.axe.spec.ts` reads the slide-over's pinned band on the
three open-panel faces of the stable inventory: the candidate panel over the
job room, the company's decision panel and the evaluator's detail panel. Only
`mobile-light` runs it, in contexts it sizes itself. At 320×568 with touch, in
ja and en and again under the WCAG 1.4.12 text-spacing override, the band is
at most half the viewport's height, “Expand” and “Close” sit in a row above
the name and do not meet it, the two summary sentences
are not drawn in the band, and with the panel scrolled to its end the band is
still at the top with “Close” in view. At 1280×720 the name and “Close”
share a row and the two faces whose seed carries the summary draw it in the
band. The evaluator's seeded panel is shorter than the small phone, so its
pinned read has no scroll behind it. The same pages are then made low — with
touch at 844×390, 667×375, 320×256 and 320×180, in ja and en, plain and under
the spacing override, and with a mouse at 320×256 and 320×180 in ja: a panel
under 30rem high pins only “Expand”, “Close” and the list panels' position
and the “Previous” and “Next” buttons, in at most half the screen's height, with the name outside
the pinned box and under it and no summary sentences. A phone on its side has
the buttons in one row and 320×256 has two. At 320×180 the two list panels pin
one row, the “Previous” and “Next” buttons and “Close”, and their position and “Expand” stand in
a row under the name, outside the pinned box (D-385); the evaluator's panel,
which walks no list, is as at 320×256. No shape draws “Expand” or the position
twice. In English under the spacing override the three buttons are within two
pixels of the row's width; where the font makes them wrap, the pinned box is
read against two thirds of the screen. Scrolled to the end, the pinned
box is at the top, “Close” and each enabled “Previous” or “Next” button are
whole on screen with nothing drawn over them, the name has moved up with the
body, and the button that held the focus still holds it. Each list panel is
then opened once more and made 320×180: Tab from “Close” stops on each
enabled “Previous” or “Next” button and then on “Expand”, brought into view
under the pinned box; with the focus on “Expand” the window grown to 320×256
and made low again leaves the focus on the “Expand” drawn there; Enter opens
the subject's own page. The pinned box is
read as the box around “Close” that the browser holds with
`position: sticky`, not by a class name. The candidate's match panel, the job
reference, the chat and the calendar panels use the same band and are not
opened here.

`tests/axe/page-bars.axe.spec.ts` reads the two bars of the onboarding pages:
the shell bar while it draws the steps, and the bar at the page's foot with
its one way on. The accessibility run gives the community server a test
backend URL so both Ready pages show the full connection steps and scroll at
320×480. The visual baselines show the shorter notice for a missing URL.
Only `mobile-light` runs the bar checks, in contexts it sizes itself. On
the candidate's `/profile` (with material), `/conditions` and `/ready` in
onboarding, with touch at 844×390, 320×256 and 320×180 and with a mouse at
320×256, in ja and en: halfway down the page no band stands on the top or the
bottom edge, at the end of the page the foot bar's note and button are whole
on screen with nothing drawn over them, and at the top the steps and the
account menu are on screen; at 320×480 both bars are pinned, and at 390×844
and 1280×720 too where the page is longer than the screen. On `/conditions`, at 320×180 with a
mouse and 844×390 with touch, it walks Tab from the top and Shift+Tab from the
end, and every control the focus lands on is whole on screen and under no
band. On `/ready`, at 320×180 and 844×390, it cuts the finishing send off in
the browser and presses the button from the keyboard at the end of the page:
the notice and the button are whole on screen and the focus is on the button.
`/org/ready` as a member past onboarding opens it keeps the ordinary shell bar
pinned at 320×256 and has no band on the bottom edge, and both at 320×480. The
ordinary shell bar is read on the candidate's home, `/jobs/new` and that
`/org/ready`, in ja and en, with touch and a mouse: at 320×180 and 320×247 no
band stands on the top edge halfway down the page, and at the top the brand
link, the account menu and the navigation button are whole on screen; at
320×248 and 320×256 the bar is pinned. On that `/org/ready` at 320×180, with
the send cut off and the button pressed from the keyboard, the notice and the
button are whole on screen, no edge of the notice is behind a band, and the
focus is on the button. A field on `/jobs/new` keeps the focus and its typed
text while 320×256 becomes 320×180 and 320×256 again. A
field on `/conditions` keeps the focus and its typed text when 390×844 is
turned to 844×390. A band is a box the browser holds with `position: sticky`
or `fixed`, as wide as the page, touching the top or the bottom edge, that
answers a press — not a class name. The first-run admin's `/company` and
`/org/ready` wear the same bars and are not opened: the seed has no admin
before onboarding. Where a bar is pinned, the same spec reads that the
document keeps the bar's height clear. On `/conditions` in onboarding, at
1280×720 and then, without loading again, at 390×844, in ja and en, it walks
Tab from a mark planted at the document's start and Shift+Tab from one at its
end: every control outside the bars stands whole between them when the focus
lands on it (one higher than the room between them: its top edge under the top
bar; a multi-line text field: one line of it), and landing on a control a bar
holds does not move the page. The same walk reads `/jobs/new` at 1280×720 and
320×256 and the candidate's home at 390×844 with touch, and `/jobs/new` at
320×180, where no bar is pinned: every stop, the bar's own controls among
them, is whole on screen. On `/conditions` a
letter typed into a field within 8px of either bar does not move the page. On
`/privacy` the skip link's target is not above the shell bar's bottom edge, a
script's jump to a section at 320×256 lands within 24px under it, and a
document loaded on the section's address does not land above it; at 320×180
the skip link's target and the script's jump land within 24px under the top
edge of the screen. On the public
job page at 320×256 one PageDown moves no further than the height that was in
view over the action bar. "As wide as the page" is read against the body's own
width here. Not read: the two Chinese locales, the text-spacing override, a
pointer press, and any browser but this Chromium.

`tests/axe/page-rails.axe.spec.ts` reads the rail beside a page's body. Only
`mobile-light` runs it, in mouse contexts it sizes itself. On seven stable
faces whose seeded page scrolls its rail to where it is held — the candidate's
`/conditions`, `/search`, a conversation and an engagement, the
company's `/company` and an evaluation request, and the public job page — it
scrolls the page from top to end in ten steps at 1280 wide and at the narrowest
width where that face stands the rail beside the body: somewhere the page moved
and the rail's top edge did not, and there the rail stands under the shell bar,
not behind it, within 32px of its bottom edge (of the top of the screen on the
public job page, which pins no bar). One pixel narrower no box but the bars is
held. The candidate's job posting is read apart: its rail is the decision frame's with a rest under its
hands, two boxes. At 1280×720 and at 941 wide the card of hands is held, the
comparison under it moves with the page at every step with its foot on screen
before the page ends, and with the comparison scrolled behind the held hands
the middle of the gap over them is not the comparison's to the pointer, and
a sheet as large as the hands' box behind their cards and the strip over that gap are painted in the page's ground
(940 wide holds no box but the bars); at the top of the page the hands start
at the rail's own top edge and nothing of the rail is in front just above
them. At 1440×900 both are held, one under the other as at the top of the
page; on a window with exactly the room for the two boxes, both are held the
same way, and one pixel lower the comparison moves; back at 1280×720 it moves
again — all with no reload. On the candidate's `/profile` with two
documents the rail is higher than that room and moves with the page at every
step, and every control in it that Tab reaches from the top and Shift+Tab from
the end is whole between the bars when the focus lands on it. The staff's
candidate page is read the same way: its rail is the decision frame's with the
comparison over the hands, the foot of the hands is past the room, and with
the body made 1500px longer than the rail inside the test it moves with the
page at every step and hides no control the keyboard reaches. On a window the
test makes high enough for those hands and half the rest short of the whole
rail, the hands are held and the rest moves with the page; with the page half
way down, one Tab from the last control in the hands and one Shift+Tab from
the first control in the body land on a control in the rest that is whole
between the held hands and the bottom of the screen. On `/conditions`
the rail is held at 1280×720, moves with the page at 1280×560 without a
reload, and is held again at 1280×720. On onboarding `/profile` at 1280×720,
scrolled to the end, it types into the rail's paste field and adds the text —
once by pointer, once by keyboard alone — so the rail, which fits
and is held there, grows past the room:
the paste field, its add button, the added row and the import button stay
between the bars, and once the mouse has left the rail (pointer) or the focus
has landed outside it (keyboard) it moves with the page at every step. A rail is a box the browser holds with
`position: sticky` that is no wider than six tenths of the page — not a class
name. Not read: the faces whose seeded page is too short to scroll the rail to
its place (`/ready`, `/org/ready`, the organisation and job settings, both
`/decisions`, the pools, a candidacy and a decision; the staff's candidate
page is read only with its body made longer), a decision frame whose hands
fit on one window and not on another, a rail that grows while nobody works in
it, hands that grow over a held rest while the person works in them, the foot bar's share of
the room, a viewport lower than 30rem, the document before its script runs, the other
locales, touch, and any browser but this Chromium. The gap under the bar may
be anything from 0 to 32px.

`tests/axe/panel-notice.axe.spec.ts` reads where the list panel's red notices
stand once its body is scrolled, on the candidate panel over the job room at
1280×720 and at 320×568 with touch. Only `mobile-light` runs it, in contexts it
sizes itself. At the foot of the panel it types a comment into the team
evaluation and presses “Save” with the send cut off in the browser: the
notice is inside the pinned band, under the band's controls, the pressed
button is on screen below the band, and what was typed is still in the field.
It then cuts the panel's own read and asks the router to read again: that
notice and its one hand are on screen, and the hand reads again and the notice
leaves. Back at the top, the notice that still stands is above the body and
covers none of it. Nothing is written: no send leaves the browser. The re-read
is asked of the router inside the page, not by a hand a person has. The touch
page is last turned on its side (844×390) with the send's notice standing: the
notice is inside the pinned box under the “Previous” and “Next” buttons, and the pressed button
and the field with what was typed are on the same screen, and “Details” is not
drawn there.

Before that, both scenes make the window low and narrow as well (320×256 and
320×180, a window zoomed to 400%), where the panel folds its notices to one
line (D-358). With the send's notice standing and the panel at its foot, the
pinned box is two thirds of the screen at most at both sizes and leaves more
than 44px under it, “Close” is whole on screen with nothing drawn over it, the notice is one line
high, cut, and still holds its whole sentence under `role="alert"`, and
“Details” is a closed disclosure inside the pinned box. The read is then cut as
well: the pinned box keeps its height, “Details” says `(+1)`, the read-again hand
is not drawn and Tab from “Details” does not stop on it. “Details” is opened from
the keyboard at 320×180: the focus stays on it, what was on screen under the
pinned box stays where it was (within the pixel a scroll position is rounded
to), the pinned box ends at the screen's foot at most with “Close” still
whole on screen. At 320×256 the two opened notices reach the screen's foot:
Tab goes on from “Details” through the read-again hand into the body, the
notices fold, the control the focus lands on is whole between the lower
pinned box and the screen's foot, and growing the window to 320×568 leaves
the focus there; opened again, one Shift+Tab back inside the pinned box keeps them open, and
once the focus has wrapped to the body's foot they are folded the same way. Opened again
at 320×180, Tab goes to the read-again hand, whose middle is inside
the notices' own scrolling box with nothing drawn over it; Enter reads again
and that notice leaves while “Details” stays open; the notice left holds no
control, and in a window lower still (320×128), where it is higher than its
box with any font, Tab from “Details” stops on the box itself. Back at 320×180, the
focus is still on the box, and Tab from “Details” lands on “Expand” under the
name: the notice folds and “Expand” is
whole between the pinned box and the screen's foot. At 320×256, opened again, the pointer presses “Save”: the send
leaves (and is cut off again). Folded again at 320×256, the
keyboard's walk back below is repeated. Last, with the focus on “Details” the
window is grown to 320×568: “Details” is no longer drawn and the focus is on
“Close”. How high the opened notices are is not read, only where the pinned
box ends.

The same two scenes walk the keyboard back. From the last control at the foot
of the panel, Shift+Tab is pressed until the focus is inside the pinned box
again, and every control of the body it lands on that fits under the pinned
box starts under it: on the candidate panel before any notice and with the
send's notice standing, at both sizes and turned on its side, and on the
calendar's panel with its notice standing. A control higher than what the
pinned box leaves of the screen (the calendar's own scrolling hours) is passed
without a word. The walk goes on through the pinned box's own controls
(whichever of “Reload”, “Next”, “Previous”, “Close” and “Expand”
can be pressed): they are in view wherever the panel is scrolled, and the
focus moving onto one leaves the panel's scroll position where it was. The
walk may arrive there with the panel back at its top, so the focus is also put
on each of them from the foot. Turned on its side, the window is then
made as low as it takes to bring the comment field within 8px under the pinned
box, and one character typed into it moves nothing; the browser brings what is
typed by its caret, so this goes red only for a clearance wider than the box
by more than the caret's inset. The chat panel and the evaluation's detail panel
use the same scrolling area and are not walked: their bodies hold one control
in the seed.

The same spec reads two more faces that keep the read-failed notice in view.
The decision calendar's panel (320×568 with touch, opened from the schedule
card) is scrolled to its foot and its read is cut: the notice is inside the
pinned band under “Close” with its hand on screen, and at every stop of the
scroll nothing is drawn over “Expand”, “Close” or the notice — the grid's
blocks pass under the band; turned on its side the notice is still inside the
pinned box; made low and narrow (320×256) the pinned box, which holds no hands
there, is half the screen at most, “Details” is drawn closed and the read-again
hand is not. The company's settings dialog (1280×720, the data tab) is scrolled
to the foot and its reads are cut: the notice is whole inside the tab's
scrolling area, in its upper half, with nothing of the body showing above it;
on the security tab no control the keyboard walks back to is left under the
notice, and a field in view just under it does not move when typed into; at
844×390 the notice scrolls away with the body and is there again at the top.
Of the stacked panels only the calendar's is read here: the chat panel and the
evaluation panel hand the same seat the same notice, which their component
tests hold.

`tests/axe/consent-scopes.axe.spec.ts` reads the consent card and the
permission list that opens over it, on both realms and in the evaluator seat —
the stable walks read the card as it loads, the list closed and the switch on.
It saves nothing. Only `desktop-light` runs it, in contexts it sizes itself.

- **The card fits the screen.** For the candidate and the hiring team, whose
  request names every permission, the page has nothing to scroll to in ja and
  en at 360×668, 375×667, 390×664 and 393×659 on a phone and at 1366×650. The
  phone sizes need a phone's browser (`isMobile`): a context with touch alone
  keeps the desktop's reserved scrollbar gutter, 15px that no phone takes from
  the page, and the lines wrap sooner. The evaluator's card has one more
  sentence and is not held to this.
- **The switch decides the button and the list.** Off, the button says it
  allows viewing only and the list has no acts. Closing the list returns the
  focus to the link that opened it.
- **The open list stays inside the screen.** At the reflow lane's stops and 390
  (320 / 390 / 640 / 768 / 1440, ja and en, and again under the WCAG 1.4.12
  text-spacing override) the lane's five readings are empty, judged with no
  stop table. Without the override the two parts stand side by side from 640
  up and one under the other below it.
- **A finger reaches every target.** Under touch, at 320 and 390 in both
  locales, the census collector finds no target under 44×44 and no crossing,
  with the list closed and open.

The axe rule scan does not read the opened list, and zh-Hans and zh-Hant are
not read.

`tests/axe/decision-calendar.axe.spec.ts` reads the decision calendar's
panel, which no address opens: it opens the company's decisions through the
stable target, presses the schedule card's “Open” and saves nothing. Only
`desktop-light` runs it, in contexts it sizes itself. At the same twenty
stops (320 / 390 / 640 / 768 / 1440, ja and en, and again under the WCAG
1.4.12 text-spacing override) the lane's five readings are empty, judged with
no stop table, and two things no lane reading says are read by name. Every
hour label's drawn text starts inside the scroll region — a label wider than
its column leaves to the left, where the region cuts it — and the weekday row
and the time grid keep one ruler width and the same day columns. Every line
of a slot block's times is whole: drawn inside the block's border, or cut away
entirely, never cut part-way — the block cuts what leaves it, and "wider than
its box" does not read a cutting box — and a drawn line keeps inside the
border across. A slot of an hour or more
draws every line. At 320px the times stack on two lines without a
separator. From 390px the separator has a box. At 390px each range fits
on one line or wraps just after the separator, even when the slot hides
a line. At normal spacing the range fits on one line from 640px.
The half-hour slot shows one line starting with the start time. It shows
both times from 768px even with wider spacing. The quarter-hour slot
shows no lines.
Under touch, at 320 and 390
in both locales, the census collector finds no target under 44×44 and no
crossing. The spec reads slot blocks only while the seed keeps a slot of an
hour or more, the half-hour slot and the quarter-hour slot on the panel's
days, and goes red, not quiet, when one of them is not drawn. The calendar's own
pages, an editable block and zh-Hans and zh-Hant are not read here.

`tests/axe/calendar-control-rows.axe.spec.ts` reads the calendar's two faces
that open only after a press, which the stable walk's control-row read never
draws: the card that adds a slot, with its repeat opened, and the lead-time
popover. It enters the candidate's calendar the way the overlap spec below
does and saves nothing. Only `desktop-light` runs it. With the stable walk's
own read (`helpers/control-rows.ts`) the start and end fields, and the lead
number and its unit select, must be read as rows and be the same height at
the same top edge; the card's date, start and end-date fields must be the
unit select's height; the two shortcut buttons under the repeat's end date must
sit on one line and wear that date field's height.

`tests/axe/calendar-layers.axe.spec.ts` reads what the candidate's calendar
paints where a face outside its grid meets the grid's own layers. It enters
the calendar the same way, after fixing the browser clock to Thursday 12:00
JST of the VRT clock's week, so today is a column the card can lie over on any
run day, and saves nothing. Only `desktop-light` runs it, in contexts it sizes
itself. At 1280 with the mouse, the card dated tomorrow with its start an hour
before now lies over today's column, and the card is drawn where the now line
crosses it. At 390 with touch, the page and the grid are scrolled until the now
line runs under the bottom sheet, and the sheet is drawn there. At 320×568 with
touch, the grid and the page are scrolled until a block runs under the sticky
shell header, and the header is drawn there. Each read is the element at one
point; the now line takes the pointer for that read only. Only the card and
the sheet are opened: the three popovers wear the same shell.

`tests/axe/calendar-overlap.axe.spec.ts` reads the candidate's calendar where
an interview lies over an availability slot, which no stable face shows — the
stable faces draw this week and the seed's two proposals are later. It opens
the candidate's home through the stable target, presses the navigation's
calendar link, steps the window to the proposals — at every stop back to this
week's window first, since the page keeps its window across a width change,
and forward from there — and saves nothing. Only
`desktop-light` runs it, in a context it sizes itself, at sixteen stops: 320,
390, 768 and 1280 (the three-day grid at the first two, the seven-day grid at
the others), ja and en, and again under the WCAG 1.4.12 text-spacing override.
Each window is read once a frame has been painted after it settled. No drawn line of a slot's times meets an
interview block; a slot draws every line of its times, whole and inside its
border, or none; the proposed interview's ground lets nothing through; the
slot wholly under its interview draws no times, and the slot with an interview
in its middle draws them above it at 1280. The interview blocks of those
windows are read by name as well: every line of a block's name is whole —
inside the block's border, or cut away entirely — the drawn lines are the
name's first ones, and a drawn line keeps inside the border across; at 320 the
drawn text is the state word alone (“Proposed”), and at 1280
without the override it is the full name on one line. At every stop the drawn
text is the whole full name or the whole state word, never the head of the
full name; at 768 that is read by name — the state word in en, where the full
name does not fit, and the full name in ja, where it does — with and without
the override. 390 is read for the either-or alone: a proposal's text has 61px
there, one from the narrow block's 60, and the ruler's width moves with the
font. The seed holds those two
shapes only: an interview at the head or the tail of a slot, a confirmed
interview, an interview with a name and a short name of its caller's, and two
interviews on one slot are read by the component's unit tests, and the staff
page and the decision panel are not read here.

`tests/axe/calendar-page-slots.axe.spec.ts` reads the staff calendar's page
where it holds availability slots, which the stable face does not show — it
draws this week, and the seed's slots are nine and ten days after the run
day. It opens the page through the stable target, steps the window to the
slots and saves nothing. Only `desktop-light` runs it, in ja, in a context it
sizes itself, at six stops: 320, 360 and 390, and again under the WCAG 1.4.12
text-spacing override. The page's day column is the narrowest a slot block
gets, narrower than the decision panel's at the same width. Every slot of an
hour or more draws every line of its times, and each line is one whole time —
“12:00” with the separator if space permits — or both
times on one line: a time never breaks inside itself. A drawn line keeps
inside the block's border across, and at 320 the lines sit in the middle of
the block's inside, within 1px. The blocks read are the page's own buttons;
the candidate's page, a block being moved or drawn, en, zh-Hans and zh-Hant
are not read here.

`tests/axe/reflow.axe.spec.ts` is the standing reflow lane: on `desktop-light`
it opens every stable face — the same inventory again, company side and
candidate side — once in ja and once in en (`mw_locale` cookie),
resizes the open page through 320, 640, 768 and 1440 CSS px, injects the WCAG
1.4.12 text-spacing override and resizes through the same four widths again.
On `staff-jobs-open` at 320px it also checks the simplified and traditional Chinese tab labels, overflow and target sizes with both spacing settings. These stops test glyphs and label lengths without adding screenshots.
In en, with the override still on, it then resizes the same page through the
band widths (below). At each stop the five readings of `helpers/reflow-geometry.ts`
must be empty: the document is no wider than its scrollport
(`documentElement.scrollWidth - documentElement.offsetWidth`, never
`clientWidth` — the root's stable scrollbar gutter hides up to 15px behind it),
no visible element ends past the right edge once its scroll ancestors' clipping
is subtracted (form controls are not candidates: a long value is the field's
own scroll), every fine-pointer target reaches 24×24 or earns WCAG 2.5.8's
spacing exception (a 24px circle on the target meets no other visible target's
box, and two undersized targets' circles do not meet), no two visible hit
boxes of one layer cross, and nowhere on the page is content wider than its
box. That fifth reading takes `body` and every element inside it that is
rendered, leaves its horizontal overflow
unclipped, has a box of its own (not `inline`, not `contents`) and is not a
form control, and counts those whose `scrollWidth` exceeds `clientWidth` by more
than 1px — a word past its column or a button past its card, while the page
itself still fits. A full-width closing bracket that Chromium hangs past the
end of a line is not counted: the collector re-reads a candidate with
`text-spacing-trim: space-all` and keeps what is still wider.
A stop where it is still red sits in `BOX_CONTENT_STOP_EXEMPTIONS`
(`helpers/reflow-geometry.ts`), one row per stop (face × locale × width ×
spacing), each owned by the issue that brings the content back inside its box.
The table is empty today.
A row takes this one reading off its stop's verdict and leaves the other four
judged; the table only shrinks — the fixing PR deletes its rows, a new row is a
new debt under a new issue, and a row whose stop reads empty is stale and
reddens the lane. A row follows CI's Linux, where the lane's verdict is given:
on another platform's fonts the lane may stop at different stops, so a local
run can show a stale or a missing row that CI does not.
At the same stops the lane reads every select the page draws, with
`collectSelectTexts` and `selectTextProblems` (`helpers/typed-value-fold.ts`,
described below under the opened forms): a folding select — every shared
`Select` but the year and the month (D-381) — is shown each option one line
cannot hold and must be as high as that option folded; a one-line select must
hold its widest option on its line. No page is opened and nothing is pressed
for it, and `HELD_SELECT_TEXTS` stays empty. Give the job editor's education
requirement `oneLine` and three faces go red, naming the option and the px it
is past the text box; keep the wrapping and pin the height again and the
faces name the lines the select does not give its text. What it does not see:
a select behind a press (the component's default dresses those the same way),
Chinese on pages other than the jobs list, and whether a select that folded was
meant to — a select that folds where one line was expected is high enough,
so it reads green.
`tests/axe/box-contents.axe.spec.ts` runs the collector over fixture pages, one
per clause of that definition. The kinds under 24 that do not earn the exception live in
`FINE_TARGET_EXEMPTIONS` (`helpers/target-size.ts`), the coarse table's shape
and shrink-only discipline: owning issue, declared face, stale and repaired-kind
judges. A face that still overflows at one stop (locale × width × spacing)
keeps the lane green through one row of `REFLOW_STOP_EXEMPTIONS`
(`helpers/reflow-geometry.ts`) owned by the issue that fixes it; the row goes
stale, and red, the moment its stop stops overflowing. Between 768 and 1440 the lane also reads
every face at the widths where the stylesheet switches a layout —
`REFLOW_BAND_WIDTHS` (`helpers/reflow-geometry.ts`): 901, 941, 981, 1000, 1001,
1024 and 1280. A column arrives beside the body at one of them (which
one differs by face), and just after it arrives the body is at its narrowest,
often narrower than on a 640px screen. The lane reads the seven once per face,
in en under the text-spacing override, on the page it already has open — a
band width adds a stop per face and no opening — and judges each by the same
five readings. A band stop still red on CI's Linux takes a row in a stop table
like any other stop; a row at a band width in ja, or without the override,
names a stop the lane does not read and reddens the table's unit test. The
table answers to the stylesheet: on the first face of the inventory the lane
collects every `@media` condition of the page's stylesheets, asks `matchMedia`
for each in a hidden `iframe` stepped one px at a time from 768 to 1440, and is
red when the widths at which an answer changes are not the table's — a new
breakpoint (`min-[961px]:`) is a width to add, a retired one a width to
delete. `tests/axe/media-switch-widths.axe.spec.ts` runs that collector over
fixture pages. Container-query breakpoints are not read: they have no screen
width. Each face's twenty-three measurements (eight stops in ja, eight in en,
then the seven band widths) are attached as JSON to the test. The lane shoots nothing; the
tablet VRT project stays opt-in per page.

The seed holds no unbroken long word, so the lane also plants one. On the
faces named in `PLANTED_WORD_ROWS` (`helpers/reflow-geometry.ts`) it resizes
the page it still has open (en, text spacing widened) to 320 after the last
stop, swaps each named element's text for a 61-character word with no break
opportunity, and reads that the word is drawn on more than one line, that the
fifth reading is empty and that the page does not overflow. The first four
rows — a candidate's page heading and a card's heading and paragraph on
`candidate-engagement`, a slide-over's heading on `staff-decisions-panel` —
are the standing reading of the document's word-wrap default (`overflow-wrap:
break-word` on `html`, D-308). Every other row names one element that draws a
name or prose a person typed where that default cannot reach — a child of a
row or of a wrapping row, a grid column, a box as wide as its content — and
wears `wrap-anywhere` itself (D-309): the breadcrumb's last item, a chat
bubble, a list row's title, a card's heading. One of those rows draws a value
nobody typed: the first passkey's name on `equipped-settings-security`, a
stored string nobody types or changes on a screen and the row is handed at any
length. Its column can shrink to nothing, so the document's default folds the
word there too, and that row goes red only when `min-w-0` is taken off with
the class (D-313). A second one draws no typed value either: the button that
confirms a proposed interview slot on `staff-decisions`, whose label carries
the slot's date and time. The button is a child of a wrapping row and as wide
as its label, so it wears the class itself. The seeded slot's own label is
wider than the row only at the turn of a year, when it carries the year, and
the planted word is wider on every day. A third is the button with which a
candidate chooses a proposed slot on `candidate-home`. It prints the same
label with no other word, in a wrapping row too, and wears the class for the
same reason. Its English label can be wider than the row when it carries a year
beside a two-digit month and day, a label the seeded slot never has, so the
planted word alone reads this button's fold. Two more elements print that
label as wide as their text in a wrapping row, and no face of this lane draws
either. One is the slot's label in a staff thread:
`tests/conversation-slots.spec.ts` plants the same word in it at 320 with the
text spacing widened. The other is the button that offers a time when the
company and the candidate are both free, above the fields that propose a
slot: no browser lane draws it, and `message-thread.interaction.test.tsx`
reads its class alone. The last ten rows name the tags
that carry a typed name — a person's, a job owner's, a decision's addressee's,
a skill's — which fold instead of holding one line (D-310). The row after them
names a pool's kind tag on `find-pool-detail`, whose one sentence carries a
job's title when the pool is tied to a job; the tag itself wears the class
(D-317). Four of the rows that wear the class
themselves are the aspect and the answer of a saved evaluation, on the
candidate room and on the panel a list opens: a wrapping row whose two texts
both fold, read at 1280 too (D-320). The last three rows are a material's name
where a candidate decides what to share: the two forms of the `/privacy` row
(the name that opens the preview, and the plain name; both read at 1280 too)
on `candidate-privacy`, and the room's "share with this company" row on
`candidate-engagement` (D-330). These names used to be cut to one line, and a
cut name passes the three readings above: a box that clips its overflow is
none of the fifth reading's candidates, and a clamp at two lines is "more than
one line". So each of the three also names its vessel (`beside`) and takes one
more reading at every width it is read at: the element's box is inside the
vessel's, it crosses none of its rendered siblings (and has at least one), and
no box from the one holding the word's line up to the named element clips an
axis while holding more than 1px of content past itself on that axis. A box
that clips nothing is never red in that last clause, so a font with a line
taller than its box cannot turn it. The plain `/privacy` name wears no
wrapping class — its grid column has a width of its own and the document's
default folds the word — so that row goes red when a cut comes back, not when
a class is taken off. What the reading does not watch: a box of fixed height
that clips nothing while its text spills below it (counted as no cut — the
price of a clause no font can turn), a clipping ancestor between the named
element and its vessel, the room's row at 1280 (read at 320 only), and a
neighbour that is not a sibling. One more `beside` row is a tag that ends in
“× Remove”: the name of the seeded location on `staff-job-brief`, beside its ×,
inside the list of tags. The shared `Chip` folds a removable tag itself, so
the row goes red when that fold is taken off the part (D-355). A row whose id ends in a
record's own id names its start (`prefix`), and the first such element drawn
takes the word. A face holding a `wide` row is then resized to 1280 and the
last two readings are taken again. No opening and no stop is added, and a
named element missing from its face is red. The table watches the elements it
names and no others: a typed value drawn in a new row without the class stays
green until the seed holds a word that long.

The four faces that draw a settings notification table — the two personas with
belongings, whose table holds switches, and the two seed faces, whose table
holds notes — are named in `SWITCH_TABLE_ROWS` (`helpers/reflow-geometry.ts`).
At every stop of a named face, on the page already open, the lane also reads
that the table is no wider than the box that would scroll it sideways (1px of
tolerance), that every switch draws its word on exactly one line, and that the
table has dropped its heading row exactly where its box is narrower than the
width its row names — 384px for three channel columns, 320px for two, never
for one (D-314).
The fifth reading sees neither: a scroll box owns what runs past it, and a
word stood up one character a line is still inside its button. No opening, no
press and no resize is added; a named table missing from its face is red, and
so is a face that should draw switches and draws none.
`tests/axe/box-contents.axe.spec.ts` runs that collector over fixture pages
too. It does not watch the widths between the lane's stops — a box just under
or just over 384px or 320px is held by the unit tests' class pins and, at 390,
by the baselines — nor a window whose scrollbar takes width, nor a touch
window.

The same table names the pending invitations table of the organization's
members page (`admin-org-members-invites`), which holds no switch. Its row
gives a stacking width of 672px — the box is the wrapper the table stands in,
not the viewport — and the columns held to one line (`oneLineColumns`: the
role and the two dates). At a stop where the table is in its column form the
lane reads, for each of those columns, that the heading and every cell draw
their content on exactly one line; the address column is free to fold, and
the stack is not read, because its fact line folds between its words on
purpose (D-350). A named column with no heading or no cell to read is red.
The box is 675px at the lane's 1024 stop, 3px over the width, and does not
move with the locale or the text spacing; a window whose scrollbar takes no
width is not read.

Five buttons whose word is short and fixed — the job brief's save and its
instructed-rewrite run button, the import rail's add button on the new-job
page, the polish pill beside the evaluation comment's heading on the two
evaluation faces, and the row menu of a pending invitation — are named in
`ONE_LINE_BUTTON_ROWS` (`helpers/reflow-geometry.ts`), one row a button of a
face. At every stop of a named face, on the page already open, the lane also
reads the shape that was decided, never whether the word fits in this font:
each button's computed `white-space` is `nowrap` and its content is drawn on
one line; and for the two rows that wrap — the instruction field with its run
button, the comment heading with its pill — the parent's computed `flex-wrap`
is `wrap`, and the button ends at the row's end while it shares a line with
what is drawn before it, or starts at the row's start once it has moved under
it (1px of tolerance). Which of the two forms a stop draws depends on the
font, so no stop is named for either (D-346). The fifth reading does not see
a folded word: it is inside its button. No opening, no press and no resize is
added; a named button missing from its face is red.
`tests/axe/box-contents.axe.spec.ts` runs that collector over fixture pages
too. It does not watch a button no row names, the same parts on a face that
draws them only after a press (the tell page's hands, the import review, the
rail behind its band under 1000px), nor the widths between the lane's stops.
Nor does it require any stop to draw a wrapping row's two parts side by side:
a row that put its button under the neighbour at every width would read
clean, and the desktop baselines are what would show it. The line count is
taken from the text's own boxes: a visually hidden label inside a named
button reads as a second line and a button with no text as none, and none of
the named buttons is either today.

Seven places draw a typed value only after a person has pressed or typed
something — a pool's name in the list and in its delete question, the name in
the erasure question, a combobox's create row, a card's heading and the two
values in the import review, the address in an invitation still pending under
another role — so the reflow lane never has them on a page. Five e2e journeys
(`pools`, `deletion`, `profile`, `import`, `org`) already walk to them, and
each calls `expectTypedValuesFold` (`helpers/typed-value-fold.ts`) where it
has the scene open: the call resizes to 320, swaps the named elements' text
for the same 61-character word, reads the same three things (more than one
line, nothing wider than its box inside the place's container, no page
overflow), then puts the text and the viewport back and the journey goes on.
The create row is read at the journey's own width too. Nine more rows are read
the same way where five more journeys (`staff-sso`, `pipeline`,
`decisions-staff`, `decisions`, `consent`) and two of the first five have the
scene open: seven confirm questions that carry a name, a domain or a job's
title — their fold is the shared `Confirm`'s own, so one class holds all nine
question rows — the legend of an import choice, and a combobox's hit row, read
at the journey's own width too (D-316). One more row rides the `pools`
journey's same call: the kind tag beside a pool's name, a tag that wears the
class itself because its sentence can carry a job's title (D-317) — the pool
list is not a face the reflow lane opens. Two more ride the `verification`
journey, where the room has just drawn a verification badge beside a skill's
chip: the skill's name in that chip, and the claim's name in the verification
panel's row. The seeded room draws neither — the panel needs a disclosure to
the company and the badge a recorded claim — so the reflow lane cannot read
them (D-320). Those calls add no
opening and no press (the two material-name rows below press a drawer's band, and the evaluation panel's row presses the panel open). Two more rows are the one place a journey opens a
page for the reading: an aspect's heading and its answer in the saved
evaluation a requester reads on the request's page. No journey had that page
open from the requester's seat, and the journey's job defines no aspects, so
`evaluation-requests` plants one answered pair in the database and opens the
page once, where it has just read the same evaluation in the candidate room
(D-322). Two more rows are a material's name, which is drawn whole and folds
in place: on the candidate's shelf, read at the end of the `import` journey's
paste walk, and on a registered row of the company's import rail, read by
`company-import-retry` once its row has drafted. Both sit in a drawer at 320,
so these two rows name the band that opens it (`band`): the reading presses it
once when the drawer is closed and leaves it open, as the count-sentence
reading below does (in the `import` journey that reading runs first, so the
shelf's finds the drawer open). They are also marked `beside`, a fourth reading: the name's box stays
inside the container and overlaps none of the elements on its line, which
"nothing wider than its box" cannot see when a box clips or two boxes lie on
each other (D-327). One more `beside` row is a material's name where a
candidate picks which one to share: an option of the decision card's picker,
beside its radio. No seeded person holds an open material request, so the
`decisions` journey's navigation walk plants one request and one pasted
material for its own candidate before the one page it already opens, and reads
the option there (D-331). Two more `beside` rows are a shared material's name
as a hiring team reads it: on the candidate room's materials row, beside its
file mark, and on the evaluation panel's materials row, beside its two links.
A room draws the row only for a material shared with the company, so the
`evaluation-requests` journey plants one pasted material and its share for its
own candidate before the room it already opens, reads the room's row there,
and presses the panel open once on the request's page it already has to read
the panel's (D-333). Those two rows do not read that the file mark and the
name stay one unit, nor that the links stay on the name's line: either can be
taken away and both rows stay green. One more `beside` row is a name on a
staged row of the import rail, beside “Remove”, before anything is registered:
the `import` journey's refusal test on `/profile` ends with ten files staged,
and reads the first row there, after its own assertions and before it checks
that nothing was sent (D-335). The four kinds of staged row (file, URL, pasted
text, connector pick) are drawn by one part, so that one row is the class all
four wear. The row does not see “Remove” moved under the name, nor the gap
between staged rows put back to 4px, so the same test reads those two itself
right after the call, at 320 with the same unbroken word planted in the first
two names so both are folded: “Remove” starts at or after its name's right edge
on the name's lines, and the second row starts 8px under the first; the names
and the viewport are then put back. It does not read that “Remove” is centred on
its row or stands at the row's right end. The connector picker's result rows
are read in the accessibility lane instead (`tests/axe/dialog-fit.axe.spec.ts`).
Two more `beside` rows are what a hiring team asked a
candidate for and what the posting will ask for at a later stage: the kind and
the content on a row of the candidate room's “Share requests”, beside a state
chip. The `staff-form-validation-locale` journey opens that room for its own
candidate and job with no row, so it plants one request and one declaration in
the database before the one page it already opens, and reads both rows once
the section is drawn (D-343). The content is a
sentence of up to a thousand characters, so both are planted at the field's
limit (`STRING_MEDIUM_MAX_LENGTH`): the word takes the kind's place and the
content stays in the same element, so a row that hides what it cannot hold — a
clamp at any number of lines, a height limit with `overflow-hidden` — cuts it
and is red, where a short value would fit a clamp that holds the word. A height
limit that does not hide lets the text spill and stays green. Those two rows do not read that the chip and
the date sit under a folded name, the rule between rows, or the order on the
line. Every `beside` row also takes the reflow lane's
reading of a vessel (`plantedBesideProblems`, the row's container as the
vessel), in the same call: no clipping box between the word's line and the
named element cuts the word — a name cut to one line, or clamped at two, is
red there. Three more rows are the tags a person adds and takes off again (D-355): a
required skill's tag on a posting's form, which the `uiux-resilience` journey
has open for its fine-pointer reading of the same tags, and, in the `search`
journey right after it picks a skill, that skill's tag in the band and the
pill the condition row draws for it. The first two are the shared `Chip`,
which folds a removable tag itself; the pill's sentence wears `wrap-anywhere`.
They do not read that “× Remove” keeps its width, nor a touch screen. None of the calls adds anything to the `vrt` job.
`TYPED_VALUE_FOLD_ROWS` holds the thirty-four rows;
`helpers/typed-value-fold.test.ts` pins them and reads every spec under
`tests/` with the TypeScript parser, so a row no call names, a row read twice
or in another file, a call naming a row outside the table, and a call a
journey does not run — under `test.skip` or `test.fixme`, in a branch, in a
function of its own — are each red in `pnpm test`. A call counts directly in
a test's body, or directly in the `try` block of a `try … finally` that is
itself a statement of that body (a journey that removes its record in
`finally`); a `try` that has a `catch`, and a call inside `catch` or
`finally`, do not count. A journey that skips itself from inside its body, or
returns before the call, is not seen. It watches 320, the journey's locale and
the elements it names, and nothing else (D-311, D-316, D-317, D-320, D-322,
D-327, D-331, D-333, D-335, D-343, D-355).

An opened menu is read the same way. Where a journey already has the account
menu or the invitation's revoke confirm open, it calls `expectOpenedMenuFits`
(same helper file): the call plants the same word in the identity lines the
row names, resizes to 320, reads the menu a frame apart until two readings
agree (a menu that never comes to rest is red), and reads that it is the face
the row names, that the menu's box and every `menuitem` and `radio` in it end
inside the visible page, short of the scrollbar's gutter, left to right (to
half a pixel) and that each planted line runs over more than one line; then it
puts the text and the viewport back, the menu still open. `OPENED_MENU_ROWS` holds the three rows — the staff account menu
(`org`), the candidate account menu (`app-shell`), the revoke confirm (`org`,
nothing planted) — and the same test file holds them to one call each. No
opening and no press is added, and nothing to the `vrt` job. It watches 320,
plain text spacing, the journey's locale and a classic-scrollbar window; the
member row's remove menu and the entrance's two pills are not watched (D-312).

An opened form is read the same way, with nothing planted — a form's selects
and inputs draw no typed value as text. Where the `profile` journey has the
work-history form open and filled, before it submits, it calls
`expectOpenedFormFits` (same helper file): the call resizes to 320, reads that
the form is drawn, that no box inside it holds content more than 1px wider
than itself and that the page does not overflow, then puts the viewport back.
What it holds is the start and end year/month pairs, 3px wider than the form's
inner box at 320 until the year select gives way. `OPENED_FORM_ROWS` holds the
rows and the same test file holds each to one call. No opening and no press
is added, and nothing to the `vrt` job. It watches 320, plain text spacing,
the journey's locale and a window whose scrollbar gutter takes width; the
education and award forms draw the same two components and are not read
(D-321).

The same call reads the form twice more for a row that names `planted`
strings. The work-history form's row names two: the achievements label
(`work-form-achievements-label`) and the polish button (`work-form-beautify`),
with the English catalog's `profile:editor.field.achievements` and
`rewrite:button` — read from the catalog files, never spelled in a test. The
journey runs in Japanese, where the two fit on one row; in English, in a
window whose scrollbar gutter takes width, the row is 8px wider than the
form's inner box at 320, and 38px wider under the WCAG 1.4.12 text-spacing
override. So, still at 320, the call swaps the last text of each named element
for its string and reads three things — once with plain text spacing, once
with the override planted: the same two as before, and that each planted
string is drawn, on one line. Then it removes the override and puts the text
back. What it holds: with the two English strings in place nothing in the form
is wider than its box, and neither string folds inside a word to get there.
A planted element that is not on the page is red. What it does not see: a row
that clips what runs past it (a clipping box owns its overflow), a button
whose mark and word are stacked, the two test ids worn by other elements, and
where the button lands once it has moved. It reads those two strings in a form whose other
words stay Japanese, not the English page; the summary row of the basics card
wears the same classes and is not read (D-324).

A second row, `company-intro-form`, is read by the `org-settings` journey where
it has pressed the company introduction's edit button. The form holds the
editor's two tabs and the polish button on one row, which wraps in reverse:
where the three do not fit on one line the button moves whole to a line above
the tabs and the tabs stay on the row's rule. The row plants the English
catalog's `common:mdEditor.write`, `common:mdEditor.preview` and
`rewrite:button`; a tab wears no test id, so a planted tab is named by its
place among the `role="tab"`s drawn inside the form. Because the row names a
`tabRow`, every reading — as drawn, planted, planted with the override — also
holds the row's shape: each tab's word is on one line, the tabs end within 2px
of the row's bottom, and the button is inside the row's box; and, against a
row that fits by hiding something, every tab is inside the tablist left to
right, the tablist is inside the row, and no two of the tabs and the button
are drawn over each other. None of them
says whether the row has wrapped, so a face with narrower glyphs that fits on
one line holds them too. What they catch: the row of before (English wider
than its box, Japanese tabs folded inside a word), a plain wrap that puts the
button between the tabs and the rule, and tabs let shrink until a word folds —
the last passes the content-wider-than-its-box reading alone, and so does a
tablist that clips the tabs it has no room for; a button laid over the tabs is
named too. A planted element missing from the page is red by the reading's
build, and no run has exercised that red. What they do not
see: a tab whose own box clips its word, which end of its line the button sits at, the phone window, the preview
tab selected, and any width but 320 (D-326).

Every reading of an opened form — as drawn, planted, planted with the override
— also holds every `select` drawn inside it: no option's text is wider than
the select's text box, its width less its borders and its left and right
padding. A select clips the option it shows without its `scrollWidth` growing,
so the reading lays each option's text out in a probe that wears the select's
font, size, letter and word spacing, measures it, and takes the probe off the
page; the gap after the last letter is not counted and half a pixel is
rounding. Every option is read, not only the one shown. The work-history
form's row also names `plantedOptions`: the four year and month selects
(`work-form-start-year`, `-start-month`, `-end-year`, `-end-month`) take the
English catalog's `profile:editor.period.yearPlaceholder` and
`monthPlaceholder` in their empty option for the two planted readings, and get
their own text back before the readings are judged. A named select that is not
drawn, or has a value chosen, is red, and so is one whose planted option did
not last to the end of the readings or whose own text did not come back, and
one the planted readings did not collect inside the form. What
it holds: the month select takes its width from its longest option and is
never under 80px, the year gives way only down to its own longest option, and
a pair that still does not fit moves its month to the line below. Hold the
month to 80px and the planted readings name "Month" (13px too wide, 20px under
the override); let the year give way without a floor and they name a year; stop
the pair wrapping and content is wider than its box. What it does not see: an
option of any other select in another locale (the journey is Japanese, and
only the selects named below are planted), a select that keeps the platform's
own arrow inside its text box, the award form, and an engine other than
Chromium (D-328). `HELD_SELECT_TEXTS`, the list of selects whose cut is a
known fact the reading does not hold, is empty: the one name it held, the
employment type, left when that select became a folding one.

A folding select is not held to one line (D-332). Every shared `Select` folds
unless it asks for `oneLine`, which only the year and the month do (D-381): a
chosen option one line cannot hold is drawn whole, folded inside the closed
select, which grows downward. The reading knows a folding select by its
computed `white-space`. Each of its options that one line cannot hold is shown
in the select — `selectedIndex` is moved and put back, which fires no event
and leaves the form's state alone — and the select must give its text the
height the same text takes folded in a probe as wide as the text box, in the
select's type and line height; the folded text's widest line must also end
inside the text box, so a word that did not break is named. Both sides are
laid out in the same face, so the comparison does not depend on the machine's
fonts: CI's face draws the longest Japanese employment type 12.4px wider than
the text box at 320px under the override and the local face fits it; the
reading is built to hold in both, but only CI's run exercises it on the face
where that option folds. The journey is Japanese, so the two selects take the
English catalog's longest option: `work-form-employment` takes
`profile:employmentType.temporary` in the option it is showing — the form
opens with a value chosen and has no empty option, so its row says `chosen` —
and `education-form-study-type` takes `profile:editor.studyType.kosen` in its
empty option. The education form's row is read where `profile.spec.ts` already
has both forms open (the checkbox-alignment journey): no page is opened and
nothing is pressed for it. Give the employment select `oneLine` and the
planted readings name "Contract employee" (8.4px too wide, 39.6px under the
override); give it to the degree select and they name "College of technology
(KOSEN)" (99.5px, 157.1px); keep the wrapping and pin the height again and
both journeys name the lines the select does not give its text. What it does
not see: an engine that folds a select's text at other places than a plain
block does, an engine that does not fold it at all (Firefox's stylesheet
forbids it; Safari is unverified — there the option is cut as before, and the
lane runs Chromium only), the degree a person's own entry carries (an option
only that person's form holds; a build measured one of 70 characters and an
unbroken word of 45 by hand), and the same forms inside the import
confirmation.

A count sentence beside another value is read the same way. The tag on a
material's card says when the material answers a request and how many
companies see it ("· Shared with 11 companies"), and no seeded material is
shared with anyone, so the reflow lane never draws the second sentence. The
`import` journey's paste walk adds one share record to the material it pasted,
before the reload it already makes, and at its end calls
`expectCountSentenceWhole` (same helper file): the call resizes to 320,
presses the shelf's band once (the shelf is folded behind it under 1000px),
plants the English catalogue's longest policy and count sentence in the tag,
and reads three things: the stretch from the sentence's first digit to its end
is drawn on one line, no box inside the shelf holds content more than 1px
wider than itself, and the page does not overflow; then it puts the text and
the viewport back. The first reading is never red on a correct tag, whatever
the font; a broken tag is red only where the planted sentence is wider than
the tag.
`COUNT_SENTENCE_ROWS` holds the one row; the same test file holds it to one
call and holds the planted sentences to the catalogue. One database row and
one press are added, no opening, and nothing to the `vrt` job. It watches 320,
plain text spacing, one count and the tag of one card; the other three
catalogues' sentences are shorter and are not planted (D-325).

A catalogue sentence in a tag beside a value is read the same way. The staff
room's share requests draw, for each material the posting declares and the
pair has not reached, a tag that says when it will be asked for, and no seeded
posting declares one, so the reflow lane never draws the tag. The
`staff-form-validation-locale` journey already opens the room with one such
declaration, and calls `expectCatalogueTagFolds` (same helper file) there: the
call resizes to 320, plants the English catalogue's longest sentence in the
tag ("Request planned: After a passed interview"), and reads three things
twice, with plain text spacing and with the WCAG 1.4.12 override: the tag's
box lies inside its row's, no box inside the section holds content more than
1px wider than itself, and the page does not overflow; then it puts the text
and the viewport back. No reading is red on a tag that folds, whatever the
font; a tag held to one line is red only where the planted sentence is wider
than the row. `CATALOGUE_TAG_ROWS` holds the one row; the same test file holds
it to one call and holds the planted sentence to the catalogue. No database
row, no press and no opening are added, and nothing to the `vrt` job. It
watches 320 and one tag; the other three catalogues' sentences are shorter and
are not planted (D-348).

An option row a person reaches only by pressing something is read under touch
the same way. The choice between the current value and an imported one, and
the reasons on the decline face, are not on any face the pressable-target
census opens, and the journeys run in a desktop window. Chromium switches an
open page to a coarse pointer in place (`Emulation.setTouchEmulationEnabled`
over CDP), so the `import` journey's first walk and the `pipeline` journey's
decline walk each call `expectOptionRowsReachTouchFloor`
([helpers/option-row-touch.ts](helpers/option-row-touch.ts)) where the scene
is open. One call reads five things: under the mouse at least one row is under
44 high, and every row is as high as its content and its own padding; under
touch every row is at least 44 high, holds one child, and that child stands
within 0.5px of the row's vertical centre; and at 320, with a long text
planted in the first row, the text is drawn on three lines or more with the
mark's centre inside the first line. Then touch, the viewport and the text are
put back. None of the five depends on a typeface. `OPTION_ROW_TOUCH_ROWS`
holds the two rows and `helpers/option-row-touch.test.ts` holds each to one
call in the journey it names. To read another opened option row, add a row —
the selector of its rows, the fewest it draws, where to plant and what — and
one call where a journey has it open; nothing is opened and nothing is added
to the `vrt` job. It watches Chromium only, the journey's locale, plain text
spacing and the scenes the two rows name; the same components drawn from the
company import and the other decline faces are not read (D-344).

A chip that opens an explanation is read under touch the same way. The
provenance chip on a candidate's profile and the verified badge that carries
its method and date are drawn as a face opens, but only for a person whose
entries were imported or verified, and no seeded person is one: the census
never meets the button. The `profile` journey's provenance walk and the
`verification` journey draw them, and each calls
`expectExplainChipsReachTouchFloor`
([helpers/explain-chip-touch.ts](helpers/explain-chip-touch.ts)) where the
chip stands — the provenance chip beside a work entry's verbs, the verified
badge in the staff room's work row and in its verification panel, and the
verified badge on the candidate's own work entry. One call reads: under the
mouse every named chip is a button around one face, at least one is under 44
high, and the button's box is its face's box; under touch every button is at
least 44 wide and 44 high, its face lies inside it at its vertical centre
(0.5px), and no other pressable target of the page crosses a named chip (the
census's collector, tolerance and layers); and at 320 the three touch readings
again. Then touch and the viewport are put back. None of them depends on a
typeface. A fourth row reads the verified badge inside a skill's pill on the
candidate's own profile, and names the pills with it (D-351): the
`verification` journey's person holds a skill whose name is longer than a
phone's row beside its badge and its ×. At 320 under touch that row also
reads that every pill is a wrapping row, that at least one pill's group stands
below its name, that the badge, each pill's × and the badge with nothing to
explain are no narrower than under the mouse, on one line, and 44×44 where
they are pressed, that every pill ends inside its list, and that the page is
no wider than its visible width; each pill's × joins the crossing reading.
`EXPLAIN_CHIP_TOUCH_ROWS` holds the four rows and
`helpers/explain-chip-touch.test.ts` holds each to one call in the journey it
names. To read another chip, add a row — its selector and the fewest it draws
— and one call where a journey has it drawn; nothing is opened, nothing is
pressed and nothing is added to the `vrt` job. It watches Chromium only, the
journey's locale, plain text spacing, the journey's width and 320, and the
four rows' chips: the badge beside a skill in the staff room and the badge on
the current salary are not read (D-327).

Review visual diffs before accepting baselines. For clock-driven output,
maintain the registry rather than hiding meaningful copy with larger masks.
The VRT seed's future scene follows the run day, because a fixed future date
always arrives: the candidate's proposed interviews sit 11 and 12 days after
it, and each face printing them is registered, masked, and has its box
reserved. The staff world's interviews and availability follow the run day
too, 9 and 10 days after it, and the two boxes printing the agreed interview
— the schedule card's deciding verb and the calendar panel's agreed-slot
line — are reserved the same way. The seed's year-anchored instants (20–22 January
of the run's year) are fixed, and lie ahead of the run day in the first three
weeks of a year. A fixed seed instant printed by a format that leaves the year
out while the viewer is in it gains the year on 1 January: the agreed-terms
chat's two interview slots and the asked-fact card's arrival date stay fixed,
and the renders printing them — the slot row's label, the record's confirmed
row, the card's arrival line — are registered and masked, the first two with
their boxes reserved.
The registry only knows the elements somebody listed, so the shooter also reads
the other way round: before each capture it takes the year-less month/day
strings (`1/17`) the picture paints outside every mask, and fails the shot for
one that `YEARLESS_PAINT_LEDGER` in the same file does not answer for
([helpers/vrt-yearless-paint.ts](helpers/vrt-yearless-paint.ts)). A ledger row
is a date the seed pins to the clock's year (`vrtClockYearInstant`), with the
dates it may print, or a count written like a date (`1/3人`). When the reading
fails a shot, find where the string comes from: a fixed seed instant through
`formatSlotLabel` or `formatZonedShortDate` is registered, masked and has its
box reserved; the other two get a ledger row. Moving the seed instant until the
string disappears leaves the format on the element.

A mask takes a date's pixels out of the picture and not its box, so the shooter
also measures the dates under the masks. When the page holds a year-less
month/day that no ledger row reaches, it writes `YEARLESS_PLANTED_DATE`
(`12/28/2028`, the longest shape the two formats print with a year) over each
one, reads every box outside the masks, the page's size, where the written date
is painted and what else under the masks comes to be painted outside them, and
puts the text back before anything is painted. A box that moved — shown in the
picture or not — or anything under a mask that comes to show past it fails the
shot with the text, the element and the boxes before and after. Answer it by
reserving the element's box in
[helpers/vrt-clock-css.ts](helpers/vrt-clock-css.ts) so the longer text is cut
under its mask; where the box cannot be held, widen the mask to the row the
text moves, never onto copy under test. A new masked date needs no entry
anywhere for this: the measurement finds it on the page.

`MW_VRT_NOW=<ISO-8601 instant>` replays a run at another instant. It moves the
browser's clock and the seed instants derived from the run day; the web server
and the database keep the real clock. Replayed in another year
(`2027-01-02T12:00:00+09:00`, measured on 2026-11-22), nine
pictures of the two light projects differ from today's, and every difference
comes from the two clocks standing apart — none of them moves when the real
calendar reaches that day. Read them as the tool's own artefacts:

| Picture                                                           | What moves                                                                                         | Why                                                                                                      |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `page-decisions-calendar` (desktop, mobile)                       | Three day columns take the past-day ground; the "previous" button changes                          | The staff interviews and availability sit 9 and 10 days after the database's clock, behind the browser's |
| `page-decisions-advance-interview` (mobile)                       | `interview-collecting-line` counts 43 and 42 days instead of 3 and 1, and folds onto a second line | The request and its reminder are written against the database's clock                                    |
| `page-search` (desktop, mobile)                                   | One posting reads seven weeks old instead of one and sorts last                                    | That posting's publication is written against the database's clock; the others follow the run day        |
| `page-reports` (desktop, mobile)                                  | The events column empties and a count changes                                                      | The events follow the run day; the server counts its window on the real clock                            |
| `page-home-candidate`, `page-home-candidate-match-panel` (mobile) | Two in-progress cards swap places                                                                  | One card's update is written against the database's clock, the other's follows the run day               |

The dark projects were not shot in that measurement. A separate run of all four
projects under the same instant moved these faces in dark as well — eighteen
pictures.
The shooter reads matching elements and their boxes in one DOM turn per locator,
so a disappearing countdown cannot leave a stale locator waiting for reattachment.
A mask is painted only where its own element is what the picture shows: before
each capture the shooter reads the page, and a masked element that an opaque
surface covers or a frame clips — a row of the page under an open panel — leaves
the mask list and is made invisible for that capture instead, so the surface
over it is compared whole. An entry lists every element that prints moving
text; it does not work out which of them a panel covers at which viewport. The
test's `vrt-mask-hidden` annotations name each hidden element and why.
A masked element paints no text during the capture. A mask covers the box, and a
letter can hang outside it, as the first one of "January" does by a pixel.
Deep-linked settings pages wait for the selected tab's deferred opening focus
before interactive preparation. This lets the tab rail reach its opening position
without overriding the product's protection of an input that already has focus.

VRT and axe share one admitted setup clock. Each setup attempt resets the seed
clock and captured sessions, then captures the actual time after all seed writes,
authentication walks and match warming. If its JST calendar day differs from
the seed day, setup closes its owned browser and stub and rebuilds the dedicated
database and all sessions once. A second crossing fails; ordinary setup or
cleanup failures never retry. No clock is published for a discarded world.
Both VRT web servers explicitly disable the external Upstash cache, including
when the parent environment configures it. The normal path pays one setup and keeps the existing screenshot baselines.

```bash
pnpm --filter @matchwire/web-e2e test       # helper tests, including owned Chromium boundary probes
pnpm --filter @matchwire/web-e2e typecheck
```

Both read the backend's source and, through it, built workspace packages. The
package scripts expect an earlier `pnpm build`; `pnpm exec turbo run test
typecheck --filter=@matchwire/web-e2e` builds what they read first.

## Fixed MCP/UI quality journey

`pnpm --filter @matchwire/web-e2e quality:fixed` runs the independent
`playwright.quality.config.ts` lane. Build the workspace and install Chromium
first (`pnpm build`, `pnpm --filter @matchwire/web-e2e exec playwright install chromium`).
Set `DATABASE_URL=postgresql://matchwire:matchwire@127.0.0.1:5432/matchwire`
explicitly; the runner refuses a non-local host. It creates its own database
namespace, synthetic OAuth and login principals, production web process and two
browser contexts. It starts no worker. The server can connect only to its cloned
local DB. The shared [browser owner](helpers/quality-browser-owner.ts) sends Chromium
HTTP traffic through an owned loopback proxy. Every redirect hop must match the
server's exact origin before an upstream connection opens. Context routing and
service-worker blocking remain enabled; CONNECT and Upgrade are refused.
Real-browser helper tests measure zero receipts at another owned server, including
redirects, popups/frames, WebSocket and HTTPS attempts, and preserve native POST,
cookie and hydration behavior.

This is a boundary for trusted fixed TypeScript journeys, not an arbitrary-code
sandbox. Raw pages can still render file/data documents; their cross-origin HTTP
attempts are blocked. WebRTC/UDP and all browser background traffic are unverified.
No arbitrary URL, script, CDP or request-context input is accepted by the fixed lane.
The owner retains late browser/context acquisitions after abort, shares one close
completion, and releases contexts, browser, proxy and web process before world/DB
cleanup; one release failure does not skip the rest. Readiness never follows redirects.

The serial run permits at most 40 MCP tool calls within five minutes.
The seventeen fixed checks cover scope/subject refusal, candidate interest, company
proposal, empty mutual chat, both AI-to-UI and UI-to-MCP message directions,
candidate acceptance followed by company confirmation of an interview slot, and
the agreed-terms walk: the company's record in the chat, the candidate's
proceed, then a slot proposed, accepted and confirmed on the agreement's own
seat (no job), and the candidate's continue recorded once that interview
completes. No relationship, message, agreement or slot is seeded. Dates are relative to the run;
both browser contexts use the plan's explicit `Asia/Tokyo` timezone.

The default `artifacts/quality-fixed/result.json` contains the finite synthetic
plan, source/execution SHAs, completed checks and separate termination/cleanup
outcomes. `candidate.png` and `employer.png` capture synthetic final views only;
traces, storage state, raw responses and exception stacks are never artifacts.
Login emails are fixed synthetic aliases. Before saving either image, the runner
rejects UUIDs or its synthetic password in rendered text and visible form values;
restarting in the same output
directory removes the two previous screenshots before writing a new checkpoint.
Set `MW_QUALITY_OUTPUT` to a fresh absolute directory to retain another run.
Replay the **complete original** plan against a fresh world with:

```bash
DATABASE_URL=postgresql://matchwire:matchwire@127.0.0.1:5432/matchwire \
  MW_QUALITY_REPLAY=/absolute/original/result.json \
  MW_QUALITY_OUTPUT=/absolute/verification \
  pnpm --filter @matchwire/web-e2e quality:fixed
```

A malformed plan is rejected before resource acquisition. A passing result
requires all seventeen checks and successful cleanup before the deadline; an environment failure or
budget exhaustion is not a reproduced product bug. The all-PR E2E workflow
runs this as an independent `fixed-quality` job. It uploads the sanitized result
and available synthetic screenshots only on failure, retained for seven days.
Successful CI runs upload no fixed diagnostic artifact; local runs still produce
the result and screenshots for replay. Cancellation alone does not guarantee an
upload. E2E runs are not intake sources for the quality collector. For an existing
finding, retain its original workflow/run/attempt identity and use the complete
replay above to verify the fix before closing it.

The browser-only synthetic organization explicitly disables its configurable
staff MFA requirement; authentication still uses real, separate realm login
forms and password credentials. Other quality worlds retain their defaults.

## UI exploration browser

The UI exploration browser uses `@playwright/mcp@0.0.80` with its matching
`playwright-core@1.63.0-alpha-2026-08-31`, exposed locally as `quality-playwright`.
Its public launcher enters the same owner through `startBrowserWith`; the fixed
journey and ordinary E2E retain Playwright 1.61.1. The unit suite under
`quality-tests/*.test.ts` is not part of the default helper tests or
`pnpm check`: the `fixed-quality` job of `.github/workflows/e2e.yml` runs it on
every PR revision, after installing this browser into its own directory
(`helpers/quality-ui-pr-lane.test.ts` pins that step). Locally:

```bash
node apps/web-e2e/node_modules/quality-playwright/cli.js install --only-shell chromium
pnpm --filter @matchwire/web-e2e quality:ui:test
```

Set `PLAYWRIGHT_BROWSERS_PATH` on both commands to own a separate cache. Chromium
headless shell revision 1243 and FFmpeg are additional to default revision 1228.
The measured macOS ARM64 cache holds 207,268,983 bytes; the unused full Chromium
component (375,624,473 bytes) is not installed by this command.
Delete an owned temporary cache after its users have closed. Its browser files measure
the public context connection, all adopted operations, native POST/cookies/hydration,
zero raw output files, network refusal and cleanup. It does not establish a
candidate's real product sign-in or a natural actor exploration.

Candidate UI exploration signs synthetic C1 into the production form, confirms
the session against its own world identity, and exposes seven bounded UI tools
through the existing actor runtime. The actor chooses the screen actions and
message text. Targets come from its latest screen; the recorder parses the
public upstream locator result as a finite semantic AST. An unsupported or
ambiguous locator result stops the run. A fresh target with a repeated accessible name is scoped
through visible semantic ancestors (at most four steps), checked against the
same node before dispatch, and resolved again on replay. An element no such
chain tells apart is returned without a target. Preparation diagnostics distinguish token lookup,
allowed navigation and semantic resolution without recording input values. No product MCP or built-in actor tools are exposed.
Candidate Calendar and Reports links are admitted alongside the existing owned
pages. In-page links resolve against the current document; only `#main-content`
and the profile's `#section-work` fragment are admitted and preserved in replay.
Foreign origins, foreign entities and arbitrary query or fragment values remain refused.
The owned engagement's posting link retains its job binding across fresh replay;
foreign jobs and extra or duplicate query fields are refused. A stopped report
retains only the last finite boundary phase, never the rejected input or raw exception.

With the workspace dependencies and production Web built and the browser
above installed, set the local
`DATABASE_URL=postgresql://matchwire:matchwire@127.0.0.1:5432/matchwire` and run:

```bash
pnpm --filter @matchwire/web-e2e quality:ui:int
pnpm --filter @matchwire/web-e2e quality:ui explore
pnpm --filter @matchwire/web-e2e quality:ui replay /absolute/store/ui-record.json
```

The two integration files (`quality-tests/session.integration.ts`,
`quality-tests/mixed.integration.ts`) also hold the reading of the record they
make — reached and judged stages, check tallies — equal to the row the backend's
reconciliation fixture keeps for their UI purpose (backend testing README,
"Coverage by state and purpose"). Only `quality:ui:int` runs them, and no
workflow calls that script. A PR runs the unit suite above, which passes or
fails without these two files.

Exploration requires `CLAUDE_CODE_OAUTH_TOKEN` and Claude Code
2.1.236 (`MW_ACTOR_CLAUDE` may point to that executable). A local run uses your
own token. The workflow takes its token from the `claude` environment, which
admits `main` only. Exploration retains the existing
30-response, 100-total-tool-call and 30-minute exploration limits inside a
45-minute owner deadline. Missing usage remains `unknown`; setup, identity checks,
trusted locator calls and replay are reported separately. An interrupted or
consumed checkpoint cannot start a new exploration allowance.

Mixed MCP operations use the shared recording session's explicit scope-refusal
observation option, including through the replay time-shift wrapper. It validates
one HTTP response without reauthorization or retry; ordinary SDK calls keep their
throwing behavior and UI-only calls are unchanged (backend testing README).

The command prints its owned store path and finite status. The UI lane retains `ui-record.json`,
`ui-report.json`, `ui-replay.json` and optional `ui-images.json`; the mixed lane
retains `mixed-record.json`, `mixed-report.json`, `mixed-replay.json` and
`ui-images.json` once a mixed record exists. Missing captures remain an empty
image list with `missing: true`. The mixed report retains only the failed call
count, allowed tool name, and finite boundary/recording phases; it never exports
exception text or tool arguments. A recording failure still ends the trial as
incomplete. Raw actor sessions and
browser output do not. Checkpoints stay private until the database namespace and
private directory have finished cleanup. Only then are the finalized documents
published and their upload path announced; a release failure marks each retained result
document unsuccessful while preserving the separate image evidence before publication. Successful exploration automatically replays every saved
operation in order after signing into a fresh world with different generated
identities. A visible new own-message row and independent SQL must agree on
person, conversation, unchanged free text and exactly one saved message.
The row is counted only inside the region that the English locale's
`thread.messagesHeading` names, the label of the chat region on
`/conversations/:id`. The discovery runs the same check once the actor
finishes, and `ui-report.json` names its outcome in `capture`. With `passed`, or
with the violations `message-not-visible` and `message-not-saved` on an observed
send, the discovery completes and is replayed; a violation completes without a
capture, and its replay judges the same body. `no-reply-typed`,
`send-not-observed`, `oracle-error` and `record-error` leave it incomplete, and
`null` means the check never ran.
An unknown send response or broken UI is incomplete, never an API/MCP fallback.
The pinned upstream can automatically write console diagnostics on a failed
product request. Every upstream call checks its private output directory before
returning an observation; unexpected output stops the trial. Cleanup closes the
connection and removes that owned directory even on failure. Normal runs verify
zero generated files; the POST-503 fault case verifies detection, no forwarding
and deletion of temporary diagnostics. A controlled public-client close failure
keeps cleanup unsuccessful while still releasing the browser, world and owned
database namespace.

After a successful UI action, the relay records a separate snapshot and returns its sanitized screen and new targets in the same response. Both upstream calls retain their own operation and budget debit; replay executes both. A failed action or an unexecuted refusal does not trigger this read. A failed post-action observation stops the response without retrying the recorded action.

A previously issued target invalidated by navigation or another operation returns a recoverable MCP tool error. Its unexecuted refusal stays in the same original operation sequence, consumes one tool call, and is checked again during fresh replay. The actor must take a new snapshot and choose its new target; unknown or foreign targets and recording failures still stop exploration. A snapshot hands a target only to an element the boundary can locate by role, exact name and up to three ancestors: an unnamed paragraph or row beside its like, or two same-named buttons in one place, stays readable but carries no target, and a generation counts only the targets it handed out.

Candidate navigation admits the owned interview queue, panel, expanded detail and posting context, including queue filters and pagination. The boundary resolves the candidacy from the signed-in person, company and posting on each page check; saved paths use a logical candidacy reference that is rebound in the fresh world. Navigation accepts the logical path returned by a snapshot, binds it to the current world, then applies the same owned-origin and route checks as visible links. Foreign identities, duplicate query keys and unrecognized query fields remain refused. Trusted identity reads copy only the cookies the current context holds for the owned origin's host into a fixed session GET, refuse redirects and still compare the server identity with SQL. The cookies are taken from the context's whole jar and narrowed by host (`ownedCookies` in the browser owner), whatever their `Secure` attribute: the pinless production server marks its session cookie `Secure` on the plain-http loopback origin, and a read filtered by that origin's URL would drop it. A rate refusal may wait for its server-provided retry interval once within the existing deadline and abort signal; both attempts count as identity checks. Repeated refusal, missing delay, expired or foreign identity remains a failure. This read exposes no API tool to the actor and does not relax browser output checks.

The existing **Harness tests** workflow keeps manual `mode=quality-ui` with `ui_purpose=chat` (default)
or `ui_purpose=interview` for mixed exploration, and runs
one independent daily UI trial from the shared daily start reservation. The start
chooses the UI purpose, chat or interview, from each one's last reservation; interview uses `mixed-1`, with S1's
MCP and C1's UI on the same world and separate actor histories. `quality:ui mixed`
also runs this lane locally. Replay preserves every original operation and surface,
resolves slot captures in the new world, and moves interview dates relative to
the original fixture clock. SQL independently checks the candidate's response.
A replay whose session never opened did not run: the open has already released
what the session and its world had registered, so the UI and mixed replays record
it `incomplete` with no operations and cleanup `passed` once the remaining owned
closes succeed, and the common summary reads it as `untested`. Cleanup is `failed`
when one of those releases did not complete: the open rejected with
`QualityCleanupFailure` (its own close, or the world's after a failed start, was
not clean), an opened session's close failed, or the world's close failed. A
database clone lost while it was still being acquired is registered with neither;
the replay owner's and the CLI's namespace cleanup drop it, and a failed drop
fails the result there. Exploration keeps its own rule: a trial with no session
never reports clean.
The strict `ui-1` and `mixed-1` originals enter the existing collector, diagnosis
and writer; they are never converted to MCP-only records. Actions reruns cannot
start a replacement trial. Daily discovery remains distinct from deterministic
integration tests and must supply its own natural actor proof.

The same CLI accepts `daily` for schedule or workflow dispatch, consuming the
authenticated shared start and the purpose on its own producer's row. The trial
is the one whose world (`helpers/quality-ui-world.ts`: starting state and parties)
equals the purpose's row in the catalog (`@matchwire/evals/quality-purposes`), so
a row with S1 beside C1 runs as the mixed trial and a row the producer cannot run
fails a test. `MW_UI_PURPOSE` selects only
the manual `explore` purpose; daily mode uses the reservation. Publication retains
the record, report, replay and images documents for the selected family.
The shared actor checkpoint supplies its live relay secrets to the UI recorder
and mixed-record safety checks before any actor call.
Daily publication uses a logical run name within the common producer contract.
If publication metadata fails, finalized record/report/image documents remain
available after cleanup, and the daily summary records `artifact_error` with a
finite `artifactPhase`. Neither error text nor private runtime files enter that
summary; a failed publication does not renew the daily start. The existing
seven-day document upload also retains these finalized documents when daily
publication produces no envelope; successful daily publication does not duplicate
that upload. These failure documents carry no daily admission receipt.

Trusted evidence capture retains at most two inspected PNGs in `ui-images.json`,
each bounded to 512KiB and tied to the operation sequence and digest. Only the
owned conversation/decision main region is captured, with media masked and text
and form values inspected before and after. Authentication, secret-bearing and
uncertain pages produce missing evidence; actors have no screenshot/file tool.
The separate image artifact does not replace the immutable replay record.

Run the explicit harness acceptance suite with
`pnpm --filter @matchwire/web-e2e exec playwright test --config playwright.quality.verify.config.ts`
and the same local DB setting. It replays in fresh worlds and plants UI/state,
external-traffic, budget and lifecycle failures; these additional test worlds
are separate from the nightly discovery budget.
