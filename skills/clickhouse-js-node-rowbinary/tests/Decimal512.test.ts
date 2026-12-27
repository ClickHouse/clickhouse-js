import { describe, expect, it } from "vitest";
import {
  Cursor,
  NeedMoreData,
  compileRowBinaryWithNamesAndTypes,
  createTypeReaderCache,
  readInt32,
  typeStringToReader,
} from "../src/readers/reader.js";

// Literal buffers follow the documented signed little-endian wire encoding.
// No writer or server is used to construct the reader's expected input.
describe("Decimal precision and wire width", () => {
  it("keeps precision 9 at four bytes", () => {
    const state = new Cursor(Buffer.from("64000000", "hex"));
    expect(typeStringToReader("Decimal(9, 2)")(state)).toEqual([100n, 2]);
    expect(state.pos).toBe(4);
  });

  it("keeps precision 18 at eight bytes", () => {
    const state = new Cursor(Buffer.from("64" + "00".repeat(7), "hex"));
    expect(typeStringToReader("Decimal(18, 2)")(state)).toEqual([100n, 2]);
    expect(state.pos).toBe(8);
  });

  it("keeps precision 38 at sixteen bytes", () => {
    const state = new Cursor(Buffer.from("64" + "00".repeat(15), "hex"));
    expect(typeStringToReader("Decimal(38, 2)")(state)).toEqual([100n, 2]);
    expect(state.pos).toBe(16);
  });

  it("keeps precision 39 at thirty-two bytes", () => {
    const state = new Cursor(Buffer.from("64" + "00".repeat(31), "hex"));
    expect(typeStringToReader("Decimal(39, 2)")(state)).toEqual([100n, 2]);
    expect(state.pos).toBe(32);
  });

  it("keeps precision 76 at thirty-two bytes", () => {
    const state = new Cursor(Buffer.from("64" + "00".repeat(31), "hex"));
    expect(typeStringToReader("Decimal(76, 2)")(state)).toEqual([100n, 2]);
    expect(state.pos).toBe(32);
  });

  it("reads precision 77 from sixty-four bytes", () => {
    const state = new Cursor(Buffer.from("64" + "00".repeat(63), "hex"));
    expect(typeStringToReader("Decimal(77, 2)")(state)).toEqual([100n, 2]);
    expect(state.pos).toBe(64);
  });

  it("reads a negative precision 80 value with its scale", () => {
    const state = new Cursor(Buffer.from("ff".repeat(64), "hex"));
    expect(typeStringToReader("Decimal(80, 2)")(state)).toEqual([-1n, 2]);
    expect(state.pos).toBe(64);
  });

  it("keeps significant bits above the old 256-bit width", () => {
    const state = new Cursor(
      Buffer.from("07" + "00".repeat(61) + "1000", "hex"),
    );
    // 2^500 + 7 has 151 decimal digits and fits precision 153.
    expect(typeStringToReader("Decimal(153, 0)")(state)).toEqual([
      (1n << 500n) + 7n,
      0,
    ]);
    expect(state.pos).toBe(64);
  });

  it("sign-extends a large negative precision 153 value", () => {
    const state = new Cursor(
      Buffer.from("f9" + "ff".repeat(61) + "efff", "hex"),
    );
    expect(typeStringToReader("Decimal(153, 2)")(state)).toEqual([
      -(1n << 500n) - 7n,
      2,
    ]);
    expect(state.pos).toBe(64);
  });

  it("retains scale 153 without converting the unscaled integer to Number", () => {
    const state = new Cursor(Buffer.from("01" + "00".repeat(63), "hex"));
    expect(typeStringToReader("Decimal(153, 153)")(state)).toEqual([1n, 153]);
    expect(state.pos).toBe(64);
  });

  it("reads a buffer window at a nonzero cursor and leaves the next Int32", () => {
    const storage = Buffer.from(
      "aabbcc" + "64" + "00".repeat(63) + "07000000dd",
      "hex",
    );
    const state = new Cursor(storage.subarray(2, storage.length - 1));
    state.pos = 1;
    expect(typeStringToReader("Decimal(80, 2)")(state)).toEqual([100n, 2]);
    expect(state.pos).toBe(65);
    expect(readInt32(state)).toBe(7);
    expect(state.pos).toBe(state.buf.length);
  });

  it("decodes three rows instead of six from a names-and-types response", () => {
    const state = new Cursor(
      Buffer.concat([
        Buffer.from([1, 1]),
        Buffer.from("d"),
        Buffer.from([14]),
        Buffer.from("Decimal(80, 2)"),
        Buffer.from("64" + "00".repeat(63), "hex"),
        Buffer.from("c8" + "00".repeat(63), "hex"),
        Buffer.from("2c01" + "00".repeat(62), "hex"),
      ]),
    );
    const compiled = compileRowBinaryWithNamesAndTypes(state);
    expect(compiled.names).toEqual(["d"]);
    expect(compiled.types).toEqual(["Decimal(80, 2)"]);
    expect(compiled.readRows(state)).toEqual([
      { d: [100n, 2] },
      { d: [200n, 2] },
      { d: [300n, 2] },
    ]);
    expect(state.pos).toBe(state.buf.length);
  });

  it("keeps a following column in the same row", () => {
    const state = new Cursor(
      Buffer.concat([
        Buffer.from([2, 1]),
        Buffer.from("d"),
        Buffer.from([4]),
        Buffer.from("tail"),
        Buffer.from([14]),
        Buffer.from("Decimal(80, 2)"),
        Buffer.from([5]),
        Buffer.from("Int32"),
        Buffer.from("64" + "00".repeat(63) + "07000000", "hex"),
        Buffer.from("c8" + "00".repeat(63) + "f7ffffff", "hex"),
      ]),
    );
    const compiled = compileRowBinaryWithNamesAndTypes(state);
    expect(compiled.readRows(state)).toEqual([
      { d: [100n, 2], tail: 7 },
      { d: [200n, 2], tail: -9 },
    ]);
    expect(state.pos).toBe(state.buf.length);
  });

  it("uses the same width through a cached type resolver", () => {
    const resolve = createTypeReaderCache(2);
    const state = new Cursor(Buffer.from("64" + "00".repeat(63), "hex"));
    expect(resolve("Decimal(80, 2)")(state)).toEqual([100n, 2]);
    expect(state.pos).toBe(64);
    const next = new Cursor(Buffer.from("c8" + "00".repeat(63), "hex"));
    expect(resolve("Decimal(80, 2)")(next)).toEqual([200n, 2]);
    expect(next.pos).toBe(64);
  });

  it("composes the width inside Array", () => {
    const state = new Cursor(
      Buffer.concat([
        Buffer.from([2]),
        Buffer.from("64" + "00".repeat(63), "hex"),
        Buffer.from("c8" + "00".repeat(63), "hex"),
      ]),
    );
    expect(typeStringToReader("Array(Decimal(80, 2))")(state)).toEqual([
      [100n, 2],
      [200n, 2],
    ]);
    expect(state.pos).toBe(129);
  });

  it("composes the width inside a non-null Nullable value", () => {
    const state = new Cursor(Buffer.from("0064" + "00".repeat(63), "hex"));
    expect(typeStringToReader("Nullable(Decimal(80, 2))")(state)).toEqual([
      100n,
      2,
    ]);
    expect(state.pos).toBe(65);
  });

  it("keeps Nullable null as a single flag byte", () => {
    const state = new Cursor(Buffer.from([1]));
    expect(typeStringToReader("Nullable(Decimal(80, 2))")(state)).toBeNull();
    expect(state.pos).toBe(1);
  });

  it("requires all sixty-four bytes without committing an incomplete value", () => {
    const full = Buffer.from("64" + "00".repeat(63), "hex");
    const read = typeStringToReader("Decimal(80, 2)");
    for (let length = 0; length < full.length; length++) {
      const state = new Cursor(full.subarray(0, length));
      let thrown: unknown;
      try {
        read(state);
      } catch (error) {
        thrown = error;
      }
      expect(thrown, `incomplete prefix length ${length}`).toBe(NeedMoreData);
      expect(state.pos).toBe(0);
    }
  });

  it("rewinds a partial trailing row and resumes it when the buffer grows", () => {
    const header = Buffer.concat([
      Buffer.from([1, 1]),
      Buffer.from("d"),
      Buffer.from([14]),
      Buffer.from("Decimal(80, 2)"),
    ]);
    const first = Buffer.from("64" + "00".repeat(63), "hex");
    const second = Buffer.from("c8" + "00".repeat(63), "hex");
    const third = Buffer.from("2c01" + "00".repeat(62), "hex");
    const state = new Cursor(
      Buffer.concat([header, first, second, third.subarray(0, 31)]),
    );
    const compiled = compileRowBinaryWithNamesAndTypes(state);
    expect(compiled.readRows(state)).toEqual([
      { d: [100n, 2] },
      { d: [200n, 2] },
    ]);
    expect(state.pos).toBe(header.length + 128);
    const complete = new Cursor(Buffer.concat([header, first, second, third]));
    complete.pos = state.pos;
    expect(compiled.readRows(complete)).toEqual([{ d: [300n, 2] }]);
    expect(complete.pos).toBe(complete.buf.length);
  });

  it("keeps an empty names-and-types response empty", () => {
    const state = new Cursor(
      Buffer.concat([
        Buffer.from([1, 1]),
        Buffer.from("d"),
        Buffer.from([14]),
        Buffer.from("Decimal(80, 2)"),
      ]),
    );
    const compiled = compileRowBinaryWithNamesAndTypes(state);
    expect(compiled.readRows(state)).toEqual([]);
    expect(state.pos).toBe(state.buf.length);
  });

  it("reads the explicit Decimal512 spelling with its scale", () => {
    const state = new Cursor(Buffer.from("64" + "00".repeat(63), "hex"));
    expect(typeStringToReader("Decimal512(2)")(state)).toEqual([100n, 2]);
    expect(state.pos).toBe(64);
  });

  it("keeps distinct interior words and a following column in order", () => {
    const state = new Cursor(
      Buffer.from(
        "0700000000000000" +
          "000000000000000000000000000000000000000000000000" +
          "0300000000000000" +
          "0500000000000000" +
          "00000000000000000000000000000000" +
          "09000000",
        "hex",
      ),
    );
    expect(typeStringToReader("Decimal(100, 0)")(state)).toEqual([
      10679935179604550412322484798559709159284235566809327573295017993108020321021575502138549823602695n,
      0,
    ]);
    expect(state.pos).toBe(64);
    expect(readInt32(state)).toBe(9);
    expect(state.pos).toBe(state.buf.length);
  });
});
