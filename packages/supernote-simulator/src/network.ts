/**
 * Controllable HTTP network layer for simulated Supernote devices.
 * Maps pinned HTTPS origins to local test servers (workerd / Manual HTTP) and supports
 * deterministic fault injection: offline, latency, 503, drop-after-commit, redirects, timeouts, and gates.
 */

import { Clock, Deferred, Duration, Effect, Option, Predicate, Schema } from "effect";
import * as Arr from "effect/Array";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as Rec from "effect/Record";
import * as Str from "effect/String";

import type { NetworkRequestRecord } from "./types.ts";

export class NetworkError extends Schema.TaggedError<
  NetworkError,
  { readonly brand: unique symbol }
>()("NetworkError", {
  message: Schema.String,
}) {}

export type NetworkFault =
  | {
      readonly kind: "status";
      readonly status: number;
      readonly body?: string;
      readonly pathMatch?: string;
      readonly method?: "GET" | "POST";
      readonly remaining?: number;
    }
  | {
      readonly kind: "drop_before_send";
      readonly pathMatch?: string;
      readonly method?: "GET" | "POST";
      readonly remaining?: number;
      readonly message?: string;
    }
  | {
      readonly kind: "drop_after_commit";
      readonly pathMatch?: string;
      readonly method?: "GET" | "POST";
      readonly remaining?: number;
    }
  | {
      readonly kind: "cut_after";
      readonly after: number;
      readonly pathMatch?: string;
      readonly method?: "GET" | "POST";
    }
  | {
      readonly kind: "redirect";
      readonly status: 301 | 302 | 307 | 308;
      readonly location: string;
      readonly pathMatch?: string;
      readonly method?: "GET" | "POST";
      readonly remaining?: number;
    }
  | {
      readonly kind: "stall";
      readonly pathMatch?: string;
      readonly method?: "GET" | "POST";
      readonly remaining?: number;
    }
  | {
      readonly kind: "gate";
      readonly pathMatch?: string;
      readonly method?: "GET" | "POST";
      readonly gate: Deferred.Deferred<void>;
      readonly onHeld?: () => void;
      readonly remaining?: number;
    };

export interface RawHttpRequest {
  readonly method: "GET" | "POST";
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: Uint8Array;
  readonly timeoutMs: number;
}

export interface RawHttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
}

interface ActiveFault {
  readonly fault: NetworkFault;
  remaining: number;
  remainingAfter: number;
}

function normalizeOriginKey(origin: string): string {
  const parsed = new URL(origin);

  return Str.toLowerCase(parsed.origin);
}

function extractMessage(cause: unknown): string {
  if (Predicate.isError(cause) && cause.message.length > 0) return cause.message;

  return String(cause);
}

export class NetworkController {
  private readonly routes = new Map<string, string>();
  private readonly faults: Array<ActiveFault> = [];
  private readonly requestLog: Array<NetworkRequestRecord> = [];
  private offline = false;
  private latencyMs = 0;
  private readonly changeListeners = new Set<() => void>();

  onActivity(listener: () => void): () => void {
    this.changeListeners.add(listener);

    return () => {
      this.changeListeners.delete(listener);
    };
  }

  private notify(): void {
    for (const listener of this.changeListeners) {
      listener();
    }
  }

  mapOrigin(pinnedHttpsOrigin: string, targetOrigin: string): void {
    this.routes.set(normalizeOriginKey(pinnedHttpsOrigin), normalizeOriginKey(targetOrigin));
  }

  resolveUrl(pinnedUrl: string): string {
    const parsed = new URL(pinnedUrl);
    const mapped = this.routes.get(Str.toLowerCase(parsed.origin));

    if (mapped === undefined) return pinnedUrl;

    return `${mapped}${parsed.pathname}${parsed.search}`;
  }

  setOffline(offline: boolean): void {
    this.offline = offline;
  }

  isOffline(): boolean {
    return this.offline;
  }

  setLatencyMs(ms: number): void {
    this.latencyMs = Math.max(0, ms);
  }

  addFault(fault: NetworkFault): void {
    this.faults.push({
      fault,
      remaining: fault.kind === "cut_after" ? 1 : (fault.remaining ?? Number.POSITIVE_INFINITY),
      remainingAfter: fault.kind === "cut_after" ? Math.max(0, Math.floor(fault.after)) : 0,
    });
  }

  /** Drops matching requests before they reach the server. */
  dropBeforeSend(
    opts: {
      readonly pathMatch?: string;
      readonly method?: "GET" | "POST";
      readonly remaining?: number;
      readonly message?: string;
    } = {},
  ): void {
    this.addFault({ kind: "drop_before_send", ...opts });
  }

