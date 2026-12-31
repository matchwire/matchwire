import { createRegistryHandle, type EditionRegistry } from "./registry";
import { type EditionMetadata, editionMetadataSlot } from "./slots";
import { createHostServices, type HostServices } from "./slots/host";
import { type EditionState, editionState } from "./state";

/** Env surface the loader reads — injectable for tests; defaults to `process.env`. */
export interface LoadEditionEnv {
  MW_EE_MODULE?: string;
}

export interface LoadEditionOptions {
  /** Defaults to `process.env`. */
  env?: LoadEditionEnv;
  /**
   * Import seam, defaulting to a real dynamic `import()`. Tests inject a spy
   * to pin that a community boot performs NO import at all.
   */
  importModule?: (specifier: string) => Promise<unknown>;
  /**
   * What the EE module's `register` receives as its second argument, passed
   * through as the same object. A boot site whose process initialized an
   * error-tracking SDK passes `createHostServices(thatSdk)`; the default
   * reports to standard error only. Never touched on a community boot.
   */
  host?: HostServices;
}

/**
 * The EE loading contract: the function a module named by `MW_EE_MODULE`
 * exports as `register`. It registers through `registry` and keeps `host` for
 * whatever it registered to report through. A module that declares only the
 * first parameter is still a valid one.
 */
export type EditionRegister = (
  registry: EditionRegistry,
  host: HostServices,
) => void | Promise<void>;

function defaultImportModule(specifier: string): Promise<unknown> {
  return import(/* @vite-ignore */ specifier);
}

/**
 * Resolve the edition once per process (docs/decisions/0037):
 *
 * - `MW_EE_MODULE` unset/empty → edition `"community"`; no `import()` is
 *   attempted at all (unset env degrades gracefully, per `.env.example`).
 * - `MW_EE_MODULE` set → its value is dynamic-imported **verbatim** (no EE
 *   specifier literal ever appears in core source; env is the operator's trust
 *   boundary, `DATABASE_URL`-equivalent) and the module's exported
 *   `register(registry, host)` runs. Registering edition metadata flips the
 *   edition to `"ee"`. `host` is `options.host`, or services that report to
 *   standard error when the boot site passed none.
 * - A configured module that cannot be imported, lacks the `register` export,
 *   throws, or registers no metadata **fails the boot** — a broken EE
 *   configuration is a deployment mistake, never a silent community fallback.
 *
 * Idempotent: the first call wins and later calls await the same promise, so
 * dev-time module re-evaluation cannot double-register. A later call's options
 * are dropped whole — its `host` reaches no one, exactly as its
 * `importModule` is never called. The host is not kept in the edition state:
 * the module holds it, the core never reads it back.
 */
export async function loadEdition(options: LoadEditionOptions = {}): Promise<void> {
  const state = editionState();
  if (state.loadPromise === undefined) {
    state.loadPromise = performLoad(state, options);
  }
  return state.loadPromise;
}

function isMalformedEditionMetadata(metadata: Partial<EditionMetadata> | null | undefined) {
  return (
    metadata === undefined ||
    metadata === null ||
    typeof metadata.name !== "string" ||
    metadata.name === "" ||
    typeof metadata.version !== "string" ||
    metadata.version === ""
  );
}

async function performLoad(state: EditionState, options: LoadEditionOptions): Promise<void> {
  const env = options.env ?? process.env;
  const specifier = env.MW_EE_MODULE;
  if (specifier === undefined || specifier === "") {
    state.edition = "community";
    return;
  }

  const importModule = options.importModule ?? defaultImportModule;
  let moduleNamespace: unknown;
  try {
    moduleNamespace = await importModule(specifier);
  } catch (error) {
    throw new Error(
      `MW_EE_MODULE is set but its module could not be imported (specifier: "${specifier}"). ` +
        "Fix the specifier or unset MW_EE_MODULE for a community boot — a configured EE " +
        "module is never silently skipped. See docs/decisions/0037.",
      { cause: error },
    );
  }

  const register = (moduleNamespace as { register?: unknown }).register;
  if (typeof register !== "function") {
    throw new Error(
      `The module MW_EE_MODULE points at ("${specifier}") does not export a ` +
        "register(registry, host) function — that export is the EE loading contract " +
        "(docs/decisions/0037).",
    );
  }

  const registry = createRegistryHandle(state);
  const host = options.host ?? createHostServices();
  try {
    await (register as EditionRegister)(registry, host);
  } catch (error) {
    throw new Error(
      `The EE module "${specifier}" threw while registering — register(registry, host) must ` +
        "complete for the boot to proceed. See docs/decisions/0037.",
      { cause: error },
    );
  }

  if (!state.extensions.has(editionMetadataSlot.key)) {
    throw new Error(
      `The EE module "${specifier}" completed register(registry, host) without registering ` +
        "edition metadata (editionMetadataSlot) — that registration is the EE loading " +
        'contract and what flips the edition to "ee" (docs/decisions/0037).',
    );
  }
  // A dynamically imported module is a runtime boundary: check the shape before
  // the edition flips, so the boot log can never print `undefined vundefined`.
  const metadata = state.extensions.get(editionMetadataSlot.key) as
    | Partial<EditionMetadata>
    | undefined
    | null;
  if (isMalformedEditionMetadata(metadata)) {
    throw new Error(
      `The EE module "${specifier}" registered malformed edition metadata — name and ` +
        "version must be non-empty strings (docs/decisions/0037).",
    );
  }
  state.edition = "ee";
}
