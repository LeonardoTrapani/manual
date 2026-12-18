/**
 * Hands two synthetic PDFs to a throwaway in-process server (no account, no deployment) the way an
 * agent with a file system does: manual_upload_pdf, then a raw PUT of the bytes, for v1 and v2 of one
 * document. Then reads them back as the tablet does, and writes what it saw to <outDir>: the picker
 * page, each downloaded PDF, and a report comparing digests, sizes and page counts.
 *
 *   node scripts/pdf-upload-proof.ts <outDir> <v1.pdf> <v2.pdf>
 */
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Clock, Console, Effect, FileSystem, Layer, Path, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as Str from "effect/String";

import { sha256 } from "../src/core/ids.ts";
import { jsonText } from "../src/core/json.ts";
import { first } from "../src/core/sql.ts";
import { startHarness, tool } from "../test/helpers.ts";

const UploadLink = Schema.Struct({
  becomes: Schema.Struct({ title: Schema.String, revision: Schema.Int }),
  expiresAt: Schema.String,
  upload: Schema.Struct({ url: Schema.String }),
  picker: Schema.Struct({ url: Schema.String }),
});

const Uploaded = Schema.Struct({
  documentId: Schema.String,
  revision: Schema.Int,
  sha256: Schema.String,
  byteLength: Schema.Int,
  pageCount: Schema.NullOr(Schema.Int),
  filename: Schema.String,
});

const ReviewFileAnswer = Schema.Struct({
  reviewFile: Schema.Struct({ kind: Schema.String, pdf: Schema.String, sha256: Schema.String }),
});

class HarnessFailed extends Schema.TaggedError<HarnessFailed, { readonly brand: unique symbol }>()(
  "HarnessFailed",
  { cause: Schema.Defect() },
) {}

const promised = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => HarnessFailed.make({ cause }) });

const send = (request: HttpClientRequest.HttpClientRequest) =>
  Effect.gen(function* () {
    const response = yield* HttpClient.execute(request);
    const bytes = yield* response.arrayBuffer;

    return { status: response.status, headers: response.headers, bytes: new Uint8Array(bytes) };
  });

const textOf = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

const proof = (dir: string, files: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    yield* fs.makeDirectory(dir, { recursive: true });

    const h = yield* Effect.acquireRelease(
      promised(() => startHarness()),
      (started) => Effect.ignore(promised(() => started.close())),
    );

    const asTablet = (route: string) =>
      send(
        HttpClientRequest.get(`${h.url}${route}`).pipe(
          HttpClientRequest.bearerToken(h.deviceToken),
        ),
      );

    const revisions = yield* Effect.forEach(
      files,
      (file, index) =>
        Effect.gen(function* () {
          const bytes = yield* fs.readFile(file);

          const previous =
            index === 0
              ? undefined
              : first(
                  h.app.db.sql.exec<{ readonly id: string }>(
                    "SELECT id FROM documents WHERE kind = 'pdf'",
                  ),
                );

          const args =
            previous === undefined
              ? { title: "Field guide", projectKey: "locus" }
              : { documentId: previous.id, baseRevision: index, note: "v2 of the field guide" };

          const asked = yield* promised(() => tool(h, "manual_upload_pdf", args));
          const link = yield* Schema.decodeUnknownEffect(UploadLink)(asked.data);
          const picker = yield* send(HttpClientRequest.get(link.picker.url));

          yield* fs.writeFile(path.join(dir, `picker-v${index + 1}.html`), picker.bytes);

          const started = yield* Clock.currentTimeMillis;

          const put = yield* send(
            HttpClientRequest.bodyUint8Array(
              HttpClientRequest.put(link.upload.url),
              bytes,
              "application/pdf",
            ),
          );

          const finished = yield* Clock.currentTimeMillis;

          const stored = yield* Schema.decodeEffect(Schema.fromJsonString(Uploaded))(
            textOf(put.bytes),
          );

          const reused = yield* send(
            HttpClientRequest.bodyUint8Array(
              HttpClientRequest.put(link.upload.url),
              bytes,
              "application/pdf",
            ),
          );

          return {
            input: path.basename(file),
            inputBytes: bytes.byteLength,
            inputSha256: sha256(bytes),
            link: { becomes: link.becomes, expiresAt: link.expiresAt, pickerStatus: picker.status },
            put: { status: put.status, milliseconds: finished - started },
            stored,
            reusedLinkStatus: reused.status,
          };
        }),
      { concurrency: 1 },
    );

    const documentId = revisions[0]?.stored.documentId ?? "";

    const downloads = yield* Effect.forEach(
      revisions,
      (revision) =>
        Effect.gen(function* () {
          const answer = yield* asTablet(
            `/v1/device/documents/${documentId}/revisions/${revision.stored.revision}/review`,
          );

          const { reviewFile } = yield* Schema.decodeEffect(
            Schema.fromJsonString(ReviewFileAnswer),
          )(textOf(answer.bytes));

          const original = yield* asTablet(reviewFile.pdf);
          const name = `downloaded-v${revision.stored.revision}.pdf`;

          yield* fs.writeFile(path.join(dir, name), original.bytes);

          return {
            file: name,
            route: reviewFile.pdf,
            status: original.status,
            sha256: sha256(original.bytes),
            headerSha256: original.headers["x-manual-sha256"] ?? null,
            byteIdentical: sha256(original.bytes) === revision.inputSha256,
          };
        }),
      { concurrency: 1 },
    );

    const listedOld = yield* asTablet("/v1/device/documents");
    const listedNew = yield* asTablet("/v1/device/documents?kinds=plan,pdf");

    const report = {
      scenario:
        "An agent with a file system hands v1 then v2 of a synthetic 36-page PDF to Manual by manual_upload_pdf and a raw PUT; the tablet reads each revision back.",
      revisions,
      downloads,
      devicesWithoutKindsSeeIt: Str.includes(documentId)(textOf(listedOld.bytes)),
      devicesWithKindsSeeIt: Str.includes(documentId)(textOf(listedNew.bytes)),
      storedPieces: h.app.db.sql
        .exec("SELECT revision, part FROM pdf_chunks ORDER BY revision, part")
        .toArray().length,
    };

    const text = yield* jsonText(report);

    yield* fs.writeFileString(path.join(dir, "report.json"), `${text}\n`);
    yield* Console.log(text);
  });

const program = Effect.gen(function* () {
  const path = yield* Path.Path;
  const [, , out = "", ...files] = process.argv;

  if (out === "" || files.length === 0) {
    return yield* Console.error(
      "Usage: node scripts/pdf-upload-proof.ts <outDir> <v1.pdf> [<v2.pdf> …]",
    );
  }

  return yield* proof(path.resolve(out), files);
});

const platform = Layer.merge(NodeServices.layer, FetchHttpClient.layer);

program.pipe(Effect.scoped, Effect.provide(platform), NodeRuntime.runMain);
