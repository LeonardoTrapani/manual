// The image of a section as it is served and as it goes into a review PDF: drawn once, then kept.
// Keeping it is best effort: a render that cannot be cached is drawn again for the next caller.

import { Effect, Option, Result } from "effect";
import * as Arr from "effect/Array";

import { type Blobs, uploadedImage } from "../core/blobs.ts";
import { parseBody, typefaceOf, type Section, type Typeface } from "../core/document.ts";
import { attempt, notFound } from "../core/errors.ts";
import type { Store } from "../core/store.ts";
import { pngInfo } from "./png.ts";
import type { Rasterizer } from "./rasterizer.ts";
import { layoutSection, RENDER_LIMITS, type SectionRenderInput } from "./render.ts";

interface Services {
  readonly store: Store;
  readonly blobs: (typeof Blobs)["Service"];
  readonly rasterizer: (typeof Rasterizer)["Service"];
}

type SectionTarget = readonly [documentId: string, revision: number, sectionId: string];

interface SectionOfRevision {
  readonly documentId: string;
  readonly revision: number;
  readonly docTitle: string;
  readonly typeface: Typeface;
  readonly sessionId: string;
  readonly section: Section;
}

/** The text layer needs an embedded image's size, not its bytes: they stay out of the layout. */
const TEXT_ONLY = { limits: RENDER_LIMITS, href: (annotationId: string) => annotationId };

/** The bytes of every stored image a section embeds, by annotation. */
const embeddedImages = ({ blobs, store }: Services, body: string, sessionId: string) =>
  Effect.gen(function* () {
    const ids = Arr.filterMap(parseBody(body), (block) =>
      block.type === "image" ? Result.succeed(block.annotationId) : Result.failVoid,
    );

    const images = yield* Effect.forEach(
      Arr.dedupe(ids),
      (id) =>
        Effect.gen(function* () {
          const row = yield* attempt(() =>
            Option.fromUndefinedOr(store.annotationImage(id, sessionId)),
          );

          const bytes = yield* Effect.transposeOption(Option.map(row, blobs.load));

          return [id, Option.flatten(bytes)] as const;
        }),
      { concurrency: 1 },
    );

    return new Map(images);
  });

const inputOf = (services: Services, target: SectionOfRevision) =>
  Effect.map(
    embeddedImages(services, target.section.body, target.sessionId),
    (images): SectionRenderInput => ({
      docTitle: target.docTitle,
      documentId: target.documentId,
      revision: target.revision,
      typeface: target.typeface,
      section: target.section,
      annotationImage: (id) =>
        Option.fromUndefinedOr(images.get(id)).pipe(Option.flatten, Option.getOrNull),
    }),
  );

const cachedRender = ({ blobs, store }: Services, target: SectionTarget) =>
  Effect.gen(function* () {
    const row = yield* attempt(() => Option.fromUndefinedOr(store.getRender(...target)));

    const loaded = yield* Effect.transposeOption(Option.map(row, blobs.load));

    return Option.flatten(loaded);
  });

const cacheRender = ({ blobs, store }: Services, target: SectionTarget, png: Uint8Array) =>
  Option.match(pngInfo(png), {
    onNone: () => Effect.void,
    onSome: (info) =>
      blobs.stage(uploadedImage({ bytes: png, ...info })).pipe(
        Effect.flatMap((blob) => attempt(() => store.putRender(...target, blob))),
        Effect.scoped,
        // The render is already made: without its cache the next request draws it again.
        Effect.catch((error) => Effect.logWarning("manual: render not cached", error)),
      ),
  });

const drawn = (services: Services, input: SectionRenderInput) =>
  Effect.tap(services.rasterizer.sectionPng(input), (png) =>
    cacheRender(services, [input.documentId, input.revision, input.section.id], png),
  );

const orDrawn = (
  services: Services,
  cached: Option.Option<Uint8Array>,
  input: SectionRenderInput,
) =>
  Option.match(cached, {
    onNone: () => drawn(services, input),
    onSome: (png) => Effect.succeed(png),
  });

/** A section's PNG, from the cache when it is there. */
export const sectionPng = (services: Services, target: SectionTarget) =>
  Effect.gen(function* () {
    const cached = yield* cachedRender(services, target);

    if (Option.isSome(cached)) return cached.value;

    const [documentId, revision, sectionId] = target;

    const { doc, source } = yield* attempt(() =>
      services.store.requireRevision(documentId, revision),
    );

    const section = yield* attempt(() =>
      Option.getOrElse(
        Arr.findFirst(source.sections, (candidate) => candidate.id === sectionId),
        () => notFound("Section"),
      ),
    );

    const input = yield* inputOf(services, {
      documentId: doc.id,
      revision,
      docTitle: source.title,
      typeface: typefaceOf(source),
      sessionId: doc.session_id,
      section,
    });

    return yield* drawn(services, input);
  });

/** A section's PNG and the text it shows, positioned on it. */
export const sectionPngWithText = (services: Services, target: SectionOfRevision) =>
  Effect.gen(function* () {
    const input = yield* inputOf(services, target);
    const { textRuns } = layoutSection(input, "monospace", TEXT_ONLY);

    const cached = yield* cachedRender(services, [
      target.documentId,
      target.revision,
      target.section.id,
    ]);

    const png = yield* orDrawn(services, cached, input);

    return { png, textRuns };
  });
