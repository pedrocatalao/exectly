// The part of `cloudflare:workers` the Worker's code extends. Durable Objects themselves aren't run in
// these tests: the env gives fakes in their place (see harness.ts).

export class DurableObject<Env = unknown> {
  ctx: unknown;
  env: Env;
  constructor(ctx: unknown, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }
}
