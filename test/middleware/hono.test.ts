import { describe, expect, it } from "vitest";
import { resolveConfig } from "../../src/config.js";
import { type HonoContext, type OpenTraceInternals, createHonoMiddleware } from "../../src/middleware/hono.js";
import { materialize } from "../../src/payload-builder.js";
import type { DeferredRequest } from "../../src/types.js";

function mockInternals(
  overrides: Partial<OpenTraceInternals> = {},
): OpenTraceInternals & { enqueued: DeferredRequest[] } {
  const enqueued: DeferredRequest[] = [];
  return {
    enabled: () => true,
    config: () => ({ ignorePaths: [], requestSummary: false, timeline: false, timelineMaxEvents: 0 }),
    enqueue: (e) => enqueued.push(e as DeferredRequest),
    sample: () => true,
    recordSampledOut: () => {},
    ...overrides,
    enqueued,
  };
}

function fakeCtx(status = 200): HonoContext {
  return {
    req: {
      method: "GET",
      path: "/api/things",
      header: () => undefined,
      raw: {} as Request,
    },
    res: { status },
  };
}

const cfg = resolveConfig({ endpoint: "http://x", apiKey: "k", service: "hono-test" });

describe("Hono middleware", () => {
  it("classifies a 500 response as error (reads c.res.status, not c.status)", async () => {
    const internals = mockInternals();
    const mw = createHonoMiddleware(internals);
    const c = fakeCtx(200);

    // The downstream handler sets the response status to 500.
    await mw(c, async () => {
      c.res.status = 500;
    });

    expect(internals.enqueued).toHaveLength(1);
    const entry = internals.enqueued[0];
    expect(entry.status).toBe(500);
    const payload = materialize(entry, cfg);
    expect(payload.level).toBe("error");
  });

  it("still records the request and re-raises when the handler throws", async () => {
    const internals = mockInternals();
    const mw = createHonoMiddleware(internals);
    const c = fakeCtx(200);
    const boom = new Error("handler exploded");

    await expect(
      mw(c, async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);

    expect(internals.enqueued).toHaveLength(1);
    const entry = internals.enqueued[0];
    expect(entry.status).toBe(500);
    expect(entry.error?.message).toBe("handler exploded");
    const payload = materialize(entry, cfg);
    expect(payload.level).toBe("error");
  });

  it("passes the request to the custom sampler", async () => {
    let sampledReq: unknown;
    const internals = mockInternals({
      sample: (req) => {
        sampledReq = req;
        return true;
      },
    });
    const mw = createHonoMiddleware(internals);
    const c = fakeCtx(200);

    await mw(c, async () => {});

    expect(sampledReq).toBe(c.req);
  });
});
