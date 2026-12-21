import { describe, it, expect } from "vitest";
import { defaultJSONHandling } from "../../src/parse/json_handling";

describe("defaultJSONHandling.stringify", () => {
  it("encodes NaN, Infinity and -Infinity as strings", () => {
    expect(
      defaultJSONHandling.stringify({
        nan: NaN,
        inf: Infinity,
        negInf: -Infinity,
      }),
    ).toBe('{"nan":"NaN","inf":"Infinity","negInf":"-Infinity"}');
  });

  it("encodes non-finite numbers in arrays and nested objects", () => {
    expect(
      defaultJSONHandling.stringify({
        arr: [NaN, 1.5, Infinity],
        nested: { value: -Infinity },
      }),
    ).toBe('{"arr":["NaN",1.5,"Infinity"],"nested":{"value":"-Infinity"}}');
  });

  it("keeps finite numbers and other JSON values as JSON.stringify encodes them", () => {
    const value = {
      int: 42,
      float: 1.5,
      negZero: -0,
      str: "NaN",
      bool: true,
      nil: null,
      list: [1, "Infinity", false],
    };
    expect(defaultJSONHandling.stringify(value)).toBe(JSON.stringify(value));
  });
});
