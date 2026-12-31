import { type EditionRegister, loadEdition } from "../loader";
import type { HostServices } from "../slots/host";
import { deleteEditionState } from "../state";

/** What the loader is told it imported. Nothing reads it but the loader's own error sentences. */
const INLINE_SPECIFIER = "test:inline-ee-module";

/**
 * Boot this process as EE from an inline `register`, so a test never passes
 * `importModule` to the loader itself. `register` is what a real EE module
 * exports: it receives the registry and the host services, may be asynchronous,
 * and registers edition metadata itself. `options.host` is handed to it as the
 * same object — pass `recordingHostServices()` to read what it reported; left
 * out, the loader's default applies (standard error only).
 *
 * The edition state is dropped first, so whatever was decided before (a
 * community boot from a setup file, an earlier fake) leaves nothing behind and
 * only this call's registrations are readable afterwards. The boot then goes
 * through the real {@link loadEdition}: there is no second write path, and a
 * `register` that throws, registers no metadata, or registers malformed
 * metadata rejects with the loader's own sentence, exactly as a real module
 * would.
 */
export async function loadInlineEdition(
  register: EditionRegister,
  options: { host?: HostServices } = {},
): Promise<void> {
  deleteEditionState();
  await loadEdition({
    env: { MW_EE_MODULE: INLINE_SPECIFIER },
    importModule: async () => ({ register }),
    host: options.host,
  });
}
