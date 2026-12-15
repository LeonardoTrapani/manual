// The connector's command line (docs/CONNECTOR.md). It opens no port, except for the few minutes of
// `login`, whose callback listens on 127.0.0.1.

import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Config, Console, Duration, Effect, Layer, Option } from "effect";
import * as Arr from "effect/Array";
import { Argument, Command, Flag } from "effect/cli";
import * as Rec from "effect/Record";
import { expandHome } from "manual/src/config.ts";
import { loginT3 } from "manual/src/t3/auth.ts";
import { checkT3 } from "manual/src/t3/host.ts";

import { Connector } from "./connector.ts";
import { ConnectorRefusal } from "./errors.ts";
import { ConnectorLayer, LedgerLayer, SpaceLayer } from "./layers.ts";
import { Ledger } from "./ledger.ts";
import { link } from "./link.ts";
import { onlyOne } from "./lock.ts";
import { recover } from "./recover.ts";
import { type ConnectorSettings, Settings } from "./settings.ts";
import { Space } from "./space.ts";

const LOGIN_TIMEOUT = Duration.minutes(5);

const config = Flag.String("config").pipe(
  Flag.withDescription("The configuration file"),
  Flag.withDefault("~/.config/manual/connector.json"),
  Flag.map(expandHome),
);

interface WithConfig {
  readonly config: string;
}

const settingsLayer = (input: WithConfig) => Settings.layer(input.config);

const withLedger = (input: WithConfig) => Layer.provideMerge(LedgerLayer, settingsLayer(input));

const withSpace = (input: WithConfig) => Layer.provideMerge(SpaceLayer, settingsLayer(input));

const withConnector = (input: WithConfig) =>
  Layer.provideMerge(ConnectorLayer, settingsLayer(input));

const say = (lines: ReadonlyArray<string>) => Console.log(Arr.join(lines, "\n"));

const problem = (message: string) => ConnectorRefusal.make({ message });

const t3Failed = (cause: unknown) =>
  ConnectorRefusal.make({ message: `T3: ${String(cause)}`, cause });

/** What the sign-in sees, and what is wrong with these projects there. */
const inspected = (t3: ConnectorSettings["t3"], projects: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const report = yield* Effect.tryPromise({ try: () => checkT3(t3, projects), catch: t3Failed });

    yield* say([
      "T3 projects this sign-in sees:",
      ...Arr.map(Rec.toEntries(report.available), ([id, title]) => `  ${id}  ${title}`),
    ]);

    return report.problems;
  });

const linkCommand = Command.make("link", { config }, () =>
  Effect.gen(function* () {
    const token = yield* Config.Redacted("MANUAL_CONNECTOR_TOKEN");

    yield* onlyOne;

    const space = yield* link(token);

    yield* Console.log(
      `Linked to space ${space}. The token is saved: unset MANUAL_CONNECTOR_TOKEN`,
    );
  }).pipe(Effect.scoped),
).pipe(
  Command.withDescription(
    "Bind this machine to a space, with the token in MANUAL_CONNECTOR_TOKEN; again with a new token to renew it",
  ),
  Command.provide(withConnector),
);

const login = Command.make("login", { config }, () =>
  Effect.gen(function* () {
    const { t3 } = yield* Settings;
    const context = yield* Effect.context();

    const signedIn = yield* Effect.tryPromise({
      try: () =>
        loginT3({
          endpoint: t3.url,
          file: t3.credentialsFile,
          timeoutMs: Duration.toMillis(LOGIN_TIMEOUT),
          clientName: "Manual connector",
          onAuthorizationUrl: (url, callback) => {
            const { port } = new URL(callback);

            return say([
              `Open this URL and approve Supervised or higher in T3 Code:\n\n  ${url.href}\n`,
              `From another computer, forward the callback first: ssh -L ${port}:127.0.0.1:${port} <this machine>`,
              `Waiting for ${Duration.format(LOGIN_TIMEOUT)} …`,
            ]).pipe(Effect.runPromiseWith(context));
          },
        }),
      catch: t3Failed,
    });

    if (!signedIn.canWrite) {
      return yield* problem("Approved as Read only, which wakes nothing: log in again");
    }

    yield* Console.log("Signed in to T3. The sign-in stays on this machine");
    yield* inspected(t3, []);
  }),
).pipe(
  Command.withDescription("Sign in to T3 Code on this machine, with your browser (OAuth)"),
  Command.provide(settingsLayer),
);

