import { describe, it, expect, afterEach } from "vitest";
import { type ClickHouseClient } from "@clickhouse/client-common";
import { createTestClient } from "../utils";

describe("multipart query params", () => {
  let client: ClickHouseClient;
  afterEach(async () => {
    await client.close();
  });

  const ids = [...Array(3000).keys()];
  const query =
    "SELECT count() FROM numbers(5000) WHERE number IN {ids:Array(UInt64)}";

  it("executes a query with large params when use_multipart_params is enabled", async () => {
    client = createTestClient({ use_multipart_params: true });
    const rs = await client.query({
      query,
      format: "CSV",
      query_params: { ids },
    });
    expect(await rs.text()).toBe("3000\n");
  });

  it("executes a query with large params when use_multipart_params_auto is enabled", async () => {
    client = createTestClient({ use_multipart_params_auto: true });
    const rs = await client.query({
      query,
      format: "CSV",
      query_params: { ids },
    });
    expect(await rs.text()).toBe("3000\n");
  });

  it("keeps small params working when use_multipart_params_auto is enabled", async () => {
    client = createTestClient({ use_multipart_params_auto: true });
    const rs = await client.query({
      query,
      format: "CSV",
      query_params: { ids: [1, 2, 3] },
    });
    expect(await rs.text()).toBe("3\n");
  });

  it("accepts a parameter name with a dollar sign when use_multipart_params is enabled", async () => {
    client = createTestClient({ use_multipart_params: true });
    const rs = await client.query({
      query: "SELECT {x$y:Int32} AS v",
      format: "CSV",
      query_params: { x$y: 42 },
    });
    expect(await rs.text()).toBe("42\n");
  });

  it("accepts a parameter name with a dollar sign when use_multipart_params_auto sends large params in the body", async () => {
    client = createTestClient({ use_multipart_params_auto: true });
    const rs = await client.query({
      query:
        "SELECT count() FROM numbers(5000) WHERE number IN {$ids:Array(UInt64)}",
      format: "CSV",
      query_params: { $ids: ids },
    });
    expect(await rs.text()).toBe("3000\n");
  });

  it("supports a per-request use_multipart_params_auto override", async () => {
    client = createTestClient();
    const rs = await client.query({
      query,
      format: "CSV",
      query_params: { ids },
      use_multipart_params_auto: true,
    });
    expect(await rs.text()).toBe("3000\n");
  });
});

describe("multipart query params in command() and exec()", () => {
  let client: ClickHouseClient;
  afterEach(async () => {
    await client.close();
  });

  const ids = [...Array(3000).keys()];
  // The server also accepts these ids in the URL. For this reason, the SQL
  // checks the Content-Type that the server received, and not only the ids.
  const isMultipart =
    "startsWith(getClientHTTPHeader('Content-Type'), 'multipart/form-data;')";
  const clickhouse_settings = { allow_get_client_http_header: 1 } as const;
  // Fails on the server unless it got a multipart body with every id.
  const command = `
    SELECT
      throwIf(NOT ${isMultipart}, 'not a multipart body'),
      throwIf(length({ids:Array(UInt64)}) != {expected:UInt32}, 'wrong number of ids')
    FORMAT Null`;

  it("runs a command with large params when use_multipart_params is enabled", async () => {
    client = createTestClient({ use_multipart_params: true });
    await expect(
      client.command({
        query: command,
        query_params: { ids, expected: 3000 },
        clickhouse_settings,
      }),
    ).resolves.toBeDefined();
  });

  it("runs a command with large params when use_multipart_params_auto is enabled", async () => {
    client = createTestClient({ use_multipart_params_auto: true });
    await expect(
      client.command({
        query: command,
        query_params: { ids, expected: 3000 },
        clickhouse_settings,
      }),
    ).resolves.toBeDefined();
  });

  it("runs a multipart command with request compression", async () => {
    client = createTestClient({
      use_multipart_params: true,
      compression: { request: true },
    });
    await expect(
      client.command({
        query: command,
        query_params: { ids, expected: 3000 },
        clickhouse_settings,
      }),
    ).resolves.toBeDefined();
  });

  it("reports the server error of a multipart command", async () => {
    client = createTestClient({ use_multipart_params_auto: true });
    await expect(
      client.command({
        query: command,
        query_params: { ids, expected: 1 },
        clickhouse_settings,
      }),
    ).rejects.toMatchObject({
      type: "FUNCTION_THROW_IF_VALUE_IS_NON_ZERO",
      message: expect.stringContaining("wrong number of ids"),
    });
  });

  it("runs an exec with large params when use_multipart_params_auto is enabled", async () => {
    client = createTestClient({ use_multipart_params_auto: true });
    const { stream } = await client.exec({
      query: `SELECT count(), ${isMultipart} FROM numbers(5000) WHERE number IN {ids:Array(UInt64)} FORMAT CSV`,
      query_params: { ids },
      clickhouse_settings,
    });
    expect(await readText(stream)).toBe("3000,1\n");
  });
});

// exec() returns a Node.js or a Web stream, depending on the client.
async function readText(stream: unknown): Promise<string> {
  const chunks: Uint8Array[] = [];
  if (stream instanceof ReadableStream) {
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
  } else {
    for await (const chunk of stream as AsyncIterable<Uint8Array>) {
      chunks.push(chunk);
    }
  }
  const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.length;
  }
  return new TextDecoder().decode(bytes);
}
