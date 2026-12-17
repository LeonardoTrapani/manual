// The multipart bodies the tablet sends its images in, for a prompt and for a page of a review alike.

import { Effect, Option, Predicate, Schema } from "effect";
import * as Str from "effect/String";

import { uploadedImage, type UploadedImage } from "../core/blobs.ts";
import { AppError } from "../core/errors.ts";
import { parseJson } from "../core/json.ts";
import { LIMITS } from "../protocol/device.ts";
import { pngInfo } from "../render/png.ts";
import { failWith, readBody, unreadable } from "./web.ts";

/** The PNG in this part of the form, if the part is there. */
export const imagePart = (form: FormData, name: string) =>
  Effect.gen(function* () {
    const part = Option.fromNullOr(form.get(name));

    if (Option.isNone(part)) return Option.none<UploadedImage>();

    if (Predicate.isString(part.value)) {
      return yield* failWith(422, "invalid_image", `"${name}" must be a file part`);
    }

    const file = part.value;

    if (file.size > LIMITS.imageBytes) {
      return yield* failWith(
        413,
        "image_too_large",
        `"${name}" exceeds ${LIMITS.imageBytes} bytes`,
      );
    }

    const buffer = yield* Effect.tryPromise({ try: () => file.arrayBuffer(), catch: unreadable });
    const bytes = new Uint8Array(buffer);
    const info = pngInfo(bytes);

    if (Option.isNone(info)) {
      return yield* failWith(415, "unsupported_image", `"${name}" must be a PNG image`);
    }

    return Option.some(uploadedImage({ bytes, ...info.value }));
  });

/** The stroke data sent with an image: JSON text, kept exactly as it was sent. */
export const inkPart = (form: FormData) =>
  Effect.gen(function* () {
    const part = Option.fromNullOr(form.get("ink"));

    if (Option.isNone(part)) return Option.none<string>();

    const value = part.value;

    const text = Predicate.isString(value)
      ? value
      : yield* Effect.tryPromise({ try: () => value.text(), catch: unreadable });

    if (new TextEncoder().encode(text).byteLength > LIMITS.inkBytes) {
      return yield* failWith(413, "ink_too_large", `ink exceeds ${LIMITS.inkBytes} bytes`);
    }

    yield* parseJson(text);

    return Option.some(text);
  });

/** The form of a request, or what is wrong with it; `fields` names them for the error. */
export const uploadForm = (request: Request, fields: string) =>
  Effect.gen(function* () {
    const contentType = request.headers.get("content-type") ?? "";

    if (!Str.startsWith("multipart/form-data")(Str.toLowerCase(contentType))) {
      return yield* failWith(
        415,
        "multipart_required",
        `Send multipart/form-data with fields ${fields}`,
      );
    }

    const body = yield* readBody(request, LIMITS.uploadBytes);

    return yield* Effect.tryPromise({
      try: () => new Response(body, { headers: { "content-type": contentType } }).formData(),
      catch: () =>
        new AppError({
          status: 400,
          code: "invalid_multipart",
          message: "Malformed multipart body",
        }),
    });
  });

/** The form's `meta`, as `schema` has it; `invalidCode` is the error of one that does not fit. */
export const metaPart = <S extends Schema.Top & Schema.Codec<unknown, unknown>>(
  form: FormData,
  schema: S,
  invalidCode: string,
) =>
  Effect.gen(function* () {
    const raw = Option.filter(Option.fromNullOr(form.get("meta")), Predicate.isString);

    if (Option.isNone(raw)) {
      return yield* failWith(
        422,
        "missing_meta",
        'Multipart field "meta" (JSON string) is required',
      );
    }

    const value = yield* parseJson(raw.value);

    return yield* Schema.decodeEffect(schema)(value).pipe(
      Effect.mapError(
        (error) => new AppError({ status: 422, code: invalidCode, message: error.message }),
      ),
    );
  });

/** The form's `image`, which every upload has. */
export const requiredImage = (form: FormData) =>
  Effect.flatMap(
    imagePart(form, "image"),
    Option.match({
      onNone: () =>
        failWith(422, "missing_image", 'Multipart field "image" (PNG file) is required'),
      onSome: (image) => Effect.succeed(image),
    }),
  );
