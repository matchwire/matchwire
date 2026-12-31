# 0232 — Candidate conditions start unselected — initial country and current-salary currency come from saved values only, never residence or locale

Status: Accepted (2026-09-13)

## Context

The candidate's conditions page (`/conditions`) offers a country select for the
desired locations and a currency select for the current salary. Their initial
state changed three times. At first the request locale supplied the country
(ja→JP, zh-Hans→CN, zh-Hant→TW, otherwise US) and the same table supplied
the currency. The rule that browsing defaults must come from the candidate's
own signals then left only the saved residence (`basics.location.countryCode`)
as a possible default. Locale determined display names and collation order.
The candidate UI checklist later restored a locale fallback in AC3. Residence
in one of the four markets took priority. Without it, locale supplied both
the country and the currency. The ordering rule also put the derived country
first in the list.

The consequence the maintainer's review recorded: a
candidate who has never chosen a country sees one already selected, with the
region select and the "add whole country" action already open, and a currency
already selected for a salary they have not entered. That contradicts the
page's own rule that an unset value renders as unset, and the
underlying guesses are wrong often enough to matter — where a person lives is
not where they want to work (the occupation model), and the currency of a current
salary is the employer's, not the residence's. Two of the three flips were made
without a durable record, so each one looked like a fresh improvement.

## Decision

**On the candidate's conditions page, an initial selection comes from a saved
value or does not exist.** The desired-location country select starts on its
placeholder unless the candidate is mid-edit; the current-salary currency
select starts on the saved currency or on its placeholder. Residence, locale
(cookie, URL hint, `Accept-Language`), and any other inference seed neither
the selection nor the order of the options. The locale's role is display names
and collator order — nothing else. The saved location chips and the saved
salary rows are unaffected: they are saved values.

The route implements this by deriving nothing: `conditionDefaultsForLocale` is
retired and `marketResidence` is retired, the loader carries no derived
country, and `ConditionsModule` does not accept `initialCountry` or
`defaultCountry` — the `LocationPicker` primitive keeps both props for the
employer's job-posting editor, whose first-location seed is a different rule
this decision does not touch. The current-salary row seeds its currency from
the saved value alone.

This reverses AC3 in the candidate UI checklist. It also narrows the earlier
rule R1, which allowed only residence to supply a default. Neither selection
now accepts an inferred value. D-073 records the same decision for the screen
so a future proposal to restore a default can address the reasons here.

## Alternatives considered

- **Locale-derived initial country and currency (candidate UI checklist AC3)** — a country
  the candidate never chose looks chosen, the region select and the
  whole-country action appear unasked, and the currency is a guess dressed as a
  value. The page already treats other unset fields as unset. The same
  principle rules out this default.
- **Residence as the one allowed seed (earlier rule R1)** — the signal is the
  candidate's own, but it answers a different question: residence is where the
  person lives, not where they want to work, and the current salary's currency
  follows the employer, not the home address. Rejected: the guess is
  plausible more often than it is right, and a half-derived state invites the
  locale fallback back in, which is what happened.
- **Residence first in the option order only** — no selection, but the
  saved residence heads the list. Rejected: with four market options the head
  position buys little, it keeps one residence-derived signal on the surface,
  and it turns the rule into two sentences. Restoring it later is one loader
  field and one prop, if a measured need appears.
- **Keep the props on `ConditionsModule` and pass nothing** — dead props are the
  surface the next reintroduction lands on. Rejected.

## Consequences

- A candidate opening `/conditions` without saved values sees both selects on
  their placeholders in every locale; the first choice is theirs. The saved
  chips, the saved salary rows and the "amount saves only after a currency is
  chosen" rule are unchanged.
- The route reads neither the locale nor the residence for these selects, so
  there is no path by which a residence can reach the initial selection; the
  route's source guard bans the retired derivation names.
- The QA checklist marks its initial-value rule as reversed. The archived
  specifications for locale and residence defaults remain unchanged.
- The employer job-posting editor's first-location seed is out of scope and
  keeps the primitive's `initialCountry`/`defaultCountry` contract.
