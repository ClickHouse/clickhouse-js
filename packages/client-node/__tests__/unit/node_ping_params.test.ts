import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Http from "http";
import type { AddressInfo } from "net";
import type { ClickHouseClient } from "@clickhouse/client";
import { ClickHouseLogLevel, createClient } from "@clickhouse/client";

describe("[Node.js] ping per-call params", () => {
  let server: Http.Server;
  let client: ClickHouseClient;
  let requests: Array<{ url: URL; headers: Http.IncomingHttpHeaders }>;

  beforeEach(async () => {
    requests = [];
    server = Http.createServer((req, res) => {
      requests.push({
        url: new URL(req.url ?? "", "http://localhost"),
        headers: req.headers,
      });
      res.end("Ok.\n");
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    // SAFETY: the server listens on a TCP port, see above
    const { port } = server.address() as AddressInfo;
    client = createClient({
      url: `http://127.0.0.1:${port}`,
      username: "client_user",
      password: "client_pw",
      http_headers: { "x-instance": "foo" },
    });
  });

  afterEach(async () => {
    await client.close();
    await new Promise((resolve) => server.close(resolve));
  });

  it("sends the per-call params in the SELECT mode", async () => {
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
    expect(headers["authorization"]).toBe(basicAuth("ping_user", "ping_pw"));
    expect(headers["x-instance"]).toBe("foo");
    expect(headers["x-per-call"]).toBe("bar");
    expect(url.searchParams.get("query")).toBe("SELECT 'ping'");
    expect(url.searchParams.get("query_id")).toBe("my-query-id");
    expect(url.searchParams.get("session_id")).toBe("my-session");
    expect(url.searchParams.getAll("role")).toEqual(["r1", "r2"]);
    expect(url.searchParams.get("max_execution_time")).toBe("5");
  });

  it("uses the client credentials without per-call auth", async () => {
    expect(await client.ping({ select: true })).toEqual({ success: true });
    const { url, headers } = requests[0]!;
    expect(headers["authorization"]).toBe(
      basicAuth("client_user", "client_pw"),
    );
    expect([...url.searchParams.keys()].sort()).toEqual(["query", "query_id"]);
  });

  it("sends the per-call HTTP headers to the /ping endpoint", async () => {
    const result = await client.ping({
      select: false,
      http_headers: { "x-per-call": "bar" },
    });
    expect(result).toEqual({ success: true });
    const { url, headers } = requests[0]!;
    expect(url.pathname).toBe("/ping");
    expect(headers["x-instance"]).toBe("foo");
    expect(headers["x-per-call"]).toBe("bar");
  });

  it("fails with a per-call access token when the client uses custom certificates", async () => {
    const tlsClient = createClient({
      url: "https://127.0.0.1:1",
      username: "client_user",
      password: "client_pw",
      tls: { ca_cert: Buffer.from("ca_cert") },
      log: { level: ClickHouseLogLevel.OFF },
    });
    const result = await tlsClient.ping({
      select: true,
      auth: { access_token: "ping_token" },
    });
    expect(result).toEqual({
      success: false,
      error: expect.objectContaining({
        message: expect.stringContaining("JWT auth is not supported"),
      }),
    });
    await tlsClient.close();
  });
});

function basicAuth(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
}
