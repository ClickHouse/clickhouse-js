import { describe, expect, it } from "vitest";
import { parseDataType } from "@clickhouse/datatype-parser";
import { query } from "./clickhouse.js";
import { Cursor } from "../src/readers/core.js";
import { astToReader, RowBinaryTypeError } from "../src/readers/compile.js";

// compile.ts is AST in, reader out. These tests exercise that fold directly:
// parse a type string, fold it to a Reader, and decode plain RowBinary value
// bytes (no header) from the server. The end-to-end header/stream path is
// covered in rowBinaryWithNamesAndTypes.test.ts.

/** Parse a type string and fold its AST into a reader. */
function reader(type: string) {
  const result = parseDataType(type);
  if (!result.ok()) throw new Error(`parse failed: ${result.error!.message}`);
  return astToReader(result.ast!);
}

/** Fold `type` to a reader and decode one `expr` value (`FORMAT RowBinary`). */
async function fold(type: string, expr: string): Promise<unknown> {
  const read = reader(type);
  const s = new Cursor(await query(`SELECT ${expr} FORMAT RowBinary`));
  const out = read(s);
  expect(s.pos).toBe(s.buf.length); // the fold framed the bytes exactly
  return out;
}

function decode(type: string, bytes: number[]): unknown {
  const read = reader(type);
  const s = new Cursor(Buffer.from(bytes));
  const out = read(s);
  expect(s.pos).toBe(s.buf.length);
  return out;
}

