# Settings focus after push subscription and security changes

The earlier focus checks left four questions open.
The first two concerned subscription and cancellation. Both worked in
Chrome for Testing. After candidates and
staff pressed Enter on 「このブラウザで受け取る」 or 「受け取りをやめる」,
focus landed on 「プッシュ通知」 and the next Tab reached the replacement
button. All 20 exploratory actions and all five instrument runs reached
the intended destinations. None landed on the page heading or Close.
No focus defect was filed from those results.

For the third question, the checks only observed pending permission and
authentication requests.
The tester left native prompts unanswered. Focus after dismissal remains
unknown. **The fourth check, on VoiceOver speech, did not run.** Another
browser window was in front. The third acceptance condition remained
unmet. It required a record of whether VoiceOver read each section name
and whether the announcement overlapped the completion message.

The instrument used `apps/web-e2e/voiceover/entrance-landing.walk.ts`.
The new settings scenarios `n1`, `n2`, `t1`, `t2` and `t3` ran only when
selected explicitly. Playwright launched its own browser, leaving the
user's existing Chrome windows and profile alone.

## Browser and profile both mattered

The initial assumption was that headless Chromium could never subscribe.
Two distinct conditions explained the failures. Chrome treated Playwright's
default `newContext` as incognito and refused push registration. The default
headless shell also lacked a push service. With `launchPersistentContext`
and the `chromium` channel, Playwright used full Chrome for Testing headlessly.

| Context    | Browser                                   | Result                                                                     | Phase       |
| ---------- | ----------------------------------------- | -------------------------------------------------------------------------- | ----------- |
| Default    | Headless shell                            | `AbortError: Registration failed - permission denied`, permission `denied` | Exploratory |
| Default    | Chrome for Testing with a window          | `permission denied` despite `granted`                                      | Exploratory |
| Default    | Stable Chrome with a window               | `permission denied` despite `granted`                                      | Exploratory |
| Persistent | Headless shell                            | `AbortError: Registration failed - push service not available`             | Exploratory |
| Persistent | Chrome for Testing with a window          | `jmt17.google.com` in 6.6s                                                 | Exploratory |
| Persistent | Stable Chrome with a window               | `fcm.googleapis.com` in 29.1s                                              | Exploratory |
| Persistent | Headless stable Chrome                    | `fcm.googleapis.com` in 5.3s                                               | Exploratory |
| Persistent | Headless Chrome for Testing on `chromium` | `jmt17.google.com` in 6.4–11.6s                                            | Instrument  |

## Conditions

The actual stop button read 「受け取りをやめる」. The initial report had used
「受け取りを止める」.

- Exploratory measurements ran on 2026-12-13 from 17:40 to 18:13 UTC.
  The temporary probe and its `results.jsonl` stayed outside Git.
- Instrument runs followed from 18:30 to 18:40 UTC with a production build
  (`MW_E2E_WEB_SERVER=prod`) and `VO_DRY=1 VO_HEADLESS=1`. At 18:56 UTC
  the tester repeated `n1` and `t3` after the instrument stopped waiting
  for a section that never receives focus after passkey registration
  and began recording window mode for push. Both destinations were
  unchanged. The table below uses the three earlier sets of records.
- Both phases used the community edition in Japanese at 1280×720,
  Playwright 1.61.1, Chrome for Testing 149, a disposable test database
  and a fixed end-to-end server with temporary VAPID keys. The instrument
  generated new keys at startup. A concurrent build put `load1` between
  37 and 64.
- For the subscription trials the tool granted permission in advance,
  focused the button, sent Enter and finished with one Tab. Both phases
  sampled focus every 30ms from activation. The instrument logged changes
  in the `trail`.

## Exploratory push trials

Each row includes four trials in windowed Chrome for Testing and one in
headless stable Chrome with a persistent profile. Focus stayed on the busy
button during subscription. When the button changed, focus moved to the
push section. Stopping also moved focus from the button to the section.

| Account and action   | Correct landings | Time to replacement | Next Tab                   |
| -------------------- | ---------------- | ------------------- | -------------------------- |
| Candidate subscribes | 5/5              | 3.3–4.2s            | 「受け取りをやめる」       |
| Staff subscribes     | 5/5              | 3.3–11.0s           | 「受け取りをやめる」       |
| Candidate stops      | 5/5              | 66–203ms            | 「このブラウザで受け取る」 |
| Staff stops          | 5/5              | 30–118ms            | 「このブラウザで受け取る」 |

## Instrument push trials

