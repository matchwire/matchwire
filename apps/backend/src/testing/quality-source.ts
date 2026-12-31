import { registerHooks } from "node:module";

/**
 * Preloaded in the product processes a quality world owns, in the place of `tsx`: Node strips
 * the types itself, and this hook adds the one thing it leaves out, the extension of a relative
 * import between two source files. `tsx` puts its loader behind every module the product
 * loads, dependencies included, and that is two fifths of the CPU time of a start. The backend
 * integration lane makes over a hundred starts, each inside a test's time limit (ADR-0056).
 * Syntax that Node cannot strip fails the start. The CLIs and the workers of these tests, and the
 * web server of a browser world, still start through `tsx`.
 */
registerHooks({
  resolve(specifier, context, next) {
    const isSourceImport =
      /^\.\.?\//.test(specifier) &&
      !/\.(?:[cm]?[jt]s|json)$/.test(specifier) &&
      !context.parentURL?.includes("/node_modules/");
    return next(isSourceImport ? `${specifier}.ts` : specifier, context);
  },
});
