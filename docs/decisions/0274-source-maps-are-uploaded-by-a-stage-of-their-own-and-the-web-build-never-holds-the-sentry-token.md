# 0274 — Source maps are uploaded by a stage of their own, and the web build never holds the Sentry token

Status: Accepted (2026-12-15)

## Context

A process that runs code an outsider wrote holds no secret (ADR-0209). The web
image's build runs such code: the build tool, its plugins and every package
script, all of which a dependency update can change, and some of those updates
merge without a person reading them. ADR-0249 applied the rule to the
Enterprise Edition's registry token by declaring it in a stage that runs the
install alone. The same Dockerfile received a second secret, the Sentry token
that uploads source maps, and declared it in the stage that builds the web
app, because the uploader was itself a plugin of that build.

What was measured before the decision:

- The Sentry build plugin does three things that need no token — it has the
  build write hidden source maps, it writes the release name into the bundle,
  and its build-end hook writes debug ids into the output — and two that do:
  creating the release and uploading the maps. Both of the latter are calls of
  the `sentry-cli` binary, which the plugin's package tree already installs
  for the image's platform. A build with the plugin and no token still wrote
  the release name into the client and server bundles and left the maps beside
  them.
- That build-end hook writes the debug ids by running
  `sentry-cli sourcemaps inject`. The command puts a script of the CLI at the
  top of every script of the build, the client's among them, after the
  bundler has finished. The upload stage at first ran the same command. A
  visitor's browser then received code from a tool that the notices file of
  the build (ADR-0276) does not name, because that file is written inside the
  bundler.
- The plugin can write the identifier itself, in the hook that writes the
  release name: one script from `@sentry/bundler-plugin-core`, the package
  the notices file already names. `@sentry/react-router` turns this off by
  default and lets an app turn it on without turning the plugin's upload on.
- `sentry-cli sourcemaps upload` does not read the plugin's script. Against a
  local stand-in server it reported a debug identifier for a script only when
  the script ended with the line `//# debugId=<id>` and its map held the same
  value in `debug_id`. The plugin writes those two marks only when it uploads
  itself. The upload command changed no file of the directory it read.
- Railway offers a Dockerfile build no secret mount: its documentation names
  declared `ARG`s as the one way a service variable reaches a build and
  recommends declaring one in the stage that needs it. An `ARG` is visible to
  every `RUN` after it in its stage and to a stage that continues that stage
  with `FROM`, and to no stage that only copies files from it. A build with a
  placeholder token showed the variable's name in the environment of the
  building stage's `RUN`s when that stage declared it, and not once it was
  declared in a later stage.
- A build log prints a `RUN` with its `ARG` references expanded. A `RUN` that
  spelled the token's variable as a plain reference would print the value.
- The token is described, where it is distributed, as an organisation token
  with the release scope and nothing else, and Sentry documents that kind as
  able to create releases and upload source maps and debug files across the
  organisation. That is narrow, and it is still enough to send false releases
  and false source maps to the one organisation that every environment
  reports to — to corrupt the stack traces read during an incident.
- The plugin did not fail a build whose upload failed: its build-end hook
  catches each step's error and prints it, and the app's configuration handed
  the plugin an error handler that printed a warning.

## Decision

The web image's Dockerfile uploads source maps in a stage of its own, and that
stage is the only one that declares the Sentry token.

- The stage that builds the web app declares no secret. It adds the Sentry
  build plugin when the browser's DSN is set — a DSN is not a secret, the
  bundle carries it — so a build that reports to Sentry writes hidden source
  maps, the release name and the debug identifiers, and sends nothing. The
  app's build configuration reads no token and hands the plugin none.
- The web build writes the debug identifiers, and no step after it writes
  into a script. The plugin states each chunk's identifier in the script that states
  the release name. A plugin of the app, added in the same value as the Sentry
  plugin, then writes the two marks the upload reads: the `//# debugId=` line
  at the end of each script and the `debug_id` field of its map. It marks a
  script and its map together or neither. The marks are a comment and a JSON
  field that this repository writes. The same plugin keeps two chunks with
  the same code from stating one identifier (see Consequences).
- A build that wrote scripts and could mark none of them warns with one fixed
  text and goes on, as a failed upload does. A test runs the installed
  plugin's hook as the app configures it and fails when the marks cannot be
  made from what the hook wrote, so a dependency update that changes the
  script's form is red before a deployment uploads maps that match nothing.
- That stage then moves the web build's output out of the application tree.
- A stage that continues the frozen install, where pnpm ran and no package's
  code did, writes the release name from the root manifest and copies this
  platform's `sentry-cli` binary by its path. The binary that runs beside the
  token never passes through a stage where the build tool and its plugins
  ran: those could rewrite it, and it would then run with the token.
- The upload stage starts from the bare base image, takes the binary, the
  release name and the web build's output as files, and declares the token.
  Its single `RUN` runs the shell's builtins, `find` and `sentry-cli`: with a
  token and maps to send, it creates the release, uploads the maps under the
  release name and finalizes the release; it then removes every map, whatever
  came before. It writes nothing into a script.
- The `RUN` names the token's variable only in a form that expands to a fixed
  word, so no log line carries the value; `sentry-cli` reads the token from
  the environment by itself.
- A failed upload does not stop the build, as before. The image ships with
  minified stacks, and the `RUN` prints one fixed line saying that the upload
  failed, after `sentry-cli`'s own error.
- The runtime stage takes the web build's output from the upload stage and
  from nowhere else. Every image therefore passes the removal of the maps,
  and a build cannot skip the upload stage.

The rules this produces live in `docs/rules/container-images.md`.

