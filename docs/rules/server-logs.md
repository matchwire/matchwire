# What the web server and the worker write to their logs

- The web server's own stdout and stderr name the matched route and the
  failed statement, never a URL, a path value or a query argument: a path
  segment or a query string can carry a token or a person's data. The app
  runs its own production server (`apps/web/server.ts`), and its access log
  is the route shape (ADR-0247).
- Send every exception that the auth library or the framework reports
  through `apps/web/app/error-log.server.ts`. Never write
  `console.error(error)` with the error itself: an error's own text can carry
  a URL or a statement's parameters (ADR-0247).
- The worker's task list folds a failed statement's parameters out of what
  every task throws. A task that copies a caught error's text copies
  `errorLogMessage(error)`, never the error's own message (ADR-0247).
- When the SMTP server accepts an auth mail, the app writes one stdout line
  with the mail's Message-ID and the server's last reply, so that an operator
  can find the provider's record. That line never carries the recipient's
  address or a hash of it, and every address shape in the reply is masked
  (ADR-0247).
