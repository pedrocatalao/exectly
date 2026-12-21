// Loaded before the tests (node --import): the Worker's code imports `cloudflare:workers` and
// `cloudflare:email`, which only exist on Cloudflare. Here each is a small stand-in, enough for the modules to load.

import { registerHooks } from 'node:module';

const stub = new URL('./cloudflare-workers.ts', import.meta.url).href;
const emailStub = new URL('./cloudflare-email.ts', import.meta.url).href;

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'cloudflare:workers') return { url: stub, shortCircuit: true };
    if (specifier === 'cloudflare:email') return { url: emailStub, shortCircuit: true };
    return next(specifier, context);
  },
});
