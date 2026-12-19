/** The reader moved on while Open latest was preparing the PDF. */
export const OPEN_FILE_CHANGED = new Error("The open file changed. Tap Open latest again.");

function isNonNullObject(value: unknown): value is object {
  return value !== null && value !== undefined && Object(value) === value;
}

/**
 * React Native / Hermes-safe Error check without `instanceof` or `Error.isError`.
 * Rejects plain objects (including forged `Symbol.toStringTag`) while supporting
 * Error subclasses, DOMException, and cross-realm Error instances.
 */
export function isErrorValue(value: unknown): value is Error {
  if (!isNonNullObject(value)) {
    return false;
  }

  if (Error.prototype.isPrototypeOf(value)) {
    return true;
  }

  return (
    !(Symbol.toStringTag in value) && Object.prototype.toString.call(value) === "[object Error]"
  );
}

/**
 * Extracts a non-empty primitive string message from an Error value, returning `fallback`
 * for non-Error values, empty messages, or non-string `.message` properties so callers
 * (including token redaction and React text nodes) always receive a safe string.
 */
export function getErrorMessage(cause: unknown, fallback: string): string {
  if (!isErrorValue(cause)) {
    return fallback;
  }

  const message = cause.message;

  if (
    Object(message) !== message &&
    Object.prototype.toString.call(message) === "[object String]" &&
    message.length > 0
  ) {
    return message;
  }

  return fallback;
}
