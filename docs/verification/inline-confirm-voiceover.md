# VoiceOver on inline confirmations

On 2026-10-26 (Asia/Tokyo), the community build used synthetic data on macOS 26.3 with Safari 26 and Chrome. A focused button received Return. The recording used the English VoiceOver caption panel with OCR corrections. VO+F3 and accessibility focus checks located the cursor on Cancel. The three cases covered cancelling a scheduled interview from history, advancing a candidate and cancelling a confirmed agreement.

The following pattern summarizes the order. The captions were sampled at 0.4, 1.2 and 2.2 seconds. Some endings were clipped. The full role was visible in the advancement case. Individual captions with names are omitted.

`<やめる／キャンセル>, button, <確認文>, web alert dialog` (Safari) / `<やめる／キャンセル>, button, <確認文>, alert dialog` (Chrome)

The VO+F3 cursor descriptions below appear in both browsers. The first applies to the two cancellation cases and the second to the advancement case.

`やめる, button, is in the VoiceOver cursor`

`キャンセル, button, is in the VoiceOver cursor`

The destination came first, followed by the question and role. The item count was absent. Escape returned focus to the trigger, as did activating Cancel. The [popover observations](overlay-open-focus-voiceover.md) have a different order.

An Escape during the one-frame plus one-task delay counts as outside the confirmation. These trials did not capture a missed Escape.
