# VoiceOver walk

[Web E2E](../README.md) · [Design §12](../../../docs/design/README.md)

A measuring instrument, run by hand on a Mac: it turns VoiceOver on, drives the
real app in a headed Chrome for Testing, and records what VoiceOver said in the
seconds after a scene. It holds two walks: the close-beat walk counts a notice
that arrives as a face closes, and the entrance landing walk records where an
entrance's next face puts the person who pressed its hand, what was said
there, and where the next Tab went. The entrance walk also asks that of two
forms on the candidate's profile that open in place of the door pressed, of
the staff shell's job switcher opened from its trigger, and of the settings
sections a hand there hands focus to once its answer replaces it, so its name
is narrower than what it holds. No CI job runs it, and nothing here is a gate. It exists
because whether a screen reader speaks a notice cannot be read from the DOM or
from jsdom (`docs/decisions/0270`).

## What it records

For each run, on one clock:

- **Speech.** `log stream` of the VoiceOver process gives the start and end of
  every utterance. The text is `<private>` in that log, so a line carries
  timing only.
- **The words.** VoiceOver's own "copy last phrase to clipboard" command
  (VO+Shift+C) puts the last phrase on the clipboard, where the helper reads it.
- **A ruler.** After a run, the scene's notice is inserted alone into the page
  three times in a row and the length of each utterance is measured; the
  ruler is the middle one, so no one measurement decides a count. The same
  words last some 100ms more or less from one saying to the next — as much as
  4% of a short sentence. An utterance in the run's window that lasts as long
  as the ruler (within 4%) is the notice being spoken. A `role="alert"` ruler
  is a copy of the page's own alert node, its button included: VoiceOver says
  that node some 2% shorter than the same words run together in one node. A
  `role="status"` ruler is filled the way the scene's notice is told: two
  frames after its node for a toast Radix tells (a toast with no face about),
  400ms after its node for words added to a region that was already there.
  VoiceOver says the same words some 100ms longer from the second form. A
  ruler with a saying that was not spoken discards the run. The record keeps
  each measurement, the ruler's shape (`drawn` for a copy of the page's node,
  `words` for the words alone, `mixed` when the sayings differed) and, for every run, how far the utterance
  nearest the ruler's length was from it.
- **The page.** An init script records the keys that reached the page, the
  presses, where focus went, and every announcing node (`role="alert"`,
  `role="status"`, `aria-live`), dialog, menu and toast box that entered or
  left.
- **The browser.** An accessibility observer on Chrome for Testing records
  `AXLiveRegionCreated`, `AXLiveRegionChanged` and `AXFocusedUIElementChanged`.
  These show what the browser asked for; they are never counted as "spoken".

A run counts the notice as read when an utterance of the ruler's length began
within fifteen seconds of the action, or when the last phrase copied at the end
of the window contains the notice.

## Files

| File                             | Role                                                                                                                                                               |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `vo.swift`                       | The OS-side helper: consent-window watch, VoiceOver's own keys, clipboard, AX notifications                                                                        |
| `instrument.ts`                  | Starts the helper and the speech log; turns VoiceOver on and off; keeps the on-time ledger                                                                         |
| `recorder.ts`                    | The in-page record                                                                                                                                                 |
| `timeline.ts`                    | Reads speech log lines into utterances, counts a run's readings against the ruler, and orders a run's records into one line                                        |
| `close-beat.walk.ts`             | The scenes: a notice that arrives as a face closes and hands focus back                                                                                            |
| `entrance-landing.walk.ts`       | The scenes: an entrance's next face after its hand is pressed from the keyboard, a refused sign-in, two profile forms, the job switcher, and the settings sections |
| `playwright.voiceover.config.ts` | One worker on the pinned lane's production server; `VO_WALK` picks the walk; the entrance walk's server gets a mailer and a VAPID key pair                         |

Per-run records, the compiled helper and the on-time ledger go to `.runs/`,
which is not tracked. A record can hold phrases VoiceOver spoke outside the
page; read it before quoting from it.

## Rules the instrument keeps

- It never captures the screen and never reads a window's title or contents.
  The window watch reads owner names and sizes only.
- Before VoiceOver is turned on, and every 0.4 seconds while the helper runs,
  the helper lists every window on every Space. If a process that draws macOS
  consent, permission or authentication dialogs owns one — or the list cannot
  be read — no further key is sent and the walk stops. The walk never answers
  such a dialog.
