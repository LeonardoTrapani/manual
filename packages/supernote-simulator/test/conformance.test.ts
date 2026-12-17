import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import {
  Effect,
  FileSystem,
  Layer,
  Match,
  Path,
  Predicate,
  Result,
  type Scope,
  Stream,
} from "effect";
import * as Arr from "effect/Array";
import { FetchHttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { ChildProcess } from "effect/process";
import * as Str from "effect/String";

import {
  createManualNativeStorage,
  resolveTrustedPrivateFile,
  resolveTrustedPublicWorkspaceFile,
  resolveTrustedSourceFile,
  validatePinnedHttpsUrl,
} from "../src/nativeStorage.ts";
import { NetworkController } from "../src/network.ts";
import { createBlankRgba, encodePng } from "../src/png.ts";

/**
 * JVM conformance suite: compiles our production Java classes
 * (PathGuard.java, OriginGuard.java, ManualHttpClient.java) alongside test/NativeConformance.java
 * and verifies that src/nativeStorage.ts makes identical allow/reject decisions, error codes,
 * redirect refusals, PNG checks, and multipart HTTP requests.
 */

const platform = Layer.mergeAll(
  NodeServices.layer,
  NodeHttpServer.layerTest,
  FetchHttpClient.layer,
);

type TestEnv = Layer.Success<typeof platform> | Scope.Scope;

const runTest = <A, E>(eff: Effect.Effect<A, E, TestEnv>) =>
  eff.pipe(Effect.scoped, Effect.provide(platform), Effect.runPromise);

const THIS_DIR = fileURLToPath(new URL(".", import.meta.url));

const compileJavaHarness = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const classesDir = yield* fs.makeTempDirectoryScoped({ prefix: "manual-java-conf-" });
  const javaSrcDir = path.resolve(THIS_DIR, "../../../plugin/android-native/src/io/manual/plugin");

  const sources = [
    path.join(javaSrcDir, "OriginGuard.java"),
    path.join(javaSrcDir, "PathGuard.java"),
    path.join(javaSrcDir, "ManualHttpClient.java"),
    path.join(THIS_DIR, "NativeConformance.java"),
  ];

  const proc = yield* ChildProcess.make("javac", ["-d", classesDir, ...sources], {
    forceKillAfter: "15 seconds",
  });

  const out = yield* proc.all.pipe(Stream.decodeText, Stream.mkString);
  const code = yield* proc.exitCode;

  assert.equal(code, 0, `javac failed: ${out}`);

  const invoke = (args: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const child = yield* ChildProcess.make(
        "java",
        ["-cp", classesDir, "NativeConformance", ...args],
        {
          forceKillAfter: "15 seconds",
        },
      );

      const stdout = yield* child.stdout.pipe(Stream.decodeText, Stream.mkString);
      const exitCode = yield* child.exitCode;
      assert.equal(exitCode, 0, `java exited with ${exitCode}: ${stdout}`);

      return Str.trim(stdout);
    }).pipe(Effect.scoped);

  return { classesDir, invoke };
});

interface CapturedRequest {
  readonly method: string;
  readonly url: string;
  readonly auth: string;
  readonly contentType: string;
  readonly body: Buffer;
}

