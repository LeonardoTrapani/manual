import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Context, Effect, FiberSet, Layer } from "effect";
import * as Arr from "effect/Array";

import { ManualApi } from "./api/handler.ts";
import { toAppError } from "./core/errors.ts";

// The Node adapter of the portable handler (src/api/handler.ts): node:http in, a Web Request to
// the handler, its Response back out. Every request runs as a fiber of the service's scope, so
// closing the service interrupts the requests still in flight.

const ORIGIN = "http://manual.local";

const methodsWithoutBody: ReadonlyArray<string> = ["GET", "HEAD"];

/**
 * The request body as a Web stream that reads the socket only on demand: one chunk per read, none
 * ahead, so a slow or absent reader holds the client back instead of filling memory. Cancelling it
 * discards the rest as it arrives, so a client still sending gets its answer (413, 401, …).
 */
const bodyOf = (req: IncomingMessage) => {
  const detached = new AbortController();

  return new ReadableStream<Uint8Array>(
    {
      start: (controller) => {
        // Paused first: a "data" listener would otherwise start the flow.
        req.pause();

        const onData = (chunk: Uint8Array) => {
          req.pause();
          controller.enqueue(chunk);
        };

        const onEnd = () => controller.close();
        const onError = (cause: Error) => controller.error(cause);

        req.on("data", onData).once("end", onEnd).once("error", onError);

        detached.signal.addEventListener("abort", () => {
          req.off("data", onData).off("end", onEnd).off("error", onError);
        });
      },
      pull: () => {
        req.resume();
      },
      cancel: () => {
        detached.abort();
        req.resume();
      },
    },
    { highWaterMark: 0 },
  );
};

const toRequest = (req: IncomingMessage) => {
  const method = req.method ?? "GET";
  const headers = new Headers();

  Arr.forEach(Arr.chunksOf(req.rawHeaders, 2), ([name, value = ""]) => {
    headers.append(name, value);
  });

  const url = new URL(req.url ?? "/", ORIGIN);

  return Arr.contains(methodsWithoutBody, method)
    ? new Request(url, { method, headers })
    : new Request(url, { method, headers, body: bodyOf(req), duplex: "half" });
};

const write = (res: ServerResponse, response: Response, body: Uint8Array) => {
  response.headers.forEach((value, name) => {
    res.setHeader(name, value);
  });

  res.setHeader("Content-Length", body.byteLength);
  res.writeHead(response.status);
  res.end(body);
};

const reply = (api: (typeof ManualApi)["Service"], req: IncomingMessage, res: ServerResponse) =>
  Effect.gen(function* () {
    const response = yield* api.handle(toRequest(req));

    const body = yield* Effect.tryPromise({
      try: () => response.arrayBuffer(),
      catch: toAppError,
    });

    yield* Effect.sync(() => write(res, response, new Uint8Array(body)));
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logError("manual: unhandled request failure", cause).pipe(
        Effect.andThen(
          Effect.sync(() => {
            if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
            res.end('{"error":{"code":"internal","message":"Internal error"}}');
          }),
        ),
      ),
    ),
  );

/** The node:http listener of the running service. */
export class NodeRequests extends Context.Service<
  NodeRequests,
  { readonly listener: (req: IncomingMessage, res: ServerResponse) => void }
>()("manual/http/NodeRequests", {
  make: Effect.gen(function* () {
    const api = yield* ManualApi;
    const run = yield* FiberSet.makeRuntime<never, void, never>();

    const listener = (req: IncomingMessage, res: ServerResponse) => {
      run(reply(api, req, res));
    };

    return { listener };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}

/** A Node server for `listener`; the caller listens and closes it. */
export const nodeServer = (listener: (typeof NodeRequests)["Service"]["listener"]): Server =>
  createServer(listener);
