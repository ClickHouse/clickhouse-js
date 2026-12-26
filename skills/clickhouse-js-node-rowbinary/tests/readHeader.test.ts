import { describe, expect, it } from "vitest";
import { query } from "./clickhouse.js";
import { Cursor, NeedMoreData } from "../src/readers/core.js";
import { readHeader } from "../src/readers/header.js";

/** Fetch a `RowBinaryWithNamesAndTypes` response (header + rows) as a cursor. */
async function withNamesAndTypes(select: string): Promise<Cursor> {
  return new Cursor(await query(`${select} FORMAT RowBinaryWithNamesAndTypes`));
}

describe("readHeader", () => {
  it("reads column count, names, then types and stops at the first row", async () => {
    const s = await withNamesAndTypes("SELECT toUInt32(7) AS id, 'x' AS name");

    expect(readHeader(s)).toEqual({
      names: ["id", "name"],
      types: ["UInt32", "String"],
    });
    // Cursor now points at the row payload (the first column's UInt32).
    expect(s.buf.readUInt32LE(s.pos)).toBe(7);
  });

  it("doesn't size the arrays from the column count before reading the names", () => {
    // A 4-byte header that declares 2^25 columns and then ends.
    const s = new Cursor(Buffer.from([0x80, 0x80, 0x80, 0x10]));
    const before = process.memoryUsage().heapUsed;
    let thrown: unknown;
    try {
      readHeader(s);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBe(NeedMoreData);
    // new Array(2^25) takes 256 MiB.
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(64 * 2 ** 20);
  });
});
