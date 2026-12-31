# Calibrating VoiceOver timing for a banner with a button

On 2026-12-11 (Asia/Tokyo) Playwright ran a windowed Google Chrome for
Testing with VoiceOver on macOS 26.3.1. The voice was English and the
settings stayed unchanged. Both runs used the same community production
build and an end-to-end test database on PostgreSQL port 5433. The
measurement method changed between runs. No screenshots were taken
and no macOS permission dialog was answered.

In `s3` the invitation modal closes and a banner appears with the
「「管理者」に変更して招待し直す」 button. A reference that included the button
matched the duration of the observed speech more closely. Both methods
counted one announcement in each recorded trial.

## Method

The earlier instrument measured the banner text in one `span` once.
The revised instrument measured each sentence three times in succession
and used the median. For `role="alert"` it copied the rendered banner with
matching text, including its button (`rulerShape` was `drawn`). It counted
utterances in the observation window within ±4% of the reference.
`nearestOffPercent` gives the percentage difference for the closest
utterance. See `apps/web-e2e/voiceover/README.md`.

The revised run used the instrument before commit. A later change stopped
the instrument from selecting its own previous reference as the source
of the next copy. The previous reference disappeared in 4 seconds and the
`s3` sentence lasted 13 seconds, so that change did not affect these trials.

## Recorded trials

| Reference                                | Reference duration                            | Observed duration | Difference     | Trials with one announcement |
| ---------------------------------------- | --------------------------------------------- | ----------------- | -------------- | ---------------------------- |
| `VO-BEFORE-S3` Text only                 | 13,650ms                                      | 13,328–13,339ms   | −2.4% to −2.3% | 5 of 5                       |
| `VO-AFTER-S3` Rendered banner and button | 13,298, 13,317 and 13,268ms. Median 13,298ms. | 13,260–13,348ms   | −0.3% to +0.4% | 4 of 4                       |

In each recorded trial VoiceOver read the 「招待中」 tab first
(5,407–5,428ms) and then the banner. Earlier utterances were under one
second and the next utterance cut them off. No non-modifier key reached
the page during or after the window.

The text-only reference exceeded speech by about 2.3–2.4%. Earlier
invitation checks also found a 1.5–2.5% difference. The original comparison
grouped references of 13,577–13,716ms together. The earlier records
distinguish 13,577ms after the modal closed and 13,606ms in another
`s3` trial set from 13,716ms in the `s3h` variant. In that
variant focus entered the banner, then moved to 「招待する」 outside it.

The last phrase after calibration with the rendered copy had the same
spacing around “ — ” and “。 「” as the actual banner. The text-only
reference broke the phrase differently (“「 メンバー」”). The rendered
references were within 0.4% of one another. Any value between 13,268ms
and 13,317ms still counts all four utterances under the ±4% rule.
One outlying calibration could not move the median outside the interval
between the other two readings.

In separate commercial edition scenarios `w1`, `w1v` and `w2`, banners
with a 「もう一度読み込む」 button produced speech 2.5–4.5% shorter than
the text-only reference. The same effect is plausible but unconfirmed.

## Exclusions

- A macOS notification window (`com.apple.UserNotificationCenter`)
  came to the front during the fifth revised `s3` trial. The guard stopped
  VoiceOver. That trial was neither recorded nor counted. The tester did
  not read or answer the window. It remained in front, so `c0`, which
  tests short toast and banner sentences without closing the page, did
  not run.
- The 30 commercial edition trials from 2026-12-11 cannot be recounted
  because the raw records contained a test webhook secret and were
  deleted after extracting the counts. A fresh run would be necessary.
- The toast reference for `role="status"` kept its shape and also uses
  the median of three readings. This experiment established only the
  results above on this setup. It did not test Safari, other screen
  readers or a Japanese voice.

## Input and cleanup

The observer checked for a stable foreground application before each run,
including 10 seconds before the first. Input had been idle for about
37 minutes before the first and about 4 minutes after that run before
the second. VoiceOver ran for 4 minutes 25 seconds and 5 minutes 15 seconds,
a total of 9 minutes 40 seconds under the 20-minute limit. The test used
`open -g` and `SIGTERM`. The guard ended the second run. Both ended with
an empty `pgrep -x VoiceOver` result.

All 11 OS commands copied VoiceOver's last phrase to the clipboard
(6 before, 5 after, zero rejected). The untracked trial files
`base-s3.json` and `fixed.json` under `apps/web-e2e/voiceover/.runs/`
contained no secrets according to the record.
