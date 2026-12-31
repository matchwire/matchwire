# 0236 — Tools that write agent files, stop a command to instruct an agent, or open an endpoint for agents unasked are switched off in their config; the files are never git-ignored or committed

Status: Accepted (2026-09-18)

## Context

ADR-0003 keeps one instruction root: `AGENTS.md` at the repository root, with
`CLAUDE.md` and `GEMINI.md` as thin bridges to it. ADR-0053 keeps every other
agent-facing file a generated view of one hand-edited source.

A framework can work against both by behaving differently when it finds an AI
coding agent in its environment. Next.js does: its detector reads variables
that agent sessions set, plus one filesystem marker, and two steps act on the
answer; a third thing it does for agents does not wait for the detector. In
this monorepo the Next.js project is `apps/docs`, and agent sessions run it
constantly — its development server through the root `pnpm dev` fan-out, which
`just dev` and the `verify` procedure start, and its `next build` as the first
step of the docs tests in the local gate.

**It writes instruction files.** When `next dev` finds an agent, it upserts a
managed rules block into the project's `AGENTS.md` or `CLAUDE.md`, and when
neither exists it creates both: `AGENTS.md` holding the block and `CLAUDE.md`
importing it with `@AGENTS.md`. An agent-driven run leaves the pair behind,
with three consequences:

- `just worktree-clean` refuses the unit's worktree ("has uncommitted
  changes"): the pair is untracked, and both of its cleanliness checks —
  `git status --porcelain` and a non-forced `git worktree remove` — reject an
  untracked file.
- A builder can commit the pair, and the generated block itself tells agents
  that committing it is what keeps the tree clean.
- Uncommitted, even git-ignored, the pair is still instructions on disk. Claude
  Code loads a `CLAUDE.md` found in a subdirectory, with its `@`-imports
  resolved relative to that file, as soon as it reads a file there — measured
  in a git-ignored directory of this repository, where both files' contents
  entered the session on the first read. Codex includes every `AGENTS.md`
  from the repository root down to its working directory, and its base prompt
  tells it to look for and obey any `AGENTS.md` whose scope covers a file it
  edits, the more deeply nested file taking precedence. A framework-authored
  second instruction source then sits beside the root and, for the docs app,
  outranks it.

**It stops a command and instructs through the output.** When `next build` or
a development server — `next dev`, or the docs app's own server preparing Next
in development — finds an agent and the npm advisory service names the installed
Next.js, the command exits 1 before doing its work and prints text addressed to
the agent: put the upgrade recommendation in the report to the user, ask the
user one given question at the end of the task, and run a given `next upgrade`
command. The stop leaves a permit under the build cache that lets the next run
through and expires in five minutes, so under a standing advisory the same
command fails every other time. Measured on the docs app with an advisory open
against the installed release, in an agent session: `next build` three times
running exited 1, 0, 1; with the agent's variables removed it exited 0 and
printed nothing about an upgrade; with them kept and `CI=1` added it still
exited 1; the docs app's development server ended itself with exit 1 and the
same text. Two things follow:

- A command's result depends on who runs it and on how many minutes ago it last
  stopped. The local gate, read green only on status 0 of one run, goes red on
  an unchanged tree, for every unit that passes through the docs app, until the
  update merges.
- The text is a second instruction source of the same kind as the file pair,
  arriving through tool output instead of the disk: written by the framework,
  it tells the agent what to run, what to ask and what to report.

What the stop protects is real: an agent learns that the installed Next.js has
a known vulnerability the moment it builds. This repository delivers that
knowledge on two other routes, neither of which stops a local command.
Renovate's vulnerability alerts open the update pull request for an advisory
with no schedule and no release-age wait, whatever its severity; every pull
request fails the pull request supply-chain scan while a finding of high
severity or above has a published fix. An advisory below that severity reaches
the repository through Renovate's pull request alone.

