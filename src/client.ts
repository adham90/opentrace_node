import { randomUUID } from "node:crypto";
import { type RequestOptions, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { gzipSync } from "node:zlib";
import { CircuitBreaker } from "./circuit-breaker.js";
import type { ResolvedConfig } from "./config.js";
import { fitPayload, materialize } from "./payload-builder.js";
import { scrub } from "./pii-scrubber.js";
import { Sampler } from "./sampler.js";
import { Stats } from "./stats.js";
import type { DeferredEntry, Payload } from "./types.js";

const MAX_QUEUE_SIZE = 1000;
const MAX_SPLIT_DEPTH = 5;

export class Client {
  readonly stats = new Stats();
  readonly sampler: Sampler;

  private queue: DeferredEntry[] = [];
  // Already-materialized payloads awaiting re-send after a 429. Held verbatim so
  // they are re-sent exactly as first materialized (never re-wrapped/re-materialized).
  private pendingRetry: Payload[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private circuitBreaker: CircuitBreaker;
  private rateLimitUntil = 0;
  private authSuspended = false;
  private running = false;

  constructor(private config: ResolvedConfig) {
    this.circuitBreaker = new CircuitBreaker(config.circuitBreakerThreshold, config.circuitBreakerTimeout);
    this.sampler = new Sampler(config.sampleRate, config.sampler ?? undefined);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => this.flush(), this.config.flushInterval);
    this.timer.unref();
  }

  enqueue(entry: DeferredEntry): void {
    if (!this.running) return;

    if (this.queue.length >= MAX_QUEUE_SIZE) {
      this.stats.droppedQueueFull++;
      this.notifyDrop(1, "queue_full");
      return;
    }

    this.queue.push(entry);
    this.stats.enqueued++;
    this.sampler.adjustBackpressure(this.queue.length, MAX_QUEUE_SIZE);
  }

  async flush(): Promise<void> {
    // Re-send verbatim any payloads buffered from a previous 429, once the
    // rate-limit window has elapsed.
    if (this.pendingRetry.length > 0 && Date.now() >= this.rateLimitUntil) {
      const retry = this.pendingRetry;
      this.pendingRetry = [];
      await this.sendBatch(retry, 0);
    }

    if (this.queue.length === 0) return;

    const batch = this.queue.splice(0, this.config.batchSize);
    if (batch.length === 0) return;

    const payloads = this.materializeBatch(batch);
    if (payloads.length === 0) return;

    await this.sendBatch(payloads, 0);
  }

  async shutdown(timeoutMs = 5000): Promise<void> {
    if (!this.running) return;
    this.running = false;

    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }

    // Flush remaining in batches with a deadline
    const deadline = Date.now() + timeoutMs;
    while ((this.queue.length > 0 || this.pendingRetry.length > 0) && Date.now() < deadline) {
      const before = this.queue.length + this.pendingRetry.length;
      await this.flush();
      // Avoid spinning if a rate-limit window prevents pendingRetry from draining.
      if (this.queue.length + this.pendingRetry.length >= before) break;
    }

    const remaining = this.queue.length + this.pendingRetry.length;
    if (remaining > 0) {
      this.stats.droppedError += remaining;
      this.notifyDrop(remaining, "shutdown_timeout");
      this.queue = [];
      this.pendingRetry = [];
    }
  }

  private notifyDrop(count: number, reason: string): void {
    // onDrop is user-supplied and may run on the host's request path (via enqueue).
    // Never let it throw through to the host application.
    try {
      this.config.onDrop?.(count, reason);
    } catch {
      // swallow — a broken onDrop callback must not break logging or the host
    }
  }

  get queueSize(): number {
    return this.queue.length;
  }

  get isRunning(): boolean {
    return this.running;
  }

  get isHealthy(): boolean {
    return this.circuitBreaker.allowRequest() && !this.authSuspended;
  }

  private materializeBatch(entries: DeferredEntry[]): Payload[] {
    const payloads: Payload[] = [];
    for (const entry of entries) {
      try {
        let payload = materialize(entry, this.config);

        if (this.config.piiScrubbing) {
          payload = scrub(payload, this.config.piiPatterns) as Payload;
        }

        if (this.config.beforeSend) {
          const filtered = this.config.beforeSend(payload as unknown as Record<string, unknown>);
          if (!filtered) {
            this.stats.droppedFiltered++;
            continue;
          }
          payload = filtered as unknown as Payload;
        }

        const fitted = fitPayload(payload, this.config.maxPayloadBytes);
        if (fitted) {
          payloads.push(fitted);
        } else {
          this.stats.droppedError++;
        }
      } catch {
        this.stats.droppedError++;
      }
    }
    return payloads;
  }

  private async sendBatch(payloads: Payload[], depth: number): Promise<void> {
    if (payloads.length === 0) return;

    if (this.authSuspended) {
      this.stats.droppedAuthSuspended += payloads.length;
      return;
    }

    if (!this.circuitBreaker.allowRequest()) {
      this.stats.droppedCircuitOpen += payloads.length;
      return;
    }

    if (Date.now() < this.rateLimitUntil) {
      this.stats.rateLimited++;
      // Hold the already-materialized payloads verbatim for re-send once the
      // window elapses. Do NOT re-wrap them as new log entries — that produced
      // empty-message payloads the server rejected.
      this.bufferForRetry(payloads);
      return;
    }

    const json = JSON.stringify(payloads);
    const bytes = Buffer.byteLength(json, "utf8");

    // Split if too large
    if (bytes > this.config.maxPayloadBytes && payloads.length > 1 && depth < MAX_SPLIT_DEPTH) {
      const mid = Math.floor(payloads.length / 2);
      await this.sendBatch(payloads.slice(0, mid), depth + 1);
      await this.sendBatch(payloads.slice(mid), depth + 1);
      return;
    }

    await this.sendWithRetry(payloads, json, bytes);
  }

  private bufferForRetry(payloads: Payload[]): void {
    for (const p of payloads) {
      if (this.pendingRetry.length >= MAX_QUEUE_SIZE) {
        this.stats.droppedError++;
        this.notifyDrop(1, "retry_buffer_full");
        continue;
      }
      this.pendingRetry.push(p);
    }
  }

  private async sendWithRetry(payloads: Payload[], json: string, bytes: number): Promise<void> {
    const count = payloads.length;
    let body: Buffer | string = json;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${this.config.apiKey}`,
      "User-Agent": "@opentrace-sdk/node 0.1.0",
      "X-Batch-ID": randomUUID(),
    };

    if (this.config.compression && bytes > this.config.compressionThreshold) {
      body = gzipSync(json);
      headers["Content-Encoding"] = "gzip";
    }

    for (let attempt = 0; attempt <= this.config.maxRetries; attempt++) {
      if (attempt > 0) {
        this.stats.retries++;
        const delay = Math.min(
          this.config.retryBaseDelay * 2 ** (attempt - 1) + Math.random() * 50,
          this.config.retryMaxDelay,
        );
        await sleep(delay);
      }

      try {
        const { status, retryAfterMs } = await this.httpPost(body, headers);
        if (status >= 200 && status < 300) {
          this.circuitBreaker.recordSuccess();
          this.stats.delivered += count;
          this.stats.batchesSent++;
          this.stats.bytesSent += typeof body === "string" ? Buffer.byteLength(body) : body.length;
          this.config.afterSend?.(count, bytes);
          return;
        }

        if (status === 401 || status === 403) {
          this.authSuspended = true;
          this.stats.authFailures++;
          this.stats.droppedAuthSuspended += count;
          return;
        }

        if (status === 429) {
          // Honor Retry-After when present, otherwise back off 5s. Buffer the
          // payloads verbatim so the next flush re-sends them unchanged.
          this.rateLimitUntil = Date.now() + (retryAfterMs ?? 5000);
          this.stats.rateLimited++;
          this.bufferForRetry(payloads);
          return;
        }

        // Server error — retry
        if (status >= 500) {
          this.circuitBreaker.recordFailure();
          continue;
        }

        // 4xx other than 401/403/429 — drop
        this.stats.droppedError += count;
        return;
      } catch {
        this.circuitBreaker.recordFailure();
      }
    }

    // All retries exhausted
    this.stats.droppedError += count;
  }

  private httpPost(body: Buffer | string, headers: Record<string, string>): Promise<HttpResult> {
    return new Promise((resolve, reject) => {
      const url = new URL(`${this.config.endpoint}/api/v2/logs`);
      const isHttps = url.protocol === "https:";
      const reqFn = isHttps ? httpsRequest : httpRequest;

      const options: RequestOptions = {
        hostname: url.hostname,
        port: url.port || (isHttps ? 443 : 80),
        path: url.pathname,
        method: "POST",
        headers: {
          ...headers,
          "Content-Length": typeof body === "string" ? Buffer.byteLength(body) : body.length,
        },
        timeout: this.config.timeout,
      };

      if (this.config.transport === "unix_socket") {
        options.socketPath = this.config.socketPath;
      }

      const req = reqFn(options, (res) => {
        // Consume response body to free socket
        res.resume();
        resolve({
          status: res.statusCode ?? 0,
          retryAfterMs: parseRetryAfter(res.headers["retry-after"]),
        });
      });

      req.on("error", reject);
      req.on("timeout", () => {
        req.destroy();
        reject(new Error("Request timeout"));
      });

      req.end(body);
    });
  }
  // NOTE: no fork detection — a Node process's PID never changes within its own
  // lifetime (child_process.fork spawns a fresh process with its own module
  // state), so the old process.pid comparison could never fire.
}

interface HttpResult {
  status: number;
  retryAfterMs: number | null;
}

function parseRetryAfter(value: string | string[] | undefined): number | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(raw);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
