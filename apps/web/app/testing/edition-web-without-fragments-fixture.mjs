// A fake EE web module that exports `routes` and `catalogs` and no
// `fragments`: the build refuses it rather than read the missing export as
// "no fragment to add" (vite.config.test.ts). Plain .mjs for the same reason
// as edition-web-routes-fixture.mjs.
export const routes = [];

export const catalogs = [];

export const navItems = [];

export const tabs = [];

export const styleSources = [];
