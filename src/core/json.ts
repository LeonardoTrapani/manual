// JSON text in and out of the service, as Effects: a body that does not parse is an AppError, never
// an exception.

import { Effect, Schema } from "effect";

import { AppError, toAppError } from "./errors.ts";

const JsonText = Schema.fromJsonString(Schema.Json);

/** JSON text of a value the service built itself. */
export const jsonText = <A>(value: A) =>
  Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(value).pipe(
    Effect.mapError(toAppError),
  );

/** The JSON value of a request body; `invalid_json` (400) when it is not JSON. */
export const parseJson = (text: string) =>
  Schema.decodeEffect(JsonText)(text).pipe(
    Effect.mapError(
      (cause) =>
        new AppError({
          status: 400,
          code: "invalid_json",
          message: "Body is not valid JSON",
          cause,
        }),
    ),
  );
