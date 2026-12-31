# VoiceOver while focus stays on a banner button

On 2026-12-04 (Asia/Tokyo), Playwright 1.61.1 opened Chrome for Testing with a window on macOS 26.3.1. The run used the community production build, synthetic invitations and the existing English VoiceOver voice. It used the 15-second window and scoring method from the [earlier overlay measurements](overlay-close-voiceover.md). The untouched banner again scored 5/5.

- **`s3` repeats the D-370 scenario.** Submit 1 address with a pending invitation for another role from the invitation modal. The modal closes, a red banner appears at the top of the page and focus lands on the 「招待中」 tab. Nobody interacts with the banner.
- **`s3h` moves focus into the banner.** After the same submission, as soon as the modal leaves the page, Playwright focuses the 「「管理者」に変更して招待し直す」 button inside the banner without sending keys. After 1.5 seconds it moves focus to the 「招待する」 button outside the banner.

## Results (10 trials, 0 discarded)

| Case  | Scenario | Banner sentence spoken | Utterances matching its duration in the observation window | Banner redraw                                                                        | Notes                                                                                                                                                                                                                         |
| ----- | -------- | ---------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `S3`  | `s3`     | **5 of 5**             | 1 each (13,301–13,402ms against a 13,606ms reference)      | 252–253ms after the tab received focus (in all 5 trials, exactly 1 redraw each)      | In all 5 trials, the final phrase captured at the end of the window matched the banner sentence exactly. VoiceOver read the tab first (5,418–5,428ms), then the banner.                                                       |
| `S3H` | `s3h`    | **5 of 5**             | 1 each (13,379–13,480ms against a 13,716ms reference)      | 252–253ms after focus moved to 「招待する」 (in all 5 trials, exactly 1 redraw each) | In all 5 trials, the final phrase matched the banner sentence exactly. The banner kept the same node while its button had focus (1.5 seconds). VoiceOver read the 「招待する」 button first (2,228–2,249ms), then the banner. |

- **VoiceOver also read the banner after focus left it** (5 of 5 trials, 1 time each). While the banner button had focus, VoiceOver read the button label until focus moved and cut it short. The banner sentence came only after the redraw about 250ms after focus moved outside the banner.

Two later changes treated focus on the document body as still inside the banner in specific transitions. Neither path occurred here. The final build had browser checks only. With the confirmation surface closed, tabbing out led to one redraw about 255ms later in 5/5 browser runs without VoiceOver. No VoiceOver test covered leaving with that surface open or after closing it.

- In 1 of the 5 `s3h` trials (trial 3), the page moved focus to the 「招待中」 tab 129ms after Playwright focused the banner button. Focus returned to that button 203ms later. The record cannot establish whether VoiceOver or the page moved it back. Focus was outside for less than 250ms, so the banner did not redraw. In the other 4 trials the page either moved focus before Playwright focused the banner button or did not move it.

- Playwright set focus directly. These trials did not use Tab or the VoiceOver cursor to move focus. Moving only the VoiceOver cursor inside the banner leaves focus unchanged. The banner would still redraw at the end of the closing interval in that case. These trials did not cover that path.
- The trials used only 1 duration for focus inside the banner, 1.5 seconds.

Safari, other screen readers and other editions were outside these trials.

- Each scenario ran 5 times. A result of 5 of 5 means only 「この Mac のこの組で5回続けて読まれた」 (VoiceOver read it five times in a row on this Mac with this setup).