const startConformanceServer = Effect.gen(function* () {
  const server = yield* HttpServer.HttpServer;
  const captured: Array<CapturedRequest> = [];

  const handler = Effect.gen(function* () {
    const req = yield* HttpServerRequest.HttpServerRequest;
    const rawBuf = yield* req.arrayBuffer;
    const body = Buffer.from(rawBuf);
    const auth = req.headers.authorization ?? "";
    const contentType = req.headers["content-type"] ?? "";
    const pathname = Str.startsWith("http")(req.url) ? new URL(req.url).pathname : req.url;

    captured.push({
      method: req.method,
      url: pathname,
      auth,
      contentType,
      body,
    });

    if (pathname === "/redirect-302") {
      return HttpServerResponse.empty({
        status: 302,
        headers: { location: "https://evil.example/steal" },
      });
    }

    if (pathname === "/redirect-307") {
      return HttpServerResponse.empty({
        status: 307,
        headers: { location: "https://evil.example/steal" },
      });
    }

    if (pathname === "/echo") {
      return HttpServerResponse.text(
        `{"ok":true,"method":"${req.method}","bytes":${body.byteLength}}`,
        {
          status: 200,
          contentType: "application/json",
        },
      );
    }

    if (pathname === "/upload") {
      return HttpServerResponse.text(`{"accepted":true,"bytes":${body.byteLength}}`, {
        status: 202,
        contentType: "application/json",
      });
    }

    return HttpServerResponse.text('{"error":{"code":"not_found"}}', {
      status: 404,
      contentType: "application/json",
    });
  });

  yield* server.serve(handler);

  const baseUrl = Match.value(server.address).pipe(
    Match.tags({
      InetAddressV4: (addr) => `http://127.0.0.1:${addr.port}`,
      InetAddressV6: (addr) => `http://127.0.0.1:${addr.port}`,
    }),
    Match.orElse(() => "http://127.0.0.1:0"),
  );

  return { baseUrl, captured };
});

interface JavaOutcome {
  readonly ok: boolean;
  readonly code: string;
  readonly rest: string;
}

function parseJavaOutcome(line: string): JavaOutcome {
  if (Str.startsWith("OK:")(line)) {
    return { ok: true, code: "OK", rest: Str.slice(3)(line) };
  }

  const parts = Str.split(":")(line);

  return { ok: false, code: parts[1] ?? "ERR", rest: Arr.join(Arr.drop(parts, 2), ":") };
}

function errorCodeOf(cause: unknown): string {
  if (Predicate.isObject(cause) && "code" in cause && Predicate.isString(cause.code)) {
    return cause.code;
  }

  return "UNKNOWN";
}