  /** Lets matching requests reach the server, then drops the response before delivery. */
  dropAfterCommit(
    opts: {
      readonly pathMatch?: string;
      readonly method?: "GET" | "POST";
      readonly remaining?: number;
    } = {},
  ): void {
    this.addFault({ kind: "drop_after_commit", ...opts });
  }

  /** Allows `after` matching requests to proceed, then cuts the connection (`offline = true`). */
  cutAfter(
    after: number,
    opts: {
      readonly pathMatch?: string;
      readonly method?: "GET" | "POST";
    } = {},
  ): void {
    this.addFault({ kind: "cut_after", after, ...opts });
  }

  clearFaults(): void {
    this.faults.length = 0;
  }

  reset(): void {
    this.offline = false;
    this.latencyMs = 0;
    this.faults.length = 0;
  }

  getLog(): ReadonlyArray<NetworkRequestRecord> {
    return [...this.requestLog];
  }

  clearLog(): void {
    this.requestLog.length = 0;
  }

  private consumeMatchingFault(
    method: "GET" | "POST",
    pathname: string,
  ): Option.Option<NetworkFault> {
    for (let i = 0; i < this.faults.length; i += 1) {
      const entry = this.faults[i];

      if (entry === undefined) continue;

      if (entry.fault.method !== undefined && entry.fault.method !== method) continue;

      const match = entry.fault.pathMatch;

      if (match !== undefined && !Str.includes(match)(pathname)) continue;

      if (entry.fault.kind === "cut_after") {
        if (entry.remainingAfter <= 0) {
          this.faults.splice(i, 1);
          this.offline = true;

          return Option.some({
            kind: "drop_before_send",
            message: "ECONNRESET: simulated connection cut",
          });
        }

        entry.remainingAfter -= 1;

        if (entry.remainingAfter <= 0) {
          this.faults.splice(i, 1);
          this.offline = true;
          i -= 1;
        }

        continue;
      }

      entry.remaining -= 1;

      if (entry.remaining <= 0) {
        this.faults.splice(i, 1);
      }

      return Option.some(entry.fault);
    }

    return Option.none();
  }

  private record(entry: NetworkRequestRecord): void {
    this.requestLog.push(entry);
    this.notify();
  }

