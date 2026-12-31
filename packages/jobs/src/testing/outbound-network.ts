import dns from "node:dns";
import net from "node:net";
import { vi } from "vitest";

/**
 * Network stand-ins for a test that runs the import's default URL fetch: the
 * platform resolver answers from a table, and every TCP connection the
 * process starts to anywhere but the test database is recorded and refused.
 * Restore both with `vi.restoreAllMocks()`.
 */

/** Make the platform resolver answer every name with these IPv4 addresses. */
export function resolveEveryNameTo(...addresses: string[]): void {
  vi.spyOn(dns, "lookup").mockImplementation(((
    _hostname: string,
    _options: unknown,
    callback: (error: null, answer: Array<{ address: string; family: number }>) => void,
  ) =>
    callback(
      null,
      addresses.map((address) => ({ address, family: 4 })),
    )) as never);
}

/** Record and refuse every TCP connection except to the database at `databaseUrl`. */
export function recordDialsOutside(databaseUrl: string): string[] {
  const dialled: string[] = [];
  const databasePort = new URL(databaseUrl).port || "5432";
  const connect = net.Socket.prototype.connect as (...args: unknown[]) => net.Socket;
  vi.spyOn(net.Socket.prototype, "connect").mockImplementation(function (
    this: net.Socket,
    ...args: unknown[]
  ) {
    const holder = Array.isArray(args[0]) ? (args[0] as unknown[]) : args;
    const first = holder[0];
    const target =
      first !== null && typeof first === "object"
        ? (first as { host?: unknown; port?: unknown; path?: unknown })
        : { port: first, host: holder[1] };
    if (typeof target.path === "string" || String(target.port) === databasePort) {
      return connect.apply(this, args);
    }
    dialled.push(`${String(target.host)}:${String(target.port)}`);
    const refused = Object.assign(new Error("refused by the test"), { code: "ECONNREFUSED" });
    process.nextTick(() => this.destroy(refused));
    return this;
  } as never);
  return dialled;
}
