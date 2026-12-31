# 0246 — Acquisition attribution lives outside the capture layer, keyed to the person so opt-out, account close, erasure and expiry really delete it, behind a default-off deployment switch

Status: Accepted (2026-10-04); retired 2026-12-15

## What was removed

The in-house acquisition measurement, whole, on 2026-12-15: the
entrance memo the app set when a person arrived from a public-site link, its
linking at the three points where an account is created, the person's own
switch on the data tab of both realms' settings (D-466 over D-464) with the
agent tools `get_usage_measurement` and `set_usage_measurement`, the
`attribution:retention_purge` sweep, the `@matchwire/schema` contract module,
the three tables `attribution_opt_outs`, `attribution_sources` and
`attribution_events` with their rows (migration 0268, which also clears the
sweep's job, crontab memory and task name from the worker's schema), and the
erasure classification's `realm_row` account that only those tables used.
The deployment switch had been turned on in production; the rows it
kept went with their tables. The maintainer removed the feature rather than
keep running it; the privacy policy's description of it leaves the site under
its own issue.

## What picks it up

The failure this record guarded against, a person's acquisition record
outliving their wish, their account or its retention period, can no longer
happen: the record itself no longer exists. The core does not measure how a
person found matchwire.

## How to bring it back

Only after a product decision to measure acquisition per person again, with
a privacy policy that describes it published first. The former design — a
store outside the capture layer keyed to the person, an opt-out per realm
serialized with the source record, every deleting path running whatever the
switch said, and expiry by a daily sweep — and its alternatives are in git
history before the retirement on 2026-12-15.
