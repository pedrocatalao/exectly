// Loaded before the tests (node --import): the Worker's code imports `cloudflare:workers`, which only
// exists on Cloudflare. Here it is a small stand-in, enough for the modules to load.

import { registerHooks } from 'node:module';

const stub = new URL('./cloudflare-workers.ts', import.meta.url).href;

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'cloudflare:workers') return { url: stub, shortCircuit: true };
    return next(specifier, context);
  },
});
