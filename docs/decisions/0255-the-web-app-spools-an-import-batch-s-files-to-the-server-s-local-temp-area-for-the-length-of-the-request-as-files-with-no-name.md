# 0255 — The web app spools an import batch's files to the server's local temp area for the length of the request, as files with no name

Status: Accepted (2026-11-13), revised in place 2026-12-14 — a new
route that takes more than one file reads the same way

## Context

The four import routes take a batch of up to ten files of 10 MiB each in one
multipart submission. Read with `request.formData()`, the whole body is in
memory before the action sees any of it, and every file is then copied out of
the form before the first is stored. Measured on the
production server on a development machine, with a real database and object
store: four full batches at once raised the process's resident memory by
about 1.16 GB, some 290 MB for each 100 MiB submission. Any signed-in person
can send them, and a server that runs out of memory takes every other
person's request with it.

The body ceiling (ADR-0253) bounds what one request can make the server
hold; inside it, a full batch was still held whole.

Two promises of the registration shape the answer. A refused submission
leaves nothing in the object store: the company faces judge the whole batch
and register all of it or none, and every face judges before it stores. And
the candidate's face fails a file over its limit on that file's own row while
its siblings register.

## Decision

The import routes read a multipart body **as it arrives**, and a file's bytes
go to **the server's local temp area**, not to memory.

- **One reader for the four routes**, called after the session check, and a
  new route that takes more than one file reads its body the same way. Text
  fields are collected into a form as before. Each file of the batch is
  written to the temp area chunk by chunk, and what the action is handed is
  its name, its counted size and a way to read it.
- **A file's name travels in a text field, not in its part's header.** A
  browser writes a name into the header with almost nothing escaped, and the
  router reads the body back inside the browser before sending it, with a
  reader that takes a backslash for an escape: a name ending in one stops
  the send, and any other is lost or halved on the way. So the faces send
  each file under a placeholder and state the real names together, as one
  JSON list in the order of the files. The reader pairs them and never uses
  the header's name for a label or a storage key. A body that does not state
  exactly one usable name for each of its files is refused whole, like a
  body over the text-field limits; no name is guessed. **Every face that
  sends a file a person named sends it this way**, whatever reads the body:
  the decision card's one document is read whole (below) and its name is
  taken from the same field by the same rule, with a second file refused.
  The avatar's send carries no such name — the face redraws the picked
  image and sends it as a new file it names itself — so it states none.
- **A spooled file has no name.** It is opened and its directory entry
  removed before the first byte is written; the open handle is the only way
  to it. Nothing a person's material could be read from is listed in the temp
  area while the request runs, and the file is gone when the handle closes —
  when the action ends, however it ends, or when the process ends, however it
  ends. There is nothing to sweep.
- **The registration judges on names and counted sizes, then reads one file
  at a time**: read, store, let go, next. The order of judgement and every
  refusal stay what they were; what a batch holds in memory is one file.
- **No more than the limit and one byte of a file is written.** The rest of a
  larger file is counted and dropped, so the file is known to be over its
  limit and is judged as it was. Files past the batch count are counted and
  none of them written.
- **Text fields have limits of their own**: a cut per field, and a total and a
  count per body past which the body is refused and its read abandoned — a
  client still sending may see its connection closed before the answer. The values are immediate,
  with a test holding them over what the routes' forms can send, as the body
  ceilings are.
- **The temp area is the system's** (`TMPDIR`). A deployment needs it
  writable, on disk, with room for the batch ceiling times the batches it
  takes at once.
- **A temp area that cannot be written fails the request**, reported like any
  other server error. Nothing is registered or stored, and the process keeps
  running.

A body in any other encoding carries no file and is read whole as before; the
body ceiling holds such a body to the default on every route (ADR-0253).

## Alternatives considered

- **Stream each file to the object store as it arrives** — no local disk. But
  a file is then stored before the batch is judged: a later file or field
  that refuses the submission leaves objects to delete, and a delete that
  fails, or a process that dies first, leaves a person's material in the
  store with no row pointing at it. A spooled file that is left behind has no
  name and ends with the process.
- **Read the header's name the way a browser writes it** — a patch to the
  parser, which reads a header by the RFC's quoting. It mends the server's
  reading only: in a real browser the name is already changed before the
  body leaves, so the names people reported still arrived wrong, and the
  repository would have carried its first patched dependency for it.
- **One submission per file** — the body shrinks to one file and the ceiling
  with it. But the company faces' all-or-nothing answer needs a new face for
  a batch that half-registered, the rate limit counts submissions, the
  draft a new job's first registration creates would be created by the
  first of ten, and the server could no longer count the batch.
- **Upload from the browser straight to the object store** — the body never
  reaches the web server. But it needs cross-origin configuration on every
  deployment's store, a sweep for objects stored and never registered, and a
  second path for installs without a store.
- **Fewer copies in memory** — no new dependency and no disk. `formData()`
  still holds the whole body, so a submission never costs less than its size.
- **Cap the batches taken at once** — bounds the total, not the cost of one,
  and makes legitimate concurrent imports wait or fail.
- **Named temp files, swept afterwards** — the usual shape of an upload
  library. A crash between write and sweep leaves a person's document
  readable on the server's disk.
- **A multipart parser that buffers a file before handing it over** —
  measured at about twice the memory of streaming to disk, and its size limit
  ends the whole body, which the candidate's per-file answer cannot survive.

## Consequences

- A full batch costs the server memory for one file and the text fields. The
  same measurement after: four full batches at once raise resident memory by
  about 70 to 140 MB, 17 to 35 MB each.
- The web server writes people's material to local disk for the first time:
  for the length of a request, in files with no name, at most the batch
  ceiling per request.
- A deployment whose root filesystem is read-only needs a writable `TMPDIR`.
  A temp area held in memory (tmpfs) puts the batch back in memory, outside
  the process's own accounting.
- Removing a file's name while it is open is a POSIX behaviour; the server
  does not run on a platform without it.
- The web app depends on a multipart parser of its own, beside the one the
  runtime's `formData()` carries.
- The avatar and single-document routes still read their one file whole;
  what each holds is one file. The single-document route takes its file's
  name from the text field all the same, and refuses a submission that
  carries the name in the header alone.
