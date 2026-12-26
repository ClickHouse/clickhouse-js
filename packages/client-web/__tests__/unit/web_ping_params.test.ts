import { describe, it, expect } from "vitest";
import { createSimpleWebTestClient } from "../utils/simple_web_client";

describe("[Web] ping per-call params", () => {
  function createRecordingClient() {
    const requests: Array<{ url: URL; headers: Headers }> = [];
    const mockedFetch: typeof fetch = async (input, init) => {
      requests.push({
        url: new URL(String(input)),
        headers: new Headers(init?.headers),
      });
      return new Response("ping\n", { status: 200 });
    };
    const client = createSimpleWebTestClient({
      url: "http://localhost:8123",
      username: "client_user",
      password: "client_pw",
      http_headers: { "x-instance": "foo" },
      fetch: mockedFetch,
    });
    return { client, requests };
  }

  it("sends the per-call params with the request", async () => {
    const { client, requests } = createRecordingClient();
    const result = await client.ping({
      select: true,
      auth: { username: "ping_user", password: "ping_pw" },
      http_headers: { "x-per-call": "bar" },
      query_id: "my-query-id",
      session_id: "my-session",
      role: ["r1", "r2"],
      clickhouse_settings: { max_execution_time: 5 },
    });
    expect(result).toEqual({ success: true });
    expect(requests).toHaveLength(1);
    const { url, headers } = requests[0]!;
    expect(headers.get("authorization")).toBe(
      `Basic ${btoa("ping_user:ping_pw")}`,
    );
    expect(headers.get("x-instance")).toBe("foo");
    expect(headers.get("x-per-call")).toBe("bar");
    expect(url.searchParams.get("query")).toBe("SELECT 'ping'");
    expect(url.searchParams.get("query_id")).toBe("my-query-id");
    expect(url.searchParams.get("session_id")).toBe("my-session");
    expect(url.searchParams.getAll("role")).toEqual(["r1", "r2"]);
    expect(url.searchParams.get("max_execution_time")).toBe("5");
    await client.close();
  });

  it("uses the client credentials without per-call params", async () => {
    const { client, requests } = createRecordingClient();
    expect(await client.ping()).toEqual({ success: true });
    const { url, headers } = requests[0]!;
    expect(headers.get("authorization")).toBe(
      `Basic ${btoa("client_user:client_pw")}`,
    );
    expect([...url.searchParams.keys()].sort()).toEqual(["query", "query_id"]);
    await client.close();
  });

  it("stops when the abort signal fires", async () => {
    const hangingFetch: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new Error("aborted")),
        );
      });
    const client = createSimpleWebTestClient({
      url: "http://localhost:8123",
      fetch: hangingFetch,
    });
    const controller = new AbortController();
    const ping = client.ping({
      select: true,
      abort_signal: controller.signal,
    });
    controller.abort();
    expect(await ping).toEqual({
      success: false,
      error: expect.objectContaining({
        message: expect.stringContaining("The user aborted a request"),
      }),
    });
    await client.close();
  });

  it("does not replace the abort handler of a query with the same signal", async () => {
    const aborted: string[] = [];
    const hangingFetch: typeof fetch = (input, init) =>
      new Promise((_resolve, reject) => {
        const isPing = new URL(String(input)).searchParams.has("query");
        init?.signal?.addEventListener("abort", () => {
          aborted.push(isPing ? "ping" : "query");
          reject(new Error("aborted"));
        });
      });
    const client = createSimpleWebTestClient({
      url: "http://localhost:8123",
      request_timeout: 1_000,
      fetch: hangingFetch,
    });
    const controller = new AbortController();
    const query = client
      .query({ query: "SELECT 1", abort_signal: controller.signal })
      .catch((err: Error) => err.message);
    const pings = [1, 2].map(() =>
      client.ping({ select: true, abort_signal: controller.signal }),
    );
    controller.abort();
    expect(await query).toContain("The user aborted a request");
    for (const result of await Promise.all(pings)) {
      expect(result).toEqual({
        success: false,
        error: expect.objectContaining({
          message: expect.stringContaining("The user aborted a request"),
        }),
      });
    }
    expect(aborted.sort()).toEqual(["ping", "ping", "query"]);
    await client.close();
  });
});
