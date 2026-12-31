# Escape during Japanese text composition

On 2026-12-13 (Japan time), macOS delivered keystrokes through Apple Japanese input with romaji and live conversion enabled. Chrome for Testing used the settings modal in a community production build. Firefox used a recording page in a temporary profile. An earlier report that the modal closed during composition was withdrawn. These trials did not reproduce the sequence assumed by the 100ms rule in D-430.

| Browser                          | Time               | Scenario                                                                           | Trials                                           | Failures |
| -------------------------------- | ------------------ | ---------------------------------------------------------------------------------- | ------------------------------------------------ | -------- |
| Chrome for Testing 149.0.7827.55 | 03:42–03:44        | 「マッチに答えるときの指示」 in the settings modal                                 | `main`, `ni`, `space`, `enter`, 3 each, 12 total | 0        |
| Firefox 157.0                    | Around 03:57–03:59 | Recording page with a modal that, like Radix, closes only when `key` is `"Escape"` | Same 4 scenarios, 3 each, 12 total               | 0        |

Each sequence began with 1 press of 「かな」 to switch to Japanese input. The sequences were `main` 「てすと」 Enter 「にほんご」 Esc Esc Esc, `ni` 「てすと」 Enter 「に」 Esc Esc Esc, `space` 「てすと」 Enter 「にほんご」 Space Esc Esc Esc and `enter` 「てすと」 Enter 「にほんご」 Enter Esc. The pauses were 0.07 seconds between keys, 0.4 seconds between steps and 0.6 seconds after Esc.

None of the 3 failure conditions occurred. In 0 trials did the modal close during a step that received Esc while composing. In 0 trials was the text committed with Enter missing just before close. In 0 trials did the modal fail to close on the first Esc after composition ended.

## Events in Chrome (trial 1 of `main`)

| Key        | Events received by the page                                                                                           | Field                    | Modal                             |
| ---------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------ | --------------------------------- |
| `tesuto`   | `keydown` (229) and `compositionupdate`, ending with 「テスト」                                                       | Composing 「テスト」     | Stayed open                       |
| Enter      | `keydown` (`Enter`, 229, composing), `compositionend` 「テスト」, `keyup` (13)                                        | Committed 「テスト」     | Stayed open                       |
| `nihonngo` | `keydown` (229) and `compositionupdate`, ending with 「日本語」                                                       | Composing 「日本語」     | Stayed open                       |
| Esc 1      | `keydown` (`Escape`, 229, composing, handler called `preventDefault`), `compositionupdate` 「にほんご」, `keyup` (27) | Reverted to 「にほんご」 | Stayed open                       |
| Esc 2      | `keydown` (`Escape`, 229, composing, `preventDefault`), `compositionupdate` 「」, `compositionend` 「」, `keyup` (27) | Only 「テスト」 remained | Stayed open                       |
| Esc 3      | `keydown` (`Escape`, 27), `keyup`                                                                                     | —                        | Closed and returned to `/profile` |

All 12 trials followed this pattern. In `ni`, only 「に」 was in composition. Esc 1 left it unchanged (`compositionupdate` 「に」), Esc 2 cleared it and Esc 3 closed the modal. In `space`, even after the candidates appeared, Esc 1 restored 「にほんご」, Esc 2 cleared it and Esc 3 closed the modal. In `enter`, pressing Enter committed 「日本語」. Just 1 Esc then closed the modal with 「テスト日本語」 still in the field.

The page received Esc 18 times during composition. All 18 events had `key: "Escape"`, `keyCode` 229 and `isComposing` true. The D-368 handler called `preventDefault` all 18 times. Japanese input still cancelled the conversion as usual.

There were 24 `compositionend` events. After Enter committed the text, the next `keydown` came 514–596ms later (「n」, 229). After the final composition ended, the next key arrived 553–774ms later (Esc, 27). The unmarked `keydown` within 200ms that review round 2 predicted as a repeated event occurred in 0 of 24 cases. None met the 100ms condition in D-430.

## Events in Firefox

Esc arrived 18 times during composition. All 18 events had `key: "Process"`, `keyCode` 229 and `isComposing` true. As in Chrome, Esc 1 restored 「にほんご」 and Esc 2 cleared it. The recording page closes its modal only when `key` is `"Escape"`, so Esc during composition left it open. The first Esc after composition arrived as `key: "Escape"` with code 27 and closed the modal. The 24 `compositionend` events preceded the next `keydown` by 745–971ms, with 0 repeated events. This check did not cover the app’s settings modal (question 2).

The harness added three checks of the destination application after these 24 trials. Both attempts to repeat the runs stopped before sending any keys. Only agreement of those checks without key delivery was verified.

The runs excluded Safari, Google Japanese Input, ATOK, Windows input, live conversion disabled and the development deployment.
