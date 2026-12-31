# graphify

- graphify is optional, never required: no procedure, check or hook may fail
  when it is not installed (ADR-0156).
- When it is installed, the hooks keep `graphify-out/` fresh; that directory
  is git-ignored and is never committed (ADR-0156).
- To find what depends on a change, follow step 2 of
  [`unit`](../../harness/.apm/skills/unit/SKILL.md). It says when to run
  `graphify affected`.
- To read one item and its direct neighbours, use `graphify explain "<name>"`
  when `graphify-out/graph.json` exists. Pass the file path when several items
  share the name, because `explain` can show one of them without saying so
  (ADR-0156).
- Use the graph in addition to a text search and never in place of one. It can
  be older than the working tree, and it misses some callers (ADR-0156).
