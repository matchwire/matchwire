# 0002 — Toolchain baseline

Status: Accepted (2026-06-23, revised 2026-07-20)

Foundational tooling for the TypeScript-first monorepo (see 0001). This ADR
records the intent behind each choice — including the alternative considered —
so the rationale stands on its own, independent of any external issue tracker.

## Decision

| Concern               | Choice                            | Alternative considered  |
| --------------------- | --------------------------------- | ----------------------- |
| Package manager       | pnpm (Corepack-pinned)            | npm, Yarn, Bun          |
| Toolchain versions    | mise (`mise.toml`, single source) | asdf, Nix flakes        |
| Monorepo              | Turborepo + pnpm workspaces       | Nx, Bazel               |
| App framework / build | React Router 7 (Vite)             | Next.js, TanStack Start |
| Library bundling      | tsup (esbuild)                    | tsdown, raw tsc         |
| Lint / format         | Biome (lint + format, one tool)   | ESLint + Prettier, oxc  |
| Type-check            | tsc --noEmit (strict)             | —                       |
| Node                  | >=22 (CI on Node 22)              | —                       |
| Python (Stage 2 only) | >=3.12, uv, Ruff, mypy + pyright  | Poetry, Hatch           |

## Rationale

- **pnpm** — fastest in real-world OSS, strict dependency isolation, a
  content-addressed store. Pinned via `packageManager` + Corepack for
  reproducibility. npm/Yarn are slower and looser; Bun's workspace story is still
  maturing.
- **mise** — a committed `mise.toml` is the single source of truth for Node and
  pnpm versions, so an AI agent's local toolchain matches CI exactly. CI installs
  it via `jdx/mise-action`; agents run `mise install`. `packageManager` + `engines`
  stay for ecosystem compatibility, but `mise.toml` is canonical. Full version-
  pinning rationale (asdf / Nix alternatives) in ADR-0044.
- **Turborepo** — lightweight task orchestration with caching and affected-only
  runs, matching our reference stacks (the AI SDK, Mastra). Nx and Bazel are more
  powerful but heavier than a solo project warrants.
- **React Router 7** — the product is a candidate- and company-facing, streaming,
  AI-mediated UI. React Router 7 (Vite) + the AI SDK unify the UI and the data API
  (loaders/actions) in one container-portable runtime, with stable middleware for
  per-request context (see 0001).
- **tsup** — minimal-config esbuild bundler emitting ESM + type declarations;
  the standard for libraries in our reference repos.
- **Biome** — one fast Rust tool for both lint and format, replacing the
  ESLint + Prettier pair. The active AI-native OSS cohort has largely moved
  lint/format to single Rust tools (oxc: AI SDK, LangChain.js; Biome: n8n, Cal.com,
  Documenso), and we use only non-type-aware lint rules, so nothing needs ESLint's
  plugin depth. Biome collapses five lint/format dependencies and two config files
  into one `biome.json`. The AGPL EE-import boundary (ADR-0037) is enforced with
  Biome's `noRestrictedImports` (bare specifier + `@matchwire/ee/**` subpaths);
  React hooks rules use `useHookAtTopLevel` / `useExhaustiveDependencies`;
  `recommended` is the baseline with `noNonNullAssertion` off. Chosen over oxc for
  now because oxc's formatter (oxfmt) is still alpha and we gate on formatting;
  revisit once oxfmt is stable. Biome does not format Markdown or YAML yet, so those
  stay tidy by hand; CSS is covered via the `tailwindDirectives` parser option.
- **tsc (strict)** — the source of type truth. Biome does not type-check, so
  type-checking stays on tsc.
- **Python deferred to Stage 2** — kept out of the MVP to concentrate the solo +
  AI-agent context in a single language (0001). When added it gets its own uv
  workspace and CI lane; `>=3.12` follows SPEC 0 for modern syntax and stdlib.
