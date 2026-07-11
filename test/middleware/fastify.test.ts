import { afterEach, describe, expect, it } from "vitest";
import { asyncLocalStorage, createRequestContext, getContext } from "../../src/context.js";
import {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  type OpenTraceInternals,
  createFastifyPlugin,
} from "../../src/middleware/fastify.js";
import type { DeferredRequest } from "../../src/types.js";

// Fastify itself is not a dependency here, so we drive the plugin through its
// hook interface exactly the way Fastify would: onRequest runs first and its
// `done` continuation runs the rest of the request lifecycle; onResponse runs
// after the handler completes.

interface Hooks {
  onRequest: ((req: FastifyRequest, reply: FastifyReply, done: (err?: Error) => void) => void)[];
  onResponse: ((req: FastifyRequest, reply: FastifyReply, done: (err?: Error) => void) => void)[];
}

async function registerPlugin(internals: OpenTraceInternals): Promise<Hooks> {
  const hooks: Hooks = { onRequest: [], onResponse: [] };
  const fastify: FastifyInstance = {
    // biome-ignore lint/suspicious/noExplicitAny: test double for the addHook overloads
    addHook(name: any, handler: any) {
      hooks[name as keyof Hooks].push(handler);
    },
  };
  await new Promise<void>((resolve) => createFastifyPlugin(internals)(fastify, {}, () => resolve()));
  return hooks;
}

function mockInternals(): OpenTraceInternals & { enqueued: DeferredRequest[] } {
  const enqueued: DeferredRequest[] = [];
  return {
    enabled: () => true,
    config: () => ({ ignorePaths: [], requestSummary: false, timeline: false, timelineMaxEvents: 0 }),
    enqueue: (e) => enqueued.push(e as DeferredRequest),
    sample: () => true,
    recordSampledOut: () => {},
    enqueued,
  };
}

function fakeReq(url: string, requestId: string): FastifyRequest {
  return { method: "GET", url, headers: { "x-request-id": requestId }, raw: {} };
}

describe("Fastify plugin", () => {
  afterEach(() => {
    // ensure no leaked ALS context between tests
    expect(getContext()).toBeUndefined();
  });

  it("does not bleed request context across requests on a shared (keep-alive) connection", async () => {
    const internals = mockInternals();
    const hooks = await registerPlugin(internals);
    const onRequest = hooks.onRequest[0];
    const onResponse = hooks.onResponse[0];

    const seen: Record<string, string | undefined> = {};

    async function handle(req: FastifyRequest, label: string): Promise<void> {
      const reply: FastifyReply = { statusCode: 200 };
      // onRequest -> its `done` runs the handler, mirroring Fastify's lifecycle.
      await new Promise<void>((resolve) => {
        onRequest(req, reply, () => {
          void (async () => {
            await new Promise((r) => setImmediate(r));
            seen[`${label}-handler`] = getContext()?.requestId;
            resolve();
          })();
        });
      });
      await new Promise<void>((resolve) => onResponse(req, reply, () => resolve()));
    }

    // A single keep-alive connection context processes two requests in sequence.
    await asyncLocalStorage.run(createRequestContext({ requestId: "connection" }), async () => {
      await handle(fakeReq("/a", "req-A"), "A");
      // Between requests, on the SAME connection context, the store must be the
      // connection's — NOT request A's. With enterWith() it leaked as "req-A".
      seen.between = getContext()?.requestId;
      await handle(fakeReq("/b", "req-B"), "B");
    });

    expect(seen["A-handler"]).toBe("req-A");
    expect(seen["B-handler"]).toBe("req-B");
    expect(seen.between).toBe("connection");
    expect(internals.enqueued.map((e) => e.requestId)).toEqual(["req-A", "req-B"]);
  });

  it("makes the request context readable inside the handler", async () => {
    const internals = mockInternals();
    const hooks = await registerPlugin(internals);
    const req = fakeReq("/x", "req-x");
    let insideId: string | undefined;

    await new Promise<void>((resolve) => {
      hooks.onRequest[0](req, { statusCode: 200 }, () => {
        void (async () => {
          await new Promise((r) => setImmediate(r));
          insideId = getContext()?.requestId;
          resolve();
        })();
      });
    });
    await new Promise<void>((resolve) => hooks.onResponse[0](req, { statusCode: 200 }, () => resolve()));

    expect(insideId).toBe("req-x");
    expect(internals.enqueued).toHaveLength(1);
    expect(internals.enqueued[0].status).toBe(200);
  });
});