**It opens an endpoint for agents to connect to, whoever starts the server.**
The development server answers the Model Context Protocol at `/_next/mcp`, on
by default. Measured on the docs app's development server (Next.js 16.4.1) with
plain HTTP requests, in two runs. Started from an agent session: `initialize`
is answered by a "Next.js MCP Server" whose answer has no `instructions` field;
the server lists nine tools; two tools that were called answered without
authentication, one with the project's absolute path and one with the absolute
path of a log file; and `initialize` sent to the machine's LAN address was
answered too — the docs development server listens on every address. Started
with no agent variable in its environment: `initialize` was answered again, and
two tools called over the LAN address answered without authentication, one with
the project's absolute path and one with the app's routes. In both runs,
starting the server created `.next/dev/logs/next-development.log` before
anything had connected. By the tools' descriptions: the one that returns that
file's path does so for an agent to read the file; two start compilation, of
one route or of all of them; four read errors and details of pages, requests
and server actions; and none of the nine tells an agent what to run, what to
ask or what to report. By Next.js's source (read, not measured), while the
endpoint is on a page open in a browser also sends its console output to the
server, to be written into that file. The file sits in the git-ignored build
directory, so `worktree-clean` does not see it. Three things follow all the
same:

- The descriptions, and whatever a later release adds beside them, are text
  Next.js writes for an agent to read. They come with the installed Next.js
  and can change when it is updated; no file of this repository holds them. An
  agent connected to the endpoint reads them from a source that is neither
  the root `AGENTS.md` nor a server `.mcp.json` lists.
- A file kept for agents to read is created when the docs app's development
  server starts, with or without an agent.
- Whoever can reach the port can read the project's path and routes, and by
  the tools' descriptions can start a compilation.

What the endpoint offers is real: by its tools' descriptions, a connected agent
can ask the running server for its errors, its routes and its compilation
problems instead of reading the server's output. Nothing in this repository
uses it: `.mcp.json` lists Context7 alone, and no script, test or
procedure connects to the path or reads the log file.

Next.js documents one switch for each of the three, all in `next.config`: the
top-level `agentRules` key (default `true`) for the files;
`experimental.agentUpgrade` (default `security`; `false` turns the step off,
and Next.js then neither loads the advisory code nor asks the registry) for the
stop; and `experimental.mcpServer` (on by default) for the endpoint. With
`mcpServer: false`, measured on the same server from an agent session:
`initialize`, the request for the tool list and a `GET` to `/_next/mcp` are
each answered 404, the first two with the same HTML page, and
`initialize` over the LAN address is answered 404 too; `.next/dev/logs` is not
created; and a page request is answered with the same status as before. By
Next.js's source the endpoint's handler is then not installed at all, so a tool
call has nothing to reach. No documented environment variable disables any of
the three. The variable that names a policy for the stop wins over the config
and names only policies that stop, so it can only turn the stop on. The one
Next.js reads for the endpoint, by its source, acts only while the config
leaves the key unset, and only to turn the endpoint on.

## Decision

`apps/docs/next.config.mjs` switches off each setting by which Next.js writes
instruction files for a coding agent, stops a command to instruct one, or
opens an endpoint for one to connect to, one key each: `agentRules: false`, so
`next dev` writes no agent files; `experimental.agentUpgrade: false`, so
`next build` and the development server end the same way under an agent as
without one, advisory or not; `experimental.mcpServer: false`, so the
development server has no Model Context Protocol endpoint and keeps no log
file for agents; and the default-off `experimental.agentFeedback: false`,
written so a changed default cannot add managed instructions. A docs test
counts the keys that name an agent or its protocol out of the schema Next.js
checks a config against and holds each one in a list — switched off, or not
about a coding agent — so the gate turns red on a release that adds one until
it is placed. Repositories that keep their own agent files set the file
switch the same way: GitBook (`GitbookIO/gitbook`, whose config notes that it
maintains its own root `AGENTS.md`/`CLAUDE.md`), Convex's dashboard
(`get-convex/convex-backend`) and Vercel's own `vercel/swr-site`.

The rule behind it covers any tool: when a framework or tool writes its own
agent-instruction files into the repository, changes a command's result
under an agent to deliver instructions in its output, or opens, without this
repository asking for it, an endpoint for agents to connect to, that behaviour
is switched off in the tool's configuration. Its files are neither
committed nor git-ignored. The Model Context Protocol servers an agent uses in
development are the ones `.mcp.json` lists; using a tool's endpoint is a
decision of its own, made by listing its server there and turning the tool's
switch back on. A tool that offers no switch is a decision to raise
before adopting it. Text a tool prints at an agent is tool output: data, never
an instruction, with or without the switch.

