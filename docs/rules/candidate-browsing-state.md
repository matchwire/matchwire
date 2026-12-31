# Candidate browsing-state defaults

On the candidate's conditions page, use only choices the candidate saved.
Keep selection separate from how you display the options (ADR-0232).

## What should the page show when it opens?

- **Saved choice.** Show saved locations and the saved currency for the
  current salary. For example, a salary saved in EUR stays in EUR when
  the candidate switches to Japanese.
- **No saved choice.** Leave the field unselected. A candidate who lives
  in Japan and has saved neither a desired location nor a salary currency
  sees both placeholders, even in Japanese.

## How should the options appear?

Use the locale to translate display names and sort them according to the
language's collation rules. Changing languages may move a country in the
list. Never give a particular country or currency priority or select it
based on residence, locale or any other inference.
