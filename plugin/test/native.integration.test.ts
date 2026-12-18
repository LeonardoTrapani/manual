import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { inspectDocPageInk } from "../build/test-dist/core/docInk.js";
import { FakeSupernoteHost } from "./nodeAdapters.ts";
import { makeVisibleStroke } from "./reviewFixtures.ts";
import { it } from "node:test";
import { promisify } from "node:util";
import { startHarness, tool } from "../../test/helpers.ts";
import { makeSyntheticSketchPng, makeUnmarkedDocPagePng } from "./pngCodec.ts";

const classes = join(import.meta.dirname, "..", "build", "native", "classes");

const built = existsSync(join(classes, "io", "manual", "plugin", "ManualHttpClient.class"));

it(
  "accepts native lasso, context and ink once across a multipart retry",
  {
    skip: built ? false : "Run pnpm build:native first",
  },
  async () => {
    const h = await startHarness();

    try {
      const image = makeSyntheticSketchPng(40, 52);
      const page = makeUnmarkedDocPagePng(140, 187);
      const rect = { x: 10, y: 120, width: 40, height: 52 };

      const meta = {
        clientId: "native-retry",
        kind: "lasso",
        target: { pageKey: "native-page", projectKey: "locus" },
        page: { fileKind: "NOTE", page: 0, width: 140, height: 187 },
        rect,
      };

      const imgPath = join(h.dir, "selection.png");
      const pagePath = join(h.dir, "context.png");
      writeFileSync(imgPath, image);
      writeFileSync(pagePath, page);
      const java = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin", "java") : "java";

      const { stdout } = await promisify(execFile)(
        java,
        [
          "-cp",
          classes,
          join(import.meta.dirname, "NativeUpload.java"),
          h.url,
          h.dir,
          imgPath,
          pagePath,
          JSON.stringify(meta),
        ],
        { env: { ...process.env, MANUAL_TEST_TOKEN: h.deviceToken }, timeout: 30000 },
      );

      const [first, retry] = stdout
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line));

      assert.equal(retry.replayed, true);
      assert.equal(retry.prompt.id, first.prompt.id);

      const { result, data } = await tool(h, "manual_annotations", {
        sessionId: first.prompt.sessionId,
        includePageImages: true,
      });

      assert.equal(data.annotations.length, 1);
      assert.deepEqual(data.annotations[0].rect, rect);
      assert.deepEqual(data.annotations[0].ink, { version: 1 });
      const images = result.content.filter((block: { type: string }) => block.type === "image");
      assert.deepEqual(
        images.map((block: { data: string }) => block.data),
        [image, page].map((bytes) => Buffer.from(bytes).toString("base64")),
      );
    } finally {
      await h.close();
    }
  },
);

it(
  "keeps historical fingerprints and passes signed pen colors through ReadableNativeMap.getInt",
  { skip: built ? false : "Run pnpm build:native first" },
  async () => {
    const host = new FakeSupernoteHost("synthetic");
    const colors = [0xff000000];

    for (const [pen, fingerprint] of [
      [0, "b30fb435a299b066878f8faf517f1b730890523ee0110a0136605e4a19171a30"],
      [0x9d, "2da617206d494299296ead170ad70792fc4a9dd427644ad5abf7fe1c6fd2ae66"],
      [0xc9, "46972caaef6a588e5bb72d9eb9c4410a331e15dec166e0448a101d4b673ded28"],
      [0xfe, "a3b30f78e6a8d418138a08c79411e64802acca66b868b87c90fd03e4182f96d6"],
    ] as const) {
      const element = makeVisibleStroke("line", 1, 200);
      assert.ok(element.stroke);
      element.stroke.penColor = pen;
      host.docElementsByPage[0] = [element];
      const result = await inspectDocPageInk(host, "test.pdf", 0, { width: 1404, height: 1872 }, 1);
      assert.equal(result.status, "visible");
      assert.equal(result.fingerprint, fingerprint);
      colors.push(result.strokes[0].color);
    }

    const deps =
      process.env.MANUAL_ANDROID_CACHE_DIR || join(import.meta.dirname, "../.cache/android-deps");

    const output = join(classes, "../bridge-test");

    const cp = [output, join(deps, "react.jar"), join(deps, "kotlin-stdlib-2.0.21.jar")].join(
      delimiter,
    );

    const toolPath = (name: string) =>
      process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin", name) : name;

    await promisify(execFile)(toolPath("javac"), [
      "-cp",
      cp,
      "-d",
      output,
      join(import.meta.dirname, "Assertions.java"),
      join(import.meta.dirname, "NativeMap.java"),
      join(import.meta.dirname, "NativeColor.java"),
    ]);

    const { stdout } = await promisify(execFile)(toolPath("java"), [
      "-cp",
      cp,
      "NativeColor",
      ...colors.map(String),
    ]);

    assert.deepEqual(
      stdout.trim().split(/\s+/).map(Number),
      [0x7fffffff, -16777216, -11908534, -6645094, -1],
    );
  },
);