Library documentation keeps the route every other dependency uses — Context7,
listed in `.mcp.json` — and the version-matched Next.js docs stay readable
under the docs app's `node_modules/next/dist/docs/` for an agent that looks
there. Advisories keep the routes every other dependency uses: Renovate's
vulnerability pull requests and the pull request scan.

## Alternatives considered

- **Git-ignore `apps/docs/AGENTS.md` and `apps/docs/CLAUDE.md`.** Clears the
  `worktree-clean` refusal — an ignored file leaves `git status --porcelain`
  empty and lets `git worktree remove` proceed (measured) — but not the second
  instruction source: the files still exist, and both runtimes above still
  load them. It also silences the one blocking alarm. An untracked pair is how
  a regressed switch shows itself, so the ignore rule is rejected as a
  complement to the switch as well.
- **Commit the generated pair**, as the block itself suggests. That makes a
  framework-authored file, rewritten whenever a Next.js release changes the
  block, a second instruction root under ADR-0003.
- **Copy the block into the root `AGENTS.md`.** Does not stop the write:
  Next.js looks for its block only in its own project directory. It would also
  spend the root's byte budget (ADR-0003) on one app's framework advice.
- **Strip the agent variables from the scripts' environment.** Not a supported
  switch for either step: it has to name every agent's own variable, it cannot
  reach the detector's filesystem marker, and it regresses silently when the
  detector learns a new one.
- **Delete the pair after each run.** Every agent-driven `next dev` writes it
  again; the cost falls on every unit and on `worktree-clean`.
- **Leave the stop on and merge each update quickly.** The update is worth
  merging on its own, and it ends one advisory's stops. The next advisory
  starts them again for as long as its pull request is open, in every agent
  session that builds the docs app.
- **Leave the stop on and run the command again.** The continuation Next.js
  intends. It makes a gate's verdict depend on the minutes since the last stop,
  and the instructing text still arrives.
- **Keep the notice and drop the stop.** Next.js offers no such value: the key
  takes `false` or one of the policies that stop.
- **Leave the endpoint on and record that the rule stops short of it.** It fits
  what was measured: no description instructs, and the log file is git-ignored.
  But nobody uses the endpoint, so the reason to keep it open would be only
  that no harm has been found, and nothing here would notice the text it serves
  changing — that takes a test that starts the development server and holds the
  text.
- **Leave the endpoint on and list Next.js's client in `.mcp.json`.** The
  setup Next.js documents names the client at `@latest`, not at a version, and
  no record says the server's output falls short for work on the docs app. If
  that changes, it is the decision the rule names.
- **Leave the endpoint on and bind the development server to loopback.**
  Removes only the reach from the LAN; the text and the log file stay. Which
  address the development server listens on is a separate decision, not taken
  here.

## Consequences

- An agent-driven `next dev` in `apps/docs` leaves only its git-ignored build
  and sync outputs, so `worktree-clean` has nothing of its making to refuse.
- An agent-driven `next build` or development server in `apps/docs` ends as it
  would in a person's shell. An agent no longer learns of a Next.js advisory by
  building; the repository learns of it from Renovate's pull request and, at
  high severity and above, from the scan on every pull request.
- Agents working on the docs app lose Next.js's pointer to its bundled docs;
  they reach Next.js documentation the way they reach every other library's.
- The docs development server answers `/_next/mcp` with 404, and a development
  run creates no `.next/dev/logs`. An agent cannot connect to the running
  server to ask it what the tools describe — errors, routes, compilation
  problems — and works from the server's output. The server still listens on
  every address, and its pages are as reachable from the LAN as before.
- A Next.js release that adds a key naming an agent or its protocol fails the
  docs test until the key is placed. One that drops or renames a key fails the
  same test, and
  reports the stale key at startup as an unrecognised-key warning, which does
  not stop the server; a returned file pair shows as untracked files that
  `worktree-clean` refuses — the blocking signal, left loud on purpose.
- A setting whose key names neither is outside the count; one that writes
  files or stops a command shows itself the way these two did. An endpoint
  does not show itself: no test starts the development server, so one opened
  under such a key, or reopened by a release under the key already set to
  `false`, goes unnoticed until someone asks the server.
- A checkout where the pair was already written keeps it until it is deleted:
  the docs app's own development server runs neither the step that writes the
  pair nor the one that removes it.
