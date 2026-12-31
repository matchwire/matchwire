import { defineConfig } from "vitest/config";
import { unitLaneDefaults } from "../../vitest.base";

// Unit lane — scope is the vitest default; only the shared floor is pinned.
export default defineConfig({
  test: { ...unitLaneDefaults },
});
