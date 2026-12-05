import { describe, expect, it, vi } from "vitest";
import { apiGet, apiPost, type FetchLike } from "./api";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function mockFetch(res: Response | Error) {
  return vi.fn<FetchLike>(async () => {
    if (res instanceof Error) throw res;
    return res;
  });
}

describe("apiPost", () => {
  it("sends JSON with the CSRF header to the same-origin /api path", async () => {
    const fetchImpl = mockFetch(jsonResponse(202, { ok: true }));
    const res = await apiPost("/auth/email/start", { email: "a@b.co" }, fetchImpl);

    expect(res).toEqual({ ok: true, status: 202, data: { ok: true } });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("/api/auth/email/start");
    expect(init?.method).toBe("POST");
    expect(init?.credentials).toBe("same-origin");
    expect(init?.body).toBe(JSON.stringify({ email: "a@b.co" }));
    const headers = init?.headers as Record<string, string>;
    expect(headers["X-Stebritra-Csrf"]).toBe("1");
    expect(headers["Content-Type"]).toBe("application/json");
  });

  it("sends an empty JSON object when there is no body", async () => {
    const fetchImpl = mockFetch(new Response(null, { status: 204 }));
    const res = await apiPost("/auth/logout", undefined, fetchImpl);
    expect(res).toEqual({ ok: true, status: 204, data: null });
    expect(fetchImpl.mock.calls[0][1]?.body).toBe("{}");
  });

  it("returns the API error code on failure", async () => {
    const res = await apiPost("/auth/email/start", {}, mockFetch(jsonResponse(429, { error: "rate_limited" })));
    expect(res).toEqual({ ok: false, status: 429, error: "rate_limited", body: { error: "rate_limited" } });
  });

  it("falls back to http_<status> for non-JSON or unexpected error bodies", async () => {
    const html = new Response("<h1>Bad gateway</h1>", { status: 502, headers: { "content-type": "text/html" } });
    expect(await apiPost("/auth/email/peek", {}, mockFetch(html))).toEqual({
      ok: false,
      status: 502,
      error: "http_502",
    });
    expect(await apiPost("/auth/email/peek", {}, mockFetch(jsonResponse(400, { message: "x" })))).toEqual({
      ok: false,
      status: 400,
      error: "http_400",
      body: { message: "x" },
    });
  });

  it("maps a network failure to status 0 instead of throwing", async () => {
    const res = await apiPost("/auth/email/start", {}, mockFetch(new TypeError("Failed to fetch")));
    expect(res).toEqual({ ok: false, status: 0, error: "network" });
  });

  it("refuses absolute or protocol-relative paths", async () => {
    const fetchImpl = mockFetch(jsonResponse(200, {}));
    await expect(apiPost("https://evil.example/x", {}, fetchImpl)).rejects.toThrow();
    await expect(apiPost("//evil.example/x", {}, fetchImpl)).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("apiGet", () => {
  it("sends no CSRF header and no body", async () => {
    const user = { id: "u1", email: "a@b.co", displayName: "A", role: "user" };
    const fetchImpl = mockFetch(jsonResponse(200, { user }));
    const res = await apiGet("/auth/me", fetchImpl);

    expect(res).toEqual({ ok: true, status: 200, data: { user } });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("/api/auth/me");
    expect(init?.method).toBe("GET");
    expect(init?.body).toBeUndefined();
    expect((init?.headers as Record<string, string>)["X-Stebritra-Csrf"]).toBeUndefined();
  });

  it("reports 401 as a failure", async () => {
    const res = await apiGet("/auth/me", mockFetch(jsonResponse(401, { error: "unauthenticated" })));
    expect(res).toEqual({ ok: false, status: 401, error: "unauthenticated", body: { error: "unauthenticated" } });
  });
});

describe("extra headers", () => {
  it("sends an Authorization header but never lets it replace the fixed ones", async () => {
    const fetchImpl = mockFetch(jsonResponse(200, {}));
    await apiGet("/v1/cashout/account", fetchImpl, { Authorization: "Bearer t", Accept: "text/html" });
    await apiPost("/v1/cashout/link", {}, fetchImpl, { Authorization: "Bearer t", "X-Stebritra-Csrf": "0" });
    const get = fetchImpl.mock.calls[0][1]?.headers as Record<string, string>;
    const post = fetchImpl.mock.calls[1][1]?.headers as Record<string, string>;
    expect(get.Authorization).toBe("Bearer t");
    expect(get.Accept).toBe("application/json");
    expect(post.Authorization).toBe("Bearer t");
    expect(post["X-Stebritra-Csrf"]).toBe("1");
  });
});
