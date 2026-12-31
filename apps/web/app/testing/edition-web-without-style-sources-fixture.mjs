// A fake EE web module that exports `routes`, `catalogs`, `fragments` and
// `navItems` and no `styleSources`: the build refuses it rather than read the
// missing export as "no directory to add" (vite.config.test.ts). Plain .mjs
// for the same reason as edition-web-routes-fixture.mjs.
export const routes = [];

export const catalogs = [];

export const fragments = [];

export const navItems = [];

export const tabs = [];
