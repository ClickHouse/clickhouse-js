import { describe, expect, it } from "vitest";
import { parseDataType } from "@clickhouse/datatype-parser";
import {
  astToReader,
  compileRowBinaryWithNamesAndTypes,
  Cursor,
  readDynamic,
  readRows,
  typeStringToReader,
} from "../src/readers/reader.js";

describe("compiled named tuple field order", () => {
  it("reads reversed integer field names in declaration order", () => {
    const cursor = new Cursor(Buffer.from([7, 0x34, 0x12]));
    const value = typeStringToReader("Tuple(`2` UInt8, `1` UInt16)")(cursor);
    expect(value).toEqual({ "2": 7, "1": 0x1234 });
    expect(cursor.pos).toBe(3);
  });

  it("keeps a string field before an integer field", () => {
    const cursor = new Cursor(Buffer.from([7, 0x34, 0x12]));
    const value = typeStringToReader("Tuple(value UInt8, `0` UInt16)")(cursor);
    expect(value).toEqual({ value: 7, "0": 0x1234 });
    expect(cursor.pos).toBe(3);
  });

  it("keeps a zero-padded field before an integer field", () => {
    const cursor = new Cursor(Buffer.from([7, 0x34, 0x12]));
    const value = typeStringToReader("Tuple(`02` UInt8, `1` UInt16)")(cursor);
    expect(value).toEqual({ "02": 7, "1": 0x1234 });
    expect(cursor.pos).toBe(3);
  });

  it("keeps a field outside the array-index range before an integer field", () => {
    const cursor = new Cursor(Buffer.from([7, 0x34, 0x12]));
    const value = typeStringToReader("Tuple(`4294967295` UInt8, `0` UInt16)")(
      cursor,
    );
    expect(value).toEqual({ "4294967295": 7, "0": 0x1234 });
    expect(cursor.pos).toBe(3);
  });

  it("preserves field order in an array of named tuples", () => {
    const cursor = new Cursor(Buffer.from([2, 7, 0x34, 0x12, 8, 0x78, 0x56]));
    const value = typeStringToReader("Array(Tuple(`2` UInt8, `1` UInt16))")(
      cursor,
    );
    expect(value).toEqual([
      { "2": 7, "1": 0x1234 },
      { "2": 8, "1": 0x5678 },
    ]);
    expect(cursor.pos).toBe(7);
  });

  it("preserves field order in a present nullable tuple", () => {
    const cursor = new Cursor(Buffer.from([0, 7, 0x34, 0x12]));
    const value = typeStringToReader("Nullable(Tuple(`2` UInt8, `1` UInt16))")(
      cursor,
    );
    expect(value).toEqual({ "2": 7, "1": 0x1234 });
    expect(cursor.pos).toBe(4);
  });

  it("preserves declared Nested field order", () => {
    const cursor = new Cursor(Buffer.from([2, 7, 0x34, 0x12, 8, 0x78, 0x56]));
    const value = typeStringToReader("Nested(`2` UInt8, `1` UInt16)")(cursor);
    expect(value).toEqual([
      { "2": 7, "1": 0x1234 },
      { "2": 8, "1": 0x5678 },
    ]);
    expect(cursor.pos).toBe(7);
  });

  it("preserves named tuple field order in Dynamic type metadata", () => {
    const cursor = new Cursor(
      Buffer.from([0x20, 2, 1, 0x32, 1, 1, 0x31, 2, 7, 0x34, 0x12]),
    );
    expect(readDynamic(cursor)).toEqual({ "2": 7, "1": 0x1234 });
    expect(cursor.pos).toBe(11);
  });

  it("preserves Nested field order in Dynamic type metadata", () => {
    const cursor = new Cursor(
      Buffer.from([
        0x2f, 2, 1, 0x32, 1, 1, 0x31, 2, 2, 7, 0x34, 0x12, 8, 0x78, 0x56,
      ]),
    );
    expect(readDynamic(cursor)).toEqual([
      { "2": 7, "1": 0x1234 },
      { "2": 8, "1": 0x5678 },
    ]);
    expect(cursor.pos).toBe(15);
  });

  it("retains positional tuple decoding", () => {
    const cursor = new Cursor(Buffer.from([7, 0x34, 0x12]));
    expect(typeStringToReader("Tuple(UInt8, UInt16)")(cursor)).toEqual([
      7, 0x1234,
    ]);
    expect(cursor.pos).toBe(3);
  });

  it("retains ordinary named tuple decoding", () => {
    const cursor = new Cursor(Buffer.from([7, 0x34, 0x12]));
    const value = typeStringToReader("Tuple(left UInt8, right UInt16)")(cursor);
    expect(value).toEqual({ left: 7, right: 0x1234 });
    expect(cursor.pos).toBe(3);
  });

  it("retains ascending integer field names", () => {
    const cursor = new Cursor(Buffer.from([7, 0x34, 0x12]));
    const value = typeStringToReader("Tuple(`1` UInt8, `2` UInt16)")(cursor);
    expect(value).toEqual({ "1": 7, "2": 0x1234 });
    expect(cursor.pos).toBe(3);
  });

  it("retains a null tuple without reading value bytes", () => {
    const cursor = new Cursor(Buffer.from([1]));
    expect(
      typeStringToReader("Nullable(Tuple(`2` UInt8, `1` UInt16))")(cursor),
    ).toBeNull();
    expect(cursor.pos).toBe(1);
  });

  it("preserves tuple values and following columns in a compiled stream", () => {
    const type = Buffer.from("Tuple(`2` UInt8, `1` UInt16)");
    const cursor = new Cursor(
      Buffer.concat([
        Buffer.from([2, 5]),
        Buffer.from("value"),
        Buffer.from([4]),
        Buffer.from("tail"),
        Buffer.from([type.length]),
        type,
        Buffer.from([5]),
        Buffer.from("UInt8"),
        Buffer.from([7, 0x34, 0x12, 99, 8, 0x78, 0x56, 100]),
      ]),
    );
    const stream = compileRowBinaryWithNamesAndTypes(cursor);
    expect(stream.readRows(cursor)).toEqual([
      { value: { "2": 7, "1": 0x1234 }, tail: 99 },
      { value: { "2": 8, "1": 0x5678 }, tail: 100 },
    ]);
    expect(cursor.pos).toBe(cursor.buf.length);
  });

  it("rewinds a partial following row after decoding a complete tuple", () => {
    const cursor = new Cursor(Buffer.from([7, 0x34, 0x12, 8]));
    const read = readRows(typeStringToReader("Tuple(`2` UInt8, `1` UInt16)"));
    expect(read(cursor)).toEqual([{ "2": 7, "1": 0x1234 }]);
    expect(cursor.pos).toBe(3);
  });

  it("keeps a compiled reader independent of later AST name changes", () => {
    const parsed = parseDataType("Tuple(left UInt8, right UInt16)");
    expect(parsed.ok()).toBe(true);
    const ast = parsed.ast!;
    const read = astToReader(ast);
    ast.element_names[0] = "renamed";
    const cursor = new Cursor(Buffer.from([7, 0x34, 0x12]));
    expect(read(cursor)).toEqual({ left: 7, right: 0x1234 });
    expect(cursor.pos).toBe(3);
  });
});
