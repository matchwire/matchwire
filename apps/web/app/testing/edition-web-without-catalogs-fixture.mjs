// A fake EE web module that exports `routes` and no `catalogs`: the build
// refuses it rather than read the missing export as "no copy to add"
// (vite.config.test.ts). Plain .mjs for the same reason as
// edition-web-routes-fixture.mjs.
export const routes = [];

export const fragments = [];

export const navItems = [];

export const tabs = [];

export const styleSources = [];
