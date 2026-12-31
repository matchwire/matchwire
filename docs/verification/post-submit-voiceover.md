# Where VoiceOver landed after submission

On 2026-10-25 (Asia/Tokyo) the test used Google Chrome, VoiceOver and macOS 26.3.
The browser extension operated the page through the DOM. System Events sent
VoiceOver commands, including VO+F3 to describe the item under the cursor.
The observer read the caption panel with `screencapture` and Vision OCR.

`seed-acceptance` supplied fictional data in a disposable database that was
dropped after the test. `/api/health` returned
`{"status":"ok","commit":null,"edition":"community"}`. Screenshots stayed
outside Git. The observations below are the record of the device run.

## Three screens

The last column reports separate Playwright `toBeFocused()` checks. Only the
device observations record what VoiceOver said.

| Action                                                                                                                                                                 | Device observation                                                                                                                                                                                                                                                       | Automated check                                          |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------- |
| `VO-1` An administrator turned on required two-factor authentication at `/org/auth`, registered TOTP at `/org/onboarding?returnTo=/org/auth` and chose 「有効化する」. | On return to `/org/auth` the cursor was on the tab heading. The caption read `You are currently on a heading level 2.`. VO+F3 reported `認証，heading level 2, is in the VoiceOver cursor`. The DOM `activeElement` was `h2[data-testid=org-tab-heading][data-landing]`. | `realm-gates.spec.ts` checked `org-tab-heading`.         |
| `VO-2` On `/org/members` choose 「招待する」, enter one recipient and choose 「招待を送信」.                                                                           | The modal closed. Immediately after the toast `1件の招待を送信しました。` the caption read `current page, visited, link，招待中2，メンバーと招待、navigation`. The DOM `activeElement` was `a#org-members-tab-invites` on `?tab=invites`.                                | `org.spec.ts` checked `org-members-tab-invites`.         |
| `VO-5a` Enter a reply on the first card at `/org/decisions?tab=reply` and choose 「送信」.                                                                             | With the toast `返信を送りました` the caption read `決めること，region，返信 1,tab panel` and then `You are currently on a tab panel.`. The reply tab stayed selected. VO+Right reached the one remaining card.                                                          | `decisions-staff.spec.ts` checked `decisions-tab-panel`. |
| `VO-5b` Submit the second and last card.                                                                                                                               | The caption read `返信0, tab panel`. The reply tab stayed selected and showed its empty state, as required. The earlier report of a switch to History did not reproduce. Either outcome calls for landing on the panel.                                                  | The same decision panel check.                           |

## Limits

The first invitation run captured `Slack, has new, window` over the caption.
The table records the repeat run. The check did not cover repeated badge
announcements or interference with a toast. Neither was observed here.

Invitation acceptance leading to `/org/onboarding` or `/org/ready` and the
ready page itself use the same root handling for a POST that changes the
pathname. Only the authentication return represented this behavior on the
device. In `staff-auth.spec.ts` Playwright checked focus on the `h1` at
`/org/ready` after acceptance.
