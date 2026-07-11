import http from "node:http";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { asyncLocalStorage, createRequestContext } from "../../src/context.js";
import { installHttpTracking, uninstallHttpTracking } from "../../src/instrumentation/http-outbound.js";
import { RequestCollector } from "../../src/request-collector.js";

let targetServer: Server;
let targetPort: number;

beforeEach(async () => {
  targetServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        method: req.method,
        traceId: req.headers["x-trace-id"],
        requestId: req.headers["x-request-id"],
        traceparent: req.headers.traceparent,
      }),
    );
  });
  await new Promise<void>((r) => targetServer.listen(0, r));
  targetPort = (targetServer.address() as { port: number }).port;
});

afterEach(async () => {
  uninstallHttpTracking();
  await new Promise<void>((r, j) => targetServer.close((e) => (e ? j(e) : r())));
});

function makeRequest(path = "/"): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    // Use http.request (the module property) so our patch is visible
    const req = http.request({ hostname: "127.0.0.1", port: targetPort, path }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        resolve({
          status: res.statusCode ?? 0,
          body: JSON.parse(Buffer.concat(chunks).toString()),
        });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

describe("HTTP outbound tracking", () => {
  it("injects trace headers into outgoing requests", async () => {
    installHttpTracking("http://opentrace.example.com");

    const store = createRequestContext({
      traceId: "a".repeat(32),
      spanId: "b".repeat(16),
      requestId: "req-123",
    });

    const result = await asyncLocalStorage.run(store, () => makeRequest("/api/data"));

    expect(result.body.traceId).toBe("a".repeat(32));
    expect(result.body.requestId).toBe("req-123");
    expect(result.body.traceparent).toContain("a".repeat(32));
  });

  it("records HTTP call in request collector", async () => {
    installHttpTracking("http://opentrace.example.com");

    const collector = new RequestCollector(performance.now());
    const store = createRequestContext({
      traceId: "a".repeat(32),
      spanId: "b".repeat(16),
      collector,
    });

    await asyncLocalStorage.run(store, () => makeRequest("/api/users"));

    const summary = collector.summary();
    expect(summary.httpCount).toBe(1);
    expect(summary.httpTotalMs).toBeGreaterThan(0);
    expect(summary.httpSlowestHost).toBe("127.0.0.1");
  });

  it("works without AsyncLocalStorage context", async () => {
    installHttpTracking("http://opentrace.example.com");

    const result = await makeRequest("/");
    expect(result.status).toBe(200);
    expect(result.body.traceId).toBeUndefined();
  });

  it("skips tracking OpenTrace own requests", async () => {
    installHttpTracking(`http://127.0.0.1:${targetPort}`);

    const collector = new RequestCollector(performance.now());
    const store = createRequestContext({ collector });

    await asyncLocalStorage.run(store, () => makeRequest("/api/logs"));

    expect(collector.summary().httpCount).toBe(0);
  });

  it("restores original methods on uninstall", () => {
    const original = http.request;
    installHttpTracking("http://opentrace.example.com");
    // After install, http.request should be patched
    expect(http.request).not.toBe(original);

    uninstallHttpTracking();
    expect(http.request).toBe(original);
  });

  it("restores http.get on uninstall", () => {
    const original = http.get;
    installHttpTracking("http://opentrace.example.com");
    expect(http.get).not.toBe(original);
    uninstallHttpTracking();
    expect(http.get).toBe(original);
  });

  function drain(req: http.ClientRequest): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      req.on("response", (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve(JSON.parse(Buffer.concat(chunks).toString())));
      });
      req.on("error", reject);
    });
  }

  it("handles the request(url, options, cb) overload — correct method and trace headers", async () => {
    installHttpTracking("http://opentrace.example.com");
    const collector = new RequestCollector(performance.now());
    const store = createRequestContext({
      traceId: "a".repeat(32),
      spanId: "b".repeat(16),
      requestId: "req-1",
      collector,
    });

    const result = await asyncLocalStorage.run(store, () => {
      const req = http.request(`http://127.0.0.1:${targetPort}/x`, { method: "POST" });
      const p = drain(req);
      req.end();
      return p;
    });

    expect(result.method).toBe("POST");
    expect(result.traceId).toBe("a".repeat(32));
    expect(result.requestId).toBe("req-1");
    expect(collector.summary().httpCount).toBe(1);
  });

  it("handles the request(url, cb) overload without dropping trace headers", async () => {
    installHttpTracking("http://opentrace.example.com");
    const store = createRequestContext({
      traceId: "c".repeat(32),
      spanId: "d".repeat(16),
      requestId: "req-2",
    });

    const result = await asyncLocalStorage.run(store, () => {
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const req = http.request(`http://127.0.0.1:${targetPort}/y`, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => resolve(JSON.parse(Buffer.concat(chunks).toString())));
        });
        req.on("error", reject);
        req.end();
      });
    });

    expect(result.requestId).toBe("req-2");
    expect(result.traceId).toBe("c".repeat(32));
  });

  it("patches http.get and injects trace headers", async () => {
    installHttpTracking("http://opentrace.example.com");
    const collector = new RequestCollector(performance.now());
    const store = createRequestContext({
      traceId: "a".repeat(32),
      spanId: "b".repeat(16),
      requestId: "req-get",
      collector,
    });

    const result = await asyncLocalStorage.run(store, () => {
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const req = http.get(`http://127.0.0.1:${targetPort}/g`, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => resolve(JSON.parse(Buffer.concat(chunks).toString())));
        });
        req.on("error", reject);
      });
    });

    expect(result.traceId).toBe("a".repeat(32));
    expect(result.requestId).toBe("req-get");
    expect(collector.summary().httpCount).toBe(1);
  });

  it("does not blind other services on the same host but a different port", async () => {
    // Own endpoint shares the host (127.0.0.1) but uses a DIFFERENT port.
    installHttpTracking(`http://127.0.0.1:${targetPort + 1}`);
    const collector = new RequestCollector(performance.now());
    const store = createRequestContext({ collector });

    await asyncLocalStorage.run(store, () => makeRequest("/api"));

    // Host matches but port differs -> NOT our own endpoint -> still tracked.
    expect(collector.summary().httpCount).toBe(1);
  });

  it("still records outbound errors while preserving the app's own error handler", async () => {
    installHttpTracking("http://opentrace.example.com");
    const collector = new RequestCollector(performance.now());
    const store = createRequestContext({ collector });

    const appErr = await asyncLocalStorage.run(store, () => {
      return new Promise<Error>((resolve) => {
        // Port 1 is closed -> ECONNREFUSED. App attaches its OWN error handler.
        const req = http.request({ hostname: "127.0.0.1", port: 1, path: "/" });
        req.on("error", (e) => resolve(e as Error));
        req.end();
      });
    });

    expect(appErr).toBeInstanceOf(Error);
    // We observed/recorded the failed call without suppressing the app's handler.
    expect(collector.summary().httpCount).toBe(1);
  });

  it("re-throws outbound errors when the app registered no error handler (does not swallow)", async () => {
    installHttpTracking("http://opentrace.example.com");
    const store = createRequestContext({ collector: new RequestCollector(performance.now()) });

    const caught = await asyncLocalStorage.run(store, () => {
      return new Promise<Error>((resolve, reject) => {
        // Temporarily own uncaughtException so the re-throw can't kill the runner.
        const prev = process.listeners("uncaughtException");
        process.removeAllListeners("uncaughtException");
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error("expected an uncaughtException from the re-thrown error"));
        }, 2000);
        function cleanup() {
          clearTimeout(timer);
          process.removeListener("uncaughtException", onUncaught);
          for (const l of prev) process.on("uncaughtException", l as (err: Error) => void);
        }
        function onUncaught(err: Error) {
          cleanup();
          resolve(err);
        }
        process.on("uncaughtException", onUncaught);

        // No app 'error' handler -> our listener is the sole one -> must re-throw.
        const req = http.request({ hostname: "127.0.0.1", port: 1, path: "/" });
        req.end();
      });
    });

    expect(caught).toBeInstanceOf(Error);
  });
});
