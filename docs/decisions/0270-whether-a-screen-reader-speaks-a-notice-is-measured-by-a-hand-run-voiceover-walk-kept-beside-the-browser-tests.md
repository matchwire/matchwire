# 0270 — Whether a screen reader speaks a notice is measured by a hand-run VoiceOver walk kept beside the browser tests

Status: Accepted (2026-12-01)

## Context

Design §12 asks that what happened reaches a person using a screen reader, and
says a real-device check is not replaced by an automated assertion. Whether
VoiceOver speaks a notice depends on the order and spacing of the notifications
the browser sends it — a focus move and a new announcement arriving together
are spoken as the focus alone. jsdom has neither VoiceOver nor those
notifications, and Playwright's accessibility view shows the tree, not speech.
A component test can pin that a notice is drawn again after a delay; it cannot
say the delay is long enough.

Such walks were done by hand several times, each with tooling written for the
occasion and thrown away with its worktree: a helper that sends VoiceOver's
keys, a way to read what was spoken, a scene script. Rebuilding it cost real
on-time with VoiceOver speaking, and each rebuild re-derived the same safety
rules.

## Decision

The walk's tooling is tracked beside the browser tests, as a measuring
instrument a person runs on a Mac. It is not a test lane: no CI job runs it,
`pnpm check` does not, and no result of it gates a merge. Its results are
written into `docs/verification/` by the unit that ran it, with the counts and
with what was not walked.

The instrument is one small Swift helper for what only the OS can do
(VoiceOver's own key commands — copy the last phrase, activate, and move to
the next item — the clipboard, the window watch, the browser's accessibility
notifications) and TypeScript for everything else, run through
the browser-test package's own Playwright and seed helpers. Swift enters the
repository for that helper alone; it is compiled on the machine that runs the
walk and is not part of any build.

The instrument carries its own limits, because it acts on a person's desktop:
it never captures the screen; it turns VoiceOver on only after nobody has
touched the desk for a minute; it sends only VoiceOver's own commands and only
while the test browser is where a key would go; it stops when somebody takes
the desk back; it watches for macOS consent dialogs and
stops rather than answer one; it bounds VoiceOver's on-time and turns it off
when a walk ends or fails; it restores the clipboard; it changes no VoiceOver
setting. A killed process can do none of that, so the person running a walk
checks afterwards that VoiceOver is off.
"Spoken" is judged from VoiceOver's own speech log and its copy-last-phrase
command — never from what the browser reported asking for.

What a walk establishes about timing stays in the product as a named constant
with the measurement cited in the design ledger. The component tests pin the
shape that jsdom can tell apart; the length itself rests on the walk, and the
ledger row says so.

## Alternatives considered

- Keep the tooling untracked and rebuild it per unit — each rebuild spends
  on-time and risks dropping a safety rule.
- Automate it in CI on a macOS runner — VoiceOver needs Accessibility consent
  granted interactively, speaks aloud, and its timing on a shared runner is not
  the timing a person meets; a red from it would not be a product finding.
- A screen-reader automation library — the ones that drive VoiceOver do so
  through AppleScript control of VoiceOver, which this instrument found
  refused on a default setup, and they add a dependency for a tool run a few
  times a year.
- Treat the browser's accessibility notifications as the result — they show the
  browser asked; the walks that motivated this found VoiceOver silent in
  exactly the cases where the browser had asked.

## Consequences

A unit that changes when a notice is announced can measure it with one command
instead of building a harness, and its claim is checkable by rerunning the same
scenes. The measurements are of one screen reader and one browser on one OS
version; they are recorded as such and do not speak for others. The tooling can
rot unnoticed between uses, since nothing runs it: the first step of a walk is
its dry run. The Swift helper is outside lint and typecheck.
