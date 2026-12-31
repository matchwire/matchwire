# MCP prompt-surface contracts

`prompts/<name>.v1.json` pins the WIRE-level surface of every registered MCP
prompt — the `{ name, title, description, arguments }` a client shows in its
prompt menu — byte-for-byte (layer ④, ADR-0073). The snapshots are
generated from a live `client.listPrompts()` over an in-memory transport, the
same mechanism the tool contracts use (`../tools/`).

The menu is served on the candidate face only. The three prompts speak in the
job-seeker's first person, and a prompt names only tools on the `tools/list` of
the connection it is served on; an employer-realm connection gets no prompt, no
`prompts` capability, and the protocol's method-not-found for `prompts/list`
(`docs/decisions/0171`). The snapshots are therefore read on a candidate-realm
connection.

## Regenerating

```sh
pnpm --filter @matchwire/mcp exec vitest run -u
```

Then review the diff like a contract change (`src/prompt-surface.test.ts` is
the verifier; a two-way index guard also fails on an orphan snapshot or a
missing one).

## Review discipline (additive-only within major 1)

Same Parallel Change rule as the tool contracts (`../README.md`, ADR-0065):

- **Cheap**: adding a prompt, adding an OPTIONAL argument, editing a
  title/description.
- **Breaking — not allowed within v1**: removing or renaming a prompt, removing
  an argument, adding a REQUIRED argument, or taking a prompt off a face that
  serves it. A change that does any of these needs an explicit breaking-change
  declaration in the PR body — the last one moves no snapshot, so the PR body is
  the only place it shows — and a rename goes through Parallel Change.

Prompt _message bodies_ (the text the callback returns) are deliberately NOT
snapshotted here — they are guidance copy, not a wire contract; their honesty
is guarded by `src/forbidden-words.test.ts` (no watch/push/auto-execution
promises, no ticket tokens) and `src/candidate-parity-prose.test.ts` (the
retired decision-frame vocabulary stays out, and the tool names the bodies cite
exist), and the surface a client menus on is what this directory freezes.
