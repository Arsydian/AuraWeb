/**
 * Talking to /api/v1 from the browser.
 *
 * The browser is signed in through Cloudflare Access: its CF_Authorization
 * cookie goes with every same-origin request, so there are no tokens here.
 * When the Access session runs out, Access answers API calls with a redirect
 * to its sign-in page. Fetch can't follow that across origins, so requests
 * use `redirect: "manual"` and treat the redirect as "signed out"; the app
 * then offers a reload, which takes the person through sign-in again.
 */
import { signal } from "@preact/signals";

/** Base path of the API. */
export const API = "/api/v1";

/** An error response from the API ({ error: { code, message } }) or the network. */
export class ApiError extends Error {
  constructor(
    /** HTTP status; 0 for network failures. */
    readonly status: number,
    /** Machine-readable code, e.g. "not_found", "forbidden", "offline". */
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** Set when the Access session has expired; the shell shows a sign-in prompt. */
export const signedOut = signal(false);

export interface RequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** JSON body. */
  json?: unknown;
  /** Raw body instead of JSON (a cover image); sent with its own type. */
  body?: Blob;
  /** Keep the request alive while the page unloads (progress on tab close). */
  keepalive?: boolean;
  signal?: AbortSignal;
}

/**
 * Call the API and return the parsed JSON response.
 * @param path Path under /api/v1, e.g. "/items?library=books".
 * @throws ApiError for HTTP errors, network failures, or an expired sign-in.
 */
export async function api<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (options.json !== undefined) headers["Content-Type"] = "application/json";
  else if (options.body) headers["Content-Type"] = options.body.type || "application/octet-stream";
  let response: Response;
  try {
    response = await fetch(API + path, {
      method: options.method ?? "GET",
      headers,
      body: options.json === undefined ? options.body : JSON.stringify(options.json),
      credentials: "same-origin",
      redirect: "manual",
      keepalive: options.keepalive,
      signal: options.signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    throw new ApiError(0, "offline", "Can't reach the server. Check your connection.");
  }

  // Access redirects to its sign-in page once the session is over.
  if (response.type === "opaqueredirect" || response.status === 401) {
    signedOut.value = true;
    throw new ApiError(401, "signed_out", "Your sign-in has expired.");
  }

  const text = await response.text();
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      // A non-JSON answer (e.g. an HTML error page from the edge).
      body = null;
    }
  }
  if (!response.ok) {
    const error = (body as { error?: { code?: string; message?: string } } | null)?.error;
    throw new ApiError(
      response.status,
      error?.code ?? "http_" + response.status,
      error?.message ?? `The server answered ${response.status}.`,
    );
  }
  return body as T;
}

/** Turn any thrown value into a sentence for the UI. */
export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return "Something went wrong.";
}

/** Build a query string from defined values only: { a: 1, b: undefined } → "?a=1". */
export function query(params: Record<string, string | number | boolean | null | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") search.set(key, String(value));
  }
  const s = search.toString();
  return s ? `?${s}` : "";
}
