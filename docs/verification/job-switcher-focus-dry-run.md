# Job switcher focus with VoiceOver off

On 2026-12-13 (Japan time), a foreground application check stopped the attempt before VoiceOver started. No OS keys were sent. The next language field scenario did not run either. Neither the initial announcement nor the announcement after Down Arrow has been verified.

The headless check of a production build used Enter on the trigger in place of a VoiceOver press. See also the [language field dry run](language-field-focus-dry-run.md).

In the headless dry run for `j1`, focus landed on the search field with no `aria-activedescendant`. After Down Arrow, the same field kept focus and `aria-activedescendant` pointed to the first row of the default view. Component tests cover the absence of a selection on opening and while the field is empty, selection of the first row with Down Arrow and Enter doing nothing with no selection.

This check used no VoiceOver, browser window or OS keystrokes (`VO_DRY=1 VO_HEADLESS=1 VO_SCENES=j1`). Enter substituted for the press command.

A dry run without an explicit `VO_SCENES` setting (`VO_DRY=1 VO_HEADLESS=1`) exercised e1, e1n, e2, e3 and e4. It retained all 5 scenarios. It skipped `j1`, `p1` and `p2`.

- Component and e2e tests cover Cmd+K. Both opening paths land on the same search field, so `j1` covered only the trigger.
- The run did not check speech after typing. Typing still selects the first matching job.
- The run excluded Safari, Firefox and touch on a physical device.
