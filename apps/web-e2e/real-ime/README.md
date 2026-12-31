# Real Japanese input walk

[Web E2E](../README.md) · [VoiceOver walk](../voiceover/README.md)

A measuring instrument, run by hand on a Mac: it types through the macOS
Japanese input method into a browser it started itself, and records the key,
composition and input events that reached the page with what the page did.
No CI job runs it, and nothing here is a gate. It exists because a synthetic
key (Playwright, CDP, a script in the page) never passes through the input
method, so what a real Esc during conversion delivers cannot be read any other
way (`docs/decisions/0270`).

## What it walks

| Browser                                                        | Where                                                                                                                                                                                                                |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chrome for Testing (`real-ime.walk.ts`)                        | The candidate's settings modal (`/profile?settings=coordinator`), the instruction for answering a match, on the pinned lane's production server                                                                      |
| The installed Firefox, with a throwaway profile (`firefox.ts`) | A page the script serves: one modal dialog with one field, closed by a listener on `key === "Escape"` — Radix's own rule with no composition check. The page posts its record back; the script never drives the page |

Each scene starts by pressing the JIS かな key (the input method's own switch;
`TISSelectInputSource` changes the selected source but not the front field)
and then presses, one burst per step:

| Scene   | Steps after かな                                  |
| ------- | ------------------------------------------------- |
| `main`  | `tesuto`, Enter, `nihonngo`, Esc, Esc, Esc        |
| `ni`    | `tesuto`, Enter, `ni`, Esc, Esc, Esc              |
| `space` | `tesuto`, Enter, `nihonngo`, Space, Esc, Esc, Esc |
| `enter` | `tesuto`, Enter, `nihonngo`, Enter, Esc           |

After each step the page is read (is a modal dialog open, the field's value,
the page clock). Events are taken in the order they arrived, never by
`timeStamp`: a key re-sent after a composition ends can carry the press's
earlier time. The keydown that arrives next after a `compositionend`, is not
229 and is timed less than 200ms after it (no press is that close; the gap can
be negative) is counted as a re-sent key. A run is red when an Esc that
arrived while composing (`isComposing` or `keyCode` 229), or a re-sent one, is
in a step that closed the face, when the field before the closing Esc no
longer holds what Enter committed, or when the first Esc after the last
`compositionend` that is not a re-sent key did not close the face. The record
keeps, for every `compositionend`, the gap to the next keydown and its shape.

## Files

| File                            | Role                                                                                                |
| ------------------------------- | --------------------------------------------------------------------------------------------------- |
| `ime.swift`                     | The OS-side helper: consent-window watch, the desk watch, the input source, the keys                |
| `hands.ts`                      | Starts the helper; the lock, the wait for an idle desk, the scenes, the in-page record, the verdict |
| `real-ime.walk.ts`              | The Chrome for Testing walk                                                                         |
| `firefox.ts`                    | The Firefox walk                                                                                    |
| `playwright.real-ime.config.ts` | One worker on the pinned lane's production server                                                   |

Per-run records and the compiled helper go to `.runs/`, which is not tracked.

## Rules the instrument keeps

- It never captures the screen and never reads a window's title or contents.
  The watch reads window owner names and process ids only.
- The only keys sent to the OS are かな, the letters romaji typing uses,
  Enter, Space and Esc. The helper refuses a command naming any other key and
  sends none of it.
- Before opening a browser it takes `mw-os-hands.lock` (a directory in the
  main checkout's git dir, made with `mkdir`), waiting under a minute at a
  time, and removes it when it ends or fails. Only this walk takes that lock
  in code; the VoiceOver walk does not, so never run the two at once. A lock
  left by a walk that was killed stays until it is removed by hand (`rmdir`),
  after checking that no walk is running. The walk waits, before taking the
  lock and again after it, until nothing at all has been typed or moved for
  `IME_IDLE_SECONDS` (60). Between runs it goes on only if nothing was typed
  or moved since its own last key and its browser still holds the front;
  otherwise it waits for an idle desk again. Past `IME_WAIT_MINUTES` (30) of
  waiting it stops without walking.
- Before every key the helper reads where the key would go three ways — the
  accessibility server's focused app, the window server's front window and
  NSWorkspace's frontmost app — and all three must be the browser it started
  (by process id); it also reads whether the pointer moved since the walk took
  the front. Another front
  window, a pointer event, a window owned by a process that draws macOS
  consent, permission or authentication dialogs (or a window list it cannot
  read), its stdin closing (the walk's process is gone) and `SIGINT`,
  `SIGTERM` or `SIGHUP` all stop the keys before the next one and put the
  saved input source back. The walk never answers such a dialog, and a stopped run ends
  the sitting.
- Input source settings (live conversion, the list of sources) are not
  changed. A `SIGKILL` of the helper cannot put the source back: read it after
  a walk (the menu bar, or `defaults read com.apple.HIToolbox
AppleSelectedInputSources`).
- Firefox is started only with a new throwaway profile, which is removed
  afterwards. Safari is not walked: the only Safari on the Mac is a person's
  own, and an automation window waits for `safaridriver --enable`.

## Run it

The Mac needs the Xcode command-line tools (`swiftc`), Apple's Japanese input
source enabled, and Accessibility permission already granted to the terminal
— the walk reads that without prompting and stops if it is missing. Keys go
to the browser window it opens, so leave the desk while it runs.

```bash
pnpm build
export DATABASE_URL=postgresql://matchwire:matchwire@127.0.0.1:5433/matchwire
export WEB_E2E_PORT=$(node scripts/dev-ports.mjs web)
export MW_E2E_WEB_SERVER=prod
pnpm --filter @matchwire/web-e2e db:prepare
cd apps/web-e2e

# Without keys or a window: each scene's page opens and the field is found.
IME_DRY=1 pnpm exec playwright test --config real-ime/playwright.real-ime.config.ts

# Chrome for Testing, every scene three times.
IME_LABEL=walk pnpm exec playwright test --config real-ime/playwright.real-ime.config.ts

# Firefox.
IME_SCENES=main,ni,space,enter IME_LABEL=walk node --experimental-strip-types real-ime/firefox.ts
```

`IME_SCENES` picks scenes (all four for Chrome, `main` for Firefox by
default), `IME_RUNS` the runs per scene (3), `IME_LABEL` the name of the
records under `.runs/`, `IME_FIREFOX` the Firefox binary.

With Apple Japanese input and Live Conversion on, Chrome for Testing 149
and Firefox 157 each passed three runs of each scene. Only Chrome exercised
the app. Neither browser delivered an unmarked Escape within 100ms of
composition ending that required suppression. These runs predate the
three-way foreground check. Two later attempts stopped before sending keys.

Safari, Google Japanese Input, ATOK, Windows, Live Conversion off and the
development server were outside this measurement.