describe("astToReader (AST -> Reader fold)", () => {
  it("folds a scalar type", async () => {
    expect(await fold("UInt32", "toUInt32(7)")).toEqual(7);
  });

  it("folds Nullable into a null-flag reader", async () => {
    expect(
      await fold("Nullable(UInt64)", "CAST(NULL AS Nullable(UInt64))"),
    ).toEqual(null);
  });

  it("folds a nested composite (Array of Nullable)", async () => {
    expect(
      await fold(
        "Array(Nullable(UInt32))",
        "CAST([1, NULL, 3] AS Array(Nullable(UInt32)))",
      ),
    ).toEqual([1, null, 3]);
  });

  it("folds Map by recursing into key and value readers", async () => {
    expect(
      await fold(
        "Map(String, UInt8)",
        "CAST(map('a', 1) AS Map(String, UInt8))",
      ),
    ).toEqual(new Map([["a", 1]]));
  });

  it("folds an unnamed Tuple to a positional array", async () => {
    expect(
      await fold(
        "Tuple(UInt8, String)",
        "CAST((7, 'x') AS Tuple(UInt8, String))",
      ),
    ).toEqual([7, "x"]);
  });

  it("folds a named Tuple to an object", async () => {
    expect(
      await fold(
        "Tuple(a UInt8, b String)",
        "CAST((7, 'x') AS Tuple(a UInt8, b String))",
      ),
    ).toEqual({ a: 7, b: "x" });
  });

  it("picks the Decimal width by precision (P=20 -> Decimal128)", async () => {
    expect(await fold("Decimal(20, 4)", "CAST(1.5 AS Decimal(20, 4))")).toEqual(
      [15000n, 4],
    );
  });

  it("folds Nested into Array(Tuple) of objects", async () => {
    expect(
      await fold(
        "Nested(a UInt8, b String)",
        "CAST([(1, 'a'), (2, 'b')] AS Nested(a UInt8, b String))",
      ),
    ).toEqual([
      { a: 1, b: "a" },
      { a: 2, b: "b" },
    ]);
  });

  it("folds Variant in sorted-by-name (discriminant) order", async () => {
    // The wire discriminant indexes alternatives sorted by type name, so the
    // reader must be folded from that sorted order — here Variant(String, UInt8).
    // The server normalizes the column type to the same sorted form.
    expect(
      await fold(
        "Variant(String, UInt8)",
        "CAST(42 AS Variant(UInt8, String)) SETTINGS allow_experimental_variant_type=1",
      ),
    ).toEqual(42);
  });

  it("throws a typed RowBinaryTypeError for a non-type AST node (a Literal argument)", () => {
    // FixedString(16)'s argument is a Literal — not a standalone column type.
    const ast = parseDataType("FixedString(16)");
    const literalArg = ast.ast!.arguments[0]!;
    expect(() => astToReader(literalArg)).toThrow(RowBinaryTypeError);
    expect(() => astToReader(literalArg)).toThrow(
      /cannot build a column reader/,
    );
  });

  it("rejects Array with a second argument", () => {
    expect(() => reader("Array(Int32, String)")).toThrow(RowBinaryTypeError);
    expect(() => reader("Array(Int32, String)")).toThrow(
      /expects 1 argument\(s\), got 2/,
    );
  });

  it("rejects Nullable with a second argument", () => {
    expect(() => reader("Nullable(Int32, String)")).toThrow(RowBinaryTypeError);
    expect(() => reader("Nullable(Int32, String)")).toThrow(
      /expects 1 argument\(s\), got 2/,
    );
  });

  it("rejects LowCardinality with a second argument", () => {
    expect(() => reader("LowCardinality(String, Int32)")).toThrow(
      RowBinaryTypeError,
    );
    expect(() => reader("LowCardinality(String, Int32)")).toThrow(
      /expects 1 argument\(s\), got 2/,
    );
  });

  it("rejects Map with a third argument", () => {
    expect(() => reader("Map(String, Int32, UInt8)")).toThrow(
      RowBinaryTypeError,
    );
    expect(() => reader("Map(String, Int32, UInt8)")).toThrow(
      /expects 2 argument\(s\), got 3/,
    );
  });

  it("rejects QBit with a third argument", () => {
    expect(() => reader("QBit(Float32, 4, 8)")).toThrow(RowBinaryTypeError);
    expect(() => reader("QBit(Float32, 4, 8)")).toThrow(
      /expects 2 argument\(s\), got 3/,
    );
  });

  it("rejects QBit without a dimension", () => {
    expect(() => reader("QBit(Float32)")).toThrow(RowBinaryTypeError);
    expect(() => reader("QBit(Float32)")).toThrow(
      /expects 2 argument\(s\), got 1/,
    );
  });

  it("rejects Decimal with a third argument", () => {
    expect(() => reader("Decimal(9, 2, 3)")).toThrow(RowBinaryTypeError);
    expect(() => reader("Decimal(9, 2, 3)")).toThrow(
      /expects 2 argument\(s\), got 3/,
    );
  });

  it("rejects FixedString with a second argument", () => {
    expect(() => reader("FixedString(4, 5)")).toThrow(RowBinaryTypeError);
    expect(() => reader("FixedString(4, 5)")).toThrow(
      /expects 1 argument\(s\), got 2/,
    );
  });

  it("rejects DateTime64 with a third argument", () => {
    expect(() => reader("DateTime64(3, 'UTC', 5)")).toThrow(RowBinaryTypeError);
    expect(() => reader("DateTime64(3, 'UTC', 5)")).toThrow(
      /expects 0 to 2 argument\(s\), got 3/,
    );
  });

  it("rejects DateTime with a second argument", () => {
    expect(() => reader("DateTime('UTC', 'Europe/Berlin')")).toThrow(
      RowBinaryTypeError,
    );
    expect(() => reader("DateTime('UTC', 'Europe/Berlin')")).toThrow(
      /expects 0 to 1 argument\(s\), got 2/,
    );
  });

  it("rejects Decimal32 with a second argument", () => {
    expect(() => reader("Decimal32(2, 3)")).toThrow(RowBinaryTypeError);
    expect(() => reader("Decimal32(2, 3)")).toThrow(
      /expects 1 argument\(s\), got 2/,
    );
  });

  it("rejects Decimal64 with a second argument", () => {
    expect(() => reader("Decimal64(2, 3)")).toThrow(RowBinaryTypeError);
    expect(() => reader("Decimal64(2, 3)")).toThrow(
      /expects 1 argument\(s\), got 2/,
    );
  });

  it("rejects Decimal128 with a second argument", () => {
    expect(() => reader("Decimal128(2, 3)")).toThrow(RowBinaryTypeError);
    expect(() => reader("Decimal128(2, 3)")).toThrow(
      /expects 1 argument\(s\), got 2/,
    );
  });

  it("rejects Decimal256 with a second argument", () => {
    expect(() => reader("Decimal256(2, 3)")).toThrow(RowBinaryTypeError);
    expect(() => reader("Decimal256(2, 3)")).toThrow(
      /expects 1 argument\(s\), got 2/,
    );
  });

  it("rejects Date with an argument", () => {
    expect(() => reader("Date(1)")).toThrow(RowBinaryTypeError);
    expect(() => reader("Date(1)")).toThrow(/expects 0 argument\(s\), got 1/);
  });

  it("rejects Bool with an argument", () => {
    expect(() => reader("Bool(1)")).toThrow(RowBinaryTypeError);
    expect(() => reader("Bool(1)")).toThrow(/expects 0 argument\(s\), got 1/);
  });

  it("rejects UUID with an argument", () => {
    expect(() => reader("UUID(1)")).toThrow(RowBinaryTypeError);
    expect(() => reader("UUID(1)")).toThrow(/expects 0 argument\(s\), got 1/);
  });

  it("rejects IPv4 with an argument", () => {
    expect(() => reader("IPv4(1)")).toThrow(RowBinaryTypeError);
    expect(() => reader("IPv4(1)")).toThrow(/expects 0 argument\(s\), got 1/);
  });

  it("rejects IntervalSecond with an argument", () => {
    expect(() => reader("IntervalSecond(1)")).toThrow(RowBinaryTypeError);
    expect(() => reader("IntervalSecond(1)")).toThrow(
      /expects 0 argument\(s\), got 1/,
    );
  });

  it("rejects Point with an argument", () => {
    expect(() => reader("Point(1)")).toThrow(RowBinaryTypeError);
    expect(() => reader("Point(1)")).toThrow(/expects 0 argument\(s\), got 1/);
  });

  it("rejects Time with two arguments", () => {
    expect(() => reader("Time(1, 2)")).toThrow(RowBinaryTypeError);
    expect(() => reader("Time(1, 2)")).toThrow(
      /expects 1 argument\(s\), got 2/,
    );
  });

  it("folds Time(1) to the Time64(1) reader", () => {
    expect(
      decode("Time(1)", [0x60, 0xe9, 0x06, 0x00, 0x00, 0x00, 0x00, 0x00]),
    ).toEqual([452960n, 1]);
  });

  it("still folds a bare Time as 4 bytes", () => {
    expect(decode("Time", [0xf0, 0xb0, 0x00, 0x00])).toEqual(45296);
  });

  it("still folds Time64(1)", () => {
    expect(
      decode("Time64(1)", [0x60, 0xe9, 0x06, 0x00, 0x00, 0x00, 0x00, 0x00]),
    ).toEqual([452960n, 1]);
  });

  it("still folds Array(Int32)", () => {
    const bytes = [0x02, 0x01, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00];
    expect(decode("Array(Int32)", bytes)).toEqual([1, 2]);
  });

  it("still folds Nullable(Int32)", () => {
    expect(decode("Nullable(Int32)", [0x00, 0x07, 0x00, 0x00, 0x00])).toEqual(
      7,
    );
  });

  it("still folds Map(String, Int32)", () => {
    expect(
      decode("Map(String, Int32)", [0x01, 0x01, 0x61, 0x01, 0x00, 0x00, 0x00]),
    ).toEqual(new Map([["a", 1]]));
  });

  it("still folds Decimal(9, 2)", () => {
    expect(decode("Decimal(9, 2)", [0x96, 0x00, 0x00, 0x00])).toEqual([
      150n,
      2,
    ]);
  });

  it("still folds DateTime64(3, 'UTC')", () => {
    const bytes = [0x7b, 0x68, 0xe5, 0xcf, 0x8b, 0x01, 0x00, 0x00];
    expect(decode("DateTime64(3, 'UTC')", bytes)).toEqual([
      new Date(1700000000000),
      123000000,
    ]);
  });

  it("still folds FixedString(4)", () => {
    expect(decode("FixedString(4)", [0x61, 0x62, 0x63, 0x64])).toEqual("abcd");
  });

  it("still folds QBit(Float32, 2)", () => {
    const bytes = [0x02, 0x00, 0x00, 0x80, 0x3f, 0x00, 0x00, 0x00, 0x40];
    expect(decode("QBit(Float32, 2)", bytes)).toEqual([1, 2]);
  });

  it("still folds DateTime('UTC')", () => {
    expect(decode("DateTime('UTC')", [0x00, 0xf1, 0x53, 0x65])).toEqual(
      new Date(1700000000000),
    );
  });

  it("still folds Date", () => {
    expect(decode("Date", [0x20, 0x4e])).toEqual(new Date(1728000000000));
  });
});
