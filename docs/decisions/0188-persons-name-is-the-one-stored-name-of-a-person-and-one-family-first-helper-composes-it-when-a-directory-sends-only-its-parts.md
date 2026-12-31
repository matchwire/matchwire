# 0188 — persons.name is the one stored name of a person, and one family-first helper composes it when a directory sends only its parts

Status: Accepted (2026-08-22; revised 2026-08-27; revised 2026-12-26 — the two unread columns for the parts of a name are gone)

## Context

A person's name lives in ONE column, `persons.name`: the denormalized copy
of the candidate profile contract's `basics.name` (the profile choke syncs
the two on every save), the staff shell's identity anchor, the sort key of
every roster, the seed of the initials chip, the string the auth realms'
bookkeeping `name` mirrors best-effort, and the value every MCP tool and the
JSON Resume boundary read and write. Dozens of readers consume it as one
string and none of them needs to know where the family name ends.

Every surface that collects a name — the staff account tab and the
candidate profile alike — collects that one free-form display name. The
product has no feature that reads a family name or a given name on its own:
the initials chip takes the first character of the display name, rosters
sort by it, and the people who see a staff member's name see the string the
staff member typed. Collecting the name as separate family and given fields
was tried on both surfaces (the candidate profile, then the staff account tab) and withdrawn
both times for the same reason: with no backfill, a no-backfill migration
put an empty pair of fields under a read-only "current name" row and asked a
person to re-enter data the product already had, and nothing downstream ever
read the halves. SCIM does receive `givenName` / `familyName` /
`displayName` from identity providers, and once composed them given-first, a
second word order. Splitting the stored name into typed columns for every
consumer was weighed and rejected when the person chip's initials derivation
was decided (the settings-column posture of the time zone, avatar, and
locale): the cost is a migration of every reader plus a profile-contract
break, for a benefit no surface sees.

## Decision

1. **`persons.name` remains the canonical display name.** Every reader,
   the profile contract (`basics.name`), the JSON Resume boundary, and the
   MCP surface are unchanged. Nothing re-composes a name at display time.
2. **No column of `persons` holds a part of a name.** The table had two
   nullable columns for the family name and the given name. No screen or tool
   read them, so migration 0281 dropped them. The profile save takes no parts.
3. **One composition helper** (`composePersonDisplayName` in
   `@matchwire/schema`): an explicit display name wins; otherwise the
   non-empty halves in **family → given** order joined by one U+0020;
   otherwise nothing. The one caller that turns halves into a name is the
   SCIM provisioning fallback, for an identity provider that sends no
   displayName, so there is exactly one word order in the product. The order
   is a product decision (a Japanese-first market; the initials chip's first
   character is then the family initial), not a locale function;
   locale-dependent ordering is not modeled.
4. **A whole name is never split by machine.** SCIM composes the parts that a
   directory sends into one name and stores only that name on `persons`.
5. **Every name-entry surface collects one free-form name.** The domain
   contracts and every downstream reader consume one display name, so the
   staff account tab and the candidate profile editor each prefill and
   write the whole name, parsed through the shared display-name contract
   (`personDisplayNameSchema`: trimmed, whitespace folded to one space,
   bounded by the short-string ceiling). This keeps structured data where it
   has a consumer instead of making storage normalization a form requirement.

## Alternatives considered

- **Migrate every consumer to typed family/given columns** (and the
  profile contract with them) — the readers outnumber the writers by an
  order of magnitude and the contract is versioned and imported; the gain
  accrues to no surface. Rejected.
- **Locale-dependent word order** (compose per `persons.locale`, or
  re-compose at display time) — the stored string would then depend on the
  locale at save time, SCIM has no locale input, and display-time
  composition reintroduces the per-reader knowledge the canon avoids.
  Rejected; a display-side opt-in can be revisited if a reader needs it.
- **Backfill by splitting on the first space** — wrong for a large share of
  real names and permanently stored; the cost of a wrong split falls on
  every employer-facing surface. Rejected.
- **Collect the name as separate family and given fields on an entry
  surface** — no reader consumes the halves, so the extra structure had no user-facing purpose,
  and with no backfill the surface's primary experience became a read-only
  "current name" above empty controls: a migration concern made into a form
  requirement. Tried on the candidate profile
  and on the staff account tab; rejected on both.
- **Keep the two columns for a later reader** — a reader would need the parts
  entered again, because a stored name cannot be split safely. The columns
  can come back with that reader. Rejected.

## Consequences

- Every name-entry surface stores one display name, and every reader keeps
  reading `persons.name`.
- The SCIM fallback's word order changes from given-first to family-first,
  the one visible behavior change, confined to tenants whose IdP sends no
  displayName.
- The erasure classification declares the name column on the identity root;
  the root erases whole rows.
