# VoiceOver on navigation counts, Language and decision tabs

The initial checks ran on 2026-10-26 (Asia/Tokyo). The device observations
date from 2026-10-29. They cover one Japanese navigation link and four
Language interactions. The maintainer authorized synthetic keys for the
Language check that day.

The test used Safari 26.3, VoiceOver and macOS 26.3.1 (25D771280a) with Japanese page
text, dark mode, a 1280px viewport and a fictional staff administrator in a
disposable database. The community browser tests used the `decide-staff-*`
and `decide-tabs-*` staff fixtures and 10 candidate scheduling decisions.
The record excludes credentials and raw responses (ADR-0224).
The untracked artifact note listed no device captures.

VoiceOver's `last phrase` returned -1728. The observer read captions with
Vision OCR and checked both the focus ring and `AXFocusedUIElement` through
System Events. Neither CGEvent nor System Events delivered VO+arrows or
VO+Space to VoiceOver. With Safari's Tab stops limited to buttons, the
test used Shift+Tab to reach the trigger and Return to open it. It then
used plain arrows and Space. Tests of the DOM and accessible names below
provide separate evidence (ADR-0097).

## Navigation badges (D-250)

In trial `VO-1-nav` Option+Shift+Tab reached Home at `/org`. VoiceOver read
“current page, visited, link, ホーム 未処理12件” once, including the count
in the link name. The English reading was untested.

In `decisions-staff.spec.ts` the `shell-nav` link at `/org` matched
`toHaveAccessibleName(/^ホーム\s*未処理\d+件$/)` and then
`/^Home\s*\d+ pending items?$/` after switching to English.
`shell-badge-decisions` had no `role` and `shell-nav` contained zero
`[role="status"]` elements.

The device check did **not** establish whether a count interrupted
「返信を送りました。」 (`VO-1-rep`), played two seconds after the 「書類通過へ移す」 toast (`VO-1-adv`),
or played after Escape closed the evaluation request panel (`VO-1-esc`).
`nav-badge.test.tsx` checked for the absence of `role=`, `aria-label=` and
`aria-live=` on the badge. The original shell report named `decision-reply-form.test.tsx`
for D-247. That file is absent from the reviewed tree. The earlier
[reply form observations](reply-form-voiceover.md) identify the actual
status checks in `message-thread.interaction.test.tsx` and
`messages-inbox.spec.ts`.

## Language in the user menu (D-251)

All three trials produced the following behavior. The table identifies
one additional timing sample. A seeded account name in a menu caption
has been omitted.

| Key                | Observation                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VO-2-down` Down   | Return opened the menu at 「自動」. The third Down reached Language. Runs 1 and 3 read “言語 日本語, collapsed, menu item, (8 of 14)”. Run 2 began “言語日本語, collapsed, menuitem, (8 of 14)” and continued with the menu name. The fourth Down read “設定, menu item, (10 of 14)”. Up returned to the same collapsed announcement. Accessibility focus was `menu item 言語 日本語`. No run was silent or repeated the announcement. |
| `VO-2-right` Right | One press opened the options every time. A fourth sample captured “English, menuitem, (9 of 18)” at +0.1s. “言語 日本語, expanded, menuitem, (8 of 18)” replaced it as the last phrase, although focus was `menu item English`. Down then read “日本語, menuitem, (10 of 18)”.                                                                                                                                                         |
| `VO-2-left` Left   | Closing the options read “言語 日本語, collapsed, menu item, (8 of 14)”. Pressing Left again preserved the caption, the open menu and focus on `menu item 言語 日本語`. “You are currently on a menu item. …” began 1.6s later in run 2 and 0.6s later in run 3.                                                                                                                                                                       |
| `VO-2-space` Space | VoiceOver read “言語 日本語, expanded, menuitem, (8 of 18)”. Focus stayed on `menu item 言語 日本語`.                                                                                                                                                                                                                                                                                                                                  |

## Decision tabs (D-252)

No device run tested whether only the first tab announced “selected”
when moving from the heading using VO+Right on `/org/decisions` (`VO-3-org`) or
`/decisions` (`VO-3-cand`). Synthetic keys could not reach items without a Tab stop.
These checks would require a person operating the keyboard.

`decisions-staff.spec.ts` exercised both directions between Selection
and History with `helpers/manual-tabs.ts`. Arrows moved focus alone.
`aria-selected`, the URL and the `aria-labelledby` of `decisions-tab-panel`
stayed unchanged until Enter changed selection and `?tab=`.
`decisions.spec.ts` used the same helper from Scheduling to History.
In `tabs.interaction.test.tsx` (`VO-3-unit`) ArrowRight moved focus without calling
`onValueChange` by default. Enter or Space called it once. With
`activationMode="automatic"` ArrowRight alone changed selection.

## What the menu checks established

The reported silence on Down did not recur, so the two proposed fixes
were not applied. The last phrase changing to “expanded” while focus
remained on English was recorded without changing behavior.

`app-shell.spec.ts` checked that Enter followed by Down focused
`shell-language-toggle` with `aria-expanded="false"` and no `aria-haspopup`.
Right displayed `shell-language-options` and focused `shell-locale-option-en`.
Space set `aria-expanded="true"` without moving focus off the toggle.
`context-menu.language-keys.interaction.test.tsx` also used the real Radix
menu in jsdom. Radix schedules focus with `setTimeout`, so rapid Down presses
could keep calculating the same next item and stop on a theme radio button.
This happened in 5 of 20 local runs and in 4 CI runs. The browser test
now waits for focus to move after each press.
