# VoiceOver on toasts as overlays close

On 2026-12-10 (Asia/Tokyo), Playwright ran a community production build on macOS 26.3.1 with windowed Chrome for Testing 153.0.8010.12 and English VoiceOver. Only calibration changed between the first two and last two runs. The [earlier overlay measurements](overlay-close-voiceover.md) counted 2/15 across the three closing cases. The new measurements counted 5/5 once each in all three cases. In S2 the card left and focus moved to the tab panel before the announcement.

When a toast appears while an overlay (`Dialog`, `SlideOver` or `Sheet`) is open or closing, the visible box appears immediately. The shared `Toaster` writes the message to its existing hidden `role="status"` node once the page settles. After the overlay leaves, focus must stay still for 1,000ms. If it stays open, the wait is 250ms. Meanwhile Radix sends its announcement to a detached container. For toasts unrelated to an overlay, Radix still announces the message as on `main`. See D-440 in `docs/design/decisions.md`.

The test counted a duration within ±4% of the reference or a final copied phrase containing the message. Calibration inserted text after 400ms for persistent regions and after two frames for Radix after the adjustment.

The calibration changed during testing. Initially all cases used the 400ms method, giving reference durations of 1,561–1,594ms for Radix announcements. In all 5 trials using 「項目を実行」, the copied phrase was 「通知 保存しました。」 and lasted 1,461–1,492ms (4–6% shorter than the reference). The test therefore returned to the Radix method for Radix announcements, yielding a reference of 1,476–1,483ms.

| Case     | Scenario                                                                   | Announcer         | Trials with speech         | Before the change |
| -------- | -------------------------------------------------------------------------- | ----------------- | -------------------------- | ----------------- |
| `R2-S2`  | Confirm a time and close the scheduling panel (toast with Undo)            | Persistent region | **5 of 5** (1 each)        | 1 of 5            |
| `R2-S1V` | Invite and close. Activate Send with VoiceOver’s 「項目を実行」.           | Persistent region | **5 of 5** (1 each)        | 0 of 5            |
| `R2-S1`  | Invite and close. Playwright activates Send.                               | Persistent region | **5 of 5** (1 each)        | 1 of 5            |
| `R2-S4`  | Cancel from the row menu (toast after the response)                        | Radix             | **5 of 5** (1 each)        | 5 of 5            |
| `R2-C0V` | Save without closing an overlay. Activate with VoiceOver’s 「項目を実行」. | Radix             | **5 of 5** (copied phrase) | Untested          |
| `R2-C0`  | Save without closing an overlay. Playwright activates Save.                | Radix             | **7 of 9** (see below)     | 5 of 5            |

The test discarded 0 trials. The browser emitted 1 change notification (「変わった」, `AXLiveRegionChanged`) per trial.

- In all 15 trials with the persistent region, the change notification (「変わった」) came 899–1,023ms after the last focus notification. No further focus notification followed. Reference durations were 8,805–9,145ms for S2 (wording varies by date), 3,232ms for S1V and 3,221ms for S1.

- For Radix announcements, the change notification (「変わった」) followed the focus notification at activation by 309–462ms in C0 and 20–68ms in S4. In S4, the last focus event came as the row menu closed.
- **Scoring C0 with Playwright.** The 9 trials spanned 3 runs. Trial 1 used the 400ms method with a 1,594ms reference. The 1,488ms utterance counted as 「読まれていない」 (unspoken) under the original rule and the scenario stopped. The table counts it as spoken because it fell within ±4% of the Radix reference (1,476–1,483ms). Of the remaining 8 trials with Radix calibration, 6 counted as spoken at 1,484–1,501ms. In the other 2, utterances of 1,634ms and 1,642ms came between the button announcement (3.2–3.3 seconds) and its hint (5.3 seconds), where the message would be expected. Those durations exceeded the reference by 10–11%. The hint was the last phrase, so the content of those 2 utterances remains unknown. C0 uses the same announcement path as `main`. The code for toasts without overlays was unchanged.

## Monitoring with VoiceOver off

With `VO_DRY=1 VO_WATCH=1`, the test ran 5 scenarios (C0, C0k using the keyboard on an already focused button, S1, S4 and S2) 5 times each. It counted only Chrome for Testing notifications. Those cannot establish speech (「読まれた」). All 25 trials had 1 change notification (「変わった」) each. The delay from the last focus notification was 968–999ms for S1 and 1,010–1,023ms for S2 (0 subsequent focus notifications), 283–503ms for C0 and 172–190ms for S4. The activation key reached the page in C0k, so the rule marked every trial in that scenario as discarded (「捨てた」). The change notification (「変わった」) appeared in all 5.

In all five S2 trials the toast disappeared at 8.35–8.63s and speech ended at 13.8–14.4s. See the separate [undo measurements](toast-undo-voiceover.md). No test covered other editions, the right panel, Safari or other screen readers.

- It remains unclear whether the 2 C0 utterances lasting about 1.64 seconds were the message.

- Each scenario ran at most 10 times. The results establish only what VoiceOver read on this Mac with this setup.

A separate 2026-12-02 trial used a persistent region for every toast. It counted 30/30 during close but only 1/5 for the VoiceOver press without an overlay and 1/2 twice for the Playwright press. In the missed cases the change followed a focus movement by 52–87ms. The next attempt did not yield a run. These counts are separate from the table.
