# VoiceOver cursor when an overlay opens

On 2026-10-25 and 2026-10-26 (Asia/Tokyo), the community build used synthetic data on macOS 26.3 with Safari 26, Chrome and English VoiceOver. Return opened the overlay from a focused trigger. The test checked the VoiceOver cursor with VO+F3 and read the caption panel with OCR corrections. In the Safari invitation test, DOM focus reached the recipient field at each tested delay.

Synchronous focus (1 trial) and a single animation frame (3 trials) left the cursor on the button and produced a button hint. Adding a zero-delay timer after the frame (2 trials) produced the dialog and email field. The two-step container alternative was not tried. The first two variants used English UI. The subsequent four-screen run used Japanese UI.

The cursor moved inside the invitation, candidate details, rejection and job switcher surfaces. The invitation reached the email field. The details panel reached Close, with part of the Safari caption outside the panel. The settings control reached the name field in Safari despite an autofill hint. Inline confirmations have [separate observations](inline-confirm-voiceover.md).

The following excerpts cover rejection and job switching. Safari announced the expanded list with the switcher name. Chrome announced the first selected result. A standalone announcement of the switcher name was not demonstrated. See the subsequent [focus dry run](job-switcher-focus-dry-run.md).

The hint for both of the first two focus timings was as follows.

`You are currently on a button. To click this button, press Control-Option-Space.`

With the timer the VO+F3 description was as follows.

`Email addresses, text entry area, is in the VoiceOver cursor`

## Safari after the frame and timer

| Case | Overlay                    | Route and action on device                                         | Observed behavior and speech                                                                                                                                                                                                                                                                                             | Automated check                                                               |
| ---- | -------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| `S3` | Rejection (ConfirmPopover) | On `/jobs/<id>/pipeline/<candidacyId>`, press Return on 「見送り」 | `見送り, web dialog, with 2 items, キャンセル, button`. VO+F3 reported `キャンセル, button, is in the VoiceOver cursor`. DOM `activeElement` = `[data-confirm-popover-cancel]`. Esc produced `見送り, dialog pop up, button`.                                                                                            | `pipeline.spec.ts` checks `data-confirm-popover-cancel` with `toBeFocused()`. |
| `S4` | Job switcher (Dialog)      | Cmd+K on the same screen                                           | `expanded, list 求人へ移動 7 items` (the expanded combobox list announcement included the dialog name). VO+F3 reported `求人名で検索, list box pop up expanded, combo box, is in the VoiceOver cursor`. DOM `activeElement` = `input[data-testid=job-switcher-input]`. Esc produced `求人へ移動, dialog pop up, button`. | `job-switcher.spec.ts` checks `job-switcher-input` with `toBeFocused()`.      |

## Chrome after the frame and timer

| Case | Overlay              | Observed behavior and speech                                                                                                                                                                                                   |
| ---- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `C3` | Rejection            | `見送り, dialog, with 2 items, キャンセル, button`. VO+F3 reported `キャンセル, button, is in the VoiceOver cursor`.                                                                                                           |
| `C4` | Job switcher (Cmd+K) | `セールスエンジニア 判断待ち, selected, (1 of 7)` (the first result referenced by the search field’s `aria-activedescendant`). VO+F3 gave the same phrase. Esc produced `求人へ移動, dialog pop up collapsed, button, banner`. |
