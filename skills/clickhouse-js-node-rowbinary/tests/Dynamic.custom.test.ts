import { describe, expect, it } from "vitest";
import { query } from "./clickhouse.js";
import { Cursor, NeedMoreData } from "../src/readers/core.js";
import { readDynamic } from "../src/readers/dynamic.js";
import { compileRowBinaryWithNamesAndTypes } from "../src/readers/rowBinaryWithNamesAndTypes.js";

describe("readDynamic with custom types", () => {
  it("reads the concrete Geo type after a cast from Geometry", async () => {
    const r = new Cursor(
      await query(
        `SELECT CAST((1, 2)::Point::Geometry AS Dynamic),
              CAST([(3, 4)]::Ring AS Dynamic),
              CAST([(5, 6)]::LineString AS Dynamic),
              CAST([[(7, 8)]]::MultiLineString AS Dynamic),
              CAST([[(9, 10)]]::Polygon AS Dynamic),
              CAST([[[(11, 12)]]]::MultiPolygon AS Dynamic)
       FORMAT RowBinary`,
      ),
    );
    expect(readDynamic(r)).toEqual([1, 2]);
    expect(readDynamic(r)).toEqual([[3, 4]]);
    expect(readDynamic(r)).toEqual([[5, 6]]);
    expect(readDynamic(r)).toEqual([[[7, 8]]]);
    expect(readDynamic(r)).toEqual([[[9, 10]]]);
    expect(readDynamic(r)).toEqual([[[[11, 12]]]]);
    expect(r.pos).toBe(r.buf.length);
  });

  it("reads MultiPoint when the server supports it", async ({ skip }) => {
    const [supported] = await query(
      "SELECT count() > 0 FROM system.data_type_families WHERE name = 'MultiPoint' FORMAT RowBinary",
    );
    if (!supported) skip("This server has no MultiPoint type (#1283)");
    const r = new Cursor(
      await query(
        `SELECT CAST([(1, 2), (3, 4)]::MultiPoint AS Dynamic),
                CAST([(5, 6)]::MultiPoint::Geometry AS Dynamic)
         FORMAT RowBinary`,
      ),
    );
    expect(readDynamic(r)).toEqual([
      [1, 2],
      [3, 4],
    ]);
    expect(readDynamic(r)).toEqual([[5, 6]]);
    expect(r.pos).toBe(r.buf.length);
  });

  it("reads Geo types in a Map and an Array where Geometry retains its discriminant", async () => {
    const r = new Cursor(
      await query(
        `SELECT CAST(map('p', (1, 2)::Point) AS Dynamic),
              CAST([(3, 4)::Point::Geometry, (5, 6)::Point::Geometry] AS Dynamic)
       FORMAT RowBinary`,
      ),
    );
    expect(readDynamic(r)).toEqual(new Map([["p", [1, 2]]]));
    expect(readDynamic(r)).toEqual([
      [3, 4],
      [5, 6],
    ]);
    expect(r.pos).toBe(r.buf.length);
  });

  it("reports the name of an unsupported custom type", () => {
    const r = new Cursor(Buffer.from([0x2c, 1, 0x58])); // X
    expect(() => readDynamic(r)).toThrow(/0x2c.*X/);
  });
});

describe("readDynamic with SimpleAggregateFunction", () => {
  it("stops at a parameter whose encoding it cannot skip", () => {
    // A single parameter with an unknown kind, after the function name.
    const r = new Cursor(Buffer.from([0x2e, 1, 0x66, 1, 0xfe]));
    expect(() => readDynamic(r)).toThrow(
      /SimpleAggregateFunction parameter type 0xfe/,
    );
  });

  it("rejects a header with no argument type", () => {
    const r = new Cursor(Buffer.from([0x2e, 1, 0x66, 0, 0]));
    expect(() => readDynamic(r)).toThrow(
      /one SimpleAggregateFunction argument/,
    );
  });

  it("skips a signed integer parameter from a SimpleState result", async () => {
    const r = new Cursor(
      await query(
        "SELECT CAST(groupArrayArraySimpleState(toInt64(500))([toUInt64(3)]) AS Dynamic) FORMAT RowBinary",
      ),
    );
    expect(readDynamic(r)).toEqual([3n]);
    expect(r.pos).toBe(r.buf.length);
  });

  it("skips a UInt64 parameter larger than Number.MAX_SAFE_INTEGER", async () => {
    const bytes = await query(
      `SELECT CAST(CAST([3, 4] AS SimpleAggregateFunction(
          groupUniqArrayArray(18446744073709551615), Array(UInt64))) AS Dynamic)
       FORMAT RowBinary`,
    );
    const r = new Cursor(bytes);
    expect(readDynamic(r)).toEqual([3n, 4n]);
    expect(r.pos).toBe(bytes.length);
    for (let len = 0; len < bytes.length; len++) {
      let thrown: unknown;
      try {
        readDynamic(new Cursor(bytes.subarray(0, len)));
      } catch (e) {
        thrown = e;
      }
      expect(thrown, `prefix length ${len}`).toBe(NeedMoreData);
    }
  });

  it("reads a SimpleAggregateFunction with a custom argument type", async () => {
    const r = new Cursor(
      await query(
        "SELECT CAST(CAST((1, 2) AS SimpleAggregateFunction(any, Point)) AS Dynamic) FORMAT RowBinary",
      ),
    );
    expect(readDynamic(r)).toEqual([1, 2]);
    expect(r.pos).toBe(r.buf.length);
  });

  it("keeps the next column and row aligned in RowBinaryWithNamesAndTypes", async () => {
    const r = new Cursor(
      await query(
        `SELECT d, k FROM (
         SELECT CAST((1, 2)::Point AS Dynamic) AS d, toUInt8(1) AS k
         UNION ALL
         SELECT CAST(CAST(42 AS SimpleAggregateFunction(sum, UInt64)) AS Dynamic), toUInt8(2)
         UNION ALL
         SELECT CAST('end' AS Dynamic), toUInt8(3)
       ) ORDER BY k FORMAT RowBinaryWithNamesAndTypes`,
      ),
    );
    const { readRows } = compileRowBinaryWithNamesAndTypes(r);
    expect(readRows(r)).toEqual([
      { d: [1, 2], k: 1 },
      { d: 42n, k: 2 },
      { d: "end", k: 3 },
    ]);
    expect(r.pos).toBe(r.buf.length);
  });
});
