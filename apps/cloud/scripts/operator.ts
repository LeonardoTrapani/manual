// The operator's command line (docs/CLOUD.md): invites, spaces, pairing codes, tokens, revocation.
// It is the only client of the admin routes, and reads its token from the environment, never a flag.

import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Config, Console, Context, Effect, Layer, Schema } from "effect";
import * as Arr from "effect/Array";
import { Argument, Command, Flag } from "effect/cli";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { newToken, sha256 } from "manual/src/core/ids.ts";

import { CredentialName, DEFAULT_PROJECTS, SpaceSettings } from "../src/settings.ts";
import { SpaceId } from "../src/spaceId.ts";

/** Why a command did not do what it was asked. */
class OperatorError extends Schema.TaggedError<OperatorError, { readonly brand: unique symbol }>()(
  "OperatorError",
  {
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

// ------------------------------------------------------------------ the Worker's answers

const Space = Schema.Struct({ id: SpaceId, label: Schema.String });

const SavedSpace = Schema.Struct({ space: Space });

const SpaceList = Schema.Struct({ spaces: Schema.Array(Space) });

const IssuedInvite = Schema.Struct({
  invite: Schema.Struct({
    id: Schema.String,
    code: Schema.String,
    label: Schema.String,
    expiresAt: Schema.String,
  }),
});

const InviteList = Schema.Struct({
  invites: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      label: Schema.String,
      createdAt: Schema.String,
      expiresAt: Schema.String,
    }),
  ),
});

const PairingCode = Schema.Struct({ code: Schema.String, expiresAt: Schema.String });

const IssuedToken = Schema.Struct({ id: Schema.String, token: Schema.String });

const CredentialList = Schema.Struct({
  credentials: Schema.Array(
    Schema.Struct({ id: Schema.String, kind: Schema.String, name: Schema.String }),
  ),
});

const Refusal = Schema.Struct({
  error: Schema.Struct({ code: Schema.String, message: Schema.String }),
});

// ------------------------------------------------------------------ client

const isLoopback = (url: URL) => url.hostname === "127.0.0.1" || url.hostname === "localhost";

/** The operator's token opens every space: it only ever travels over HTTPS. */
const WorkerUrl = Schema.URLFromString.check(
  Schema.makeFilter((url: URL) => url.protocol === "https:" || isLoopback(url), {
    message: "MANUAL_CLOUD_URL must be https://",
  }),
);

const refused = (response: HttpClientResponse.HttpClientResponse) =>
  HttpClientResponse.schemaBodyJson(Refusal)(response).pipe(
    Effect.map(({ error }) => `${error.code}: ${error.message}`),
    Effect.orElseSucceed(() => "no explanation"),
    Effect.flatMap((reason) =>
      Effect.fail(
        OperatorError.make({ message: `The Worker answered ${response.status}, ${reason}` }),
      ),
    ),
  );

const accepted = (response: HttpClientResponse.HttpClientResponse) =>
  response.status < 300 ? Effect.succeed(response) : refused(response);

const unreachable = (cause: { readonly message: string }) =>
  OperatorError.make({ message: `The Worker did not answer as expected: ${cause.message}`, cause });

