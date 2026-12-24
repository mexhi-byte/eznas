/**
 * Lets `node --experimental-transform-types` run the server straight from source.
 *
 * The sources import each other as "./store.js", which is what the compiled
 * output needs and what TypeScript checks against. Node's type stripping runs
 * the .ts file as it is and does not go looking for "./store.ts" when it is
 * asked for "./store.js", so `npm run dev:server` stopped at the first import.
 * This is the missing step and nothing more: a relative ".js" that does not
 * exist, next to a ".ts" that does, resolves to the ".ts".
 *
 * Used by dev:server and mock only. The built console (`npm start`, the image)
 * runs compiled JavaScript and never loads this.
 */
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith("file:") && /^\.{1,2}\//.test(specifier) && specifier.endsWith(".js")) {
      const asTs = new URL(`${specifier.slice(0, -3)}.ts`, context.parentURL);
      if (!existsSync(new URL(specifier, context.parentURL)) && existsSync(fileURLToPath(asTs))) {
        return nextResolve(asTs.href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});
