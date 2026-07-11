import http from "node:http";
import https from "node:https";
import { getContext } from "../context.js";
import { buildTraceparent } from "../trace-context.js";

// NOTE (known gap): global `fetch`/undici is NOT instrumented here. Node's fetch
// does not route through http.request, so trace headers are not injected into
// fetch() calls and they are not recorded in the request summary. Instrumenting
// undici would require patching the undici dispatcher; left as a follow-up.

let installed = false;
let originalHttpRequest: typeof http.request | null = null;
let originalHttpsRequest: typeof https.request | null = null;
let originalHttpGet: typeof http.get | null = null;
let originalHttpsGet: typeof https.get | null = null;

// Own endpoint parsed once at install (avoids allocating a URL per request and
// lets us match on host + port rather than host alone).
let ownHost = "";
let ownPort = "";

export function installHttpTracking(endpoint: string): void {
  if (installed) return;
  installed = true;

  try {
    const u = new URL(endpoint);
    ownHost = u.hostname;
    ownPort = u.port || (u.protocol === "https:" ? "443" : "80");
  } catch {
    ownHost = "";
    ownPort = "";
  }

  originalHttpRequest = http.request;
  originalHttpsRequest = https.request;
  originalHttpGet = http.get;
  originalHttpsGet = https.get;

  // biome-ignore lint/suspicious/noExplicitAny: must match Node.js overloaded http.request signature
  http.request = function patchedHttpRequest(...args: any[]) {
    // biome-ignore lint/style/noNonNullAssertion: guaranteed non-null after installHttpTracking sets it
    return wrapRequest(originalHttpRequest!, args);
  } as typeof http.request;

  // biome-ignore lint/suspicious/noExplicitAny: must match Node.js overloaded https.request signature
  https.request = function patchedHttpsRequest(...args: any[]) {
    // biome-ignore lint/style/noNonNullAssertion: guaranteed non-null after installHttpTracking sets it
    return wrapRequest(originalHttpsRequest!, args);
  } as typeof https.request;

  // http.get/https.get call the module's INTERNAL request (not the exported
  // property we patched above), so they must be patched separately.
  // biome-ignore lint/suspicious/noExplicitAny: must match Node.js overloaded http.get signature
  http.get = function patchedHttpGet(...args: any[]) {
    // biome-ignore lint/style/noNonNullAssertion: guaranteed non-null after installHttpTracking sets it
    return wrapRequest(originalHttpGet!, args);
  } as typeof http.get;

  // biome-ignore lint/suspicious/noExplicitAny: must match Node.js overloaded https.get signature
  https.get = function patchedHttpsGet(...args: any[]) {
    // biome-ignore lint/style/noNonNullAssertion: guaranteed non-null after installHttpTracking sets it
    return wrapRequest(originalHttpsGet!, args);
  } as typeof https.get;
}

export function uninstallHttpTracking(): void {
  if (!installed) return;
  installed = false;
  if (originalHttpRequest) http.request = originalHttpRequest;
  if (originalHttpsRequest) https.request = originalHttpsRequest;
  if (originalHttpGet) http.get = originalHttpGet;
  if (originalHttpsGet) https.get = originalHttpsGet;
  originalHttpRequest = null;
  originalHttpsRequest = null;
  originalHttpGet = null;
  originalHttpsGet = null;
  ownHost = "";
  ownPort = "";
}

// biome-ignore lint/suspicious/noExplicitAny: wrapping native overloaded function
function wrapRequest(original: (...args: any[]) => http.ClientRequest, args: any[]): http.ClientRequest {
  const ctx = getContext();

  // Resolve host/port/method across ALL overloads and get a mutable options
  // object we can inject trace headers into (creating one if the caller passed
  // only a url, possibly with a callback).
  const target = resolveRequestTarget(args);

  // Skip tracking OpenTrace's own requests
  if (isOwnRequest(target.host, target.port)) {
    return original.apply(null, args);
  }

  // Inject trace headers if we have context
  if (ctx) {
    const headers: Record<string, string> = {};
    if (ctx.traceId) headers["x-trace-id"] = ctx.traceId;
    if (ctx.requestId) headers["x-request-id"] = ctx.requestId;
    if (ctx.traceId && ctx.spanId) {
      headers.traceparent = buildTraceparent(ctx.traceId, ctx.spanId);
    }
    target.options.headers = { ...target.options.headers, ...headers };
  }

  const start = performance.now();
  const { method, host } = target;

  const req = original.apply(null, args);

  req.on("response", (res: http.IncomingMessage) => {
    const durationMs = performance.now() - start;
    if (ctx?.collector) {
      ctx.collector.recordHttp(method, host, res.statusCode ?? 0, durationMs);
    }
  });

  req.on("error", (err: Error) => {
    const durationMs = performance.now() - start;
    if (ctx?.collector) {
      ctx.collector.recordHttp(method, host, 0, durationMs);
    }
    // Preserve host error semantics: if the application registered no other
    // 'error' listener, Node would have thrown an unhandled 'error'. Re-throw so
    // we merely observe and never silently swallow an error the app would have
    // surfaced. When the app has its own handler (count > 1), just record.
    if (req.listenerCount("error") <= 1) {
      throw err;
    }
  });

  return req;
}

interface RequestTarget {
  host: string;
  port: string;
  method: string;
  // biome-ignore lint/suspicious/noExplicitAny: options carry arbitrary Node.js request fields
  options: Record<string, any>;
}

// biome-ignore lint/suspicious/noExplicitAny: parsing flexible Node.js http.request arguments
function resolveRequestTarget(args: any[]): RequestTarget {
  const first = args[0];

  // Overload: request(options[, cb])
  if (first && typeof first === "object" && !(first instanceof URL)) {
    return {
      host: first.hostname ?? first.host ?? "unknown",
      port: first.port != null ? String(first.port) : "",
      method: first.method ?? "GET",
      options: first,
    };
  }

  // Overloads: request(url[, cb]) and request(url, options[, cb])
  let url: URL | null = null;
  if (typeof first === "string") {
    try {
      url = new URL(first);
    } catch {
      url = null;
    }
  } else if (first instanceof URL) {
    url = first;
  }

  // Locate or create an options object at args[1] so headers can be injected.
  // biome-ignore lint/suspicious/noExplicitAny: options carry arbitrary Node.js request fields
  let options: Record<string, any>;
  const second = args[1];
  if (second && typeof second === "object") {
    options = second;
  } else {
    options = {};
    if (typeof second === "function") {
      // request(url, cb) -> request(url, options, cb)
      args.splice(1, 0, options);
    } else {
      // request(url) / request(url, undefined) -> request(url, options)
      args[1] = options;
    }
  }

  return {
    host: url?.hostname ?? "unknown",
    port: url?.port ?? "",
    method: options.method ?? "GET",
    options,
  };
}

function isOwnRequest(host: string, port: string): boolean {
  if (!ownHost) return false;
  if (host !== ownHost) return false;
  // Only treat as our own when the port also matches (when both are known) so we
  // don't blind other services running on the same host but a different port.
  if (ownPort && port && port !== ownPort) return false;
  return true;
}