const check = Command.make("check", { config }, () =>
  Effect.gen(function* () {
    const { projects, t3 } = yield* Settings;
    const ledger = yield* Ledger;
    const space = yield* Space;
    const bound = yield* ledger.verified;
    const open = yield* space.queue;

    yield* Console.log(`Space ${bound.space}: ${open.length} open wake-ups`);

    const problems = yield* inspected(
      t3,
      Arr.getSomes(Arr.map(projects, ({ hostProject }) => hostProject)),
    );

    if (Arr.isReadonlyArrayNonEmpty(problems)) {
      return yield* problem(Arr.join(problems, "\n"));
    }

    return yield* Console.log("Ready: every configured project is a T3 project");
  }),
).pipe(
  Command.withDescription("Check the space, the T3 sign-in and the projects; wakes nothing"),
  Command.provide(withSpace),
);

const run = Command.make("run", { config }, () =>
  Effect.gen(function* () {
    yield* onlyOne;

    const connector = yield* Connector;

    yield* connector.run;
  }).pipe(Effect.scoped),
).pipe(
  Command.withDescription("Wake threads until stopped (foreground)"),
  Command.provide(withConnector),
);

const status = Command.make("status", { config }, () =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    const bound = yield* ledger.verified;
    const waiting = yield* ledger.unsettled;

    yield* say([
      `Space ${bound.space} at ${bound.cloud_url}, T3 at ${bound.t3_url}`,
      ...Arr.map(waiting, (wake) =>
        Arr.join(
          [
            wake.session_id,
            wake.project_key,
            wake.state,
            wake.reason ?? "",
            wake.launch_blocked === 1 ? "needs `recover`" : "",
          ],
          "  ",
        ),
      ),
      waiting.length === 0 ? "Nothing waits" : `${waiting.length} wait`,
    ]);
  }),
).pipe(
  Command.withDescription("What this machine is bound to, and the wake-ups that wait; offline"),
  Command.provide(withLedger),
);

const recoverCommand = Command.make(
  "recover",
  {
    config,
    session: Argument.String("session").pipe(Argument.withDescription("ses_…, from `status`")),
    thread: Flag.String("thread").pipe(
      Flag.withDescription("The T3 thread that carries the session's wake-up"),
      Flag.optional,
    ),
    relaunch: Flag.Boolean("relaunch").pipe(
      Flag.withDescription("You checked T3, archived threads too: there is no such thread"),
      Flag.withDefault(false),
    ),
  },
  ({ relaunch, session, thread }) =>
    Effect.gen(function* () {
      if (Option.isSome(thread) === relaunch) {
        return yield* problem("Pass either --thread <id> or --relaunch");
      }

      // It decides about a thread `run` may be starting right now: one or the other.
      yield* onlyOne;

      const { wakeScheduled } = yield* recover(session, thread);

      return yield* Console.log(
        wakeScheduled
          ? "Recovered: its notes go out once the connector runs again"
          : "Recovered: no new notes",
      );
    }).pipe(Effect.scoped),
).pipe(
  Command.withDescription(
    "Settle a session whose thread is in doubt (delivery_unconfirmed); stop the connector first",
  ),
  Command.provide((input) => withSpace({ config: input.config })),
);

const rebind = Command.make("rebind", { config }, () =>
  Effect.gen(function* () {
    yield* onlyOne;

    const changes = yield* Effect.flatMap(Ledger, (ledger) => ledger.rebind);

    yield* say(
      Arr.isReadonlyArrayNonEmpty(changes)
        ? [...changes, "Accepted. Threads already started where they were are not woken any more"]
        : ["Nothing changed"],
    );
  }).pipe(Effect.scoped),
).pipe(
  Command.withDescription("Accept a changed project mapping; another T3 needs a new installation"),
  Command.provide(withLedger),
);

const connector = Command.make("connector").pipe(
  Command.withDescription("Wake T3 threads on this machine for a Manual Cloud space"),
  Command.withSubcommands([linkCommand, login, check, run, status, recoverCommand, rebind]),
);

Command.run(connector, { version: "0.1.0" }).pipe(
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain,
);
