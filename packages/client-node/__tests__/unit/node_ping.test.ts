import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import { beforeEach, describe, expect, it } from "vitest";
import { createClient, type ClickHouseClient } from "../../src";

describe("ping request parameters", () => {
  let client: ClickHouseClient;
  let request: IncomingMessage;
  let controller: AbortController | undefined;

  beforeEach(async () => {
    controller = undefined;
    const server = createServer((req, res) => {
      request = req;
      if (controller) {
        controller.abort();
      } else {
        res.end("Ok.");
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected a TCP address");
    }
    client = createClient({
      url: `http://127.0.0.1:${address.port}`,
      http_headers: { "x-test": "default" },
      request_timeout: 2000,
    });
    return async () => {
      await client.close();
      server.close();
      server.closeAllConnections();
    };
  });

  it("sends SELECT overrides in the headers and URL", async () => {
    const result = await client.ping({
      select: true,
      auth: { username: "alice", password: "test" },
      http_headers: { "x-test": "override" },
      query_id: "ping-id",
      clickhouse_settings: { max_threads: 2 },
      session_id: "ping-session",
      role: ["reader", "writer"],
    });
    expect(result).toEqual({ success: true });
    expect(request.headers.authorization).toBe(`Basic ${btoa("alice:test")}`);
    expect(request.headers["x-test"]).toBe("override");
    const params = new URL(request.url ?? "", "http://localhost").searchParams;
    expect(params.get("query_id")).toBe("ping-id");
    expect(params.get("max_threads")).toBe("2");
    expect(params.get("session_id")).toBe("ping-session");
    expect(params.getAll("role")).toEqual(["reader", "writer"]);
  });

  it("overrides headers with select disabled", async () => {
    const result = await client.ping({
      select: false,
      http_headers: { "x-test": "override" },
    });
    expect(result).toEqual({ success: true });
    expect(request.url).toBe("/ping");
    expect(request.headers["x-test"]).toBe("override");
  });

  it.each([true, false])(
    "aborts an in-flight ping with select=%s",
    async (select) => {
      controller = new AbortController();
      const result = await client.ping({
        select,
        abort_signal: controller.signal,
      });
      expect(result).toMatchObject({
        success: false,
        error: { message: "The user aborted a request." },
      });
    },
  );
});
