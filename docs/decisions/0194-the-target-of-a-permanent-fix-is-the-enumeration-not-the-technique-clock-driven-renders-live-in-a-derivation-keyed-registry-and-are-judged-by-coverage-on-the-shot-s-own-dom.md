# 0194 — The target of a permanent fix is the enumeration, not the technique: clock-driven renders live in a derivation-keyed registry and are judged by coverage on the shot's own DOM

Status: Accepted (2026-08-26)

## Context

Visual regression baselines break when a render derived from the clock repaints
itself as the calendar moves. Six separate faces have broken that way. A seventh sat on camera
un-enumerated without ever drifting — its stillness belongs to how the seed was
written, not to the render — and it is the more instructive case, because
nothing would have gone red on the day that seed changed. The striking thing
about the series is that no repair was ever missing: masks, fixed-width
reservations, `display:none`, anchored backdates and frozen browser clocks were
all in the tree and all understood. What failed every time was the ENUMERATION —
a render reached a shot that nobody had listed.

Prose is what let it keep failing. The mask lists described themselves as "the
reviewable inventory", and an inventory that only a reader re-derives is
re-derived by nobody. Worse, a sentence recording that a face had been checked
actively STOPS the next check: `still no dates` stood over one face across four
units before we removed it. The failure is not that such a sentence is
false. A sentence saying a face's clock text was still can be perfectly true and
do the same damage, because what it answers is "has this been looked at?" — and
having answered, nothing looks again. Truth is not the property that makes prose
safe here; being re-derived is.

The rate is the part worth recording, because it was measured rather than
estimated — and measuring it corrected the story. THREE enumeration gaps
surfaced over this decision's own drafting and implementation. Only ONE was a
render that merged while the work was in flight. The other two were already
there: the seventh face had been shipped, bare, in a committed baseline about
28 hours BEFORE the problem was written up, and another had stood for six
weeks. The first of those then GREW while nobody was watching — a second clock
clause was added to that same un-enumerated line five and a half hours after
the write-up, and still nothing went red.

That is a worse result than renders sneaking in behind the work, and a better
argument for this decision. A gap that arrives can at least be blamed on
timing. These were sitting in the repository, in files under active review, in
the one window when attention was at its highest — and the lists did not see
them because a list is only ever re-derived by a reader, and readers were
looking at something else.

Two structural facts shape any fix. First, a mask names a `data-testid` while
the thing that drifts is a FUNCTION OF `now`, and the two come apart: one testid
can be printed by several legs, only some of which read the clock, so keying a
demand on the attribute forces a mask over copy that is under test. Second, a
render's stillness often belongs to the SEED rather than to the product — the
same derivation is still when its input is a relative backdate and drifts when
its input is a fixed instant — and neither a mask list nor a registry can see
which was seeded.

## Decision

The enumeration is the artifact under permanent maintenance, and it is checked
by running rather than by reading.

1. Clock-driven renders are enumerated in a registry keyed on the DERIVATION —
   the function of `now` — not on the attribute it happens to render into. One
   derivation carries several selectors, because the common event is a known
   derivation reaching a NEW face rather than a new derivation appearing.
2. A selector that also reaches instances carrying no clock input narrows with
   an instance filter, and any mask answering that row carries the same filter.
   A registry that cannot express this forces over-covering, which is the same
   defect as under-covering wearing better clothes.
3. Coverage is decided against THE DOM OF THE SHOT BEING TAKEN, immediately
   before the capture — never by comparing the registry with the mask lists. Two
   lists can agree with each other while neither matches the page, which is the
   shape every one of the seven faces actually had.
4. The check is fused into the shooter rather than called beside it, and the raw
   capture spelling is banned across the visual-regression specs. Forgetting to
   call a check is silent; deleting a spelling is not, and a negative sweep is
   the only shape that stops an ADDITION — no number of positive assertions can,
   because appending never removes a match.
