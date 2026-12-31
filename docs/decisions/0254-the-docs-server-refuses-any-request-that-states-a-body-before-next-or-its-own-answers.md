# 0254 — The docs server refuses any request that states a body, before Next or its own answers

Status: Accepted (2026-11-12)

## Context

The docs host serves pages, three read-only route handlers, metadata files,
redirects and static files, and the server in front of Next answers the
health check and the IndexNow key file itself. Every one of them answers from
the request's head. An inventory of the build's route and server-action
manifests found no receiver of a body: no server action, no handler exporting
anything but `GET`, and a search that is a `GET` with a query string.

A body sent anyway was still taken to its last byte. Measured on the
production server on a development machine, with 200 MB bodies:

- On a path Next's proxy runs for — every page, a redirect, a path no route
  matches — Next copied up to 10 MB of the body into memory to hand to the
  proxy and read the rest to the end. A run of twenty requests, twelve of
  them on such paths, raised the process's resident memory from about 190 MB
  to about 340 MB. The method did not matter: a body beside `OPTIONS` or `GET` was copied the same way.
- On the paths the proxy skips, the answer came at once (405, 308) and Node
  then read and dropped everything the client went on to send, with no bound.
- A request that sent its head and never its body got no answer at all, and
  its connection stayed open.
- For each body over 10 MB the framework wrote a line to stderr carrying the
  request's path and query string as the caller spelled them. The server has
  no access log and is otherwise silent, so that line was the one place a
  caller who is nobody could write into the deployment's log.

The web server holds bodies to a ceiling per route (ADR-0253); that gate is
the web server's and does nothing for this one. Nothing in front of the docs
host is known to bound a body either, and a self-hosted deployment may have
nothing in front at all.

## Decision

The production docs server refuses a request that states a body, **on its
head alone and before anything else it would answer**.

- **Stating a body** is carrying any `Transfer-Encoding`, or a
  `Content-Length` that is not zero. The method is not looked at. A request
  with neither header, or with `Content-Length: 0`, states none.
- **The refusal is 413 with no body**, the ceiling being zero — the same word
  the web server uses for a body over its route's ceiling. It carries the
  deployment's `noindex` where every other answer does. Next, the health
  answer and the key file are not reached, and nothing is written to stdout
  or stderr.
- **The connection is treated as ADR-0253 treats a stated length over the
  ceiling**: not closed at once, because a client reset in the middle of its
  send loses the answer it had not read. What it is still sending is read and
  dropped, unbuffered, for five seconds counted from the refusal and at most
  eight mebibytes; then the connection is closed. A body that arrives whole
  within that leaves the connection to its next request. A chunked body is
  refused the same way: with the ceiling at zero there is nothing to count.
- **A client that sent `Expect: 100-continue` beside a stated body is refused
  without being told to continue**, so the server takes Node's
  `checkContinue` event as well as its requests. Node ends that connection
  with the answer; such a client has sent nothing to lose.
- **The gate changes no answer to a request without a body**: the rule is
  about bodies. Which body-less requests Next is handed is ADR-0259's — a
  page asked with `POST` is refused there, by its method.
- **The development server has no gate.** Next's development endpoints read
  bodies.
- **The gate is the docs app's own code, not shared with the web server's.**
  The docs app depends on no workspace package; what it needs of the web gate
  is the dozen lines that refuse and linger, with none of the route table or
  the counting. The two lingering values are the same on purpose and written
  in both places.

## Alternatives considered

- **Refuse by method: 405 for anything but `GET`, `HEAD` and `OPTIONS`** —
  the natural shape for a read-only host, but every cost measured comes from
  a body, and a body beside `OPTIONS` or `GET` passes a method rule. The body
  rule removes all of it and changes no answer to a request without one.
  A method rule was added beside it later (ADR-0259).
- **Lower Next's proxy body allowance** — less is copied, but the body is
  still read to the end and the stderr line appears for smaller bodies. The
  setting is experimental and has been renamed once.
- **Keep the proxy off requests that are not `GET` or `HEAD`** — no copy, but
  Node's unbounded drain stays, and the behaviour has to be re-proved on each
  framework upgrade.
- **Count a chunked body and cut it at the ceiling, as the web server does**
  — with a ceiling of zero the head already decides, and refusing there ends
  the matter before the framework's reader is on the stream.
- **Close the connection as the 413 is written** — a client still sending is
  reset before it reads the answer (ADR-0253).
- **Leave it to a proxy in front** — none is known to bound a body, and a
  self-hosted deployment may have none.
- **Silence the framework's stderr line** — the line goes, the memory and the
  drain stay, and a filter on a framework's wording stops matching silently
  when the wording changes.
- **Share the web server's gate through a package** — the docs app's first
  workspace dependency, a change to its image build and its task inputs, for
  a dozen lines.

## Consequences

- No request makes the docs server read more than eight mebibytes of body or
  hold a connection for one longer than five seconds past its refusal, and
  none of a body is kept or reaches Next.
- A request that sends a head and withholds its body is answered and its
  connection closed, where before it was held open unanswered.
- A caller can no longer make the server write a line of its choosing to the
  deployment's log through a body.
- A route added to the docs app that needs a body is refused in production
  and works in development. The refusal is the default on purpose; such a
  route starts by changing this decision.
- A request that states both a `Content-Length` and a `Transfer-Encoding` is
  refused by Node's parser with 400 before the gate sees it.
- A client that asks for `Connection: close` is not lingered for.
- A request that stops inside its head is still bounded only by Node's own
  timeouts, and the server has no rate or connection limit.
