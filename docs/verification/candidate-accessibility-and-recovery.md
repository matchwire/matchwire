# Candidate accessibility and recovery checks

On 2026-08-22 (Asia/Tokyo) a tester used the VoiceOver cursor
(Control+Option+arrows), keyboard and Safari accessibility tree on
macOS 26.3.1 (25D771280a) with Safari 26.3.1 and VoiceOver 26.3.1. The display measured
1710×1107. A separate Playwright matrix covered 320×800. All data came
from fictional visual regression fixtures. Routes, control names and
test paths below describe that revision. Fixture identifiers in URLs
have been replaced by parameters.

## Eight VoiceOver journeys

The observer checked each journey on the device. The last column names
independent regression tests on the same revision.

| Journey                                                                                                  | Device observation                                                                                                                                                   | Automated checks at the time                                                                                                               |
| -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `VO-01` Move through the `/signin` form.                                                                 | The cursor reached `Email address Required`, `Password Required` and `Log in` in order.                                                                              | `apps/web-e2e/tests/signin-magic-link.spec.ts`                                                                                             |
| `VO-02` Toggle Save on `/search` and open a job.                                                         | The skip link, `MLエンジニア` heading, `Save` toggle, `Move into selection` and `Undisclosed/No condition` on four axes were distinguishable.                        | `apps/web/app/routes/search.test.tsx`, `apps/web/app/routes/search-job.test.tsx`                                                           |
| `VO-03` Inspect the detail and Consult card at `/decisions/slot/:id`.                                    | The observer could identify `Decision detail`, the Consult count and separate `See the full thread`, `Send it` and `Pass` actions.                                   | `apps/web/app/routes/decision-detail-candidate.test.tsx`, `apps/web/app/routes/decisions.test.tsx`                                         |
| `VO-04` Choose `Move into selection`, edit a draft and return to the textarea after regeneration failed. | The observer heard `Preparing a draft…`, `We couldn't prepare a draft.`, the editor, regeneration, Apply and Cancel in order. The edited value survived.             | `apps/web/app/routes/search-job.test.tsx`, `apps/web/app/routes/search-job.interaction.test.tsx`                                           |
| `VO-05` Enter fictional text at `/scouts/:id` and revisit the conversation after failure.                | The observer heard `VoiceOver failure-retry fixture` in `Write your reply to them`, `Send reply`, the inline typed 503 banner and retry. The draft remained.         | `apps/web/app/routes/conversation.interaction.test.tsx`                                                                                    |
| `VO-06` Save an empty work title on `/profile` and use the summary link.                                 | The summary entry, `Title (position) Required Please fill in this field.`, unsaved state, Save and Cancel were audible. The link focused the invalid title.          | `apps/web/app/components/profile-entry-form.interaction.test.tsx`, `apps/web/app/components/profile-editor.interaction.test.tsx`           |
| `VO-07` Move from the chart to the following table on `/reports`.                                        | The observer distinguished `Bar chart of activity over time, in cases`, the pattern explanation, `Activity trend values in cases`, the periods and all three series. | `apps/web/app/routes/reports.test.tsx`                                                                                                     |
| `VO-08` Check the tab and table at `/?settings=notifications`.                                           | The selected `Notifications` tab, missing SMTP configuration, reason push was unsupported and each row's `Not available` remained in context.                        | `apps/web/app/components/settings/settings-modal.interaction.test.tsx`, `apps/web/app/components/settings/notifications-settings.test.tsx` |

## Nine recovery conditions

These browser, interaction and integration checks were separate from the
device journeys. Each row records the fault, outcome and corresponding
test evidence.