- The only keys sent to the OS are VoiceOver's own commands: VO+Shift+C (copy
  the last phrase), VO+Space (activate; in the entrance walk, `p1`, `p2` and
  `j1` alone) and VO+Right (next item, in the entrance walk's `e1n` alone, ten
  presses at most), each only while Chrome for Testing is where a key would
  go. That is read three ways, right before a command and again right before
  its last key: NSWorkspace's frontmost app, which only the helper's main run
  loop refreshes and so can lag behind somebody switching apps from the
  keyboard; the owner of the frontmost normal window on the window server,
  which stays the browser when a click on the desktop hands the keys to
  Finder; and the accessibility server's focused app. The first two must name
  the browser. Right before a key, the third must answer and name it too,
  read again a few times when it does not answer; the standing watch counts
  no answer as none, because with VoiceOver reading a long page that read
  fails for seconds at a time, and a click on the desktop is caught as a
  pointer event anyway. A command whose desk was
  taken before its last key releases its modifiers and sends nothing more.
  The helper refuses any other key name. Everything on the page is done through Playwright.
- The modifier keys of those commands can reach the page as bare
  `Control` or `Alt` events. The in-page record lists the keys that arrived
  inside a run's window and, apart, the keys that arrived after it — the copy
  command is sent after the window, for the run and for its ruler. A run in
  which any key other than a modifier arrived, in either list, is discarded.
- VoiceOver is started with `open -g` and stopped with `SIGTERM` when the walk
  ends, fails, or reaches its budget; a walk that did not turn VoiceOver on
  leaves it alone. VoiceOver is not turned on unless nobody has touched the
  keyboard, pointer or trackpad for sixty seconds. Once VoiceOver is on and
  Chrome for Testing holds the front, the helper is armed: if another app
  takes the front or the pointer moves (somebody is using the desk), if the
  walk's process goes away, or if the helper gets
  `SIGINT`, `SIGTERM` or `SIGHUP`, or if a consent window appears, the helper
  itself stops VoiceOver and puts the saved clipboard back, and the walk stops
  without putting it back a second time. A `SIGKILL` of the helper
  cannot do that: run `pgrep -x VoiceOver` after every walk. The walk refuses to start with less than ninety seconds
  of the on-time budget left (`VO_BUDGET_SECONDS`; thirty minutes by default for
  the close-beat walk, twenty for the entrance walk),
  and a run VoiceOver was turned off under is discarded. The budget is per
  checkout and kept in `.runs/on-time.json`; delete that file to start a new
  one.
- VoiceOver's settings are not changed.

## Run it

The Mac needs the Xcode command-line tools (`swiftc`), and the terminal that
runs the walk needs Accessibility permission already granted — the walk reads
that without prompting and stops if it is missing. Speech is audible.

```bash
pnpm build
export DATABASE_URL=postgresql://matchwire:matchwire@localhost:5432/matchwire
export WEB_E2E_PORT=$(node scripts/dev-ports.mjs web)
export MW_E2E_WEB_SERVER=prod
pnpm --filter @matchwire/web-e2e db:prepare
cd apps/web-e2e

# Walk the script without VoiceOver first: no keys, no speech.
VO_DRY=1 VO_RUNS=1 pnpm exec playwright test --config voiceover/playwright.voiceover.config.ts

# Count the browser's notifications with VoiceOver off: no keys, no speech.
# Chrome for Testing builds its accessibility tree unasked, and each run
# records how many "changed" notifications came and how far they were from
# the focus notifications around them. What the browser asked for is never
# what was spoken.
VO_DRY=1 VO_WATCH=1 VO_LABEL=watch pnpm exec playwright test --config voiceover/playwright.voiceover.config.ts

# The walk itself.
VO_LABEL=base pnpm exec playwright test --config voiceover/playwright.voiceover.config.ts
pgrep -x VoiceOver || echo "VoiceOver is off"
```

