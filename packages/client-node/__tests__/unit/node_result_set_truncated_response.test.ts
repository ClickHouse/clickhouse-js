import { describe, it, expect, vi } from "vitest";
import { Readable } from "node:stream";
import type { DataFormat } from "@clickhouse/client-common";
import { ResultSet, StreamableFormats } from "../../src";

// A clean HTTP end (for example, a proxy with a matching Content-Length) can
// cut a row. A complete response in these formats always ends with `\n`, so
// the bytes after the last newline show the cut.
// See https://github.com/ClickHouse/clickhouse-js/issues/1279

const tag = "abcdefghijklmnop";

const formatsWithoutTrailingNewline: readonly DataFormat[] = [
  "Parquet",
  "CustomSeparated",
  "CustomSeparatedWithNames",
  "CustomSeparatedWithNamesAndTypes",
];
const formatsWithTrailingNewline = StreamableFormats.filter(
  (format) => !formatsWithoutTrailingNewline.includes(format),
) as DataFormat[];

function makeResultSet(
  chunks: readonly (string | Uint8Array)[],
  format: DataFormat,
  responseHeaders: Record<string, string> = {},
) {
  const log_error = vi.fn();
  const rs = ResultSet.instance({
    stream: Readable.from(chunks.map((chunk) => Buffer.from(chunk))),
    format,
    query_id: "test",
    log_error,
    response_headers: responseHeaders,
  });
  return { rs, log_error };
}

async function consume(rs: ResultSet<DataFormat>): Promise<{
  rows: string[];
  error: Error | undefined;
}> {
  const rows: string[] = [];
  try {
    for await (const batch of rs.stream()) {
      for (const row of batch) {
        rows.push(row.text);
      }
    }
  } catch (err) {
    return { rows, error: err as Error };
  }
  return { rows, error: undefined };
}

describe("[Node.js] ResultSet truncated response", () => {
  describe.each(formatsWithTrailingNewline)("%s", (format) => {
    it("rejects stream() when the response ends inside a row", async () => {
      const { rs, log_error } = makeResultSet(["1\n2\n3"], format);
      const { rows, error } = await consume(rs);
      expect(rows).toEqual(["1", "2"]);
      expect(error).toMatchObject({
        message:
          "Response stream ended mid-row: 1 trailing byte(s) after the last newline",
      });
      expect(log_error).toHaveBeenCalledTimes(1);
      expect(log_error).toHaveBeenCalledWith(error);
    });

    it("accepts a complete response that ends with a newline", async () => {
      const { rs, log_error } = makeResultSet(["1\n2\n"], format, {
        "x-clickhouse-exception-tag": tag,
      });
      const { rows, error } = await consume(rs);
      expect(rows).toEqual(["1", "2"]);
      expect(error).toBeUndefined();
      expect(log_error).not.toHaveBeenCalled();
    });
  });

  it.each([
    "JSONEachRow",
    "JSONStringsEachRow",
    "JSONCompactEachRow",
    "JSONCompactStringsEachRow",
    "JSONCompactEachRowWithNames",
    "JSONCompactEachRowWithNamesAndTypes",
    "JSONCompactStringsEachRowWithNames",
    "JSONCompactStringsEachRowWithNamesAndTypes",
    "JSONEachRowWithProgress",
  ] as const)(
    "rejects json() when the response ends inside a row (%s)",
    async (format) => {
      const { rs } = makeResultSet(['{"n":1}\n{"n":2}\n{"n":3'], format);
      await expect(rs.json()).rejects.toThrow(
        "Response stream ended mid-row: 6 trailing byte(s) after the last newline",
      );
    },
  );

  for (const format of ["JSONEachRow", "CSV", "TabSeparated"] as const) {
    it(`rejects a response that ends inside a row for every split into two chunks (${format})`, async () => {
      const body = Buffer.from("1\n2\n3");
      for (let at = 1; at < body.length; at++) {
        const { rs } = makeResultSet(
          [body.subarray(0, at), body.subarray(at)],
          format,
        );
        const { rows, error } = await consume(rs);
        expect(error?.message, `split at ${at}`).toBe(
          "Response stream ended mid-row: 1 trailing byte(s) after the last newline",
        );
        expect(rows, `split at ${at}`).toEqual(["1", "2"]);
      }
    });
  }

  it("rejects a CRLF response that ends after a row's carriage return", async () => {
    const { rs } = makeResultSet(["0\r\n1\r\n2\r"], "CSV", {
      "x-clickhouse-exception-tag": tag,
    });
    const { rows, error } = await consume(rs);
    expect(rows).toEqual(["0\r", "1\r"]);
    expect(error?.message).toBe(
      "Response stream ended mid-row: 2 trailing byte(s) after the last newline",
    );
  });

  it("rejects a response that ends inside a possible exception block opening", async () => {
    const { rs } = makeResultSet(["0\r\n1\r\n2\r\n__exc"], "CSV", {
      "x-clickhouse-exception-tag": tag,
    });
    const { rows, error } = await consume(rs);
    expect(rows).toEqual(["0\r", "1\r", "2\r"]);
    expect(error?.message).toBe(
      "Response stream ended mid-row: 5 trailing byte(s) after the last newline",
    );
  });

  it("keeps an in-band error row at the end of the response without a newline", async () => {
    const message =
      "Code: 395. DB::Exception: boom. (FUNCTION_THROW_IF_VALUE_IS_NON_ZERO)";
    const { rs } = makeResultSet(
      ['{"n":1}\n{"n":2}\n' + `{"exception": "${message}"}`],
      "JSONEachRow",
    );
    await expect(rs.json()).rejects.toMatchObject({ code: "395" });
  });

  describe("formats whose response can end without a newline", () => {
    it.each([
      "CustomSeparated",
      "CustomSeparatedWithNames",
      "CustomSeparatedWithNamesAndTypes",
    ] as const)(
      "accepts trailing bytes after the last newline (%s)",
      async (format) => {
        const { rs, log_error } = makeResultSet(["a\nb"], format);
        const { rows, error } = await consume(rs);
        expect(rows).toEqual(["a"]);
        expect(error).toBeUndefined();
        expect(log_error).not.toHaveBeenCalled();
      },
    );

    it("accepts Parquet data after the last newline byte", async () => {
      const parquetish = Buffer.from([
        0x50, 0x41, 0x52, 0x31, 0x0a, 0xff, 0xfe, 0xfd,
      ]);
      const { rs, log_error } = makeResultSet([parquetish], "Parquet");
      const { rows, error } = await consume(rs);
      expect(rows).toEqual(["PAR1"]);
      expect(error).toBeUndefined();
      expect(log_error).not.toHaveBeenCalled();
    });
  });
});
