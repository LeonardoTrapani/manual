import { Data, Effect } from "effect";

/** Every expected failure carries an HTTP status and a stable machine code. */
export class AppError extends Data.TaggedError("AppError")<{
  readonly status: number;
  readonly code: string;
  readonly message: string;
  readonly details?: unknown;
  /** The failure this one narrows, kept for logs; never sent to a client. */
  readonly cause?: unknown;
}> {}

const fail = (status: number, code: string, message: string, details?: unknown): never => {
  throw new AppError({ status, code, message, details });
};

export const unprocessable = (code: string, message: string, details?: unknown) =>
  fail(422, code, message, details);

export const notFound = (what: string) => fail(404, "not_found", `${what} not found`);

export const forbidden = (code: string, message: string) => fail(403, code, message);

export const conflict = (code: string, message: string) => fail(409, code, message);

export const toAppError = (cause: unknown): AppError =>
  cause instanceof AppError
    ? cause
    : new AppError({
        status: 500,
        code: "internal",
        message: "Internal error",
        cause,
      });

/** Runs a synchronous store call, which signals expected failures by throwing an AppError. */
export const attempt = <A>(run: () => A): Effect.Effect<A, AppError> =>
  Effect.try({ try: run, catch: toAppError });
