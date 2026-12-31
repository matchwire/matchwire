# VoiceOver when editing education or adding a language

On 2026-12-13 (Japan time), Playwright ran Chrome for Testing on a production build with a disposable database. Only the fourth attempt completed both scenarios. The first stopped on a foreground change. The timing of its press relative to that change remains unknown. Two attempts stopped with empty accessibility readings whose cause could not be distinguished. VoiceOver ran for 375.1 seconds across the four attempts.

After the first attempt the helper compared three readings of the destination application. The fourth attempt still allowed an absent accessibility response immediately before a key. All six logged destinations were Chrome for Testing. The later requirement for a response and the 0.25-second wait limit were not tested in this run.

In the completed attempt, the school field name was present. The language field held focus but the copied phrase named its first option. The two utterances lasted 0.11 and 3.66 seconds. Only the latter was copied. Each scenario ran once in the completed attempt.

## Speech by scenario (attempt 4)

| Scenario                | Activation to capture | Speech on arrival                                                      | Focused element                                                          | Next Tab destination and speech                                                       |
| ----------------------- | --------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| `p1` Education 「編集」 | 7.5 seconds           | 「歩き大学 Insertion at end of text. 学校名 必須 必須 edit text main」 | School name field `education-form-institution` (textbox 「学校名 必須」) | Field of study `education-form-area`. 「情報工学 contents selected 分野 edit text」   |
| `p2` 「語学を追加」     | 4.1 seconds           | 「英語 English menu item (1 of 4) main」                               | Language field `languages-form-language-input` (open combobox 「言語」)  | Level selector `languages-form-level`. 「未設定 レベル menu pop up collapsed button」 |

The instrument copied each phrase as soon as the speech that started after activation ended (`copiedAtEnd: true`), before VoiceOver spoke its hint. The field of study contained the seeded value 「情報工学」.

Both scenarios were retained. During each observation window the trigger received exactly 1 click. Only 1 Tab press from Playwright and the VoiceOver command modifiers (3 Control presses) reached the page. The browser emitted 11 focus notifications (`AXFocusedUIElementChanged`) per scenario.

A separate headless check used Enter. It agreed on focus and the next Tab destination. Other profile forms and Safari were outside the VoiceOver run. The later [language field dry run](language-field-focus-dry-run.md) does not confirm a spoken result.