`VO_SCENES` picks scene groups (`c0,c1,s1,s4,s2,s1v` by default; `s1` walks `s1` and `s3`
in turn, `c0` both of its scenes, `s1v+s3` walks `s1v` and `s3` in turn, `c0t` and `s1t`
walk the toast scene of `c0` and of `s1` alone, `c0v` walks the toast scene of `c0`
pressed by VoiceOver's own activate command, `c0k`, with `VO_DRY` only, presses the
button that already holds focus from the keyboard, so nothing moves focus as it is
pressed, and `s3`, `s3h`, `s5` and `s2u` are walked only when named), `VO_RUNS` the runs per
scene (5), `VO_HAND_REST_MS` how long focus rests on the banner's button in `s3h` (1500),
`VO_REACT_MS` how long `s2u` rests after the sentence ends before it reaches for the
toast (1000), `VO_CUT_MS` how long after the modal has left the page `s5` cuts off the
send it held (150), `VO_LABEL` the name of the record under `.runs/`. `s2u` sends F8 and Tab
to the page through Playwright, and VoiceOver's activate key to the OS; its runs are
discarded when any other key reached the page, its ruler included, when the utterance it
waited for is not as long as the ruler (or the ruler was not spoken), and when undo was
not pressed exactly once.
`VO_STOP_ON_MISS=1` leaves a scene at its first run that was not read exactly
once and goes on to the next scene. VoiceOver takes about
fifty seconds to start and finish its own opening phrases; that time is part of
the budget.

## Scenes of the close-beat walk