## Alternatives considered

- **Keep the token in the building stage and record that its scope is
  narrow.** The scope is narrow but organisation-wide, its lifetime is not
  documented, and code from an unread dependency update could read it — the
  shape ADR-0249 removed for the other token. Once a stage that runs no such
  code could do the upload, nothing argued for keeping it.
- **A BuildKit secret mount on one `RUN`.** It would confine the token to a
  single instruction and leave nothing in the stage's history. Railway does
  not offer it to a Dockerfile build. When it does, the upload stage's `ARG`
  becomes a mount and nothing else moves.
- **Upload from a CI job.** The token would leave the image build altogether.
  Debug ids are derived from the bundle's content, and each deployment's
  bundle carries its own inlined variables and environment name, so a bundle
  that CI built does not match the one Railway builds and serves. Matching
  them means Railway stops building and runs an image CI built, which
  overturns ADR-0047 and ADR-0035.
- **Upload from a pre-deploy command.** That command runs inside the running
  image, so the token would become a runtime variable that the whole
  application process can read — wider than before.
- **Start the upload stage from the published `sentry-cli` image.** The stage
  would hold no Node at all. Every build of the web image, the argument-less
  self-host build included, would then pull one more image, and the
  `sentry-cli` version would move in two places. With the binary copied from
  the installed tree, the stage still runs `sentry-cli` alone.
- **Copy the binary from the building stage, where the package can be asked
  for its path.** One stage fewer. The build tool and its plugins run there as
  root after the install, so an update to any of them could replace the
  binary, and the replacement would run with the token: the shape this
  decision removes, one stage further on.
- **Tell the building stage only whether a token exists.** It keeps "source
  maps only when a token is set" exactly, at the cost of a second stage that
  declares the token. Keying on the DSN needs one, and changes only a build
  that has a DSN and no token: it writes maps and removes them unsent.
- **Distribute a non-secret switch from the infrastructure repository.** The
  condition would be explicit, but it needs a maintainer-applied change there
  and a PR environment holds only the variables it was opened with. The DSN
  already says the same thing.

- **Keep `sentry-cli sourcemaps inject` in the upload stage.** One command
  writes the script, the line and the map field. The script comes from the
  CLI's binary and reaches every visitor, and the notices file does not name
  the CLI. The build that writes that file knows the DSN and not the token, so
  it cannot tell whether the command will run. The CLI's manifest declares
  `FSL-1.1-MIT`, a licence that restricts competing use, and whether the
  script is under it, or needs a notice at all, was not settled. Without the
  command none of these questions needs an answer.
- **Write the two marks in the upload stage.** A map is JSON, and editing it
  needs a tool beyond the shell's builtins, `find` and `sentry-cli`, in the
  stage that holds the token. The building stage already runs Node and holds
  no secret.
- **Let the plugin upload, since it prepares the marks itself when it does.**
  That needs the token where the build tool runs, which this decision removed.
- **The bundler's own debug ids.** The bundler can write the line and the map
  field. The plugin's script computes its own identifier in an earlier hook,
  so the two values would differ.
- **Match by release name, without debug ids.** Each deployment builds its own
  bundle under one release name, so their maps would collide.

## Consequences

- A dependency of the web build can no longer read the Sentry token, nor
  change the program that runs beside it. What can still read it is
  `sentry-cli` itself, at the version the lockfile names, and the base image's
  shell. The web build's output is data to that program: `sentry-cli` reads
  the files it uploads, and a link planted among them is read too, so what a
  plugin plants there can reach the organisation's own Sentry, never another
  host.
- The token's value remains in the upload stage's layer history, as the
  registry token's does in its stage, so neither goes to a build that
  publishes its provenance or pushes those stages.
- A build with a DSN and no token now carries the release name in its browser
  events and takes longer by the time it takes to write the maps. Its scripts
  also carry the plugin's debug identifier script, and its maps are removed
  unsent. A build without a DSN is unchanged.
- Fewer files carry an identifier than `sentry-cli sourcemaps inject` marked.
  The plugin writes into no empty chunk, and no stack frame can name a script
  without code. It writes into no file that is not a chunk of the bundler: the
  route manifest and the service worker, which have no source map to match.
- The plugin derives the identifier from the chunk's code, before the
  minifier runs, and from nothing else. `sentry-cli sourcemaps inject` gave
  two scripts with the same bytes and different maps two identifiers. The
  build has such scripts: about a hundred stubs of route modules are equal
  byte for byte in five groups, and each has its own map. With the plugin
  alone each group stated one identifier, and a stack frame in one stub could
  be read against another route's map. The app's plugin therefore ends every
  chunk with a comment before the Sentry plugin reads it: a digest of the
  build (the client's or the server's), of the chunk's name and of its
  modules. Each script then states its own identifier, and the build's esbuild
  step removes the comment. Two chunks of one build with the same name, the
  same modules and the same code would still share one; the build has none. Each deployment's bundle still has its own identifiers.
- An update of the Sentry build plugin can change the form in which its
  script states the identifier. The test named above then fails on the pull
  request that brings the update.
- A web build started outside the image with the source-map switch set leaves
  maps in its output, the client's among the files the server would serve.
  The switch is set by the image's building stage alone.
- The upload's steps are a chain: when one fails, the later ones do not run.
  The plugin attempted each step independently; the log line is the same
  signal either way.
- The image build fails on a platform for which the installed tree carries no
  Linux `sentry-cli` binary, or carries two, where it used to build. The
  Linux platforms the lockfile names a binary for have exactly one: the binary is
  the plugin's own dependency, at the version the plugin resolves.
