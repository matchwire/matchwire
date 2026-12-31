# 0276 — Each browser build carries the notices of the third-party code it ships

Status: Accepted (2026-12-23)

## Context

The product app and the documentation site each send a browser code that
other people wrote: React, the component libraries, the icon set, the base
styles of the CSS framework. Almost all of it is under the MIT licence or a
licence with the same condition — the copyright notice and the permission
text go with every copy. A bundler strips the comments that held them, and
neither build wrote them anywhere else. A visitor received the code and no
notice, and could reach the texts only through a repository the visitor may
have no access to.

What was measured before the decision:

- Neither build's output held one permission text or licence comment, in any
  script or stylesheet.
- The product app's bundler knows which modules it rendered into each chunk;
  the app already records that list for another check. The documentation
  site's bundler writes no such list. With browser source maps on, each map
  names the sources of its chunk, and the maps together name every package
  that put code into the scripts.
- A stylesheet's imports are inlined by the CSS tool before either bundler
  sees them, so no module list and no source map names the CSS framework.
- Some packages keep a copy of another package inside themselves, with that
  package's licence file beside the copy and not at their own root. The
  framework the documentation site is built on carries React this way, and
  the documentation's component library carries the icon set this way.
- A few installed packages ship no licence file at all, though their manifest
  declares a licence and their source repository holds the text.
- No shipped package is patched in this repository, so no statement of
  modification is owed.
- One shipped package declares the Apache License 2.0 and ships, as its only
  licence file, the short notice that names the address of the licence:
  `zbsearch`, the search library of the documentation site. Its source
  repository holds no fuller text at the installed version, so there is
  nothing for a supplement to copy. The two builds held 151 sections when this
  was measured. Four declared that licence, and the other three held its
  terms. No manifest declared an expression of several licences.
- The copies of the Apache License 2.0 that packages ship differ in line
  breaks and indentation. The terms begin at the line
  `TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION` and end at
  the line `END OF TERMS AND CONDITIONS`. Between those lines the installed
  copies were equal to the text its publisher serves once each run of
  whitespace was read as one space.

## Decision

Each of the two browser builds writes one text file,
`third-party-notices.txt`, that holds the licence and notice texts of the
third-party code in that build, and each server answers it at
`/third-party-notices.txt` as a static file, to anyone who can reach the site.

- **What a build ships is read from the build.** The product app reads the
  modules its bundler rendered code from and the assets that name their
  source. The documentation's build script turns browser source maps on for
  its own run of the bundler, reads the sources they name, and deletes every
  map and every comment that names one in its last step; that step fails the
  build if either is still under the directory the site is served from. A run
  of the bundler outside that script writes no browser map. Both builds add
  the packages their stylesheet imports by name, and what a stylesheet
  imported from one of those packages imports in turn.
- **Code that a build plugin writes outside any module is named by hand.** A
  plugin's hook can put a script of its own into a chunk. The chunk's module
  list does not name it, and a build cannot tell which package a hook's string
  came from. The build that turns such a plugin on therefore names the package
  the code comes from, in the same value that holds the plugin, so that
  neither is added without the other. The product app's Sentry build plugin is
  the case the app names: it writes a script that states the release name and
  the chunk's debug identifier into each chunk that holds code, from templates
  in `@sentry/bundler-plugin-core`.
  The app has no link to that package, so the build finds it among the
  dependencies of `@sentry/react-router` and stops when it is not there.
- **A file belongs to the installed package it lies in.** The text takes every
  licence and notice file from the file's directory up to the package's own,
  byte for byte, so a copy kept inside a package brings the texts kept beside
  it. The repository's own packages and files add nothing.
- **A package without a licence file takes a supplement.** The app keeps the
  text beside a list that names the package, the licence its manifest
  declares, and the address in the package's own source repository that the
  text was copied from. The list is keyed by name and licence, not by version.
  No text is written from a licence identifier: that would invent a copyright
  line.
- **A section that declares the Apache License 2.0 holds its terms.** Each app
  keeps `third-party-notices/Apache-2.0.txt`, the text served at
  `https://www.apache.org/licenses/LICENSE-2.0.txt`, unchanged. A build reads
  every section whose manifest names `Apache-2.0`, alone or inside an
  expression. It takes the terms from the kept text, between the two lines
  named above, and looks for them in each text of the section with whitespace
  collapsed. When no text holds them, the build adds the kept text after the
  section's own, under a line that names the file and that address. The
  package's own files stay as they are. This writes nothing about the package:
  the licence text names no copyright holder, and the package's notice, which
  names one, is still there. The build therefore does not decide whether the
  short notice alone would be enough. A section that holds the text is right
  under either answer.
- **A missing text stops the build.** So does a supplement whose licence
  differs from the installed manifest's, and shipped code that belongs to no
  package the build can read. The terms are read from the kept licence text,
  so a build with a section that declares the Apache License 2.0 stops when
  that file is missing or lacks one of its two lines, whether or not the
  section holds the terms. A build with no such section does not read the
  file.
