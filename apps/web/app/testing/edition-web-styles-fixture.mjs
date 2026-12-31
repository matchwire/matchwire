// A fake EE web module that adds one directory to the Tailwind walk: the one
// MW_TEST_EE_STYLE_SOURCE names. A directory of the app itself is refused —
// the walk already has it — and the app commits none outside itself, so the
// test that names this module makes the directory and names it in that
// variable (vite.config.test.ts). Plain .mjs for the same reason as
// edition-web-routes-fixture.mjs.
const directory = process.env.MW_TEST_EE_STYLE_SOURCE;

if (directory === undefined || directory === "") {
  throw new Error("edition-web-styles-fixture.mjs is named without MW_TEST_EE_STYLE_SOURCE");
}

export const routes = [];

export const catalogs = [];

export const fragments = [];

export const navItems = [];

export const tabs = [];

export const styleSources = [directory];
