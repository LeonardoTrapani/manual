import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { provisioned } from "@manual/cloud/test/fixtures/clients.ts";
import { Config, Effect, Fiber, FileSystem, Option, Path, Schedule, Stream } from "effect";
import * as Arr from "effect/Array";
import { ChildProcess } from "effect/process";
import * as Str from "effect/String";
import { TestClock } from "effect/testing";

import { localCloud } from "./fixtures/cloud.ts";
import { fakeT3, issueToken, machine, note, run, settle, wakes } from "./fixtures/world.ts";

/** The command line as docs/CONNECTOR.md uses it: real processes, killed as a machine kills them. */

const MAIN = `${import.meta.dirname}/../src/main.ts`;

const connector = (args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}) =>
  Effect.gen(function* () {
    const searchPath = yield* Config.String("PATH");

    return yield* ChildProcess.make(process.execPath, [MAIN, ...args], {
      extendEnv: false,
      env: { PATH: searchPath, ...env },
      forceKillAfter: "5 seconds",
    });
  });

const finished = (args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}) =>
  Effect.gen(function* () {
    const child = yield* connector(args, env);
    const output = yield* child.all.pipe(Stream.decodeText, Stream.mkString);
    const code = yield* child.exitCode;

    return { code: Number(code), output };
  }).pipe(Effect.scoped);

/** Waits, in real time, for another process to get there. */
const eventually = (check: () => boolean) =>
  Effect.suspend(() => (check() ? Effect.void : Effect.fail("not yet"))).pipe(
    Effect.retry(Schedule.spaced("50 millis").pipe(Schedule.upTo({ duration: "20 seconds" }))),
    TestClock.withLive,
  );

describe("The connector's command line", () => {
  it("links, signs in, checks, and keeps waking after it is killed", () =>
    run(
      Effect.gen(function* () {
        const cloud = yield* localCloud;
        const t3 = yield* fakeT3();
        const space = yield* provisioned(cloud.url, "Leo");
        const { token } = yield* issueToken(cloud.url, space.space);
        const mac = yield* machine({ cloud: cloud.url, t3: t3.url });
        const config = ["--config", mac.file];

        const early = yield* finished(["run", ...config]);

        // The test is the user's browser: it opens the URL the command prints.
        const signedIn = yield* Effect.gen(function* () {
          const child = yield* connector(["login", ...config]);

          const lines = yield* child.all.pipe(
            Stream.decodeText,
            Stream.splitLines,
            Stream.tap((line) =>
              Option.match(Option.fromNullOr(/^\s*(http\S+)\s*$/u.exec(line)), {
                onNone: () => Effect.void,
                onSome: ([, url = ""]) => Effect.promise(() => t3.browse(new URL(url))),
              }),
            ),
            Stream.runCollect,
          );

          const code = yield* child.exitCode;

          return { code: Number(code), output: Arr.join(lines, "\n") };
        }).pipe(Effect.scoped);

        const linked = yield* finished(["link", ...config], { MANUAL_CONNECTOR_TOKEN: token });
        const checked = yield* finished(["check", ...config]);

        assert.equal(early.code, 1);
        assert.match(early.output, /not linked to a space yet/u);
        assert.deepEqual([linked.code, signedIn.code, checked.code], [0, 0, 0]);
        assert.match(signedIn.output, /proj-locus\s+Locus/u);
        assert.match(linked.output, new RegExp(`Linked to space ${space.space}`, "u"));
        assert.match(checked.output, /0 open wake-ups[\s\S]*proj-locus\s+Locus[\s\S]*Ready/u);

        yield* note(cloud.url, space.device, "page-0001");

        const outputs = yield* Effect.forEach(
          [1, 2],
          (wake) =>
            Effect.gen(function* () {
              const child = yield* connector(["run", ...config]);

              const log = yield* child.all.pipe(
                Stream.decodeText,
                Stream.mkString,
                Effect.forkScoped,
              );

              yield* eventually(() => wakes(t3)[0] === wake);

              const twice = yield* finished(["run", ...config]);

              const recovering = yield* finished([
                "recover",
                "ses_000000000000",
                "--relaunch",
                ...config,
              ]);

              assert.equal(recovering.code, 1);
              assert.match(recovering.output, /Another connector runs/u);

              // SIGKILL: no farewell, whatever it was doing.
              yield* child.kill({ killSignal: "SIGKILL" });
              settle(t3);
              yield* note(cloud.url, space.device, "page-0001", `next-000${wake}`);

              const text = yield* Fiber.join(log);

              return [twice.output, text] as const;
            }).pipe(Effect.scoped),
          { concurrency: 1 },
        );

        const status = yield* finished(["status", ...config]);

        const everything = Arr.join(
          [linked.output, signedIn.output, checked.output, status.output, ...Arr.flatten(outputs)],
          "\n",
        );

        assert.match(outputs[0]?.[0] ?? "", /Another connector runs/u);
        assert.deepEqual(wakes(t3), [2]);
        assert.equal(status.code, 0);
        assert.match(status.output, new RegExp(`Space ${space.space} at http`, "u"));
        assert.doesNotMatch(everything, /mnl_con_/u);

        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const signIn = yield* fs.readFileString(path.join(mac.dataDir, "t3-oauth.json"));
        const access = /"access_token":\s*"([^"]+)"/u.exec(signIn)?.[1] ?? "";

        assert.ok(access !== "" && !Str.includes(access)(everything));
      }),
    ));

  it("refuses a token in clear text over the network, and one that is not its kind", () =>
    run(
      Effect.gen(function* () {
        const plain = yield* machine({
          cloud: "http://manual.example.com",
          t3: "http://127.0.0.1:9/mcp",
        });

        const mac = yield* machine({
          cloud: "https://manual.example.com",
          t3: "http://127.0.0.1:9/mcp",
        });

        const env = { MANUAL_CONNECTOR_TOKEN: "mnl_agt_not-a-connector.7K2M9Q" };
        const clear = yield* finished(["link", "--config", plain.file], env);
        const wrong = yield* finished(["link", "--config", mac.file], env);
        const unsure = yield* finished(["recover", "ses_x", "--config", mac.file]);

        assert.deepEqual([clear.code, wrong.code, unsure.code], [1, 1, 1]);
        assert.match(clear.output, /cloud\.url must be https/u);
        assert.match(wrong.output, /Not a connector token/u);
        assert.match(unsure.output, /--thread <id> or --relaunch/u);
        assert.doesNotMatch(wrong.output, /not-a-connector/u);
      }),
    ));
});
