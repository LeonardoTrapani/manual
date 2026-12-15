// The space's connector routes as a client: the only network peer of the connector besides T3. Every
// answer is decoded with the protocol's schemas; what does not fit is an unavailable space, never a
// half-understood one.

import {
  Context,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Redacted,
  Schema,
  Stream,
} from "effect";
import * as Arr from "effect/Array";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Str from "effect/String";
import {
  Accepted,
  Claim,
  Claimed,
  CONNECTOR_PATH,
  ConnectorSession,
  ConnectorToken,
  FENCE_HEADER,
  INSTALLATION_HEADER,
  Permitted,
  QueuePage,
  Recovered,
  type Report,
} from "manual/src/protocol/connector.ts";

import { ConnectorRefusal, SpaceRefusal, SpaceUnavailable } from "./errors.ts";
import { Ledger } from "./ledger.ts";
import { type ConnectorSettings, Settings } from "./settings.ts";

const TIMEOUT = Duration.seconds(30);

/** Codes of a refusal that may pass: the request is repeated later. */
const TEMPORARY: ReadonlyArray<number> = [408, 425, 429];

const Refusal = Schema.Struct({
  error: Schema.Struct({ code: Schema.String, message: Schema.String }),
});

const unavailable = (cause: { readonly message: string }) =>
  SpaceUnavailable.make({ message: `The space gave no usable answer: ${cause.message}`, cause });

const refused = (response: HttpClientResponse.HttpClientResponse) =>
  Effect.gen(function* () {
    const { status } = response;

    if (status >= 500 || Arr.contains(TEMPORARY, status)) {
      return yield* SpaceUnavailable.make({ message: `The space answered ${status}` });
    }

    const { error } = yield* Effect.mapError(
      HttpClientResponse.schemaBodyJson(Refusal)(response),
      unavailable,
    );

    return yield* SpaceRefusal.make({ status, code: error.code, message: error.message });
  });

const TOKEN_FILE = "cloud-token";

/** The space a token is for, as its suffix says. */
export const spaceOf = (token: Redacted.Redacted) =>
  token.pipe(Redacted.value, Str.split("."), Arr.lastNonEmpty);

type Claimed = typeof Claimed.Type;

/** Refuses an answer of another space than the one asked. */
export const sameSpace = (claimed: Claimed, space: string) =>
  claimed.space === space
    ? Effect.void
    : ConnectorRefusal.make({ message: `Space ${claimed.space} answered instead of ${space}` });

/** Refuses a space without one of the configured projects. */
export const hasProjects = (claimed: Claimed, { projects }: ConnectorSettings) => {
  const known = Arr.map(claimed.projects, ({ key }) => key);

  const missing = Arr.filter(
    Arr.map(projects, ({ key }) => key),
    (key) => !Arr.contains(known, key),
  );

  return Arr.isReadonlyArrayNonEmpty(missing)
    ? ConnectorRefusal.make({
        message: `Space ${claimed.space} has no project ${Arr.join(missing, ", ")}: fix "projects", or add it with \`operator update-space\``,
      })
    : Effect.void;
};

const notAToken = ConnectorRefusal.make({
  message: "Not a connector token: it looks like mnl_con_….7K2M9Q (`operator connector-token`)",
});

