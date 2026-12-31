#!/bin/sh
# The agent's one run: Claude Code, headless, on the procedure the image holds,
# or on the one the model-free stage that started this container placed in the
# read-only /in and named in READER_PROMPT_FILE.
# The procedure is not the boundary; what this process can reach is decided by
# the container it runs in (ADR-0209 rule 2). The copy's own settings and MCP
# servers are left unread: they configure a developer's session, not this run.
set -eu
cd /work
exec claude --print "$(cat "${READER_PROMPT_FILE:-/opt/update-reader/PROMPT.md}")" \
  --model "${UPDATE_READER_MODEL}" \
  --permission-mode bypassPermissions \
  --setting-sources user \
  --strict-mcp-config \
  --max-turns "${UPDATE_READER_MAX_TURNS:-150}" \
  --output-format text