| Scene       | What happens                                                                                   |
| ----------- | ---------------------------------------------------------------------------------------------- |
| `c0-toast`  | A toast with no face closing (the organization's name is saved)                                |
| `c0-banner` | An error banner with no face closing (the name is sent empty)                                  |
| `c1`        | The invite modal is opened and closed without sending: nothing to announce                     |
| `s1`        | A new address is invited: the modal closes, a toast arrives, focus lands on the invites tab    |
| `s3`        | An address pending under another role is invited: the modal closes and an error banner arrives |
| `s3h`       | `s3`, with focus put on the banner's button as the modal closes, resting, then leaving         |
| `s5`        | A new address is sent, the modal is closed while the send is held, then the send is cut off    |
| `s1v`       | `s1`, with the send button pressed by VoiceOver's own activate command                         |
| `s2`        | A slot is confirmed in the decision calendar panel: the panel closes with an undo toast        |
| `s4`        | An invitation is revoked from its row menu: the menu closes, the toast follows the response    |
| `s2u`       | `s2`, then, once the sentence has been spoken, F8, Tab, Tab and VoiceOver's activate on undo   |

## The entrance landing walk

`VO_WALK=entrance` picks it; with `VO_WALK` unset or `close-beat`, the commands
above walk the close-beat scenes alone, and the entrance walk's command walks
its own alone. Its server is the pinned lane's with a configured mailer — the
deployed posture, the only one that draws the sent face and the reset page —
pointed at a mail sink the walk itself opens on `WEB_E2E_PORT` + 12000. The sink
answers every message and keeps none: a message holds a live link. The server
also gets a VAPID key pair the config makes for that run alone, so the
notifications tab draws its push section; nothing is ever delivered with it.

```bash
cd apps/web-e2e
export VO_WALK=entrance

# Without a window, VoiceOver or a key: where each scene lands and where the
# next Tab goes. VO_HEADLESS holds only with VO_DRY.
VO_DRY=1 VO_HEADLESS=1 VO_LABEL=entrance-dry pnpm exec playwright test --config voiceover/playwright.voiceover.config.ts

# The walk itself, once per scene.
VO_BUDGET_SECONDS=1200 VO_LABEL=entrance pnpm exec playwright test --config voiceover/playwright.voiceover.config.ts
pgrep -x VoiceOver || echo "VoiceOver is off"
```

`VO_SCENES` picks scenes (`e1,e1n,e2,e3,e4` by default; `p1`, `p2`, `j1`,
`n1`, `n2`, `t1`, `t2` and `t3` are walked only when named, `VO_SCENES=p2,j1`). Each step copies the
last phrase the moment an utterance begun after the press ends: VoiceOver says
its hint ("You are currently on …") about half a second later, and a copy after
quiet holds the hint instead of the words. An utterance that ended before the
step began to wait cannot be caught; that step waits for quiet and records
`copiedAtEnd: false`. Each step also records who holds the focus — the
element, the nearest test id and the role and name the browser computes — and
the row the focused element's `aria-activedescendant` points at, if any. A scene in
which a key other than Enter, Tab or a modifier reached the page is discarded;
a scene that moves to another page keeps the in-page record of each page before
it leaves, so every page of the scene is read. The record also carries the
sitting's share of the on-time ledger.

| Scene | What happens                                                                                                                                           |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `e1`  | A candidate with the SMS second factor signs in: the SMS step's landing, then one Tab                                                                  |
| `e1n` | `e1`'s landing, then VO+Right one press at a time until the wait time is spoken or ten presses: the number and the wait time sit outside the Tab order |
| `e2`  | A staff member with an authenticator app signs in: the code step's landing, then one Tab                                                               |
| `e3`  | Registration, the mail link and the reset link are sent: each sent face's landing, then one Tab                                                        |
| `e4`  | A wrong password on each realm, the send held for three seconds at least: what is said while it spins, then after the refusal                          |
| `p1`  | A candidate on `/profile` presses an education row's “Edit” with VO+Space: the opened form's first field, then one Tab                                 |
| `p2`  | The same with “Add language”, then ↓ once before the Tab: the suggestion list's first row                                                              |
| `j1`  | A staff member on `/report` presses the job switcher's trigger with VO+Space: the search field, then ↓ once: the default face's first row              |
| `n1`  | A candidate's “Receive in this browser” in the push section, a real subscription made: the landing, one Tab; then “Stop receiving” the same way        |
| `n2`  | `n1` for a staff member                                                                                                                                |
| `t1`  | A candidate signed in a moment ago starts two-factor sign-in from the security tab: the number step's landing, then one Tab                            |
| `t2`  | The same candidate's password change: the landing, then one Tab                                                                                        |
| `t3`  | A passkey registered on Chromium's virtual authenticator: the landing, one Tab; then its row deleted through the question: the landing, one Tab        |

The profile scenes sign a seeded candidate in by password — the fields filled
and the send clicked through Playwright, no key on the page — and open
`/profile`. Their door is focused through Playwright and pressed with
VoiceOver's activate command; in a dry run Enter stands in for it. A profile
scene is discarded when a key other than Tab (↓ too in `p2`, Enter too in a
dry run) or a modifier reached the page or when its door was not pressed
exactly once, and a discarded scene is walked once more.

`j1` signs a seeded staff member in at `/org/signin` the same way, onto the
seeded organization where two published jobs each hold an applied candidacy,
and opens `/report`. Its door is the switcher's trigger, pressed the same way,
and its landing waits for the default face's rows. It is discarded when a key
other than ↓ (Enter too in a dry run) or a modifier reached the page or when
the trigger was not pressed exactly once, and then walked once more. Jobs that
earlier walks left on the same database can come first in the ledger's order,
so the record notes the first row it was shown (`notes.firstRow`).

The settings scenes sign a seeded candidate in by password the same way, one
candidate per scene, and open the settings dialog on its tab through the URL
(`/?settings=notifications`, `/?settings=security`; `n2` signs a seeded staff
member in and opens `/org?settings=notifications`). Their hands are pressed
with Enter through Playwright, as the entrance scenes are. Once a settings
scene has arrived, the walk reads who holds the focus every 30ms and records,
for each step, every change from the press to the copy (`trail`): the
recorder's focus entries miss a fall to the body, which raises no event. The
poll sees such a fall when it lasts 30ms or longer and can miss a shorter one.

`n1` and `n2` run in a browser of their own, which the walk starts and
closes: Chrome for Testing with a profile directory under `.runs/`
(`launchPersistentContext`), on Playwright's `chromium` channel, with the
notification permission granted before the press, so the browser draws no
question. Chrome refuses a push registration in the off-the-record context
Playwright makes by default, and the default build without a window has no
push service; the `chromium` channel subscribes without a window too. The
subscription is a real one with the browser's push service, so these two
scenes need the network. A refused subscription ends the scene with
`notes.subscribe`. The record notes the browser's version (`notes.browser`),
whether it drew a window (`notes.window`), how long the subscription took
(`notes.subscribedAfterMs`), the rows of registered browsers
(`notes.browserRows`) and the push service's host (`notes.endpointHost`). The walk brings that browser's page to the front before
the scene and the first browser's page after it; both carry Chrome for
Testing's bundle identifier, which is what the helper's front check reads. The
accessibility observer attaches to the browsers running when the walk starts,
so these two scenes count no focus notifications. This pair has not yet been
walked with VoiceOver on.

`t3` adds Chromium's virtual authenticator to the page, so no system sheet is
drawn, and removes it when the scene ends.

For example, in four runs of `s3` on macOS 26.3.1 with the English voice,
VoiceOver spoke the invitation alert once per run after the tab label.
The copy with its button measured 13,298ms at the median. The utterances
lasted 13,260–13,348ms. Measure the ruler again for each walk because the
voice and the shape of the alert affect its duration.
