/**
 * The preamble a wire test passes to a probe child as `--import`, before the
 * init under test: every host name under `.test` — a top-level domain reserved
 * for this, which no resolver answers — resolves to 127.0.0.1 inside the
 * child, without a question to the machine's resolver or the network. It lets
 * a test give the SDK a DSN whose host has a shape of its own (an organisation
 * id in its first label) while the envelopes still arrive at the local sink.
 * Its path is `LOCAL_NAMES_PREAMBLE` on the `@matchwire/observability/testing`
 * subpath.
 *
 * `node:net` reads `lookup` off the `node:dns` module at every connection, so
 * replacing the property reaches node:http and fetch alike; the sync below
 * gives the same function to a module that imports `lookup` by name. A name
 * outside `.test` goes to the function that was there.
 */
import dns from "node:dns";
import { syncBuiltinESMExports } from "node:module";

const resolve = dns.lookup;

function lookupLocal(hostname: string, ...rest: unknown[]): unknown {
  if (!hostname.endsWith(".test")) {
    return (resolve as (...args: unknown[]) => unknown)(hostname, ...rest);
  }
  const options = typeof rest[0] === "object" && rest[0] !== null ? rest[0] : {};
  const done = rest.at(-1) as (error: null, address: unknown, family?: number) => void;
  // Asked for every address (the shape a connection that tries each family asks in) or for one.
  process.nextTick(() =>
    (options as { all?: boolean }).all
      ? done(null, [{ address: "127.0.0.1", family: 4 }])
      : done(null, "127.0.0.1", 4),
  );
  return {};
}

dns.lookup = lookupLocal as typeof dns.lookup;
syncBuiltinESMExports();