5. A row asserts that a derivation reaches a selector and that its output CAN
   move. It does not assert that the render moves today. Where a render is still
   only because of how it was seeded, the row stays and the mask stays, because
   the seed can be changed by someone who will never read either list.
6. A mask is painted only where its own element is what the picture shows. A
   mask is a rectangle above everything in the capture, so one on an element an
   opaque surface covers, or a frame clips, takes that surface's pixels out of
   the comparison instead. The shooter reads this on the same DOM, before the
   clock check: such an element leaves the mask list and is made invisible for
   that one capture, its box kept, and the check then reads it as out of the
   picture. An element covered in part is hidden whole. An element capture is
   read as part of the viewport, so it takes masks only on elements inside the
   captured element and only while that element's box is inside the viewport;
   the shooter refuses any other before it reads anything. An element captured
   alone (the settings modal's card) also has everything beside it hidden for
   that one capture: each element that is neither the captured element, one
   it sits in, nor inside it is made invisible, so the corners outside a
   rounded card show the page's ground alone and every reading takes the
   hidden page as out of the picture.

7. One kind of render is read from the picture back to the lists, because it
   arrives where no row points: a date printed by a format that leaves the year
   out while it matches the viewer's. A fixed seed instant through such a
   format prints one string all year and a longer one from 1 January, and the
   common event is the format reaching an element nobody listed. So before each
   capture the shooter reads the year-less month/day strings the picture paints
   outside every mask — the painted part of the matched characters, on the same
   DOM — and fails the shot for one that a second list, the ledger of strings
   known to hold still, does not answer for. A ledger row is either a date the
   seed pins to the clock's own year, with the dates it may print, or a count
   that is written like a date. The first kind is an exception to 5: its
   stillness belongs to the seed and it is left on camera all the same, because
   masking it takes the copy beside the date out of the comparison. What stands
   in for the mask is the list of dates, checked against the seed's own pinned
   instants — which says the date is one the seed pins, not that the instant
   reaching that element is the pinned one.
8. A year-less date under a mask is measured, because a mask takes the
   element's pixels out of the comparison and not its box: text that gains its
   year and widens the element, wraps its line or shows past it moves what
   stands beside the mask on 1 January. Whether a box holds turns on the
   layout, the width and the font, so it is read on the page and not from a
   list of reservations. Before a capture whose page holds a year-less
   month/day that no ledger row reaches, the shooter writes one fixed
   year-carrying date over each of them and reads the box of every element
   outside the masks and the page's size, before and after; where the written
   characters are painted; and what the other nodes under the masks — the
   words after the date on its line, the element beside it — paint outside
   them, before and after. Then it puts the text back, all within one
   synchronous turn in the page. A box that moved, a written date or anything
   else under a mask that comes to show past it, a page of another size, or a
   page that does not read the same again fails the
   shot. The date written is
   a constant — the longest the two formats print — and never the page's own
   date with a year in front: whether a line wraps turns on a few pixels and
   digits differ in width, so a reading that follows the day's digits is green
   one day and red the next on the same page. Every year-less month/day is
   written over, the ones a format always prints without a year included; the
   reading errs toward red for those rather than keep a list of which is
   which.

Registry membership is bounded by what the mask lists and the clock-CSS
reservations already reach; the registry enumerates, it does not go hunting.
Renders carrying no testid are outside what a selector-keyed registry can reach
at all. The reading in 7 reaches the ones that paint a year-less month/day,
testid or not; the others are recorded as residue rather than silently implied
to be covered.

## Alternatives considered

- **Mark the derivation in product markup** (a `data-clock` attribute, with the
  registry reduced to one row). Strongest in principle — it marks the render
  where it is produced and reaches renders with no testid. Rejected because
  forgetting to mark is the same human failure as forgetting to enumerate, so it
  wins nothing mechanically while adding a second list to remember; and putting
  test-only attributes into product markup is a cross-cutting decision of wider
  scope than the problem being solved.
- **Keep the registry to a selector and a reason, with no instance filter.**
  Cannot express a testid printed from both a clock leg and a fixed-copy leg, so
  the instrument is structurally blind to exactly the face that motivated it.
- **Call the coverage check on the line above each capture.** Minimal, and its
  omission is silent — reproducing the failure being repaired one level up.
- **Exempt a row whose stillness is provable today.** Rejected: an exemption is
  an inspection stamp with a type annotation, and it fails the same way the
  prose did.
- **Leave such a render out of the registry and pin the seed instead.** Rejected
  for the same reason: it moves the guard into a second mechanism that the mask
  lists do not point at, which is how the enumeration got lost in the first
  place.

- **Stop the year-omitting formats at their call sites** (count the calls, tie
  each to a registry row or to "not on camera", fail a new call). Rejected: the
  tie is a sentence nobody runs; a call is a function several elements print
  through, so a known call reaching a new face is not a new call; and rule 5
  would then mask the dates the seed already pins to the clock's year, taking
  the copy beside them out of the comparison.

- **Measure each box reservation once, against the year-carrying text, in a
  browser-free-lane test.** It reaches only the elements somebody reserved,
  and the event to stop is a masked date arriving on an element nobody did.
- **Fail a masked date whose element has no fixed width.** It reads no text
  into the page, and it is wrong both ways: a paragraph across the page holds
  with no width, and a width without a cut overflow does not.
- **Shoot once a night on a clock in the next year.** The replay moves the
  browser's clock and the seed's run-day instants and not the server's, so a
  set of faces is red on every such run for that reason alone, and a PR is not
  stopped by it.

- **Let each entry that opens a surface restrict its own masks and hide the
  rest with CSS.** The pictures come out the same, but whether an element is
  under the surface turns on the viewport, the entry holds one list for all of
  them, and the next entry to open a panel has to remember the rule — a list a
  reader re-derives, which is what this decision removes. Hiding the page
  around a card captured alone is not this: the shooter derives what it hides
  from the captured element, the page is outside that picture at every width,
  and the entry holds no list, only the value that it shoots the card.
- **Paint only the visible part of a covered element.** The capture's mask
  takes an element's whole box; clipping it means replacing the mask with our
  own painting on every masked shot, to keep part of an element that was a
  rectangle in full before.

## Consequences

A clock-driven render reaching an unmasked face fails that shot with the
derivation, the box and the reason named, instead of repainting a baseline once
a day until somebody notices. Adding a visual-regression spec file, or restoring
a raw capture, fails a browser-free lane.

The cost falls where a render is registered but still: it is masked, so its
pixels leave the baseline even though they were not going to move. That is
deliberate — coverage is mechanical or it is not coverage — and it is bounded by
keeping the registry to derivations the mask lists already reach. Where masking
would destroy copy under test, the instance filter is what resolves it, and the
filter's discrimination is itself asserted against the shipped copy so that a
filter matching nothing cannot pass as a narrowing.

The registry reaches only renders that carry a testid. The reading of
year-less dates closes that for one shape of text and no other: a clock-driven
render with no testid that prints anything else — a relative label, a count of
days, a date in words — is still residue, written down, and not closed by this
decision. The reading itself has a residue too: it takes one text node at a
time and the boxes of its characters, so a date split across elements, a date
in a form control's value, in generated content or drawn on a canvas, and paint
that leaves its frame by a transform or the top layer are not read; and a count
written like a date has to be entered in the ledger by hand. The measurement
in 8 takes the same text nodes and reads where something is painted the same
way, so it has the same residue, and four of its own: it writes the longest
date and not a longer weekday or time; it measures at the widths the lane
shoots and in the lane's font, so a box that holds there is not shown to hold
elsewhere; a date the product always prints without its year is measured as if
it gained one; and a box outside the masks counts when it moves whether or not
the picture shows it, because what it pushes may be text with no element of its
own. One more errs the other way: the words sharing a date's own text node are
read by what the node paints outside the masks, so where a frame or the
picture's edge cuts that at the same place before and after, they shift unread.
