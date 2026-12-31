import { defineConfig } from "vitest/config";
import { unitLaneDefaults } from "../../vitest.base";

// Unit tests only — no database, and nothing leaves the machine: the engine's
// fetches are the injected FetchLike seam (fixtures sign real keys in-memory),
// and the guarded fetch's tests carry every connection to a TLS server they
// start on loopback.
export default defineConfig({
  test: { ...unitLaneDefaults },
});
