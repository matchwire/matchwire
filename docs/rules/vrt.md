# Visual regression tests

- Clock-driven renders live in the registry in
  `apps/web-e2e/helpers/vrt-clock-registry.ts`. Add the row when a derivation
  from the clock reaches a face; the registry, not a mask list, is what says
  which renders move with time (ADR-0194).
- Never answer a red by deleting a registry row or by widening a mask onto
  copy under test: a mask is a rectangle above everything in the capture, so
  it hides the copy the shot exists to judge (ADR-0194).
- Give an unmasked `M/D` date without a year its row in the ledger: such a
  date gains its year on 1 January, and the wider text moves what stands
  beside it (ADR-0194).
