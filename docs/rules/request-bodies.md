# Request bodies of the web app

- The web server holds each request body to a ceiling that its route names,
  before the app reads it: 1 MiB by default, raised per route in
  `apps/web/server-body-limit.ts` for a multipart body only (ADR-0253).
- Write a new route that takes a file into that table and into its route
  walk, and check the session before the route reads its body, so that what a
  signed-out caller can have read into memory stays the default ceiling
  (ADR-0253).
- The import routes read their body through
  `apps/web/app/import-body.server.ts`, which never holds a multipart body
  whole: it spools a batch's files to the temp area as files with no name and
  reads them back one at a time. A new route that takes more than one file
  reads the same way (ADR-0255).
- A file's name travels in a text field (`appendImportFiles`), never in the
  part's header, from every face that sends a file that a person named — the
  decision card's one document included: a browser changes a backslash in the
  header before it sends the body (ADR-0255).
