# Toolchain and dependencies

- Take Node and pnpm from the pins in `mise.toml` (`mise install`) and in
  `packageManager` (Corepack), so that local work, agents and CI run one
  toolchain (ADR-0002).
- Never pin a pnpm release that is known to need more memory to resolve
  dependencies: the pin also has to run in the memory that hosted Renovate
  has. Read a pnpm bump's release notes for memory behaviour before you judge
  it (ADR-0221).
- Add a shared dependency version to the catalog in `pnpm-workspace.yaml` and
  reference it as `catalog:`, never as a range in one package: the catalog is
  strict, so that one place states each shared version (ADR-0059).
