/// Dependency-free unit tests (no ClickHouse binary required).
/// Run with: npm test   (vitest run)
///
/// The exhaustive server-equivalence check lives in oracle_compare.ts; these
/// pin a few representative shapes and all the deliberate rejections so `npm
/// test` is meaningful on its own.

import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { parseDataType, toJSON } from "../src/index.js";
import { readCases } from "./cases.js";

const here = dirname(fileURLToPath(import.meta.url));

function json(typeStr: string): unknown {
  const r = parseDataType(typeStr);
  expect(r.ok(), `expected ${typeStr} to parse: ${r.error?.message}`).toBe(
    true,
  );
  return JSON.parse(toJSON(r.ast!));
}

describe("parseDataType", () => {
  it("scalar type omits the arguments slot", () => {
    expect(json("UInt8")).toEqual({ type: "DataType", name: "UInt8" });
  });

  it("nested parametric type", () => {
    expect(json("Array(Nullable(UInt64))")).toEqual({
      type: "DataType",
      name: "Array",
      arguments: [
        {
          type: "DataType",
          name: "Nullable",
          arguments: [{ type: "DataType", name: "UInt64" }],
        },
      ],
    });
  });

  it("literal arguments: 64-bit ints are JSON strings, scale is a string too", () => {
    expect(json("Decimal(10, 2)")).toEqual({
      type: "DataType",
      name: "Decimal",
      arguments: [
        { type: "Literal", value_type: "UInt64", value: "10" },
        { type: "Literal", value_type: "UInt64", value: "2" },
      ],
    });
  });

  it("explicit enum becomes EnumDataType with numeric values", () => {
    expect(json("Enum16('x' = -1, 'y' = 100)")).toEqual({
      type: "EnumDataType",
      name: "Enum16",
      values: [
        { name: "x", value: -1 },
        { name: "y", value: 100 },
      ],
    });
  });

  it("auto-assigned enum falls back to a generic DataType (not EnumDataType)", () => {
    const v = json("Enum8('a', 'b')") as { type: string };
    expect(v.type).toBe("DataType");
  });

  it("named tuple carries element_names", () => {
    expect(json("Tuple(a UInt8, b String)")).toEqual({
      type: "TupleDataType",
      name: "Tuple",
      arguments: [
        { type: "DataType", name: "UInt8" },
        { type: "DataType", name: "String" },
      ],
      element_names: ["a", "b"],
    });
  });

  it("unnamed tuple omits element_names", () => {
    const v = json("Tuple(UInt8, String)") as Record<string, unknown>;
    expect("element_names" in v).toBe(false);
  });

  it("preserves unknown escapes so distinct enum labels stay distinct", () => {
    expect(
      json(String.raw`Enum8('a\zb' = 1, 'azb' = 2, '100\%\_' = 3)`),
    ).toMatchObject({
      values: [
        { name: "a\\zb", value: 1 },
        { name: "azb", value: 2 },
        { name: "100\\%\\_", value: 3 },
      ],
    });
  });

  it("decodes ClickHouse escapes in quoted strings", () => {
    expect(
      json(String.raw`Enum16('x\ey' = 1, 'a\Nb' = 2, 'a\/b\=c\\d' = 3)`),
    ).toMatchObject({
      values: [
        { name: "x\x1by", value: 1 },
        { name: "ab", value: 2 },
        { name: "a/b=c\\d", value: 3 },
      ],
    });
  });

  it.each([
    { code: 0x1f, keepSlash: false },
    { code: 0x20, keepSlash: true },
    { code: 0x7f, keepSlash: true },
  ])(
    "handles a backslash before ASCII code $code in labels and identifiers",
    ({ code, keepSlash }) => {
      const char = String.fromCharCode(code);
      const input = `a\\${char}b`;
      const name = keepSlash ? input : `a${char}b`;
      expect(json(`Enum8('${input}' = 1)`)).toMatchObject({
        values: [{ name, value: 1 }],
      });
      expect(json(`Tuple("${input}" Int8)`)).toMatchObject({
        element_names: [name],
      });
    },
  );

  it("uses the same escape rules for quoted tuple field names", () => {
    expect(json('Tuple(`a\\zb` Int8, "x\\Ny" Int8)')).toMatchObject({
      element_names: ["a\\zb", "xy"],
    });
  });

  it("Dynamic(max_types = 5) parses to an equals Function argument", () => {
    expect(json("Dynamic(max_types = 5)")).toEqual({
      type: "DataType",
      name: "Dynamic",
      arguments: [
        {
          type: "Function",
          name: "equals",
          is_operator: true,
          arguments: [
            { type: "Identifier", name: "max_types" },
            { type: "Literal", value_type: "UInt64", value: "5" },
          ],
        },
      ],
    });
  });

  it("SQL-standard multi-word alias", () => {
    expect(json("DOUBLE PRECISION")).toEqual({
      type: "DataType",
      name: "DOUBLE PRECISION",
    });
  });

  it("compact output has no whitespace", () => {
    const r = parseDataType("Array(String)");
    expect(r.ok()).toBe(true);
    expect(toJSON(r.ast!, -1)).toBe(
      '{"type":"DataType","name":"Array","arguments":[{"type":"DataType","name":"String"}]}',
    );
  });

  it("deliberately-unsupported types are rejected with a hard error", () => {
    for (const typeStr of readCases(join(here, "cases_unsupported.txt"))) {
      const r = parseDataType(typeStr);
      expect(r.ok(), `expected ${typeStr} to be rejected`).toBe(false);
      expect(r.error && r.error.message.length > 0).toBeTruthy();
    }
  });

  it("trailing input after a complete type is an error", () => {
    const r = parseDataType("UInt8 garbage");
    expect(r.ok()).toBe(false);
    expect(r.error!.message).toMatch(/trailing input/);
  });

  it("rejects a malformed numeric literal and never emits invalid JSON", () => {
    /// The lexer is lenient and only skips over a number; a bare exponent
    /// (`e`/`E` with no following digits) is rejected later, when
    /// `parseNumberLiteral` parses the lexeme in full. Otherwise it would land
    /// in a Float64 literal whose raw text is written verbatim into the JSON
    /// `value`, producing invalid JSON such as `"value":1e`.
    for (const typeStr of [
      "Decimal(1e, 2)",
      "Decimal(1e+, 2)",
      "FixedString(1e)",
    ]) {
      const r = parseDataType(typeStr);
      expect(r.ok(), `expected ${typeStr} to be rejected`).toBe(false);
      expect(r.error!.message).toMatch(/malformed numeric literal/);
    }

    /// A well-formed exponent still parses, and its Float64 literal serializes
    /// to valid JSON.
    const good = parseDataType("Decimal(1e3, 2)");
    expect(good.ok()).toBe(true);
    const out = toJSON(good.ast!);
    expect(() => JSON.parse(out)).not.toThrow();
    expect(out).toContain('"value": 1e3');
  });
});
