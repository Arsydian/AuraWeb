/**
 * Small helpers for declaring OpenAPI routes without repeating boilerplate.
 */
import type { z } from "@hono/zod-openapi";
import { ErrorSchema } from "../../../shared/schemas";

/** A JSON response entry for createRoute's `responses`. */
export function jsonResponse<T extends z.ZodType>(schema: T, description: string) {
  return { content: { "application/json": { schema } }, description };
}

/** A JSON request body entry for createRoute's `request.body`. */
export function jsonBody<T extends z.ZodType>(schema: T) {
  return { content: { "application/json": { schema } }, required: true };
}

/** Standard error responses, documented on every route that can return them. */
export const errorResponses = {
  400: jsonResponse(ErrorSchema, "Invalid request"),
  401: jsonResponse(ErrorSchema, "Not signed in"),
  403: jsonResponse(ErrorSchema, "Not allowed for your role"),
  404: jsonResponse(ErrorSchema, "Not found"),
  429: jsonResponse(ErrorSchema, "Rate limited"),
} as const;

/** Security requirement shared by every authenticated route (documentation only). */
export const authSecurity: Array<Record<string, string[]>> = [{ accessJwt: [] }, { serviceToken: [], deviceToken: [] }];