describe("NativeStorage JVM conformance against Android Java classes", () => {
  it("matches OriginGuard.validatePinnedHttpsUrl on allow and reject cases", () =>
    runTest(
      Effect.gen(function* () {
        const harness = yield* compileJavaHarness;

        const cases: ReadonlyArray<readonly [string, string, boolean]> = [
          ["https://manual.sim.local/v1/device/projects", "https://manual.sim.local", true],
          ["https://MANUAL.SIM.LOCAL:443/v1/pair", "https://manual.sim.local", true],
          ["https://manual.sim.local:8443/v1/pair", "https://manual.sim.local:8443", true],
          ["http://manual.sim.local/v1/pair", "https://manual.sim.local", false],
          ["https://manual.sim.local/v1/pair", "http://manual.sim.local", false],
          ["https://evil.example/v1/pair", "https://manual.sim.local", false],
          ["https://manual.sim.local:9443/v1/pair", "https://manual.sim.local:8443", false],
          ["https://user:pass@manual.sim.local/v1/pair", "https://manual.sim.local", false],
          ["https://manual.sim.local/v1/pair", "https://user:pass@manual.sim.local", false],
        ];

        yield* Effect.forEach(
          cases,
          ([urlStr, expectedOrigin, shouldAllow]) =>
            Effect.gen(function* () {
              const rawOut = yield* harness.invoke(["origin", urlStr, expectedOrigin]);
              const javaRes = parseJavaOutcome(rawOut);
              const tsRes = yield* Effect.result(validatePinnedHttpsUrl(urlStr, expectedOrigin));

              assert.equal(
                javaRes.ok,
                shouldAllow,
                `Java mismatch for ${urlStr} vs ${expectedOrigin}`,
              );
              assert.equal(
                Result.isSuccess(tsRes),
                javaRes.ok,
                `TS vs Java mismatch for ${urlStr} vs ${expectedOrigin}`,
              );
            }),
          { concurrency: 1 },
        );
      }),
    ));

  it("matches PathGuard confinement on private, public, traversal, and symlink escape cases", () =>
    runTest(
      Effect.gen(function* () {
        const harness = yield* compileJavaHarness;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "manual-path-conf-" });
        const filesDir = path.join(root, "files");
        const extDir = path.join(root, "external");
        const outsideFile = path.join(root, "outside.txt");
        yield* fs.writeFileString(outsideFile, "secret");

        const net = new NetworkController();

        const storage = yield* createManualNativeStorage({
          filesDir,
          externalStorageDir: extDir,
          network: net,
        });

        yield* fs.makeDirectory(storage.privateRoot, { recursive: true });
        const escapeLink = path.join(storage.privateRoot, "escape-link");
        yield* fs.symlink(outsideFile, escapeLink);

        const privateCases: ReadonlyArray<readonly [string, string, boolean]> = [
          [storage.privateRoot, "state/manual-state.json", true],
          [storage.privateRoot, "../escape.txt", false],
          [storage.privateRoot, "/etc/passwd", false],
          [storage.privateRoot, "escape-link", false],
          [path.join(root, "other-root"), "state.json", false],
        ];

        yield* Effect.forEach(
          privateCases,
          ([reqRoot, relPath, shouldAllow]) =>
            Effect.gen(function* () {
              const rawOut = yield* harness.invoke([
                "private",
                storage.privateRoot,
                reqRoot,
                relPath,
              ]);

              const javaRes = parseJavaOutcome(rawOut);

              const tsRes = yield* Effect.result(
                resolveTrustedPrivateFile(storage.privateRoot, reqRoot, relPath),
              );

              assert.equal(javaRes.ok, shouldAllow, `Java private mismatch for ${relPath}`);
              assert.equal(
                Result.isSuccess(tsRes),
                javaRes.ok,
                `TS vs Java private mismatch for ${relPath}`,
              );

              if (javaRes.ok && Result.isSuccess(tsRes)) {
                assert.equal(tsRes.success, javaRes.rest);
              }
            }),
          { concurrency: 1 },
        );

        const publicCases: ReadonlyArray<readonly [string, string, string, boolean]> = [
          [storage.externalStorageDir, "Note/Manual", "plan_v1.note", true],
          [storage.externalStorageDir, "MyStyle/Manual", "tile_p0.png", true],
          [storage.externalStorageDir, "Document/Manual", "Plan v1 ab12cd.pdf", true],
          [storage.externalStorageDir, "Document/Manual", "../Other/plan.pdf", false],
          [storage.externalStorageDir, "Document/Other", "plan.pdf", false],
          [storage.externalStorageDir, "Note/Manual", "../escape.note", false],
          [path.join(root, "wrong-ext"), "Note/Manual", "plan.note", false],
        ];

        yield* Effect.forEach(
          publicCases,
          ([reqExt, subdir, relPath, shouldAllow]) =>
            Effect.gen(function* () {
              const rawOut = yield* harness.invoke([
                "public",
                storage.externalStorageDir,
                reqExt,
                subdir,
                relPath,
              ]);

              const javaRes = parseJavaOutcome(rawOut);

              const tsRes = yield* Effect.result(
                resolveTrustedPublicWorkspaceFile({
                  trustedExternalRoot: storage.externalStorageDir,
                  requestedExternalRoot: reqExt,
                  allowedSubdir: subdir,
                  relPath,
                }),
              );

              assert.equal(
                javaRes.ok,
                shouldAllow,
                `Java public mismatch for ${subdir}/${relPath}`,
              );
              assert.equal(Result.isSuccess(tsRes), javaRes.ok, "TS vs Java public mismatch");
            }),
          { concurrency: 1 },
        );

        const sourceCases: ReadonlyArray<readonly [string, boolean]> = [
          [path.join(storage.privateRoot, "outbox/a.png"), true],
          [outsideFile, false],
          [escapeLink, false],
        ];

        yield* Effect.forEach(
          sourceCases,
          ([srcPath, shouldAllow]) =>
            Effect.gen(function* () {
              const rawOut = yield* harness.invoke(["source", storage.privateRoot, srcPath]);
              const javaRes = parseJavaOutcome(rawOut);

              const tsRes = yield* Effect.result(
                resolveTrustedSourceFile([storage.privateRoot], srcPath),
              );

              assert.equal(javaRes.ok, shouldAllow, `Java source mismatch for ${srcPath}`);
              assert.equal(Result.isSuccess(tsRes), javaRes.ok, "TS vs Java source mismatch");
            }),
          { concurrency: 1 },
        );

        // PathGuard.sha256File against the simulator's sha256File on a PDF in Document/Manual.
        const pdfPath = path.join(storage.externalStorageDir, "Document", "Manual", "plan.pdf");
        yield* fs.makeDirectory(path.dirname(pdfPath), { recursive: true });
        yield* fs.writeFileString(pdfPath, "%PDF-1.7\n% conformance bytes\n%%EOF\n");
        const javaHashLine = yield* harness.invoke(["hash", pdfPath]);
        const javaHash = parseJavaOutcome(javaHashLine);
        const tsHash = yield* Effect.promise(() => storage.sha256File(pdfPath));
        assert.equal(javaHash.ok, true, javaHash.rest);
        assert.equal(`${tsHash.sha256}:${tsHash.byteLength}`, javaHash.rest);
      }),
    ));

  it("matches ManualHttpClient on JSON, redirects, PNG validation, and real multipart HTTP uploads", () =>
    runTest(
      Effect.gen(function* () {
        const harness = yield* compileJavaHarness;
        const srv = yield* startConformanceServer;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "manual-http-conf-" });
        const origin = "https://manual.sim.local";
        const net = new NetworkController();
        net.mapOrigin(origin, srv.baseUrl);

        const storage = yield* createManualNativeStorage({
          filesDir: path.join(root, "files"),
          externalStorageDir: path.join(root, "external"),
          network: net,
        });

        // 1. Real JSON POST
        const rawJsonOut = yield* harness.invoke([
          "requestJson",
          srv.baseUrl,
          "POST",
          `${origin}/echo`,
          origin,
          "tok_test_123",
          '{"hello":"world"}',
          "5000",
        ]);

        const javaJson = parseJavaOutcome(rawJsonOut);

        const tsJson = yield* Effect.promise(() =>
          storage.requestJson(
            "POST",
            `${origin}/echo`,
            origin,
            "tok_test_123",
            '{"hello":"world"}',
            5000,
          ),
        );

        assert.equal(javaJson.ok, true);
        assert.equal(javaJson.rest, `${tsJson.status}:${tsJson.body}`);

        // 2. Disallowed method refusal
        const rawPutOut = yield* harness.invoke([
          "requestJson",
          srv.baseUrl,
          "PUT",
          `${origin}/echo`,
          origin,
          "",
          "",
          "5000",
        ]);

        const javaPut = parseJavaOutcome(rawPutOut);

        const tsPutErr = yield* Effect.tryPromise({
          try: () => storage.requestJson("PUT", `${origin}/echo`, origin, null, null, 5000),
          catch: errorCodeOf,
        }).pipe(Effect.flip);

        assert.equal(javaPut.ok, false);
        assert.equal(tsPutErr, javaPut.code);

        // 3. Redirect refusal (302 & 307)
        yield* Effect.forEach(
          ["/redirect-302", "/redirect-307"],
          (redirPath) =>
            Effect.gen(function* () {
              const rawRedirOut = yield* harness.invoke([
                "requestJson",
                srv.baseUrl,
                "GET",
                `${origin}${redirPath}`,
                origin,
                "tok_secret",
                "",
                "5000",
              ]);

              const javaRedir = parseJavaOutcome(rawRedirOut);

              const tsRedirCode = yield* Effect.tryPromise({
                try: () =>
                  storage.requestJson(
                    "GET",
                    `${origin}${redirPath}`,
                    origin,
                    "tok_secret",
                    null,
                    5000,
                  ),
                catch: errorCodeOf,
              }).pipe(Effect.flip);

              assert.equal(javaRedir.ok, false);
              assert.equal(javaRedir.code, "HTTP_REDIRECT_BLOCKED");
              assert.equal(tsRedirCode, "HTTP_REDIRECT_BLOCKED");
            }),
          { concurrency: 1 },
        );

        // 4. Invalid PNG rejection on multipart upload
        const badPng = path.join(storage.privateRoot, "outbox/not-a-png.png");
        yield* fs.makeDirectory(path.dirname(badPng), { recursive: true });
        yield* fs.writeFileString(badPng, "definitely not a png");

        const rawBadPngOut = yield* harness.invoke([
          "upload",
          srv.baseUrl,
          `${origin}/upload`,
          origin,
          "tok_1",
          '{"clientId":"c1"}',
          storage.privateRoot,
          badPng,
          "page.png",
          "",
          "",
          "5000",
        ]);

        const javaBadPng = parseJavaOutcome(rawBadPngOut);

        const tsBadPngCode = yield* Effect.tryPromise({
          try: () =>
            storage.uploadPromptMultipart(
              `${origin}/upload`,
              origin,
              "tok_1",
              '{"clientId":"c1"}',
              badPng,
              "page.png",
              null,
              null,
              5000,
            ),
          catch: errorCodeOf,
        }).pipe(Effect.flip);

        assert.equal(javaBadPng.ok, false);
        assert.equal(javaBadPng.code, "INVALID_PNG");
        assert.equal(tsBadPngCode, "INVALID_PNG");

        // 5. Real multipart upload with image + context page + ink
        const imgPath = path.join(storage.privateRoot, "outbox/lasso.png");
        const pagePath = path.join(storage.privateRoot, "outbox/page.png");
        const inkPath = path.join(storage.privateRoot, "outbox/ink.json");
        const pngBytes = encodePng(createBlankRgba(8, 8, 240));
        yield* fs.writeFile(imgPath, pngBytes);
        yield* fs.writeFile(pagePath, pngBytes);
        yield* fs.writeFileString(inkPath, '{"strokes":[]}');

        srv.captured.length = 0;

        const rawUploadOut = yield* harness.invoke([
          "upload",
          srv.baseUrl,
          `${origin}/upload`,
          origin,
          "tok_upload",
          '{"clientId":"c2","kind":"lasso"}',
          storage.privateRoot,
          imgPath,
          "lasso.png",
          pagePath,
          inkPath,
          "5000",
        ]);

        const javaUpload = parseJavaOutcome(rawUploadOut);

        const tsUpload = yield* Effect.promise(() =>
          storage.uploadPromptMultipart(
            `${origin}/upload`,
            origin,
            "tok_upload",
            '{"clientId":"c2","kind":"lasso"}',
            imgPath,
            "lasso.png",
            pagePath,
            inkPath,
            5000,
          ),
        );

        assert.equal(javaUpload.ok, true);
        assert.equal(tsUpload.status, 202);
        assert.equal(srv.captured.length, 2);

        const [javaReq, tsReq] = srv.captured;
        assert.ok(javaReq !== undefined && tsReq !== undefined);
        assert.equal(javaReq.auth, "Bearer tok_upload");
        assert.equal(tsReq.auth, "Bearer tok_upload");

        for (const snippet of [
          'name="meta"',
          '{"clientId":"c2","kind":"lasso"}',
          'name="image"; filename="lasso.png"',
          'name="page"; filename="context-page.png"',
          'name="ink"',
          '{"strokes":[]}',
        ]) {
          assert.ok(
            Str.includes(snippet)(javaReq.body.toString("latin1")),
            `Java multipart missing ${snippet}`,
          );
          assert.ok(
            Str.includes(snippet)(tsReq.body.toString("latin1")),
            `TS multipart missing ${snippet}`,
          );
        }
      }),
    ));
});
