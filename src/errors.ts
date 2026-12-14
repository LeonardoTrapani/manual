import { Data } from "effect";

/** Every expected failure carries an HTTP status and a stable machine code. */
export class AppError extends Data.TaggedError("AppError")<{
  readonly status: number;
  readonly code: string;
  readonly message: string;
  readonly details?: unknown;
}> {}

export const fail = (status: number, code: string, message: string, details?: unknown): never => {
  throw new AppError({ status, code, message, details });
};

export const badRequest = (message: string, details?: unknown) => fail(400, "bad_request", message, details);
export const unprocessable = (code: string, message: string, details?: unknown) =>
  fail(422, code, message, details);
export const notFound = (what: string) => fail(404, "not_found", `${what} not found`);
export const unauthorized = (message = "Missing or invalid credentials") => fail(401, "unauthorized", message);
export const forbidden = (code: string, message: string) => fail(403, code, message);

export const toAppError = (cause: unknown): AppError =>
  cause instanceof AppError
    ? cause
    : new AppError({ status: 500, code: "internal", message: "Internal error", details: String(cause) });
