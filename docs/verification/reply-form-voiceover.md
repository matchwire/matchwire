# VoiceOver during and after a reply

On 2026-10-26 (Asia/Tokyo) an administrator replied to a fictional conversation
at `/messages` on the employer side on macOS 26.3. Safari 26 was the primary
browser and Google Chrome the comparison. Both used an English VoiceOver
voice. The test used `seed-acceptance` in a disposable database that was
dropped afterwards. `/api/health` returned
`{"status":"ok","commit":null,"edition":"community"}`.

The observer read captions with `screencapture -x -R` and Vision OCR,
corrected recognition errors where the meaning was clear and removed
fragments from the page behind the panel. Screenshots and OCR logs stayed
outside Git. Apple Events JavaScript remained off in Safari. The check of
status content used `AXStaticText` from the accessibility API.

Writing `AXValue` did not update the React-controlled textarea. The empty
submission produced “invalid data, text entry area” through the existing
`role="alert"`. For the trials below the observer focused the field with
`AXFocused`, pasted from the clipboard and focused 「返信する」 the same way.
Return submitted the reply because the input source switch intercepted
VO+Space (Control+Option+Space).

To expose the wait, the test paused the local `react-router dev` Node
process with `kill -STOP` (`SIGSTOP`) before Return and resumed it with `kill -CONT` (`SIGCONT`)
several seconds later. To test failure it used `kill -KILL` before Return.
The health check then reported a refused connection.

## Caption timing and focus

Times start at Return unless a row says otherwise. Both browsers announced
sending at 0.4 seconds when the server stayed paused. For ordinary replies
the record puts the change from sending to sent in the `aria-atomic`
region within 0.4 seconds. Only completion appeared in the captions.
Safari showed it at 0.4 seconds. Chrome showed it around 3.5 seconds.
The captions alone cannot establish when speech began.

| Browser and action             | Caption and accessibility observations                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VO-S1` Safari, ordinary reply | Focus said `返信する, button`. At +0.4s and +1.2s the caption said `返信を送りました。`. The initially empty status contained that text from +1.2s. At +2.2s the badge announced `ホーム未処理12件ホーム未処理12件12`. The reply bubble appeared, the box emptied, no toast appeared and focus stayed on `返信する`.                                                               |
| `VO-S2` Safari, paused server  | At +0.4s and +1.2s the caption said `返信を送っています。`. At +2.2s and +5.2s it said `You are currently on a button. This item is dimmed.`. The earlier audit had heard only that last message. After resume, `返信を送りました。` appeared at +0.6s, +1.4s and +2.6s. Status changed from sending to sent, the bubble appeared and the box cleared. Focus stayed on `返信する`. |
| `VO-S3` Safari, stopped server | At +0.4s, +1.2s, +2.2s and +4.2s the banner's `role="alert"` announced `送れませんでした。通信を確認して、もう一度お試しください。もう一度試す`. The draft remained, focus stayed on `返信する` and status was empty.                                                                                                                                                              |
| `VO-C1` Chrome, ordinary reply | Focus said `返信する, button`. Status was empty before submission and contained `返信を送りました。` from +1.2s. The caption appeared after +2.2s, at about +3.5s. The bubble appeared, the box emptied and there was no toast.                                                                                                                                                    |
| `VO-C2` Chrome, paused server  | At +0.4s and +1.2s the caption said `返信を送っています。`. At +2.2s and +5.2s it said `You are currently on a button. This item is dimmed.`. Status changed to `返信を送りました。` after resume. The completion caption appeared about 3.5s after resume.                                                                                                                        |

## Limits and automated checks

The badge announced `ホーム未処理12件…` 1.8 seconds after the Safari
completion announcement.
It did not mask the announcement in that run. The other Safari trials
and both Chrome trials showed no badge caption. The count had not changed
on revalidation. The order of polite announcements depends on when they
reach the queue. In Chrome the status already contained the sent text
before the caption appeared. The observed completion delay was about
3.5 seconds in Chrome and 0.4–0.6 seconds in Safari.

`message-thread.interaction.test.tsx` checked success, delayed sending and
an empty `reply-status` with a `message-error` alert after `TransportFailed`.
`messages-inbox.spec.ts` checked the status text and zero `toast` elements.
For the candidate form at `/conversations/:threadId` only the DOM checks in
`conversation.interaction.test.tsx` and `conversations.spec.ts` ran. No device
trial covered that form. The display names in the test data, including those
used for 「書類通過へ」, were outside the review.
