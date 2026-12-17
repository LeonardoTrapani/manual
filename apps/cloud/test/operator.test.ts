import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Config, Effect, Stream } from "effect";
import * as Arr from "effect/Array";
import { ChildProcess } from "effect/process";
import * as Str from "effect/String";
import { sha256 } from "manual/src/core/ids.ts";

import { decoded, deviceGet, mcpClient, pair, Paired } from "./fixtures/clients.ts";
import { createWorkspaceWithMockGoogle, openBrowserJar } from "./fixtures/browser.ts";
import { OPERATOR_TOKEN, run, runningStack, stateDirectory, withAuthD1 } from "./fixtures/stack.ts";

/** The operator's command line, as docs/CLOUD.md uses it, against the Worker on workerd. */

const SCRIPT = `${import.meta.dirname}/../scripts/operator.ts`;

const operator = (args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}) =>
  Effect.gen(function* () {
    const searchPath = yield* Config.String("PATH");

    const child = yield* ChildProcess.make(process.execPath, [SCRIPT, ...args], {
      extendEnv: false,
      env: { PATH: searchPath, ...env },
      forceKillAfter: "5 seconds",
    });

    const output = yield* child.all.pipe(Stream.decodeText, Stream.mkString);
    const code = yield* child.exitCode;

    return { output: Str.trim(output), code };
  }).pipe(Effect.scoped);

const firstWord = (output: string) => Arr.headNonEmpty(Str.split(/\s/u)(output));

describe("The operator's command line", () => {
  it("makes a token and its digest without a Worker", () =>
    run(
      Effect.gen(function* () {
        const { output } = yield* operator(["new-token"]);

        const [, token = "", digest = ""] =
          /^MANUAL_OPERATOR_TOKEN=(mnl_opr_[\w-]{43})\nMANUAL_OPERATOR_TOKEN_SHA256=(\w+)$/u.exec(
            output,
          ) ?? [];

        assert.notEqual(token, "");
        assert.equal(digest, sha256(token));
      }),
    ));

  it("never sends the token in clear text", () =>
    run(
      Effect.gen(function* () {
        const env = { MANUAL_CLOUD_URL: "http://example.invalid", MANUAL_OPERATOR_TOKEN: "secret" };
        const { code, output } = yield* operator(["spaces"], env);

        assert.equal(code, 1);
        assert.match(output, /MANUAL_CLOUD_URL must be https/u);
        assert.doesNotMatch(output, /secret/u);
      }),
    ));

  it("says the connector token was removed, and where T3 Code connects instead", () =>
    run(
      Effect.gen(function* () {
        const env = { MANUAL_CLOUD_URL: "https://manual.example.com", MANUAL_OPERATOR_TOKEN: "x" };
        const { code, output } = yield* operator(["connector-token", "7K2M9Q"], env);

        assert.equal(code, 1);
        assert.match(
          output,
          /T3 connector support was removed in 0\.1\.0-alpha\.2\. Connect T3 Code as a normal MCP client at https:\/\/manual\.example\.com\/mcp\./u,
        );
      }),
    ));

  it("takes a space from nothing to a paired tablet and an agent, and back", () =>
    run(
      Effect.gen(function* () {
        const dir = yield* stateDirectory;
        const url = yield* runningStack(dir);
        const env = { MANUAL_CLOUD_URL: url, MANUAL_OPERATOR_TOKEN: OPERATOR_TOKEN };

        const ok = (...args: ReadonlyArray<string>) =>
          operator(args, env).pipe(
            Effect.tap(({ code, output }) => Effect.sync(() => assert.equal(code, 0, output))),
            Effect.map(({ output }) => output),
          );

        const space = yield* ok("create-space", "Prova", "--project", "locus=Locus");

        const listed = yield* ok("spaces");

        assert.equal(listed, `${space}  Prova`);

        const code = yield* Effect.map(ok("pair", Str.toLowerCase(space)), firstWord);
        const paired = yield* pair(url, code);

        assert.equal(paired.status, 201);

        const agent = yield* ok("agent-token", space, "portatile");

        yield* mcpClient(url, agent);

        const credentials = yield* ok("credentials", space);

        assert.match(credentials, /device {2}Nomad/u);
        assert.match(credentials, /agent {2}portatile/u);

        yield* ok("update-space", space, "Prova 2", "--project", "casa=Casa mia");

        const { deviceId, token } = yield* decoded(paired, Paired);
        const projects = yield* deviceGet(url, token, "/projects");

        assert.match(new TextDecoder().decode(projects.bytes), /Casa mia/u);

        yield* ok("revoke", space, deviceId);

        const stopped = yield* deviceGet(url, token, "/projects");

        assert.equal(stopped.status, 401);

        const again = yield* operator(["revoke", space, deviceId], env);

        assert.deepEqual([again.code, /credential_not_found/u.test(again.output)], [1, true]);

        // delete-space requires an explicit matching --confirm flag.
        const missingConfirm = yield* operator(["delete-space", space], env);

        assert.equal(missingConfirm.code, 1);
        assert.match(missingConfirm.output, /--confirm/u);

        const wrongConfirm = yield* operator(["delete-space", space, "--confirm", "WRONG1"], env);

        assert.equal(wrongConfirm.code, 1);

        const deleted = yield* ok("delete-space", space, "--confirm", space);

        assert.match(deleted, new RegExp(`Deleted ${space}`, "u"));

        const afterDelete = yield* ok("spaces");

        assert.equal(afterDelete, "");

        // A Google sign-up's workspace: the command also deletes the person, with their sessions,
        // account, consents and tokens, and frees the sign-up slot.
        const jar = yield* openBrowserJar;
        const google = yield* createWorkspaceWithMockGoogle(url, jar, "Leaving User");

        const before = yield* ok("spaces");

        assert.match(before, new RegExp(google.spaceId, "u"));

        yield* ok("delete-space", google.spaceId, "--confirm", google.spaceId);

        const after = yield* ok("spaces");

        assert.equal(after, "");

        const session = yield* jar.send(`${url}/api/auth/get-session`, { mode: "cors" });

        assert.equal(Str.trim(session.body), "null");

        const left = yield* withAuthD1(dir, (db) =>
          Arr.map(
            ["user", "session", "account", "oauthConsent", "oauthRefreshToken", "user_spaces"],
            (table) => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n ?? -1),
          ),
        );

        assert.deepEqual(left, [0, 0, 0, 0, 0, 0]);
      }),
    ));
});
