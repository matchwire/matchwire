// Test-only: the head of a PATH `gh` stub that lets it answer the bounded
// reader (`github-read.ts`), which calls `gh api <path> -H … --include` and
// reads an HTTP envelope off stdout. The stub's own cases keep answering a
// bare body and failing with `gh: HTTP <status>` on stderr; this head re-runs
// the stub without the reader's flags and wraps what came back — a 200
// envelope around the body, or the failed status with gh's exit 1. A failure
// that names no status prints nothing, which is what gh does when no response
// arrived. The inner call is the one the stub logs, so a test's call log reads
// `api <path>` whichever way the read was made. Put it right after the shebang.
//
// A failed case may also print `header: <name>: <value>` lines on stderr; each
// becomes a response header of the envelope. That is how a stub writes a quota
// answer, which the reader tells apart by `x-ratelimit-*` and `Retry-After`.
//
// A write the same way: `gh api -X <METHOD> <path> --include` re-runs the stub
// as `api -X <METHOD> <path>`, and its success is a 204 with no body. A failed
// case that prints gh's own line, `gh: <message> (HTTP <status>)`, gets that
// message as the body's `message`; without one the body says `stub`. What the
// case wrote to stderr, the `header:` lines aside, is gh's stderr here too.
//
// Its limits, on purpose: only the verb, a method and the path reach the stub's
// cases (no `-f` field, no Accept header), a success carries no response
// headers, and a case that fails without naming a status reads as a silence.
export const GH_ENVELOPE_HEAD = `for a in "$@"; do
  if [ "$a" = "--include" ]; then
    if [ "$2" = "-X" ]; then set -- "$1" "$2" "$3" "$4"; else set -- "$1" "$2"; fi
    body=$("$0" "$@" 2>"$0.err.$$"); rc=$?
    code=$(sed -n '/^header: /d; s/.*HTTP \\([0-9][0-9][0-9]\\).*/\\1/p' "$0.err.$$" | head -n 1)
    heads=$(sed -n 's/^header: \\(.*\\)$/\\1/p' "$0.err.$$")
    msg=$(sed -n '/^header: /d; s/^gh: \\(.*\\) (HTTP [0-9][0-9][0-9])$/\\1/p' "$0.err.$$" | head -n 1)
    grep -v '^header: ' "$0.err.$$" >&2
    rm -f "$0.err.$$"
    if [ "$rc" = 0 ] && [ "$2" = "-X" ]; then printf 'HTTP/2.0 204 No Content\\r\\n\\r\\n'; exit 0; fi
    if [ "$rc" = 0 ]; then printf 'HTTP/2.0 200 OK\\r\\n\\r\\n%s\\n' "$body"; exit 0; fi
    if [ -n "$code" ]; then
      printf 'HTTP/2.0 %s Stub\\r\\n' "$code"
      if [ -n "$heads" ]; then printf '%s\\n' "$heads" | while IFS= read -r h; do printf '%s\\r\\n' "$h"; done; fi
      printf '\\r\\n{"message":"%s"}\\n' "\${msg:-stub}"
    fi
    exit 1
  fi
done
`;
