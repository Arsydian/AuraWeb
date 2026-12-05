/**
 * HTTP errors with a consistent JSON body:
 *   { "error": { "code": "not_found", "message": "Book not found" } }
 *
 * Route handlers throw ApiError; the app's error handler (worker/app.ts) turns
 * it into the response. Anything else becomes a 500 without leaking details.
 */

/** Machine-readable error codes used across the API. */
export type ErrorCode =
  | "bad_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "payload_too_large"
  | "range_not_satisfiable"
  | "rate_limited"
  | "unavailable"
  | "internal";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export const badRequest = (message: string) => new ApiError(400, "bad_request", message);
export const unauthorized = (message = "Sign in required") => new ApiError(401, "unauthorized", message);
export const forbidden = (message = "You don't have permission to do that") => new ApiError(403, "forbidden", message);
export const notFound = (message = "Not found") => new ApiError(404, "not_found", message);
export const conflict = (message: string) => new ApiError(409, "conflict", message);
export const rateLimited = (message = "Too many requests, try again in a minute") =>
  new ApiError(429, "rate_limited", message);

/** JSON body for an error response. */
export function errorBody(code: ErrorCode, message: string) {
  return { error: { code, message } };
}
