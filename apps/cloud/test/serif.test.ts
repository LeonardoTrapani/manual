import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Resvg } from "@resvg/resvg-js";
import { Effect, Option, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { layoutSection } from "manual/src/render/render.ts";
import { renderSectionPng } from "manual/test/fixtures/node/resvg.ts";
import { readPdfIndependent } from "manual/test/fixtures/pdfRead.ts";
import { decodePng } from "manual/test/fixtures/pngDecode.ts";
import { SERIF_SECTION } from "manual/test/fixtures/serifSection.ts";

import {
  call,
  deviceGet,
  mcpClient,
  pageNote,
  PROJECT,
  provisioned,
  request,
  sendNote,
} from "./fixtures/clients.ts";
import { run, runningStack, stateDirectory } from "./fixtures/stack.ts";

/** A serif page from the renderer Worker in workerd, against the same page from a local Manual. */

const Published = Schema.Struct({ documentId: Schema.String, typeface: Schema.String });

const Exported = Schema.Struct({
  files: Schema.Struct({ clean: Schema.Struct({ url: Schema.String }) }),
});

const TITLE = "Design review · 26 March 2026";

// Without a note in the space, the image block stands for its missing image in both.
const SECTION = { ...SERIF_SECTION, body: Str.replace("ann_note", "ann_none")(SERIF_SECTION.body) };

describe("Serif pages on workerd", () => {
  it("have the same size, lines and drawing as on a local Manual, and one PDF page each", () =>
    run(
      Effect.gen(function* () {
        const directory = yield* stateDirectory;
        const url = yield* runningStack(directory);
        const { agent, device } = yield* provisioned(url, "Serif");
        const client = yield* mcpClient(url, agent);

        const { data } = yield* call(
          client,
          "manual_publish",
          { projectKey: PROJECT.key, title: TITLE, typeface: "serif", sections: [SECTION] },
          Published,
        );

        assert.equal(data.typeface, "serif");

        const hosted = yield* deviceGet(
          url,
          device,
          `/documents/${data.documentId}/revisions/1/sections/${SECTION.id}.png`,
        );

        assert.equal(hosted.status, 200);

        const input = {
          docTitle: TITLE,
          documentId: data.documentId,
          revision: 1,
          typeface: "serif",
          section: SECTION,
          annotationImage: () => null,
        } as const;

        const png = renderSectionPng(input, { fontFamily: "ignored", fontFile: Option.none() });
        const here = decodePng(png);
        const there = decodePng(hosted.bytes);

        assert.deepEqual([there.width, there.height], [here.width, here.height]);

        const different = Arr.countBy(
          Array.from(here.px),
          (value, at) => Math.abs(value - (there.px[at] ?? 0)) > 32,
        );

        assert.ok(different < 50, `${different} pixels differ`);

        const { data: exported } = yield* call(
          client,
          "manual_export",
          { documentId: data.documentId, format: "pdf" },
          Exported,
        );

        const file = yield* request(exported.files.clean.url);

        const pdf = yield* Effect.acquireRelease(
          readPdfIndependent(file.bytes),
          (doc) => doc.close,
        );

        const text = Arr.join(
          Arr.map(pdf.pages, (page) => page.text),
          "\n",
        );

        assert.equal(pdf.pageCount, 1);

        for (const line of layoutSection(input, "ignored").textRuns) {
          assert.ok(Str.includes(Str.trim(line.text))(text), `the hosted PDF has "${line.text}"`);
        }
      }),
    ));

  it("keeps identical height and PDF text alignment when embedded images hit the 8 MP budget", () =>
    run(
      Effect.gen(function* () {
        const directory = yield* stateDirectory;
        const url = yield* runningStack(directory);
        const { agent, device } = yield* provisioned(url, "Serif Budget");

        const fullPage = new Resvg(
          '<svg xmlns="http://www.w3.org/2000/svg" width="1404" height="1872"><rect width="1000" height="1000" fill="#222"/></svg>',
        )
          .render()
          .asPng();

        const uploaded = yield* sendNote(url, device, {
          meta: pageNote("serif-budget-note"),
          image: fullPage,
        });

        const PromptAck = Schema.Struct({
          prompt: Schema.Struct({ id: Schema.String, sessionId: Schema.String }),
        });

        const { prompt } = yield* Schema.decodeEffect(Schema.fromJsonString(PromptAck))(
          new TextDecoder().decode(uploaded.bytes),
        );

        const client = yield* mcpClient(url, agent);

        const section = {
          id: "one",
          title: "Photos",
          body: `${Str.repeat(4)(`![](annotation:${prompt.id})\n\n`)}After`,
        };

        const { data } = yield* call(
          client,
          "manual_publish",
          { sessionId: prompt.sessionId, title: "Test", typeface: "serif", sections: [section] },
          Published,
        );

        const hosted = yield* deviceGet(
          url,
          device,
          `/documents/${data.documentId}/revisions/1/sections/one.png`,
        );

        assert.equal(hosted.status, 200);

        const input = {
          docTitle: "Test",
          documentId: data.documentId,
          revision: 1,
          typeface: "serif" as const,
          section,
          annotationImage: () => fullPage,
        };

        const localPng = renderSectionPng(input, {
          fontFamily: "ignored",
          fontFile: Option.none(),
        });

        const here = decodePng(localPng);
        const there = decodePng(hosted.bytes);

        assert.deepEqual([there.width, there.height], [here.width, here.height]);

        const { data: exported } = yield* call(
          client,
          "manual_export",
          { documentId: data.documentId, format: "pdf" },
          Exported,
        );

        const file = yield* request(exported.files.clean.url);

        const pdf = yield* Effect.acquireRelease(
          readPdfIndependent(file.bytes),
          (doc) => doc.close,
        );

        assert.equal(pdf.pageCount, 1);

        const pageText = pdf.pages[0]?.text ?? "";

        assert.ok(
          Str.includes("After")(pageText),
          `expected "After" in PDF text, got: ${pageText}`,
        );
        assert.ok(
          Str.includes(data.documentId)(pageText),
          `expected footer documentId in PDF text, got: ${pageText}`,
        );
      }),
    ));
});
