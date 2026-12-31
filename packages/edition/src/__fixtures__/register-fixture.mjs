// Loader-success fixture: a stand-in for a separately BUILT EE module (the
// loader test points MW_EE_MODULE at this file's URL and performs a real
// dynamic import). It deliberately imports nothing and hand-derives the
// metadata slot from the public Symbol.for contract — mirroring a separately
// bundled EE copy, where slot identity is the symbol key, never object
// identity (see ../slots/slot.ts; the loader test reads this registration back
// through the public slot, so the two keys must be equal).
// Plain .mjs on purpose (deliberate carve-out from AGENTS' no-new-plain-JS
// rule): it must survive a real, untransformed dynamic import() of a file://
// URL, outside the TS build graph.
export const metadata = { name: "@matchwire/register-fixture", version: "9.9.9" };

export function register(registry) {
  registry.register(
    { id: "edition-metadata", key: Symbol.for("matchwire.edition.slot:edition-metadata") },
    metadata,
  );
}
