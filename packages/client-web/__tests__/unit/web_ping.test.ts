import { describe, expect, it, vi } from "vitest";
import { createClient } from "../../src";

describe("ping request parameters", () => {
  it("sends SELECT overrides in the headers and URL", async () => {
    const fetchStub = vi.fn<typeof fetch>(async () => new Response("Ok."));
    const client = createClient({
      fetch: fetchStub,
      http_headers: { "x-test": "default" },
    });
    const result = await client.ping({
      select: true,
      auth: { access_token: "test-token" },
      http_headers: { "x-test": "override" },
      query_id: "ping-id",
      clickhouse_settings: { max_threads: 2 },
      session_id: "ping-session",
      role: ["reader", "writer"],
    });
    expect(result).toEqual({ success: true });
    const [url, init] = fetchStub.mock.calls[0];
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe("Bearer test-token");
    expect(headers.get("x-test")).toBe("override");
    const params = new URL(String(url)).searchParams;
    expect(params.get("query_id")).toBe("ping-id");
    expect(params.get("max_threads")).toBe("2");
    expect(params.get("session_id")).toBe("ping-session");
    expect(params.getAll("role")).toEqual(["reader", "writer"]);
    await client.close();
  });

  it("forwards cancellation to fetch", async () => {
    const controller = new AbortController();
    const client = createClient({
      fetch: async (_, init) => {
        controller.abort();
        init?.signal?.throwIfAborted();
        return new Response("Ok.");
      },
    });
    const result = await client.ping({
      select: true,
      abort_signal: controller.signal,
    });
    expect(result).toMatchObject({
      success: false,
      error: { message: "The user aborted a request." },
    });
    await client.close();
  });
});
