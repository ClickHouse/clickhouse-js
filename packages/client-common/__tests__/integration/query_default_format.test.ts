import { describe, it, expect, afterEach, beforeAll, beforeEach } from "vitest";
import {
  ClickHouseError,
  type ClickHouseClient,
  type ClickHouseSettings,
  type DataFormat,
} from "@clickhouse/client-common";
import { createTestClient, isClickHouseVersionAtLeast } from "../utils";

// query() sends the SQL as written and passes its format as the
// `default_format` setting, instead of appending a FORMAT clause.
describe("query() with default_format", () => {
  let client: ClickHouseClient;
  afterEach(async () => {
    await client.close();
  });
  beforeEach(async () => {
    client = createTestClient();
  });

  // https://github.com/ClickHouse/clickhouse-js/issues/973
  it.each([
    "SELECT 13 AS a; -- trailing comment",
    "SELECT 13 AS a;\n-- trailing comment",
    "SELECT 13 AS a; /* trailing comment */",
    "SELECT 13 AS a; # trailing comment",
    "SELECT 13 AS a;;;",
  ])("accepts a trailing semicolon and comment: %j", async (query) => {
    const rs = await client.query({ query, format: "JSONEachRow" });
    expect(await rs.json()).toEqual([{ a: 13 }]);
  });

  it("keeps a semicolon inside a string literal", async () => {
    const rs = await client.query({
      query: "SELECT ';' AS a; -- trailing comment",
      format: "JSONEachRow",
    });
    expect(await rs.json()).toEqual([{ a: ";" }]);
  });

  // https://github.com/ClickHouse/clickhouse-js/issues/970
  it("accepts a trailing SETTINGS clause", async () => {
    const rs = await client.query({
      // Only settings that ClickHouse Cloud lets users change.
      query: `DESC format(JSONEachRow, '{"id": 1, "age": 25}') SETTINGS schema_inference_hints = 'age UInt8', schema_inference_make_columns_nullable = 0`,
      format: "JSONEachRow",
    });
    const columns = await rs.json<{ name: string; type: string }>();
    expect(columns.map(({ name, type }) => ({ name, type }))).toEqual([
      { name: "id", type: "Int64" },
      { name: "age", type: "UInt8" },
    ]);
  });

  // https://github.com/ClickHouse/clickhouse-js/issues/759
  it("accepts the short SHOW ROW POLICIES syntax", async () => {
    const rs = await client.query({
      query: "SHOW ROW POLICIES",
      format: "JSONEachRow",
    });
    expect(Array.isArray(await rs.json())).toBe(true);
  });

  it("uses the format argument over a default_format setting", async () => {
    const rs = await client.query({
      query: "SELECT 1 AS a",
      format: "JSONEachRow",
      clickhouse_settings: { default_format: "CSV" },
    });
    expect(await rs.json()).toEqual([{ a: 1 }]);
  });

  describe("a FORMAT clause in the query", () => {
    it("throws when it differs from the format option", async () => {
      await expect(
        client.query({ query: "SELECT 1 AS a FORMAT CSV", format: "JSON" }),
      ).rejects.toThrow(/responded in the CSV format.*JSON format/s);
    });

    it("is accepted when it matches the format option", async () => {
      const rs = await client.query({
        query: "SELECT 1 AS a FORMAT JSONEachRow",
        format: "JSONEachRow",
      });
      expect(await rs.json()).toEqual([{ a: 1 }]);
    });
  });

  // The server prefers the header over `default_format` (and, on recent
  // versions, even over a FORMAT clause in the query), so query() does not
  // send it: the format option decides. The other methods send it as given;
  // see the Node.js exec() tests (a browser cannot send it to the test server,
  // whose CORS config does not allow this header).
  it("does not send an X-ClickHouse-Format request header", async () => {
    await client.close();
    client = createTestClient({
      http_headers: { "X-ClickHouse-Format": "CSV" },
    });
    const rs = await client.query({
      query: "SELECT 1 AS a",
      format: "JSONEachRow",
      http_headers: { "x-clickhouse-format": "TabSeparated" },
    });
    expect(await rs.json()).toEqual([{ a: 1 }]);
  });

  it("works when the query is sent as a multipart body", async () => {
    const rs = await client.query({
      query: "SELECT {a: UInt8} AS a; -- note",
      format: "JSONEachRow",
      query_params: { a: 7 },
      use_multipart_params: true,
    });
    expect(await rs.json()).toEqual([{ a: 7 }]);
  });

  // With a JSON-family format, some servers (seen on 24.8) report an error
  // raised before the query is executed through that format, and the other
  // formats respond with plain text. Either way, the error must be parsed.
  describe("an error raised before the query is executed", () => {
    // A Record, so that a new DataFormat cannot be forgotten here.
    const formats: Record<DataFormat, true> = {
      JSON: true,
      JSONStrings: true,
      JSONCompact: true,
      JSONCompactStrings: true,
      JSONColumnsWithMetadata: true,
      JSONObjectEachRow: true,
      JSONEachRow: true,
      JSONStringsEachRow: true,
      JSONCompactEachRow: true,
      JSONCompactStringsEachRow: true,
      JSONCompactEachRowWithNames: true,
      JSONCompactEachRowWithNamesAndTypes: true,
      JSONCompactStringsEachRowWithNames: true,
      JSONCompactStringsEachRowWithNamesAndTypes: true,
      JSONEachRowWithProgress: true,
      CSV: true,
      CSVWithNames: true,
      CSVWithNamesAndTypes: true,
      TabSeparated: true,
      TabSeparatedRaw: true,
      TabSeparatedWithNames: true,
      TabSeparatedWithNamesAndTypes: true,
      CustomSeparated: true,
      CustomSeparatedWithNames: true,
      CustomSeparatedWithNamesAndTypes: true,
      Parquet: true,
    };

    // Since 25.11, http_write_exception_in_output_format is 0 by default, and
    // the server reports this error as plain text. With the setting at 1,
    // most JSON-family formats report it as JSON.
    const jsonErrors: ClickHouseSettings = {
      http_write_exception_in_output_format: 1,
    };

    // Since 27.1 (ClickHouse/ClickHouse#136758), the server writes each
    // string literal of the query as '[HIDDEN]' in a syntax-error message.
    let hidesStringLiterals = false;
    beforeAll(async () => {
      const versionClient = createTestClient();
      try {
        hidesStringLiterals = await isClickHouseVersionAtLeast(
          versionClient,
          27,
          1,
        );
      } finally {
        await versionClient.close();
      }
    });

    // If the setting did not reach the server, the run with it below would
    // only repeat the run with the default settings.
    it("sends http_write_exception_in_output_format to the server", async () => {
      const rs = await client.query({
        query:
          "SELECT toUInt8(getSetting('http_write_exception_in_output_format')) AS v",
        format: "JSONEachRow",
        clickhouse_settings: jsonErrors,
      });
      expect(await rs.json()).toEqual([{ v: 1 }]);
    });

    describe.each([
      ["the default settings", {}],
      ["http_write_exception_in_output_format", jsonErrors],
    ])("with %s", (_, clickhouse_settings: ClickHouseSettings) => {
      async function syntaxError(
        query: string,
        format: DataFormat,
      ): Promise<ClickHouseError> {
        const error = await client
          .query({ query, format, clickhouse_settings })
          .then(
            () => undefined,
            (err: unknown) => err,
          );
        expect(error).toBeInstanceOf(ClickHouseError);
        expect(error).toMatchObject({ code: "62", type: "SYNTAX_ERROR" });
        return error as ClickHouseError;
      }

      it.each(Object.keys(formats) as DataFormat[])(
        "is parsed for %s",
        async (format) => {
          const { message } = await syntaxError(`selec 'a"b'`, format);
          if (hidesStringLiterals) {
            // This message has no `"`, so it cannot show JSON escaping.
            expect(message).toContain(`selec '[HIDDEN]'`);
          } else {
            expect(message).toContain(`selec 'a"b'`);
            // no JSON escaping, whichever way the server wrote the error
            expect(message).not.toContain('\\"');
          }
        },
      );

      // The server does not hide a quoted identifier, so this message keeps
      // its `"`, `\` and `/` on every version. In JSON, the server escapes
      // each of them (`/` with the default
      // output_format_json_escape_forward_slashes = 1). Since 27.1, this is
      // the only test here that checks that the client decodes an error that
      // the server sends as JSON. The space before the backtick is needed:
      // the server hides a quoted part of the query that directly follows a
      // word.
      it.each(Object.keys(formats) as DataFormat[])(
        "is parsed for %s, with a quoted identifier",
        async (format) => {
          const { message } = await syntaxError('selec `a"b\\c/d`', format);
          expect(message).toContain('selec `a"b\\c/d`');
          // no JSON escaping, whichever way the server wrote the error
          expect(message).not.toContain('\\"');
        },
      );
    });
  });

  describe("command() and exec() send the SQL as written", () => {
    it.each([
      "SELECT 1; -- trailing comment",
      "SELECT 1;\n-- trailing comment",
      "SELECT 1;;;",
    ])("command(): %j", async (query) => {
      await expect(client.command({ query })).resolves.toBeDefined();
    });

    it("exec(): a trailing semicolon and comment", async () => {
      const { stream } = await client.exec({
        query: "SELECT 13 AS a; -- trailing comment",
        clickhouse_settings: { default_format: "JSONEachRow" },
      });
      expect(await readText(stream)).toEqual('{"a":13}\n');
    });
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