- **The text states no date and no path above a package**, so one tree builds
  the same bytes twice.

The code lives inside each app. The documentation app depends on no workspace
package, so it holds a copy of the module that writes the text, held equal to
the product app's by a test.

The file is not linked from a page. Whether the product or the documentation
navigation should link it is a question of design and of copy in four
languages, and is left open.

## Alternatives considered

- **Write the notices into every chunk as a comment.** The texts would travel
  inside the scripts themselves. It adds the same bytes to several hundred
  files, moves every source-map offset of the product app, and still leaves
  the stylesheet and the packages without a licence file to be handled
  another way. It remains the fallback if a server could not answer a
  separate file.
- **The product bundler's own licence output.** It lists bundled packages, but
  takes one file per package, skips notice files and copies kept inside a
  package, writes an empty entry for a package with no licence file, and
  knows nothing of the stylesheet. The documentation site's bundler has no
  counterpart, so the module above would be needed anyway.
- **Every package of the production dependency tree.** No inventory is needed,
  but the tree holds several times more packages than reach a browser,
  including platform binaries that differ by machine and packages under
  licences whose code is never sent. The file would claim to ship them.
- **A second documentation build only for the inventory.** The published build
  would never hold a map, at the cost of building the site twice. The single
  build is kept because its last step removes the maps and refuses to finish
  otherwise; if that removal ever cannot be held, this is the replacement.
- **A hand-written notice file.** It is wrong after the first dependency
  update, and nothing fails when it is.
- **A supplement for each package that ships only the short Apache notice.**
  It would repair one package and leave the next one to a person, who would
  copy the same text again. The text is the same for every package, so the
  build adds it. The supplement rule also reads no entry for a package that
  ships a licence file.
- **The Apache text once at the end of the file.** A reader of one section
  would have to know to look elsewhere for its terms.
- **One shared script at the repository root.** Both apps would import one
  module, but each image copies only what its own table of inputs names, so
  the script would add rows to those tables and to both images. Two copies
  held equal by a test cost less.

## Consequences

- A dependency update that brings a package with no licence file fails the
  build of the app that ships it until someone copies the text from upstream
  and adds a supplement. That is the intended stop; the build's message names
  the package and the file to add to.
- A dependency update that brings another package with only the short Apache
  notice needs no person: the build adds the kept text to its section. The
  documentation build has one such section and the product app's build has
  none. Both builds have a section that declares the licence, so both read
  the kept file and stop if someone removes it or one of its two lines. A
  kept file that loses words between those lines still builds, so a change
  to that file is read in review against its SHA-256.
- A licence file that words the Apache License 2.0 differently between its
  two lines, or leaves part of it out, does not count as holding the terms.
  The build adds the kept text beside it, which costs about 11 KB and omits
  nothing.
- The rule names one licence. A package that ships only a pointer to another
  licence still passes with that pointer, as it did before. A row for that
  licence is added when such a package is found.
- The documentation build depends on browser source maps existing between the
  bundler and the last step. A change of bundler, or of how it spells a
  source, stops the build in that step until the reading is corrected.
- Turning the maps on changes what the documentation's bundler writes into
  some scripts, beyond the comment that names the map. In the build measured
  for this decision, nine of twenty-seven script and stylesheet files differed
  from a build without maps: the minifier chose other local names, and some
  modules no longer imported the bundler's stand-in for `process`. The
  stylesheet and the other files were byte-identical. Two builds with maps on
  wrote the same bytes.
- The helper functions a build tool writes into a bundle are attributed to
  that tool's package, whose licence file also lists what the tool itself
  bundles. The product app's file is longer for it.
- A stylesheet is followed through its imports. A script it plugs in is
  recorded and not read, so a package whose code reaches the stylesheet only
  through such a script is named by hand in the build that ships it. The
  documentation build names one. A new one is not found by the build.
- A build plugin that starts to write code from another package is not found
  by the build either. Whoever adds or updates such a plugin compares the
  client scripts of a build with it and a build without it, and names every
  package whose code the difference holds.
- The text of a named package is the publisher's own file, whatever its
  manifest declares. For `@sentry/bundler-plugin-core` the file is headed MIT
  and holds the BSD 3-Clause conditions. The notices file carries it unchanged
  and decides nothing about which terms apply.
- A step that writes code into the output after the bundler has finished is
  outside what the build names, so the product app has none. The web image's
  upload stage sends the source maps and writes into no script (ADR-0274).
  After the bundler, the web build itself adds a comment line to each script
  that states a debug identifier and a field to its map. Both are data this
  repository writes, and no code.
- The file covers what a package's own licence and notice files say. Code that
  an upstream package inlined when it was built, with no file beside it, is
  covered only as far as that package's own texts name it.
- The server bundles and the rest of each image are outside this decision: it
  covers what a browser receives.
