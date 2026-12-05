/**
 * Minimal client for the SteBriTra API, always same-origin under /api (nginx in production, a
 * Next rewrite in dev). Every POST carries the CSRF header the API requires and a JSON body.
 * Never throws: network failures come back as `{ ok: false, status: 0, error: "network" }`.
 */

export const API_BASE = "/api";
export const CSRF_HEADER = "X-Stebritra-Csrf";

export type ApiResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; error: string; body?: Record<string, unknown> };

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Shape of `user` in /auth/me and /auth/email/verify (apps/api PublicUser). */
export interface PublicUser {
  id: string;
  email: string;
  displayName: string;
  role: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

async function readJson(res: Response): Promise<unknown> {
  if (res.status === 204) return null;
  const type = res.headers.get("content-type") ?? "";
  if (!type.includes("application/json")) return null;
  try {
    return await res.json();
  } catch {
    return null;
  }
}

async function request<T>(
  method: "GET" | "POST",
  path: string,
  body: unknown,
  fetchImpl: FetchLike,
  extraHeaders: Record<string, string> = {},
): Promise<ApiResult<T>> {
  if (!path.startsWith("/") || path.startsWith("//")) {
    throw new Error("API path must be a relative path starting with a single /");
  }
  const headers: Record<string, string> = { ...extraHeaders, Accept: "application/json" };
  const init: RequestInit = { method, headers, credentials: "same-origin", cache: "no-store" };
  if (method === "POST") {
    headers["Content-Type"] = "application/json";
    headers[CSRF_HEADER] = "1";
    init.body = JSON.stringify(body ?? {});
  }

  let res: Response;
  try {
    res = await fetchImpl(API_BASE + path, init);
  } catch {
    return { ok: false, status: 0, error: "network" };
  }
  const payload = await readJson(res);
  if (res.ok) return { ok: true, status: res.status, data: payload as T };
  const error =
    isRecord(payload) && typeof payload.error === "string" ? payload.error : `http_${res.status}`;
  return isRecord(payload)
    ? { ok: false, status: res.status, error, body: payload }
    : { ok: false, status: res.status, error };
}

// `fetch` is read at call time (not captured at import) so tests and polyfills can replace it.
const defaultFetch: FetchLike = (input, init) => fetch(input, init);

export function apiGet<T>(path: string, fetchImpl: FetchLike = defaultFetch, headers?: Record<string, string>): Promise<ApiResult<T>> {
  return request<T>("GET", path, undefined, fetchImpl, headers);
}

export function apiPost<T>(
  path: string,
  body: unknown = {},
  fetchImpl: FetchLike = defaultFetch,
  headers?: Record<string, string>,
): Promise<ApiResult<T>> {
  return request<T>("POST", path, body, fetchImpl, headers);
}
