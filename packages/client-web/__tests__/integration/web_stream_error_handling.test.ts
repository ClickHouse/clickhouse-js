import { describe, it, beforeEach, afterEach, expect } from "vitest";
import { server } from "vitest/browser";
import {
  assertError,
  streamErrorQueryParams,
} from "@test/fixtures/stream_errors";
import { isClickHouseVersionAtLeast } from "@test/utils/server_version";
import { ResultSet } from "@clickhouse/client-web";
import type { ClickHouseClient } from "@clickhouse/client-web";
import type { ClickHouseError } from "@clickhouse/client-web";
import { createWebTestClient } from "../utils/web_client";

// See https://github.com/ClickHouse/ClickHouse/pull/88818
describe("[Web] Stream error handling", () => {
  let client: ClickHouseClient;

  beforeEach(async () => {
    client = createWebTestClient();
  });
  afterEach(async () => {
    await client.close();
  });

  it("with reader", async ({ skip }) => {
    if (!(await isClickHouseVersionAtLeast(client, 25, 11))) {
      skip();
    }

    let caughtError: ClickHouseError | null = null;

    try {
      const queryParams = streamErrorQueryParams();
      const rs = await client.query(queryParams);

      const reader = rs.stream<{ n: number }>().getReader();
      while (true) {
        const { done, value: rows } = await reader.read();
        if (done) break;
        for (const row of rows) {
          row.json(); // ignored
        }
      }
    } catch (err) {
      caughtError = err as ClickHouseError;
    }

    assertError(caughtError);
  });

  // The server sends one chunk per block, and with CRLF line endings most of
  // the chunks end with `\r\n`. A successful response must not fail.
  for (const { format, settings } of [
    { format: "CSV", settings: { output_format_csv_crlf_end_of_line: 1 } },
    {
      format: "TabSeparated",
      settings: { output_format_tsv_crlf_end_of_line: 1 },
    },
  ] as const) {
    it(`streams a successful ${format} response with CRLF line endings`, async ({
      skip,
    }) => {
      if (!(await isClickHouseVersionAtLeast(client, 25, 11))) {
        skip();
      }

      const rowCount = 10_000;
      const rs = await client.query({
        query: `SELECT number FROM numbers(${rowCount})`,
        format,
        clickhouse_settings: { ...settings, max_block_size: "1000" },
      });

      const rows: string[] = [];
      const reader = rs.stream().getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const row of value) {
          rows.push(row.text);
        }
      }

      expect(rows).toEqual(
        Array.from({ length: rowCount }, (_, i) => `${i}\r`),
      );
    });

    // The last rows and the exception block often arrive in one chunk. A
    // reader must get every row before the error.
    it(`gives a reader every ${format} row before a mid-stream exception`, async ({
      skip,
    }) => {
      // After the exception block, the server closes the connection without
      // the last chunk. Chromium then sometimes drops the bytes that the
      // reader has not read yet, and the read fails with `TypeError: network
      // error` instead of the ClickHouseError. See
      // https://github.com/ClickHouse/clickhouse-js/issues/1140
      if (server.browser === "chromium") {
        skip();
      }
      if (!(await isClickHouseVersionAtLeast(client, 25, 11))) {
        skip();
      }

      const rs = await client.query({
        query: "SELECT number FROM numbers(10) WHERE throwIf(number = 5) = 0",
        format,
        clickhouse_settings: {
          ...settings,
          // One row per block, formatted in order: the server always sends
          // the rows 0 to 4 before the exception block.
          max_block_size: "1",
          max_threads: 1,
          output_format_parallel_formatting: 0,
          http_write_exception_in_output_format: 0,
        },
      });

      const rows: string[] = [];
      let caughtError: unknown;
      const reader = rs.stream().getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          for (const row of value) {
            rows.push(row.text);
          }
        }
      } catch (err) {
        caughtError = err;
      }

      expect(caughtError).toMatchObject({
        code: "395",
        type: "FUNCTION_THROW_IF_VALUE_IS_NON_ZERO",
      });
      expect(rows).toEqual(Array.from({ length: 5 }, (_, i) => `${i}\r`));
    });
  }

  // A read can end anywhere in the exception block. Get a real body from the
  // server (also through the proxies of a Cloud service), then give it to a
  // ResultSet cut at each offset in the block.
  it("gives the server error for a real body split at any offset in the exception block", async ({
    skip,
  }) => {
    if (!(await isClickHouseVersionAtLeast(client, 25, 11))) {
      skip();
    }

    const { query, clickhouse_settings } = streamErrorQueryParams();
    const marker = new TextEncoder().encode("\r\n__exception__\r\n");
    const indexOf = (bytes: Uint8Array, sub: Uint8Array) => {
      outer: for (let i = 0; i + sub.length <= bytes.length; i++) {
        for (let j = 0; j < sub.length; j++) {
          if (bytes[i + j] !== sub[j]) continue outer;
        }
        return i;
      }
      return -1;
    };

    // Chromium can drop the last bytes of the response when the server
    // closes the connection (#1140). Then get the body again.
    let body = new Uint8Array();
    let start = -1;
    let result: Awaited<ReturnType<ClickHouseClient["exec"]>> | undefined;
    for (let attempt = 0; attempt < 5 && start === -1; attempt++) {
      result = await client.exec({
        query: `${query} FORMAT JSONEachRow`,
        // The browser always asks for a compressed response. The server then
        // keeps the first rows in the compression buffer, and gives a 500
        // response without the exception block.
        clickhouse_settings: {
          ...clickhouse_settings,
          enable_http_compression: 0,
          // Format the rows in order, on one thread. With parallel
          // formatting, the server can drop formatted rows when the
          // exception occurs, and the body then has fewer than 10 rows.
          max_threads: 1,
          output_format_parallel_formatting: 0,
        },
      });
      const parts: Uint8Array[] = [];
      const reader = result.stream.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          parts.push(value);
        }
      } catch {
        // The server closes the connection after the exception block.
      }
      body = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let offset = 0;
      for (const p of parts) {
        body.set(p, offset);
        offset += p.length;
      }
      start = indexOf(body, marker);
    }
    expect(start).toBeGreaterThan(0);
    const tag = result!.response_headers["x-clickhouse-exception-tag"];
    expect(typeof tag).toBe("string");
    const expectedRows = new TextDecoder()
      .decode(body.subarray(0, start))
      .split("\n")
      .filter((row) => row.length > 0);
    expect(expectedRows.length).toBe(10);

    const read = async (chunks: Uint8Array[]) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          controller.close();
        },
      });
      const rs = new ResultSet(
        stream,
        "JSONEachRow",
        result!.query_id,
        result!.response_headers,
      );
      const rows: string[] = [];
      const reader = rs.stream().getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          for (const row of value) {
            rows.push(row.text);
          }
        }
      } catch (err) {
        return { rows, err };
      }
      return { rows, err: null };
    };

    const splits: Uint8Array[][] = [];
    for (let cut = start - 2; cut < body.length; cut++) {
      splits.push([body.subarray(0, cut), body.subarray(cut)]);
    }
    const bytes = [body.subarray(0, start)];
    for (let i = start; i < body.length; i++) {
      bytes.push(body.subarray(i, i + 1));
    }
    splits.push(bytes);

    for (const chunks of splits) {
      const { rows, err } = await read(chunks);
      assertError(err as ClickHouseError);
      expect((err as ClickHouseError).type).toBe(
        "FUNCTION_THROW_IF_VALUE_IS_NON_ZERO",
      );
      expect(rows).toEqual(expectedRows);
    }
  });

  // ClickHouse writes a newline after the in-band error row. A proxy can cut
  // the response there. Get a real body, and remove the final newline (#1167).
  it("detects an in-band error row with no final newline in a real body", async ({
    skip,
  }) => {
    if (!(await isClickHouseVersionAtLeast(client, 25, 11))) {
      skip();
    }

    const { query, clickhouse_settings } = streamErrorQueryParams();
    // Chromium can drop the last bytes of the response when the server
    // closes the connection (#1140). Then get the body again.
    let text = "";
    let result: Awaited<ReturnType<ClickHouseClient["exec"]>> | undefined;
    for (let attempt = 0; attempt < 5 && !text.endsWith("}\n"); attempt++) {
      result = await client.exec({
        query: `${query} FORMAT JSONEachRow`,
        clickhouse_settings: {
          ...clickhouse_settings,
          http_write_exception_in_output_format: true,
          // See the test above: a compressed response loses the first rows,
          // and parallel formatting can drop rows.
          enable_http_compression: 0,
          max_threads: 1,
          output_format_parallel_formatting: 0,
        },
      });
      const parts: string[] = [];
      const decoder = new TextDecoder();
      const reader = result.stream.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          parts.push(decoder.decode(value, { stream: true }));
        }
      } catch {
        // The server can close the connection after the error row.
      }
      text = parts.join("");
    }
    expect(text.endsWith("}\n")).toBe(true);
    const errorStart = text.lastIndexOf('{"exception": ');
    expect(errorStart).toBeGreaterThan(0);
    const expectedRows = text
      .slice(0, errorStart)
      .split("\n")
      .filter((row) => row.length > 0);
    expect(expectedRows.length).toBe(10);

    const bodies: Array<[string, string, string[]]> = [
      ["rows and the error row", text.slice(0, -1), expectedRows],
      ["only the error row", text.slice(errorStart, -1), []],
    ];
    for (const [name, body, expected] of bodies) {
      const rs = new ResultSet(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(body));
            controller.close();
          },
        }),
        "JSONEachRow",
        result!.query_id,
        result!.response_headers,
      );
      const rows: string[] = [];
      let err: unknown = null;
      try {
        for await (const batch of rs.stream()) {
          for (const row of batch) rows.push(row.text);
        }
      } catch (e) {
        err = e;
      }
      expect({ name, rows }).toEqual({ name, rows: expected });
      assertError(err as ClickHouseError);
    }
  });
});
