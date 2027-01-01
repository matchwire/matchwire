# The design system behind a candidate’s reply

Mina opens a proposal from a fictional company, Larch & Finch, on its own
page in **Decisions**. The company has proposed terms independent of any
job posting. Mina tabs to **Interested** and presses Enter. When the two
buttons disappear, where should she expect the next Tab to take her?

## Why only one button is amber

[§9 of the guidelines](README.md#9-amber) explains why the primary
choice on this card gets the amber border. Follow the colour from the
[theme](../../apps/web/app/app.css) to the [Button](../../apps/web/app/components/ui/button.tsx).
`AMBER_BUTTON_CLASSES` pairs `border-amber` (`--color-amber`) with
`bg-amber-tint` (`--color-amber-tint`). The `human-decision` intent adds
those classes and keeps the label in `text-fg`.

[ProposalCardBody](../../apps/web/app/components/decision-card.tsx) gives
that intent to **Interested**. **Pass** keeps the default outline with
`border-border`, `bg-surface` and `text-fg`. Passing is a valid reply.
A pass alone does not prevent another proposal.

A failed send is a different event. In the same file, `useDecideSend`
requests an error toast. Compare [§4](README.md#4-semantic-colours-and-contrast) with the
[toast](../../apps/web/app/components/ui/toast.tsx). Its message and round
marker both use `--color-error-text` against `--color-error-tint`. The
words tell Mina what went wrong even if she cannot distinguish the colours.

## Where focus goes

**While Mina waits.** [D-393](decisions.md#keep-focus-on-spinning-buttons-while-blocking-activation-during-submission)
explains why the two buttons behave differently. The card passes `disabled`
to both, but only the button Mina pressed gets `busy`. It shows a spinner
and exposes `aria-busy` and `aria-disabled`. [useHeldPress](../../apps/web/app/components/ui/held-press.ts)
suppresses repeat presses and omits native `disabled` so the browser can
keep focus there. The other button gets native `disabled`, so Mina cannot
send a conflicting reply.

**When the reply succeeds.** Find `view.kind === "proposal"` in the
[detail route](../../apps/web/app/routes/decision-detail.tsx). The page
keeps the card and supplies the answered proposal through `onProposalSettled`
for interest or `onDecided` for a pass. [D-396](decisions.md#focus-the-answer-sentence-when-it-replaces-a-card-action-in-place)
explains why the answer sentence takes focus. It replaces the buttons.
Its `tabIndex={-1}` lets the card focus it without adding a Tab stop.

- **Interested** establishes mutual interest without a job. The sentence
  names the company and the chat topic, “Agreed terms”. When the reply
  includes the chat thread, **Open the chat** follows as a separate link.
- **Pass** replaces the buttons with the date Mina passed. The paragraph
  itself receives focus.

[useAnswerInPlace](../../apps/web/app/components/ui/answer-in-place-focus.ts)
checks focus twice. At the press, it remembers only a focused button
outside a dialog. A click that leaves focus on the page gives it nothing
to transfer. A dialog manages its own focus. When the sentence appears,
the hook can transfer focus from the button or recover it if the browser
dropped it to the document body. If Mina has focused another control and
is still there, the hook leaves her there.

**If the server refuses the reply or the connection fails**, the buttons
become available again. Mina still has focus on the button if she stayed
there. The error toast appears without an answer sentence. A later refresh
can still supply an answered proposal and trigger the transfer.

The same card can appear in a list. If the list moves the card and the
browser drops focus from the sentence, `keepOn` restores it. Another
element taking focus, a pointer press or a Tab ends that protection.

## How to check the result

1. Start with the [§13 checklist](README.md#13-pre-pr-checklist).
   Cover the colours and read the [English labels](../../apps/web/app/locales/en/decisions.json).
   Can you still distinguish both choices and a failed send?
2. Run `pnpm design:check`. The [amber check](../../scripts/check-design-tokens.mjs)
   flags references outside `AMBER_ALLOWLIST`. The [card test](../../apps/web/app/components/decision-card.test.tsx)
   checks which of these two buttons actually gets `border-amber`.
3. In the [interaction tests](../../apps/web/app/components/decision-card.interaction.test.tsx),
   find `openProposal`. The tests hold the response, then release it and
   check `document.activeElement`. Compare the cases that stay on the button
   and move to another control. Run the file from the repository root.

   ```sh
   pnpm --filter @matchwire/web exec vitest run app/components/decision-card.interaction.test.tsx
   ```

4. Look up `candidate-decisions` in the [browser targets](../../apps/web-e2e/helpers/vrt-inventory.ts).
   [Visual regression tests](../../apps/web-e2e/tests/vrt/pages.vrt.spec.ts)
   compare screenshots and [axe](../../apps/web-e2e/tests/axe/pages.axe.spec.ts)
   checks for accessibility violations. This target opens the list at
   `/decisions`. It does not replay Mina’s reply on the standalone page.

Finally, try the standalone page with a keyboard and a screen reader.
Listen for the answer and check whether the toast interrupts or repeats
it. After **Interested**, press Tab once. With the chat link present,
focus should reach **Open the chat**. Try again on another proposal and
move focus away while waiting. Check that you can continue from the
control you chose. Only this hands-on check tells you what you hear and
where the next Tab actually takes you.
