// A fake EE web module that exports `routes`, `catalogs` and `fragments` and
// no `navItems`: the build refuses it rather than read the missing export as
// "no item to add" (vite.config.test.ts). Plain .mjs for the same reason as
// edition-web-routes-fixture.mjs.
export const routes = [];

export const catalogs = [];

export const fragments = [];

export const styleSources = [];