/** The token of `connector link`, in a file only this user can read. */
export class TokenFile extends Context.Service<TokenFile>()("@manual/connector/space/TokenFile", {
  make: Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { dataDir } = yield* Settings;
    const file = path.join(dataDir, TOKEN_FILE);

    const unusable = (cause: { readonly message: string }) =>
      ConnectorRefusal.make({
        message: `No connector token in ${file}: run \`connector link\``,
        cause,
      });

    const decoded = (text: string) =>
      Schema.decodeEffect(ConnectorToken)(Str.trim(text)).pipe(
        Effect.mapError(() => notAToken),
        Effect.withSpan("TokenFile.decoded"),
      );

    const read = Effect.gen(function* () {
      const { mode } = yield* Effect.mapError(fs.stat(file), unusable);

      if ((mode & 0o077) !== 0) {
        return yield* ConnectorRefusal.make({
          message: `${file} can be read by other users: run \`chmod 600\` on it`,
        });
      }

      const text = yield* Effect.mapError(fs.readFileString(file), unusable);

      return yield* Effect.map(decoded(text), (token) => Redacted.make(token));
    }).pipe(Effect.withSpan("TokenFile.read"));

    const save = Effect.fn("TokenFile.save")(function* (token: Redacted.Redacted) {
      const text = yield* token.pipe(Redacted.value, decoded);
      const next = `${file}.next`;

      yield* fs.remove(next, { force: true });
      yield* fs.writeFileString(next, `${text}\n`, { mode: 0o600, flag: "wx" });
      yield* fs.rename(next, file);
    });

    return { read, save, decoded };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}

export class Space extends Context.Service<Space>()("@manual/connector/space", {
  make: Effect.gen(function* () {
    const settings = yield* Settings;
    const ledger = yield* Ledger;
    const tokens = yield* TokenFile;
    const http = yield* HttpClient.HttpClient;

    const send = Effect.fnUntraced(function* (
      request: HttpClientRequest.HttpClientRequest,
      token: Redacted.Redacted,
    ) {
      const response = yield* request.pipe(
        HttpClientRequest.prependUrl(`${settings.cloud}${CONNECTOR_PATH}`),
        HttpClientRequest.bearerToken(token),
        http.execute,
        Effect.mapError(unavailable),
      );

      return response.status < 300 ? response : yield* refused(response);
    });

    const answer = <S extends Schema.Top & Schema.Decoder<unknown>>(
      request: HttpClientRequest.HttpClientRequest,
      token: Redacted.Redacted,
      schema: S,
    ) =>
      Effect.flatMap(send(request, token), (response) =>
        Effect.mapError(HttpClientResponse.schemaBodyJson(schema)(response), unavailable),
      ).pipe(
        Effect.timeoutOrElse({
          duration: TIMEOUT,
          orElse: () => Effect.fail(SpaceUnavailable.make({ message: "The space did not answer" })),
        }),
      );

    /** A request of this installation, in its latest start. */
    const asInstallation = <S extends Schema.Top & Schema.Decoder<unknown>>(
      request: HttpClientRequest.HttpClientRequest,
      schema: S,
    ) =>
      Effect.gen(function* () {
        const { fence, installation } = yield* ledger.credentials;
        const token = yield* tokens.read;

        const signed = HttpClientRequest.setHeaders(request, {
          [INSTALLATION_HEADER]: installation,
          [FENCE_HEADER]: fence,
        });

        return yield* answer(signed, token, schema);
      });

    const post = <A>(path: string, body: A) =>
      HttpClientRequest.bodyJsonUnsafe(HttpClientRequest.post(path), body);

    const page = Effect.fnUntraced(function* (after: number) {
      const request = HttpClientRequest.get(`deliveries?after=${after}`);
      const { deliveries, next } = yield* asInstallation(request, QueuePage);

      if (next !== undefined && next <= after) {
        return yield* SpaceUnavailable.make({ message: "The space's queue does not end" });
      }

      return [deliveries, Option.fromUndefinedOr(next)] as const;
    });

    return {
      /** With the token to try, which is not the saved one until the space accepted it. */
      claim: Effect.fn("Space.claim")((wanted: typeof Claim.Type, token: Redacted.Redacted) =>
        answer(post("claim", wanted), token, Claimed),
      ),
      /** Every open wake-up, from the oldest: all the pages or a failure, never a part. */
      queue: Stream.paginate(0, page).pipe(Stream.runCollect, Effect.withSpan("Space.queue")),
      permit: Effect.fn("Space.permit")((deliveryId: string, replay: boolean) =>
        asInstallation(post(`deliveries/${deliveryId}/permit`, { replay }), Permitted),
      ),
      report: Effect.fn("Space.report")((deliveryId: string, report: Report) =>
        asInstallation(post(`deliveries/${deliveryId}/report`, report), Accepted),
      ),
      session: Effect.fn("Space.session")((sessionId: string) =>
        asInstallation(HttpClientRequest.get(`sessions/${sessionId}`), ConnectorSession),
      ),
      recover: Effect.fn("Space.recover")((sessionId: string, linked: boolean) =>
        asInstallation(post(`sessions/${sessionId}/recover`, { linked }), Recovered),
      ),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    // Not followed: a redirect would carry the token to another address.
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { redirect: "error" })),
  );
}
