import { describe, expect, it } from "vitest";
import { shouldDecode } from "../src/backends/rowbinary.js";

describe("shouldDecode", () => {
  it("routes result-returning statements to the decode path", () => {
    expect(shouldDecode("SELECT 1")).toBe(true);
    expect(shouldDecode("select 1")).toBe(true);
    expect(shouldDecode("WITH 1 AS x SELECT x")).toBe(true);
    expect(shouldDecode("SHOW TABLES")).toBe(true);
    expect(shouldDecode("DESCRIBE TABLE system.one")).toBe(true);
    expect(shouldDecode("EXISTS TABLE system.one")).toBe(true);
    expect(shouldDecode("EXPLAIN SELECT 1")).toBe(true);
    expect(shouldDecode("(SELECT 1) UNION ALL (SELECT 2)")).toBe(true);
  });

  it("does not decode statements with an explicit FORMAT clause", () => {
    expect(shouldDecode("SELECT 1 FORMAT JSON")).toBe(false);
    expect(shouldDecode("SELECT 1 FORMAT TabSeparated")).toBe(false);
    expect(shouldDecode("SELECT 1 FORMAT `Null`")).toBe(false);
    expect(shouldDecode("SELECT 1 SETTINGS max_threads=1 FORMAT Pretty")).toBe(
      false,
    );
    expect(shouldDecode('SELECT 1 FORMAT "Null";')).toBe(false);
    expect(shouldDecode("SELECT * FORMAT JSON")).toBe(false);
    expect(shouldDecode("SELECT 1 AS distinct FORMAT JSONEachRow")).toBe(false);
    expect(shouldDecode("SELECT 1 distinct FORMAT JSONEachRow")).toBe(false);
    expect(shouldDecode("SELECT 1 AS select FORMAT JSONEachRow")).toBe(false);
    expect(
      shouldDecode("SELECT 1 AS top ORDER BY top FORMAT JSONEachRow"),
    ).toBe(false);
    expect(shouldDecode("SELECT now() FORMAT JSONEachRow")).toBe(false);
    expect(
      shouldDecode(
        "SELECT number AS distinct FROM numbers(1) ORDER BY distinct FORMAT JSONEachRow",
      ),
    ).toBe(false);
    expect(shouldDecode("SELECT 1 format\nJSON")).toBe(false);
    expect(
      shouldDecode(
        "SELECT 1 SETTINGS remerge_sort_lowered_memory_bytes_ratio = 2. FORMAT Null",
      ),
    ).toBe(false);
    expect(shouldDecode("SELECT 1 FORMAT JSON SETTINGS max_threads = 1")).toBe(
      false,
    );
    expect(shouldDecode("SELECT 'FORMAT JSON' FORMAT TSV")).toBe(false);
    expect(shouldDecode('SELECT 7 AS n FORMAT"JSONEachRow"')).toBe(false);
    expect(shouldDecode("SELECT 7 AS n FORMAT`JSONEachRow`")).toBe(false);
    expect(shouldDecode("SELECT 7 AS n FORMAT “JSONEachRow”")).toBe(false);
    expect(shouldDecode("SELECT 7 AS n FORMAT“JSONEachRow”")).toBe(false);
    expect(
      shouldDecode(
        "SELECT 7 AS n FORMAT “JSONEachRow” SETTINGS max_threads = 1",
      ),
    ).toBe(false);
  });

  it("finds the FORMAT clause after Unicode quotes and `$` in identifiers", () => {
    expect(shouldDecode("SELECT ‘[’ AS s FORMAT JSONEachRow")).toBe(false);
    expect(shouldDecode("SELECT “(” FROM (SELECT 1 AS “(”) FORMAT JSON")).toBe(
      false,
    );
    expect(
      shouldDecode(
        "SELECT 1 AS cost$usd$, '$usd$' AS label FORMAT RowBinaryWithNamesAndTypes",
      ),
    ).toBe(false);
    expect(shouldDecode("SELECT ‘[’ AS s FORMAT“JSONEachRow”")).toBe(false);
    expect(
      shouldDecode(
        `SELECT 1 AS cost$usd$, '$usd$' AS label FORMAT"JSONEachRow"`,
      ),
    ).toBe(false);
  });

  it.each([
    ["a string", `SELECT 'FORMAT "Null"'`],
    ["a string", "SELECT 'FORMAT JSON'"],
    [
      "a string",
      "SELECT count() FROM system.query_log WHERE query LIKE '%FORMAT JSON%'",
    ],
    ["a string", "SELECT ‘FORMAT JSON’"],
    ["a heredoc", "SELECT $$FORMAT JSON$$"],
    ["a heredoc", "SELECT $tag$FORMAT JSON$tag$"],
    ["a line comment", "SELECT 1 -- FORMAT JSON\n"],
    ["a block comment", "SELECT /* FORMAT JSON */ 1"],
    ["a column name", "SELECT format FROM t"],
    [
      "a tuple field",
      "WITH CAST(tuple(7) AS Tuple(format UInt8)) AS t SELECT t.format f;",
    ],
    [
      "a tuple field",
      "WITH CAST(tuple(7) AS Tuple(format UInt8)) AS t SELECT t. /* c */ format f;",
    ],
    ["a sort key", "SELECT 7 AS format ORDER BY format DESCENDING"],
    ["a sort key", "SELECT 7 AS format ORDER BY format/**/ASCENDING"],
    ["an alias", "SELECT 1 AS format ORDER BY format DESC"],
    ["parentheses", "SELECT * FROM (SELECT 1 AS a FORMAT x"],
  ])("decodes a statement with FORMAT in %s: %s", (_, sql) => {
    expect(shouldDecode(sql)).toBe(true);
  });

  it("does not decode DDL / INSERT / SET / other non-result statements", () => {
    expect(shouldDecode("CREATE TABLE t (a UInt8) ENGINE = Memory")).toBe(
      false,
    );
    expect(shouldDecode("INSERT INTO t VALUES (1)")).toBe(false);
    expect(shouldDecode("INSERT INTO t FORMAT Values (1)")).toBe(false);
    expect(shouldDecode("DROP TABLE IF EXISTS t")).toBe(false);
    expect(shouldDecode("SET max_threads = 1")).toBe(false);
    expect(shouldDecode("ALTER TABLE t ADD COLUMN b UInt8")).toBe(false);
  });

  it("does not confuse the FORMAT keyword with formatXxx functions", () => {
    expect(shouldDecode("SELECT formatDateTime(now(), '%Y')")).toBe(true);
    expect(shouldDecode("SELECT formatReadableSize(1024)")).toBe(true);
  });

  it("skips leading comments and whitespace when finding the keyword", () => {
    expect(shouldDecode("-- a comment\nSELECT 1")).toBe(true);
    expect(shouldDecode("/* block */ SELECT 1")).toBe(true);
    expect(shouldDecode("// FORMAT JSON\nSELECT 7")).toBe(true);
    expect(shouldDecode("# FORMAT JSON\nSELECT 7")).toBe(true);
    expect(shouldDecode("/* a /* FORMAT JSON */ b */ SELECT 7")).toBe(true);
    expect(
      shouldDecode("   \n  CREATE TABLE t (a UInt8) ENGINE = Memory"),
    ).toBe(false);
  });
});
