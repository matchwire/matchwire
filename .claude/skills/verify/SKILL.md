---
name: verify
description: Verify a change's behavior by driving a real browser against the running app (ADR-0057)
argument-hint: <issue number>
disable-model-invocation: false
---

# Verify a change in the running app

Read `agent-runtime` and the acceptance criteria of the issue. Try each
criterion in a real browser and give the evidence to an independent
reviewer. This walkthrough complements the headless Playwright tests
that CI requires (ADR-0057).

## 1. Check the edition before you open the browser

### Which edition does the issue need?

Choose `ee` if **any one** of these applies:

- An acceptance criterion requires EE.
- The change touches an `@matchwire/edition` slot or point.

Otherwise choose `community`. For example, a change to an edition slot
needs EE even if no criterion says so.

### Where do you start the app?

Run the commands below from the root of this issue's worktree.

- **Community.** The app runs in this worktree.
- **EE.** Stay at the root of the private worktree. Use `just core-checkout`
  to prepare `core-checkout/` inside it. This clones the public repository
  at the tag for the required core version, installs it and sets up its
  `.env` with `just install` (ADR-0125). The app runs there. The private
  worktree's `just up`, `just dev` and `just urls` target that checkout.

Start only what you need. Run `just up` for data or search changes
(ADR-0055). Then start `just dev`. It runs until someone stops it, so
start it detached, with its output in a log and its PID in a file:

```sh
mkdir -p artifacts/verify/<number>
nohup just dev > artifacts/verify/<number>/dev.log 2>&1 &
echo $! > artifacts/verify/<number>/dev.pid
```

The call returns at once and needs no background option of the Bash
tool, so a child agent uses the same form. The app answers only after
its first build, which can take minutes. Until then, run the edition
check below again, and read the log to tell a build from a failure
(ADR-0211).

Each commit in the EE worktree makes the connection to core stale. On a
stale connection or a marker that names another checkout, `just dev` runs
`just ee-dev <EE worktree>` again inside `core-checkout/` (ADR-0248).

Use `just urls` to find the web and backend URLs. For MCP, append
`/mcp` to the backend origin for a candidate or `/mcp/org` for company
staff. Both linked worktrees and `core-checkout/` get ports based on
their paths (ADR-0071).

Reuse or stop a server **only in this checkout**. Stop the server that
you started once the verdict is in, with
`kill "$(cat artifacts/verify/<number>/dev.pid)"`. Nobody else stops it: it
keeps its ports and its memory after the worktree is removed. Then
`lsof -nP -iTCP:<port> -sTCP:LISTEN` must find no listener on the web,
backend and docs ports. A listener that is left belongs to a `just dev`
that the signal did not reach, as when an EE worktree starts it through a
script. Follow the listener's parents with
`ps -o pid=,ppid=,command= -p <PID>` up to the first `just dev`. Stop it by its
PID and nothing above it. Stop a server that you did not start the same
way. Never use `pkill`, `killall` or the PID of a connected client. Name
in your report each port that you could not free.

### Is that the edition you expected?

Use the web URL from `just urls`. Run the matching command from the
same worktree root.

- Community — `node scripts/check-app-edition.mjs <web url> --expect community`
- EE — `node core-checkout/scripts/check-app-edition.mjs <web url> --expect ee`

Keep the health JSON line on success. If the edition differs, or the
check still cannot read it once the first build has ended, **stop and
report the failure**. A Community
session cannot verify an EE criterion.

## 2. Try each acceptance criterion

Open this checkout's web URL. Use your runtime's browser.

- **Claude Code.** Use Claude in Chrome in the user's real Chrome session.
- **Codex.** Use Codex's browser control through its Chrome integration
  in the user's real Chrome session.
- **Other agents.** Use headless Playwright MCP or `@playwright/cli`.

Never switch to a headless browser for Claude Code or Codex.

If a page requires authentication, sign up or sign in yourself.
For candidates, get the verification email from the local SMTP inbox.
Find `MW_SMTP_URL` in `.env` or, for EE, `core-checkout/.env`. For
employers, use organization signup. Do not skip a criterion for lack
of a session.

## 3. Capture the results

Save a screenshot or GIF for each criterion under
`artifacts/verify/<number>/`.

## 4. Get an independent verdict

Give a fresh subagent the criteria, images and health JSON line from
step 1. The builder cannot judge their own work. Have the judge report
pass or fail for each criterion (ADR-0054).

For UI changes, have the judge also score each item below as pass, fail
or n-a. These are the items visible in screenshots from
`docs/design/README.md` §13 (ADR-0097).

1. Amber appears only in the two contexts that §9 permits, with text
   beside it. No count, navigation badge, hover or selected state uses amber.
2. The page sits inside the app shell and follows `PageHeader` conventions.
   Look for breadcrumbs from depth 2 and one primary action at the right
   edge (§2).
3. Text and spacing show no clear departure from the §10 scale or 4px grid.
4. A view with zero items or nothing set up shows an `EmptyState`.
   A blank view or bare text fails.
5. Error and success colours appear only where permitted, alongside
   text and a shape (§4, §5).
6. If the images show dark mode, check that both themes work.

Report what you observed with the evidence. If any criterion fails,
stop and say which one failed.
