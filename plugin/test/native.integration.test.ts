import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
    const h = await startHarness({ host: "none" });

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
