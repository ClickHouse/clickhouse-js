import { describe, expect, it } from "vitest";
import { typeStringToReader } from "../src/readers/rowBinaryWithNamesAndTypes.js";
import { RowBinaryTypeError } from "../src/readers/compile.js";

// Enum type names that the server rejects. These only compile the type string,
// so they need no server.
describe("typeStringToReader rejects invalid Enum types (#1309)", () => {
  it.each([
    "Enum8('a' = 1, 'b' = 'c')",
    "Enum8('a' = 1, 'b' = 3.5)",
    "Enum8('a' = 1, 3)",
    "Enum8('a' = 1, Int32)",
    "Array(Enum8('a' = 1, 3))",
    "Nullable(Enum8('a' = 1, 3))",
    "Enum8('a' = 1, 'b' = '3')",
    "Enum16('a', 'b' = 3, 'c')",
    "Enum8('a' = 5, 'b' = 6, 'c')",
    "Enum8('a' = 1, 'b' =)",
    "Enum8('a' = 1, 'b' = -)",
  ])("rejects an element that is not 'name' = number or 'name': %s", (type) => {
    expect(() => typeStringToReader(type)).toThrow(RowBinaryTypeError);
  });

  it.each([
    "Enum8('a' = 1, 'b' = 200)",
    "Enum8('a' = -129)",
    "Enum16('a' = 32768)",
    "Enum16('a' = 1, 'b' = 40000)",
    "Enum('a' = 40000)",
    "enum8('a' = 1, 'b' = 200)",
    "Tuple(Enum16('a' = 40000))",
    "Enum8('a' = 126, 'b', 'c')",
  ])("rejects a value outside the range of the type: %s", (type) => {
    expect(() => typeStringToReader(type)).toThrow(/out of range/);
  });

  it.each([
    "Enum8('a' = 1, 'a' = 3)",
    "Enum8('a', 'a')",
    "Enum8('a' = 5, 'b', 'b')",
    "LowCardinality(Enum8('a', 'a'))",
  ])("rejects a duplicate name: %s", (type) => {
    expect(() => typeStringToReader(type)).toThrow(/duplicate name/);
  });

  it.each([
    "Enum8('a' = 3, 'b' = 3)",
    "Enum8('a' = 1, 'b' = 1)",
    "Enum8('a', 'b' = 1)",
  ])("rejects a duplicate value: %s", (type) => {
    expect(() => typeStringToReader(type)).toThrow(/duplicate value/);
  });

  it.each([
    "Enum8('a' = 1, 'b' = 3)",
    "Enum8('a', 'b')",
    "Enum8('a' = 5, 'b')",
    "Enum8('a', 'b' = 7)",
    "Enum8('a', 'b' = 2, 'c' = 4)",
    "Enum8('a' = 1,)",
    "Enum8('a' = -128, 'b' = 127)",
    "Enum16('a' = -32768, 'b' = 32767)",
    "Enum('a' = -32768)",
    "Enum8('a' = -128, 'b')",
    "enum8('a' = 1)",
    "Nullable(Enum8('a' = 1, 'b' = 2))",
  ])("still compiles a valid Enum type: %s", (type) => {
    expect(() => typeStringToReader(type)).not.toThrow();
  });
});
