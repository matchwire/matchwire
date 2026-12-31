# Undo after VoiceOver finishes the scheduling message

On 2026-12-10 (Asia/Tokyo), Playwright ran the community production build with windowed Chrome for Testing and English VoiceOver on macOS 26.3.1. With the 20-second window the button remained at speech completion in 10/10 trials. Five included an undo attempt and all five succeeded. The earlier [toast measurements](overlay-close-toast-voiceover.md) recorded 0/5 with the 8-second window.

The window for toasts with Undo (ADR-0138 rule 1, `UNDO_TOAST_MS`) increased from 8 to 20 seconds. Everything else matched `main`. Following D-440, the message goes to the persistent region after the panel leaves and focus stays still for 1 second.

In `s2u`, after activation, the test treated an utterance lasting at least 4 seconds that began after the message entered the persistent region as the message. Once speech ended, it checked for 「取り消す」 on the page and waited 1 second. Playwright then sent F8, Tab, Tab to the page. F8 moves focus into the Radix toast viewport. If 「取り消す」 had focus, the test sent VoiceOver’s 「項目を実行」 command to the OS. Finally it checked the database for `interview_slots.status` equal to `cancelled` for that slot. After each trial it checked the utterance against a ±4% tolerance around the time VoiceOver took to read the same message alone in a persistent region.

## Results

| Scenario | Trial | Message written after activation | Speech duration | Speech ended | 「取り消す」 present then | F8 (s) | Press (s) | Undo      |
| -------- | ----- | -------------------------------- | --------------- | ------------ | ------------------------- | ------ | --------- | --------- |
| `s2`     | 1     | 2.30s                            | 9.03s           | 14.45s       | Yes                       | —      | —         | —         |
| `s2`     | 2     | 1.98s                            | 8.92s           | 14.07s       | Yes                       | —      | —         | —         |
| `s2`     | 3     | 1.86s                            | 9.04s           | 13.95s       | Yes                       | —      | —         | —         |
| `s2`     | 4     | 1.79s                            | 8.78s           | 13.76s       | Yes                       | —      | —         | —         |
| `s2`     | 5     | 1.52s                            | 9.05s           | 13.68s       | Yes                       | —      | —         | —         |
| `s2u`    | 1     | 2.05s                            | 9.02s           | 14.22s       | Yes                       | 15.3   | 17.98     | Succeeded |
| `s2u`    | 2     | 1.80s                            | 8.91s           | 13.87s       | Yes                       | 14.9   | 17.53     | Succeeded |
| `s2u`    | 3     | 1.90s                            | 9.05s           | 14.07s       | Yes                       | 15.1   | 17.72     | Succeeded |
| `s2u`    | 4     | 1.75s                            | 8.79s           | 13.66s       | Yes                       | 14.7   | 17.33     | Succeeded |
| `s2u`    | 5     | 1.80s                            | 9.04s           | 13.98s       | Yes                       | 15.0   | 17.65     | Succeeded |

The test discarded 0 trials. Every message duration fell within ±4% of the reference (8.78–9.09 seconds). All 5 `s2` trials counted as spoken (「読まれた」), 1 time each. All 5 `s2u` utterances identified as the message matched the reference.

- In `s2` the observation window closed 16.1–16.9 seconds after activation with the toast still on the page. The test window ended before removal (20 seconds after creation), so it did not measure removal time.
- In `s2u` the test sent F8 at 14.7–15.3 seconds after activation, leaving 4.7–5.3 seconds in the 20-second window. Radix pauses the timer once focus enters the viewport. The press came at 17.3–18.0 seconds, before 20 seconds elapsed, so these trials could not verify that pause.
- After activation, Radix removed the toast and kept focus on the viewport (`ol`). A new toast confirmed the cancellation (「確定を取り消しました。…」). VoiceOver spoke it in about 13.4 seconds. Focus stayed on the viewport, as it did before this change.

The discard rules changed after the run. The five undo trials matched the duration criterion and each had one press. Keys during their calibration were not recorded, so the complete later rule cannot be applied retrospectively.

- The test kept the voice settings unchanged and did not measure Japanese voices or other speech rates. At a slower rate or with a longer rendition, 20 seconds might be insufficient.
- The test did not cover users unfamiliar with F8. The viewport name is only 「通知」 and VoiceOver gives no F8 hint. The Radix default is 「Notifications (F8)」. This change kept the wording intact. The test did not use the VoiceOver rotor to reach the viewport.
- Other toasts with Undo, including reversing a rejection or deleting a condition, now use the same 20-second window. Their message durations remain unmeasured.

- Each scenario ran 5 times. The results show only that the action was possible after listening to the full message on this Mac with this setup.

- In `s2`, only modifiers reached the page, including during calibration. In `s2u`, from activation to confirmed cancellation the page received only the planned F8, Tab, Tab and the modifier for 「項目を実行」 (Control). The instrument did not monitor page keys during `s2u` calibration.

Other editions, the right panel, Safari and other screen readers were outside the test.
