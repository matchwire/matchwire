# 0253 — The web server holds each request body to a ceiling its route names, before the app reads it

Status: Accepted (2026-11-12)

## Context

The web app reads a form or a text body whole into memory and only then looks
at it: an action calls `request.formData()` or `request.text()`, and a size
rule of the product — the document limit, the avatar limit — is a check on
what that call returned. (An import batch is the exception: its files are
spooled to disk as they arrive, ADR-0255, and the ceiling bounds that read
the same way.) The server in front of the app set no
bound of its own, so the caller decided how much memory a request took, and a
caller did not have to be signed in. Measured on the production server on a
development machine: one 200 MB POST to a sign-in, locale or error-tunnel
route was read to the end before it was refused and raised the process's
resident memory by about 500 MB; four at once raised it by about 1.4 GB. A
body sent without a stated length (chunked) was read to the end the same way.

Nothing in front of the app bounds a body either. The hosting platform's edge
documents a time limit for sending one and a header size, not a body size; the
app's hostnames are not proxied through the CDN; and a self-hosted deployment
may have nothing in front at all.

The backend already bounds every body at its parser, one ceiling per
transport posture (ADR-0052).

Two properties of the pieces shape the answer. Node's parser enforces a
stated `Content-Length`: a request that states 100 bytes is handed 100,
whatever follows. And the framework's handler turns the request into a stream
the app pulls from, so a body is in memory only once an action reads it — an
action that checks the session first never reads a signed-out caller's body.

## Decision

The production server holds each request body to a ceiling **before the
framework's handler**, in a table keyed by route.

- **One default and a short table of raises.** Every route not in the table —
  sign-in, the auth library's routes, the error tunnel, every plain form,
  routes an EE module adds, and a request no route matches — is held to
  1 MiB, the same seat the backend gives a caller who is not signed in. The
  routes that take files are raised, each to what its product promise needs
  and a multipart frame: an avatar, one document, an import batch.
- **A raise is open to `multipart/form-data` alone.** A file arrives in no
  other encoding, and any other body of a raised route — a form in the URL
  encoding, JSON, text, a body that states no type — is one the app holds
  whole in memory, so it is held to the default there too. The media type is
  compared without its parameters and without regard to case. The heaviest
  form without a file stays well under the default.
- **The values are immediate, never derived from the product's limits.** A
  derivation would let a raise of a product limit push the transport ceiling
  up unreviewed. A test holds each ceiling over the arithmetic floor of what
  its routes promise, so whoever raises a product limit has to look at the
  ceiling and decide.
- **A raised route checks the session before it reads its body.** With that,
  what a caller who is not signed in can have read into memory is the default
  on every route. A test with the real session lookup holds it for each
  raised route.
- **The table is held to the route table.** A test walks every registered
  route and holds the set of raised routes to a list spelled by route and
  path, so a file-taking route cannot silently fall under the default, nor a
  plain form under a raise.
- **A stated length over the ceiling is refused on the head alone**: 413, the
  app not called. The connection is not closed at once — a connection closed
  with unread bytes on it is reset, and a client reset in the middle of its
  send loses the answer it had not read. What the client is still sending is
  read and dropped, unbuffered, for a bounded time counted from the refusal
  and a bounded number of bytes; then the connection is closed.
- **A body with no stated length is counted as it arrives and cut at the
  ceiling**: 413, and the app's pending read ends as a rejection — never as a
  truncated body an action could act on. The app's error handler knows that
  rejection and neither logs nor reports it; the 413 is the record. This path
  does not linger: the app's reader is on the stream and is cut in the same
  turn the ceiling is crossed, without waiting for the answer to go out — a
  response queued behind an earlier request's on the same connection may not
  go out for a long time, and until the stream is cut the app keeps reading.
- **The refusal writes one access-log line and nothing else** (ADR-0247); a
  request cut with no answer written, below, writes none.
- **A face that stages one file refuses an oversized one when it is picked**,
  in the words the server would have used. The ceiling is a transport bound
  with no words of its own; where the product already had a sentence for "too
  large", the person still gets that sentence, and before the upload instead
  of after it.

The gate lives in the production server, so the development server has none;
a route's own size check stays where it is.

## Alternatives considered

- **Root middleware in the router, beside the content-type gate** — written
  with the route types and live in development too. But middleware cannot
  replace the request, so it cannot cut a body that states no length; such a
  body was measured read to the end.
- **Answer 411 to any body without a stated length** — no counting needed.
  But a proxy that re-frames a legitimate body as chunked would have every
  such submission refused, and the app could not tell.
- **A check in each action before it reads** — sixty files today, and the
  next action forgets.
- **One ceiling for every route** — sized for the largest legitimate upload,
  it gives the sign-in page that same allowance.
- **Leave it to a proxy in front** — the hosted platform's edge does not
  bound a body, and a self-hosted deployment may have none.
- **A body parser that reads before the app** — it consumes the stream the
  framework's actions read.
- **A ceiling that depends on the session** — the server would look the
  session up before the app, a database call in front of every request.
  Checking the session first inside each raised route gives the same bound.
- **Close the connection as the 413 is written** — the least work for the
  server, but a client still sending is reset before it reads the answer:
  reproduced with a client that writes the whole body at once.
- **Derive each ceiling from the product limit** — see above; the ceiling
  would move without anyone deciding it.

## Consequences

- A request can no longer make the server hold more than its route's ceiling,
  and a caller who is not signed in no more than the default.
- A new route that takes a file is held to the default until it is written
  into the table; its uploads are refused with 413 in production and pass in
  development. The walk over the route table makes the table's change a
  reviewed one, and the route's own e2e check on the production lane is what
  shows the refusal.
- The import batch ceiling bounds what a signed-in person can have written to
  the server's temp area, not what is held in memory: a batch's files are
  spooled as they arrive (ADR-0255).
- The gate has no copy. A person whose submission the router carried past a
  route's ceiling, without a face having refused it first, stays on the face
  with what they staged and typed and reads there that what they sent was too
  large (design ledger D-248); a submission without JavaScript shows the
  browser's own 413 page, and a connection closed mid-upload reads as a failed
  send. Faces that stage files are the place to refuse earlier.
- On the path without a stated length, a client still sending when it is cut
  may see a reset instead of the 413, and a request cut behind an earlier
  request's unfinished response on its connection gets no answer and no
  access-log line.
- A client that sends `Expect: 100-continue` is told to continue by Node
  before the gate runs, and then refused.
- A client that asks for `Connection: close` is not lingered for.
