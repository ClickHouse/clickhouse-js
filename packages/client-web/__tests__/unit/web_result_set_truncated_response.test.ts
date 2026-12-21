import { describe, it, expect } from "vitest";
import type { DataFormat } from "@clickhouse/client-common";
import { ResultSet, StreamableFormats } from "../../src";

// A clean HTTP end (for example, a proxy with a matching Content-Length) can
// cut a row. A complete response in these formats always ends with `\n`, so
// the bytes after the last newline show the cut.
// See https://github.com/ClickHouse/clickhouse-js/issues/1279

const tag = "abcdefghijklmnop";
const encoder = new TextEncoder();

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
  return new ResultSet(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(
            typeof chunk === "string" ? encoder.encode(chunk) : chunk,
          );
        }
        controller.close();
      },
    }),
    format,
    "test",
    responseHeaders,
  );
}

async function consume(rs: ResultSet<DataFormat>): Promise<{
  rows: string[];
  error: Error | undefined;
}> {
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
    return { rows, error: err as Error };
  }
  return { rows, error: undefined };
}

describe("[Web] ResultSet truncated response", () => {
  describe.each(formatsWithTrailingNewline)("%s", (format) => {
    it("rejects stream() when the response ends inside a row", async () => {
      const rs = makeResultSet(["1\n2\n3"], format);
      const { rows, error } = await consume(rs);
      expect(rows).toEqual(["1", "2"]);
      expect(error?.message).toBe(
        "Response stream ended mid-row: 1 trailing byte(s) after the last newline",
      );
    });

    it("accepts a complete response that ends with a newline", async () => {
      const rs = makeResultSet(["1\n2\n"], format, {
        "x-clickhouse-exception-tag": tag,
      });
      const { rows, error } = await consume(rs);
      expect(rows).toEqual(["1", "2"]);
      expect(error).toBeUndefined();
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
      const rs = makeResultSet(['{"n":1}\n{"n":2}\n{"n":3'], format);
      await expect(rs.json()).rejects.toThrow(
        "Response stream ended mid-row: 6 trailing byte(s) after the last newline",
      );
    },
  );

  for (const format of ["JSONEachRow", "CSV", "TabSeparated"] as const) {
    it(`rejects a response that ends inside a row for every split into two chunks (${format})`, async () => {
      const body = encoder.encode("1\n2\n3");
      for (let at = 1; at < body.length; at++) {
        const rs = makeResultSet(
          [body.subarray(0, at), body.subarray(at)],
          format,
        );
        const { error } = await consume(rs);
        expect(error?.message, `split at ${at}`).toBe(
          "Response stream ended mid-row: 1 trailing byte(s) after the last newline",
        );
      }
    });
  }

  it("rejects a CRLF response that ends after a row's carriage return", async () => {
    const rs = makeResultSet(["0\r\n1\r\n2\r"], "CSV", {
      "x-clickhouse-exception-tag": tag,
    });
    const { error } = await consume(rs);
    expect(error?.message).toBe(
      "Response stream ended mid-row: 2 trailing byte(s) after the last newline",
    );
  });

  it("rejects a response that ends inside a possible exception block opening", async () => {
    const rs = makeResultSet(["0\r\n1\r\n2\r\n__exc"], "CSV", {
      "x-clickhouse-exception-tag": tag,
    });
    const { error } = await consume(rs);
    expect(error?.message).toBe(
      "Response stream ended mid-row: 5 trailing byte(s) after the last newline",
    );
  });

  it("keeps an in-band error row at the end of the response without a newline", async () => {
    const message =
      "Code: 395. DB::Exception: boom. (FUNCTION_THROW_IF_VALUE_IS_NON_ZERO)";
    const rs = makeResultSet(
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
        const rs = makeResultSet(["a\nb"], format);
        const { rows, error } = await consume(rs);
        expect(rows).toEqual(["a"]);
        expect(error).toBeUndefined();
      },
    );

    it("accepts Parquet data after the last newline byte", async () => {
      const parquetish = new Uint8Array([
        0x50, 0x41, 0x52, 0x31, 0x0a, 0xff, 0xfe, 0xfd,
      ]);
      const rs = makeResultSet([parquetish], "Parquet");
      const { rows, error } = await consume(rs);
      expect(rows).toEqual(["PAR1"]);
      expect(error).toBeUndefined();
    });
  });
});
