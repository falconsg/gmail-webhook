/** Stand-in for the `cloudflare:workers` runtime module when running in Node. */
export class WorkerEntrypoint<Env = unknown> {
  constructor(
    protected ctx: unknown,
    protected env: Env,
  ) {}
}
export class DurableObject<Env = unknown> extends WorkerEntrypoint<Env> {}
