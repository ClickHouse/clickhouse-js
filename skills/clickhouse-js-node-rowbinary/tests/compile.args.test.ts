import { describe, expect, it } from "vitest";
import { typeStringToReader } from "../src/readers/rowBinaryWithNamesAndTypes.js";
import { RowBinaryTypeError } from "../src/readers/compile.js";

// Numeric type arguments that the server rejects. These only compile the type
// string, so they need no server.
describe("typeStringToReader checks numeric type arguments (#1291)", () => {
  it.each([
    "FixedString('abc')",
    "FixedString(2.5)",
    "FixedString(-1)",
    "Decimal(9.5, 2)",
    "Decimal('9', 2)",
    "Decimal(9, 'a')",
    "DateTime64('UTC')",
    "DateTime64(-1)",
    "DateTime64(3.5)",
    "Time64('x')",
    "Time64(-1)",
    "Decimal32(-1)",
    "Decimal(10, -1)",
    "Array(FixedString('abc'))",
    "Tuple(FixedString(2.5))",
  ])("rejects an argument that is not an unsigned integer: %s", (type) => {
    expect(() => typeStringToReader(type)).toThrow(RowBinaryTypeError);
  });

  it.each([
    "FixedString(0)",
    "FixedString(16777216)",
    "FixedString(99999999999999999999)",
    "DateTime64(10)",
    "Time64(10)",
    "Decimal(0, 0)",
    "Decimal(154, 2)",
    "Decimal(9, 10)",
    "Decimal32(10)",
    "Decimal64(19)",
    "Decimal128(39)",
    "Decimal256(77)",
    "Nullable(DateTime64(10))",
    "LowCardinality(Decimal(9, 10))",
  ])("rejects an argument outside the range of the type: %s", (type) => {
    expect(() => typeStringToReader(type)).toThrow(/out of range/);
  });

  it.each([
    "FixedString(1)",
    "FixedString(4)",
    "FixedString(16777215)",
    "DateTime64",
    "DateTime64(0)",
    "DateTime64(9)",
    "DateTime64(3, 'UTC')",
    "Time64(0)",
    "Time64(9)",
    "Decimal(1, 0)",
    "Decimal(5, 5)",
    "Decimal(77, 2)",
    "Decimal(153, 77)",
    "Decimal32(0)",
    "Decimal32(9)",
    "Decimal64(18)",
    "Decimal128(38)",
    "Decimal256(76)",
  ])("still compiles a valid type: %s", (type) => {
    expect(() => typeStringToReader(type)).not.toThrow();
  });
});