class Admin extends Context.Service<Admin>()("@manual/cloud/scripts/operator/Admin", {
  make: Effect.gen(function* () {
    const url = yield* Config.schema(WorkerUrl, "MANUAL_CLOUD_URL");
    const token = yield* Config.Redacted("MANUAL_OPERATOR_TOKEN");

    const client = (yield* HttpClient.HttpClient).pipe(
      HttpClient.mapRequest((request) =>
        request.pipe(
          HttpClientRequest.prependUrl(`${url.origin}/v1/admin`),
          HttpClientRequest.bearerToken(token),
        ),
      ),
    );

    const send = (request: HttpClientRequest.HttpClientRequest) =>
      Effect.flatMap(Effect.mapError(client.execute(request), unreachable), accepted);

    const answer = <S extends Schema.Top & Schema.Decoder<unknown>>(
      request: HttpClientRequest.HttpClientRequest,
      schema: S,
    ) =>
      Effect.flatMap(send(request), (response) =>
        Effect.mapError(HttpClientResponse.schemaBodyJson(schema)(response), unreachable),
      );

    return {
      createInvite: Effect.fn("Admin.createInvite")((label: string, ttlHours: number) =>
        answer(
          HttpClientRequest.bodyJsonUnsafe(HttpClientRequest.post("/invites"), { label, ttlHours }),
          IssuedInvite,
        ),
      ),
      invites: answer(HttpClientRequest.get("/invites"), InviteList),
      revokeInvite: Effect.fn("Admin.revokeInvite")((id: string) =>
        send(HttpClientRequest.delete(`/invites/${encodeURIComponent(id)}`)),
      ),
      createSpace: Effect.fn("Admin.createSpace")((settings: SpaceSettings) =>
        answer(
          HttpClientRequest.bodyJsonUnsafe(HttpClientRequest.post("/spaces"), settings),
          SavedSpace,
        ),
      ),
      replaceSettings: Effect.fn("Admin.replaceSettings")(
        (space: SpaceId, settings: SpaceSettings) =>
          answer(
            HttpClientRequest.bodyJsonUnsafe(HttpClientRequest.put(`/spaces/${space}`), settings),
            SavedSpace,
          ),
      ),
      spaces: answer(HttpClientRequest.get("/spaces"), SpaceList),
      pairingCode: Effect.fn("Admin.pairingCode")((space: SpaceId) =>
        answer(HttpClientRequest.post(`/spaces/${space}/pairing-codes`), PairingCode),
      ),
      agentToken: Effect.fn("Admin.agentToken")(
        (space: SpaceId, body: typeof CredentialName.Type) =>
          answer(
            HttpClientRequest.bodyJsonUnsafe(
              HttpClientRequest.post(`/spaces/${space}/agent-tokens`),
              body,
            ),
            IssuedToken,
          ),
      ),
      connectorToken: Effect.fn("Admin.connectorToken")(
        (space: SpaceId, body: typeof CredentialName.Type) =>
          answer(
            HttpClientRequest.bodyJsonUnsafe(
              HttpClientRequest.post(`/spaces/${space}/connector-tokens`),
              body,
            ),
            IssuedToken,
          ),
      ),
      credentials: Effect.fn("Admin.credentials")((space: SpaceId) =>
        answer(HttpClientRequest.get(`/spaces/${space}/credentials`), CredentialList),
      ),
      revoke: Effect.fn("Admin.revoke")((space: SpaceId, id: string) =>
        send(HttpClientRequest.delete(`/spaces/${space}/credentials/${encodeURIComponent(id)}`)),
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

// ------------------------------------------------------------------ commands

const space = Argument.String("space").pipe(
  Argument.withDescription("The space's id, as `spaces` lists it"),
  Argument.map(Str.toUpperCase),
  Argument.withSchema(SpaceId),
);

const settings = {
  label: Argument.String("label").pipe(Argument.withDescription("Whose space it is, for you")),
  projects: Flag.KeyValuePair("project").pipe(
    Flag.withDescription('A project notes can be filed under, as key="Label"; repeatable'),
  ),
};

const settingsOf = (
  label: string,
  projects: Readonly<Record<string, string>>,
  useDefaultProjects: boolean,
) => {
  const entries = Rec.toEntries(projects);

  const list =
    entries.length === 0 && useDefaultProjects
      ? [...DEFAULT_PROJECTS]
      : Arr.map(entries, ([key, name]) => ({ key, label: name }));

  return Schema.decodeEffect(SpaceSettings)({ label, projects: list }).pipe(
    Effect.mapError((cause) => OperatorError.make({ message: cause.message, cause })),
  );
};

const lines = (rows: ReadonlyArray<ReadonlyArray<string>>) =>
  Effect.forEach(rows, (row) => Console.log(Arr.join(row, "  ")), {
    concurrency: 1,
    discard: true,
  });

const makeToken = Command.make("new-token", {}, () =>
  Effect.gen(function* () {
    const token = yield* Effect.sync(() => newToken("opr"));

    yield* Console.log(`MANUAL_OPERATOR_TOKEN=${token}`);
    yield* Console.log(`MANUAL_OPERATOR_TOKEN_SHA256=${sha256(token)}`);
  }),
).pipe(
  Command.withDescription(
    "Generate the operator's token and its digest, offline. Keep the first in a password manager; deploy only the second",
  ),
);

const invite = Command.make(
  "invite",
  {
    label: Argument.String("label").pipe(
      Argument.withDescription("Optional label for who this invite is for"),
      Argument.withDefault(""),
    ),
    ttlHours: Flag.Int("ttl-hours").pipe(
      Flag.withDescription("How many hours the single-use invite stays valid (1..720)"),
      Flag.withDefault(168),
    ),
  },
  ({ label, ttlHours }) =>
    Effect.gen(function* () {
      const { invite: created } = yield* (yield* Admin).createInvite(label, ttlHours);

      yield* Console.log(
        `${created.code}  (${created.id}, single use, until ${created.expiresAt})`,
      );
    }),
).pipe(
  Command.withDescription("Create a single-use invite code for a new private workspace"),
  Command.provide(Admin.layer),
);

const listInvites = Command.make("invites", {}, () =>
  Effect.gen(function* () {
    const { invites } = yield* (yield* Admin).invites;

    yield* lines(Arr.map(invites, ({ expiresAt, id, label }) => [id, label || "-", expiresAt]));
  }),
).pipe(Command.withDescription("List active invites"), Command.provide(Admin.layer));

const revokeInvite = Command.make(
  "revoke-invite",
  { id: Argument.String("invite").pipe(Argument.withDescription("An invite id from `invites`")) },
  ({ id }) =>
    Effect.gen(function* () {
      yield* (yield* Admin).revokeInvite(id);
      yield* Console.log(`Revoked ${id}`);
    }),
).pipe(Command.withDescription("Revoke an unused invite"), Command.provide(Admin.layer));

const createSpace = Command.make("create-space", settings, ({ label, projects }) =>
  Effect.gen(function* () {
    const admin = yield* Admin;
    const wanted = yield* settingsOf(label, projects, true);
    const created = yield* admin.createSpace(wanted);

    yield* Console.log(created.space.id);
  }),
).pipe(Command.withDescription("Create a space and print its id"), Command.provide(Admin.layer));

const updateSpace = Command.make("update-space", { space, ...settings }, (input) =>
  Effect.gen(function* () {
    const admin = yield* Admin;
    const wanted = yield* settingsOf(input.label, input.projects, false);

    yield* admin.replaceSettings(input.space, wanted);
    yield* Console.log(`Updated ${input.space}`);
  }),
).pipe(
  Command.withDescription("Replace a space's label and its whole list of projects"),
  Command.provide(Admin.layer),
);

const listSpaces = Command.make("spaces", {}, () =>
  Effect.gen(function* () {
    const { spaces } = yield* (yield* Admin).spaces;

    yield* lines(Arr.map(spaces, ({ id, label }) => [id, label]));
  }),
).pipe(Command.withDescription("List the spaces"), Command.provide(Admin.layer));

const pair = Command.make("pair", { space }, (input) =>
  Effect.gen(function* () {
    const { code, expiresAt } = yield* (yield* Admin).pairingCode(input.space);

    yield* Console.log(`${code}  (single use, until ${expiresAt})`);
  }),
).pipe(
  Command.withDescription("Create a pairing code for one tablet"),
  Command.provide(Admin.layer),
);

const agentToken = Command.make(
  "agent-token",
  {
    space,
    name: Argument.String("name").pipe(
      Argument.withDescription("What will use it, to recognize it when revoking"),
      Argument.withDefault("agent"),
    ),
  },
  (input) =>
    Effect.gen(function* () {
      const { token } = yield* (yield* Admin).agentToken(input.space, { name: input.name });

      yield* Console.log(token);
    }),
).pipe(
  Command.withDescription("Create an MCP token for an agent; it is shown only now"),
  Command.provide(Admin.layer),
);

const connectorToken = Command.make(
  "connector-token",
  {
    space,
    name: Argument.String("name").pipe(
      Argument.withDescription("The machine it will run on"),
      Argument.withDefault("connector"),
    ),
  },
  (input) =>
    Effect.gen(function* () {
      const { token } = yield* (yield* Admin).connectorToken(input.space, { name: input.name });

      yield* Console.log(token);
    }),
).pipe(
  Command.withDescription(
    "Create the token of the space's one connector (docs/CONNECTOR.md); it is shown only now",
  ),
  Command.provide(Admin.layer),
);

const credentials = Command.make("credentials", { space }, (input) =>
  Effect.gen(function* () {
    const found = yield* (yield* Admin).credentials(input.space);

    yield* lines(Arr.map(found.credentials, ({ id, kind, name }) => [id, kind, name]));
  }),
).pipe(
  Command.withDescription("List a space's tablets, agents, OAuth clients and connector"),
  Command.provide(Admin.layer),
);

const revoke = Command.make(
  "revoke",
  {
    space,
    id: Argument.String("credential").pipe(Argument.withDescription("An id from `credentials`")),
  },
  (input) =>
    Effect.gen(function* () {
      yield* (yield* Admin).revoke(input.space, input.id);
      yield* Console.log(`Revoked ${input.id}`);
    }),
).pipe(
  Command.withDescription("Revoke a tablet, an agent, an OAuth client or the connector, at once"),
  Command.provide(Admin.layer),
);

const operator = Command.make("operator").pipe(
  Command.withDescription(
    "Manage Manual Cloud. Set MANUAL_CLOUD_URL and MANUAL_OPERATOR_TOKEN in the environment",
  ),
  Command.withSubcommands([
    makeToken,
    invite,
    listInvites,
    revokeInvite,
    createSpace,
    updateSpace,
    listSpaces,
    pair,
    agentToken,
    connectorToken,
    credentials,
    revoke,
  ]),
);

Command.run(operator, { version: "0.1.0" }).pipe(
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain,
);