| Condition and method                                                                                     | Observed outcome                                                                                                   | Checks at the time                                                                                                                                                                     |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RS-01` Visit `/profile` in a browser without a session.                                                 | No form appeared. `/signin?returnTo=%2Fprofile` kept the destination for recovery.                                 | `apps/web-e2e/tests/signin-origin.spec.ts`                                                                                                                                             |
| `RS-02` Inject stale `expectedVersion` across multiple profile sections in a database integration test.  | After conflict and revalidation the input remained available for retry against the latest version.                 | `apps/web/app/routes/profile.integration.test.ts`, `apps/web/app/components/profile-entry-form.interaction.test.tsx`                                                                   |
| `RS-03` Submit twice in one tick in search, conversation and profile interaction tests.                  | The synchronous guard rejected the second submission. One write occurred.                                          | `apps/web/app/routes/search-interest.interaction.test.tsx`, `apps/web/app/routes/conversation.interaction.test.tsx`, `apps/web/app/components/profile-entry-form.interaction.test.tsx` |
| `RS-04` Simulate Slow 3G by delaying the `/search` document request by 1.5 seconds.                      | The same URL and heading loaded with all content and no error boundary.                                            | `apps/web-e2e/tests/uiux-resilience.spec.ts`                                                                                                                                           |
| `RS-05` Apply WCAG 1.4.12 spacing to `/profile` at 320×800.                                              | Heading and Save stayed visible. Document overflow was at most 1px without lost or clipped content.                | `apps/web-e2e/tests/uiux-resilience.spec.ts`                                                                                                                                           |
| `RS-06` Fail the object writer for profile and decision materials in integration tests.                  | The source and reference survived a retryable 502 with no orphan or silent success.                                | `apps/web/app/routes/candidate-material-open.integration.test.ts`, `apps/web/app/routes/decisions-material.integration.test.ts`                                                        |
| `RS-07` Inject interpreter 4xx errors, timeouts and `index_pending` at `/search?q=...`.                  | The query stayed in the canonical URL and input. The page showed a neutral empty state or retry.                   | `apps/web/app/routes/search.interaction.test.tsx`, `apps/web/app/search.server.integration.test.ts`                                                                                    |
| `RS-08` Use a signed-out browser and magic-link fixture with `/profile` and `/decisions?tab=log`.        | Same-realm destinations survived. External URLs were rejected. The user reached the destination or a safe default. | `apps/web-e2e/tests/signin-magic-link.spec.ts`                                                                                                                                         |
| `RS-09` Inject invalid panels or settings, 404s and typed 503s in decisions, settings and conversations. | A title and explanation led back to the list or offered inline retry. The page never silently switched surfaces.   | `apps/web/app/components/list-detail-panel.test.tsx`, `apps/web/app/components/settings/settings-modal.interaction.test.tsx`, `apps/web/app/routes/conversation.interaction.test.tsx`  |

## 34 manual checks

The tester inspected the integrated revision on 2026-08-22 using the
browser, keyboard, VoiceOver or visual inspection as appropriate.
On 2026-08-23 the team rebased onto the main branch and repeated the
automated regression and Linux visual checks. Tests on each affected
revision and visual checks covered changes to profile and decisions.
The original `manual result` column describes the earlier run.

| Manual action                                                                          | Result                                                                                                                                     |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `MAN-01` Time the undo toast in Safari and reload history.                             | Undo worked for 8 seconds. The toast disappeared afterwards. The appended compensation row remained. The reported fault did not reproduce. |
| `MAN-02` Navigate decision details and cards by keyboard and VoiceOver.                | Only matching proposals appeared. No mismatched UUID appeared. The page explained missing proposals and standing permission.               |
| `MAN-03` Try password reset with 403, 429, mail, 502 and token outcomes.               | The email remained with a cause-specific explanation and a way to retry or go back.                                                        |
| `MAN-04` Switch Connections between configured and unconfigured.                       | The configured panel remained available. The empty state explained the absence.                                                            |
| `MAN-05` Repeatedly toggle saved search results by touch emulation and keyboard.       | One 44px toggle remained. Pending requests blocked repeats.                                                                                |
| `MAN-06` Measure small controls with a coarse pointer.                                 | Button, search and delegation boxes measured at least 44×44px.                                                                             |
| `MAN-07` Tab through light and dark themes.                                            | Solid controls, outlined controls and links all had visible offset focus rings.                                                            |
| `MAN-08` Inspect token samples in both themes.                                         | Faint, wire and surface boundaries stood out from the background.                                                                          |
| `MAN-09` Check production inline links visually and by keyboard.                       | Underlines appeared before hover, including on the evaluation material link.                                                               |
| `MAN-10` Open all four comparison fixtures.                                            | Separate wording distinguished match, mismatch, undisclosed and unknown.                                                                   |
| `MAN-11` Switch between pending indexing, genuine emptiness and no work.               | Text distinguished pending results from emptiness without blaming the user.                                                                |
| `MAN-12` Inspect reported decision states in light and dark themes.                    | Confirmed interviews used no decorative amber.                                                                                             |
| `MAN-13` Visit primary screens in four locales.                                        | The retired MCP, environment settings, uncategorized and SRE examples were absent.                                                         |
| `MAN-14` Cross time-zone boundaries in four locales.                                   | Plurals, currency and intervals followed the locale and time zone.                                                                         |
| `MAN-15` Display candidate journey events.                                             | Each event used the same label across screens.                                                                                             |
| `MAN-16` Open the ready page with zero and with some work history.                     | The heading and explanation reflected the state. Both allowed completion.                                                                  |
| `MAN-17` Mix Continue and Consult decisions.                                           | Counts by kind agreed with the combined view.                                                                                              |
| `MAN-18` Send a conversation offline and retry.                                        | Text survived. An inline error appeared, duplicate submission was blocked and retry succeeded.                                             |
| `MAN-19` Retry polishing after 400, 429 and 502 responses and press twice in one tick. | The original survived, an error toast appeared and the busy state cleared. Same-tick presses made one request.                             |
| `MAN-20` Display zero, decreasing and increasing funnel counts.                        | Rates appeared only for nested, nonincreasing steps. Independent and increasing steps had no rates.                                        |
| `MAN-21` Enter a decline reason by keyboard and VoiceOver.                             | The persistent label, hint and error association were readable.                                                                            |
| `MAN-22` Navigate multiple profile errors from the summary.                            | Only rendered fields had links. Selection focused the first invalid field.                                                                 |
| `MAN-23` Edit a draft, fail regeneration and retry.                                    | Edits survived. Competing actions were unavailable during regeneration. Apply and Cancel returned.                                         |
| `MAN-24` Compare new and existing accounts, direct visits and reloads.                 | Welcome appeared once immediately after creation and preserved the return destination.                                                     |
| `MAN-25` Visit, reload and navigate back and forward with a query in the URL.          | Input and results returned from the URL. The reported fault did not reproduce.                                                             |
| `MAN-26` Revisit every reported item by keyboard and accessibility tree.               | Semantic grouping, named scrolling regions and autocomplete were present.                                                                  |
| `MAN-27` Inspect the horizontal edges of reports at 320×800.                           | Only the named table region scrolled horizontally. The document did not.                                                                   |
| `MAN-28` Open a 404, invalid panel and invalid settings URL directly.                  | The page gave a title, reason and recovery to the list or default screen and normalized the URL.                                           |
| `MAN-29` Compare chart and table visually and with VoiceOver.                          | Patterns matched bars. Periods, series and values agreed.                                                                                  |
| `MAN-30` Switch between unconfigured, unsupported and denied push notifications.       | The reason stayed beside disabled controls. Names and explanations remained.                                                               |
| `MAN-31` Leave while editing several sections, saving or handling failure.             | Each scope kept its state. Confirmation stopped departure before saving finished.                                                          |
| `MAN-32` Run the Safari and VoiceOver journeys above.                                  | 8/8 checked.                                                                                                                               |
| `MAN-33` Inject all nine recovery conditions in the browser or test harness.           | 9/9 reached the expected state.                                                                                                            |
| `MAN-34` Spot-check the axe inventory and guards against added and removed baselines.  | The checks pinned 8 targets and 16 scans and rejected missing, unpinned, new and stale entries.                                            |

## Automated results available at the time

- Visual regression checks passed 382/382 twice independently on each exact
  revision from L1 through L11. The manifest of 380 images stayed unchanged
  with zero changed images.
- The candidate and staff axe checks in both themes passed 16/16 with zero
  baseline findings, zero new findings and zero stale entries.
- The focused web regression run covered 13 files and 238 tests. The web
  end-to-end run before review passed 234/234.

The record calls for repeating the exact axe checks after the L12 evidence
commit and recording the visual and full end-to-end results in the pull
request. It gives no L12 result here. No real data, real mail, external
language model or production session was used.
