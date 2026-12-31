# VoiceOver on banners during and after modal close

On 2026-12-11 (Asia/Tokyo), Playwright ran the community production build with windowed Chrome for Testing on macOS 26.3.1 and English VoiceOver. The send failure after close already scored 5/5 before the change. Playwright clicked without sending page keys. The banner appeared 141–288ms after the focus notification in those five trials. This result covers only the community scenarios. The reason results may vary across scenarios was not established.

The scoring follows `docs/verification/overlay-close-voiceover.md`. The reference duration measures how long VoiceOver takes to read the scenario sentence alone when inserted into the page as a `role="alert"` node. An utterance within ±4% of that duration during the observation window counts as spoken (「読まれた」). If the text from VoiceOver’s 「最後の句をコピー」 command after the window contains the sentence, that also counts as spoken (「読まれた」). At least 2 matching utterances in the window count as 「2回読まれた」 (spoken twice).

| Scenario    | Procedure                                                                                                                                                                                                                                 |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `s3`        | Invite an address with a pending invitation for another role. The banner appears behind the modal under `aria-hidden`. The modal closes and focus lands on the 「招待中」 tab.                                                            |
| `s5` (new)  | Submit a new address. Close the modal with 「× 閉じる」 while the request is in flight. Playwright aborts the held request 150ms after the modal leaves the page. The page displays the 「送れませんでした」 banner with no overlay open. |
| `c0-banner` | Save an empty organization name without opening an overlay (control).                                                                                                                                                                     |

## Results

| Case        | Build  | Scenario    | Trials with speech  | Reference | Matching utterance duration |
| ----------- | ------ | ----------- | ------------------- | --------- | --------------------------- |
| `BEFORE-S5` | Before | `s5`        | **5 of 5** (1 each) | 6,441ms   | 6,458–6,464ms               |
| `AFTER-S3`  | After  | `s3`        | **5 of 5** (1 each) | 13,577ms  | 13,236–13,254ms             |
| `AFTER-S5`  | After  | `s5`        | **5 of 5** (1 each) | 6,461ms   | 6,458–6,510ms               |
| `AFTER-C0B` | After  | `c0-banner` | **5 of 5** (1 each) | 2,517ms   | 2,442–2,446ms               |
| `AFTER-C0T` | After  | `c0-toast`  | 4 of 5 (see below)  | 1,515ms   | 1,483–1,501ms (4 trials)    |

The test discarded 0 trials. In 0 trials did any key other than a modifier reach the page during or after the observation window.

- **`s3` after the change.** The banner appeared behind the modal before it closed. The page redrew the banner as a new node 1,316–2,344ms after activation. In every trial VoiceOver first read the tab that received focus (5,417–5,428ms), then the banner sentence.
- **`s5` after the change.** The banner first appeared without a `role`. It appeared as a `role="alert"` node 1,356–2,018ms after activation and 1,181–1,422ms after the last browser focus notification. VoiceOver read the button that regained focus (2,227–2,248ms), the banner sentence and then the button hint.

Before the change the announcement in s5 followed the button speech of 2,228–2,261ms. The fifth toast control had a 1,584ms utterance, 4.6% above the reference, so it was excluded from the count of announcements. Two longer utterances also appear in the earlier [toast measurements](overlay-close-toast-voiceover.md).

The pre-change run omitted s3. Two later changes covered overlapping overlays and a banner still hidden after waiting for focus to leave. Neither was exercised here and there was no rerun.

- The run skipped `s3h` (D-386), which places focus on the banner. The 250ms wait after focus leaves is unchanged.
- These tests excluded Safari, screen readers other than VoiceOver and Japanese voices. Each scenario ran 5 times. The results apply only to this Mac and setup.