The five headless runs each included subscription and cancellation.
`n1` used a candidate account and `n2` used staff. No run was discarded.
Only Enter and Tab reached the page. The registered browser list showed
one row. The first probe did not record the destination. The other four
recorded `jmt17.google.com`. Window mode comes from the command, since
those records predated `notes.window`.

Each sequence starts on the button. Times are milliseconds from activation.
“Dialog” means the `settings-modal` container. In every row Tab after
subscription reached 「受け取りをやめる」 and Tab after cancellation reached
「このブラウザで受け取る」.

| Run             | Subscribe                   | Stop                  |
| --------------- | --------------------------- | --------------------- |
| Initial `n1`    | Dialog 11124, section 11147 | Section 52            |
| Second set `n1` | Dialog 7373, section 7399   | Dialog 48, section 78 |
| Second set `n2` | Section 7429                | Dialog 37, section 63 |
| Final set `n1`  | Section 6833                | Section 63            |
| Final set `n2`  | Section 6375                | Dialog 33, section 61 |

No sample showed focus on `body`, the page heading or Close. Sampling
could miss a visit to `body` shorter than 30ms. One sample caught focus
on the dialog in 2 of 16 exploratory windowed trials (about 100ms and
160ms) and in 5 of 10 instrument landings (23–30ms). This fits the
intended delay between losing the button and reaching its section.
The agreed condition for reporting that pause was hearing 「設定 ダイアログ」
during it. Speech remains unmeasured.

## Native prompts in exploratory tests

With permission cleared in windowed Chrome for Testing, Enter on
「このブラウザで受け取る」 left permission at `default` for 5 seconds.
The focused button showed a spinner and `aria-busy="true"`.
`document.hasFocus()` stayed true. The tool then granted permission.
The state changed to `granted`, but the open request had still not
resolved after 20 seconds. Nobody pressed Allow or Block. The pending
request suggested a visible prompt, but no screenshot confirmed it.

Chrome for Testing reported `isUserVerifyingPlatformAuthenticatorAvailable()`
as false. After Enter on 「パスキーを登録する」 the operation stayed pending
for 150 seconds. The focused button kept spinning, `document.hasFocus()`
stayed true and Tab did not move focus. Stable Chrome returned true.
The tester did not open Touch ID. Focus while a real Touch ID window
was open and after either native prompt closed remains unknown.
The instrument runs did not open these native prompts.

## Security scenarios without VoiceOver

`t1` and `t2` followed a fresh candidate sign-in. `t3` used a virtual
authenticator. The final set produced the timings below. The preceding
set reached the same destinations, with differences only in whether a
sample caught the dialog. Each sequence starts on the activated button.

| Action                               | Focus after Enter                                  | Next step                                   |
| ------------------------------------ | -------------------------------------------------- | ------------------------------------------- |
| `t1` Start two-factor authentication | 「2要素認証(SMS)」 section at 433ms                | Tab to country code                         |
| `t2` Change password                 | 「パスワード」 section at 293ms                    | Tab to 「現在のパスワード」                 |
| `t3` Register a passkey              | Stayed on 「パスキーを登録する」                   | Tab to 「閉じる」                           |
| `t3` Choose 「削除」                 | Dialog at 8ms, confirmation 「キャンセル」 at 37ms | No Tab test. The tester chose 「削除する」. |
| `t3` Confirm with 「削除する」       | 「パスキー」 section at 324ms                      | Tab to 「パスキーを登録する」               |

Registration deliberately leaves the enabled button focused. A component
test covers this rule. The button comes last in Security, so the next Tab
wrapped to Close. Registration itself never moved focus there. Deleting
the row did land on the passkey section.

## Why the speech check stopped

At 2026-12-13T18:36:57Z the input idle time was 7021 seconds, above the
60-second minimum. A regular Chrome window was still in front according
to both application and window order. The guard stopped the run before
VoiceOver started. It ran for 0 seconds, sent 0 OS keystrokes and
`pgrep -x VoiceOver` stayed empty. No permission window appeared.

The proposed follow-up selected `VO_SCENES=t1,t2,t3,n1` to check the
final section name, overlap with completion speech and any announcement
of the dialog. Neither `n1` nor `n2` had run with speech. The guard uses
the bundle identifier and cannot distinguish two Chrome for Testing
windows. A captured phrase could belong to the first window. A push
observation needs a phrase that identifies the push section.

The instrument runs also omitted windowed mode and stable Chrome.
Only the exploratory phase included 16 windowed actions. The checks did
not cover actual notification delivery or display, Safari, Firefox or
touch on a device.