  private applyFault(
    fault: NetworkFault,
    req: RawHttpRequest,
    resolvedUrl: string,
    startedAt: number,
  ): Effect.Effect<Option.Option<RawHttpResponse>, NetworkError> {
    const record = (entry: NetworkRequestRecord) => {
      this.record(entry);
    };

    return Effect.gen(function* () {
      if (fault.kind === "drop_before_send") {
        const now = yield* Clock.currentTimeMillis;

        record({
          method: req.method,
          url: req.url,
          resolvedUrl,
          fault: "drop_before_send",
          durationMs: now - startedAt,
        });

        return yield* NetworkError.make({
          message: fault.message ?? "ECONNRESET: connection dropped before reaching server",
        });
      }

      if (fault.kind === "stall") {
        const now = yield* Clock.currentTimeMillis;

        record({
          method: req.method,
          url: req.url,
          resolvedUrl,
          fault: "stall",
          durationMs: now - startedAt,
        });

        return yield* Effect.never;
      }

      if (fault.kind === "status") {
        const fallbackBody = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
          error: { code: `http_${fault.status}`, message: `Simulated HTTP ${fault.status}` },
        }).pipe(Effect.mapError((cause) => NetworkError.make({ message: extractMessage(cause) })));

        const bodyBytes = new TextEncoder().encode(fault.body ?? fallbackBody);
        const now = yield* Clock.currentTimeMillis;

        record({
          method: req.method,
          url: req.url,
          resolvedUrl,
          status: fault.status,
          fault: `status_${fault.status}`,
          durationMs: now - startedAt,
        });

        return Option.some({
          status: fault.status,
          headers: { "content-type": "application/json" },
          body: bodyBytes,
        } satisfies RawHttpResponse);
      }

      if (fault.kind === "redirect") {
        const now = yield* Clock.currentTimeMillis;

        record({
          method: req.method,
          url: req.url,
          resolvedUrl,
          status: fault.status,
          fault: `redirect_${fault.status}`,
          durationMs: now - startedAt,
        });

        return Option.some({
          status: fault.status,
          headers: { location: fault.location },
          body: new Uint8Array(0),
        } satisfies RawHttpResponse);
      }

      if (fault.kind === "gate") {
        fault.onHeld?.();
        yield* Deferred.await(fault.gate);
      }

      return Option.none();
    });
  }

  private performHttp(
    req: RawHttpRequest,
    resolvedUrl: string,
    startedAt: number,
    faultOpt: Option.Option<NetworkFault>,
  ): Effect.Effect<RawHttpResponse, NetworkError, HttpClient.HttpClient> {
    const record = (entry: NetworkRequestRecord) => {
      this.record(entry);
    };

    return Effect.gen(function* () {
      const baseReq = HttpClientRequest.make(req.method)(resolvedUrl);
      const withHeaders = HttpClientRequest.setHeaders(baseReq, req.headers);

      const fullReq =
        req.body === undefined
          ? withHeaders
          : HttpClientRequest.bodyUint8Array(
              withHeaders,
              new Uint8Array(req.body),
              req.headers["Content-Type"],
            );

      const response = yield* HttpClient.execute(fullReq).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.mapError((cause) => NetworkError.make({ message: extractMessage(cause) })),
      );

      const respBuf = yield* response.arrayBuffer.pipe(
        Effect.mapError((cause) => NetworkError.make({ message: extractMessage(cause) })),
      );

      const respBytes = new Uint8Array(respBuf);

      const headerEntries = Arr.filter(
        Rec.toEntries(response.headers),
        (entry): entry is [string, string] => Predicate.isString(entry[1]),
      );

      const respHeaders = Rec.fromEntries(headerEntries);
      const now = yield* Clock.currentTimeMillis;

      if (Option.isSome(faultOpt) && faultOpt.value.kind === "drop_after_commit") {
        record({
          method: req.method,
          url: req.url,
          resolvedUrl,
          status: response.status,
          fault: "drop_after_commit",
          durationMs: now - startedAt,
        });

        return yield* NetworkError.make({
          message: "ECONNRESET: connection dropped after server committed",
        });
      }

      record({
        method: req.method,
        url: req.url,
        resolvedUrl,
        status: response.status,
        durationMs: now - startedAt,
      });

      return {
        status: response.status,
        headers: respHeaders,
        body: respBytes,
      } satisfies RawHttpResponse;
    });
  }

  send(req: RawHttpRequest): Effect.Effect<RawHttpResponse, NetworkError, HttpClient.HttpClient> {
    const resolveUrl = (url: string) => this.resolveUrl(url);
    const isOffline = () => this.offline;
    const getLatencyMs = () => this.latencyMs;

    const consumeFault = (method: "GET" | "POST", pathname: string) =>
      this.consumeMatchingFault(method, pathname);

    const record = (entry: NetworkRequestRecord) => {
      this.record(entry);
    };

    const applyFault = (
      fault: NetworkFault,
      r: RawHttpRequest,
      resolved: string,
      started: number,
    ) => this.applyFault(fault, r, resolved, started);

    const performHttp = (
      r: RawHttpRequest,
      resolved: string,
      started: number,
      faultOpt: Option.Option<NetworkFault>,
    ) => this.performHttp(r, resolved, started, faultOpt);

    return Effect.gen(function* () {
      const startedAt = yield* Clock.currentTimeMillis;
      const parsed = new URL(req.url);
      const resolvedUrl = resolveUrl(req.url);

      if (isOffline()) {
        const now = yield* Clock.currentTimeMillis;

        record({
          method: req.method,
          url: req.url,
          resolvedUrl,
          fault: "offline",
          durationMs: now - startedAt,
        });

        return yield* NetworkError.make({ message: "ECONNREFUSED: simulated device offline" });
      }

      const faultOpt = consumeFault(req.method, parsed.pathname);

      const work = Effect.gen(function* () {
        const latency = getLatencyMs();

        if (latency > 0) {
          yield* Effect.sleep(Duration.millis(latency));
        }

        if (Option.isSome(faultOpt)) {
          const synthetic = yield* applyFault(faultOpt.value, req, resolvedUrl, startedAt);

          if (Option.isSome(synthetic)) return synthetic.value;
        }

        return yield* performHttp(req, resolvedUrl, startedAt, faultOpt);
      });

      return yield* work.pipe(
        Effect.timeoutOption(Duration.millis(Math.max(1, req.timeoutMs))),
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.fail(NetworkError.make({ message: "Request timed out" })),
            onSome: Effect.succeed,
          }),
        ),
      );
    }).pipe(Effect.withSpan("NetworkController.send"));
  }
}
