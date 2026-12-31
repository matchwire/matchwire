# Language field focus with VoiceOver off

On 2026-12-13 (Japan time), a foreground application check stopped the first attempt before VoiceOver started. A second attempt did not run. No OS keys were sent. This is a headless focus check of a production build. It leaves both the language field announcement and the announcement after Down Arrow unverified.

In the headless dry run, `p1` landed on the school name field and `p2` on the language field. In `p2`, Tab after Down Arrow moved to the level selector. Component tests verify that opening the list on focus leaves all rows unselected and that Down Arrow selects row 1.

This check used no VoiceOver, browser window or OS keystrokes (`VO_DRY=1 VO_HEADLESS=1 VO_SCENES=p1,p2`). Enter substituted for the press command.

| Scenario                | Initial focus                                                                                | Focus after Down Arrow                                                                                            | Next Tab destination                                        |
| ----------------------- | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `p1` Education 「編集」 | School name field `education-form-institution` (textbox 「学校名 必須」, value 「歩き大学」) | Step omitted                                                                                                      | Field of study `education-form-area`                        |
| `p2` 「語学を追加」     | Language field `languages-form-language-input` (open combobox 「言語」)                      | Focus stayed in the language field (open combobox 「言語」). Down Arrow moved among the options inside the field. | Level selector `languages-form-level` (combobox 「レベル」) |

The run retained both scenarios. The page received Enter and Tab for `p1`, and Enter, Down Arrow and Tab for `p2`. Each trigger received 1 click.

The [earlier VoiceOver run](profile-form-open-voiceover.md) observed the first option instead of the language field name. This dry run cannot establish a change in speech. Safari was outside the check. Other fields had component checks only.
