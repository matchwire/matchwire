/**
 * The dev server port from `MW_WEB_PORT` (injected by `just dev`), 5173 when
 * unset. A set-but-malformed value throws instead of falling back: vite would
 * otherwise quietly bind 5173 while a sibling dev server that honours `PORT`
 * takes the intended web port, and the mix-up only shows as the wrong app on
 * the wrong origin. An ANSI-coloured port string from a FORCE_COLOR
 * environment was exactly such a value.
 */
export function devPort(raw: string | undefined): number {
  if (raw === undefined) return 5173;
  const port = Number(raw);
  if (!/^\d+$/.test(raw) || port < 1 || port > 65_535) {
    throw new Error(`MW_WEB_PORT must be a decimal port in 1-65535, got ${JSON.stringify(raw)}`);
  }
  return port;
}
