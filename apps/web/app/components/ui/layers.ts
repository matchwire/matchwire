/**
 * The one home of the viewport's stacking order (docs/design/README.md §8
 * overlay stacking order, D-240). Every `fixed` face and every face Radix draws
 * through a `Portal` takes its z-index from here instead of spelling a
 * number, so two faces can only share a layer on purpose. Within one layer
 * DOM order decides — a Radix portal appends to `<body>` when it opens, so a
 * later layer paints over an earlier one at the same number.
 *
 * | layer   | class  | faces                                                                   |
 * | ------- | ------ | ----------------------------------------------------------------------- |
 * | `toast` | `z-60` | the Toast viewport — above every modal layer and its scrim, undimmed,   |
 * |         |        | clickable (each toast root is a Radix DismissableLayer and carries its  |
 * |         |        | own inline `pointer-events`, D-240)                                     |
 * | `layer` | `z-50` | Dialog / Sheet / SlideOver content, DropdownMenu / Popover              |
 * |         |        | content, the navigation scrim; the skip link sits here too but as the   |
 * |         |        | string `focus:z-50` (a variant, not a bare token)                        |
 * | `scrim` | `z-40` | the Dialog / Sheet / SlideOver `Overlay`                                 |
 * | `shell` | `z-30` | the shell header (sticky; in flow on a low viewport while it draws the   |
 * |         |        | onboarding steps, D-367, and on a very low one otherwise, D-384) and    |
 * |         |        | the availability calendar's narrow bottom sheet (a `fixed` face below   |
 * |         |        | `md`, `absolute` above it)                                              |
 * | `float` | `z-10` | the live count pill (`pointer-events-none`)                             |
 * | (flow)  | `z-10` | sticky in-flow bands (page footers, the SlideOver header band) and the  |
 * |         |        | `absolute` TermCombobox listbox (`z-40`) — local to their flow, strings |
 *
 * The availability calendar's grid closes its own stacking (`isolate`,
 * D-352): its hatch / past wash (`z-20`), blocks (`z-30`) and now line /
 * agreed frame (`z-40`) compete only inside the grid, so the card, the three
 * popovers, the narrow bottom sheet and the shell header paint above all of
 * them — the same closing the decision calendar panel's body does (D-334).
 *
 * `layers.test.ts` walks `apps/web/app` and reddens a CLASS EXPRESSION — a
 * JSX `className={…}` or a `cn()` / `clsx()` call, every literal beneath it
 * read as one group, template spans and ternary arms included — that carries
 * a bare `fixed` token beside a `z-<n>` token, or any `z-<n>` group inside a
 * file that renders a `Portal`. A literal reaching the expression through a
 * variable is outside its reach. A variant-prefixed `focus:fixed` or
 * `md:fixed` is not a bare `fixed` (the walk does not see it; the table does),
 * a `sticky` literal is an in-flow band, and a `z-<n>` literal in a file with
 * no `fixed` and no `Portal` is one too. Each component passes its `LAYER`
 * to `cn()` AFTER the consumer's `className`, so a consumer's own z utility
 * loses to the layer in tailwind-merge instead of re-opening the contest.
 */
export const LAYER = {
  float: "z-10",
  shell: "z-30",
  scrim: "z-40",
  layer: "z-50",
  toast: "z-60",
} as const;
