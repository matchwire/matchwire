import dns from "node:dns";
import net from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { defaultFetch } from "./fetch";

/**
 * The engine's default seam, not replaced: the name is answered from a table
 * and every connection the process starts is recorded and refused, so nothing
 * leaves the machine.
 */

afterEach(() => {
  vi.restoreAllMocks();
});

it("checks what an issuer's name resolves to, and starts no connection when an address is refused", async () => {
  const lookups: string[] = [];
  vi.spyOn(dns, "lookup").mockImplementation(((
    hostname: string,
    _options: unknown,
    callback: (error: null, addresses: { address: string; family: number }[]) => void,
  ) => {
    lookups.push(hostname);
    callback(null, [{ address: "10.0.0.7", family: 4 }]);
  }) as never);
  const dialled: unknown[] = [];
  vi.spyOn(net.Socket.prototype, "connect").mockImplementation(function (
    this: net.Socket,
    ...args: unknown[]
  ) {
    dialled.push(args[0]);
    process.nextTick(() => this.destroy(new Error("refused by the test")));
    return this;
  } as never);

  await expect(
    defaultFetch("https://issuer.example.test/.well-known/jwks.json"),
  ).rejects.toMatchObject({ name: "UrlGuardError", reason: "private_address" });
  expect(lookups).toEqual(["issuer.example.test"]);
  expect(dialled).toEqual([]);
});
