import { describe, expect, it } from "vitest";
import {
  Cursor,
  readInt32,
  typeStringToReader,
} from "../src/readers/reader.js";
import { query } from "./clickhouse.js";

describe("Decimal512 server encoding", () => {
  it("keeps distinct interior words and the following column in order", async ({
    skip,
  }) => {
    const supported = await query(
      "SELECT count() FROM system.functions WHERE name = 'toDecimal512' FORMAT TabSeparated",
    );
    if (Number(supported.toString("utf8").trim()) === 0) {
      skip();
      return;
    }

    // The unscaled value is 7 + 3 * 2^256 + 5 * 2^320. Swapping those
    // distinct interior words changes the result, even though it stays positive.
    const bytes = await query(
      "SELECT toDecimal512('10679935179604550412322484798559709159284235566809327573295017993108020321021575502138549823602695', 0) AS value, toInt32(9) AS tail FORMAT RowBinary",
    );
    const state = new Cursor(bytes);

    expect(typeStringToReader("Decimal512(0)")(state)).toEqual([
      10679935179604550412322484798559709159284235566809327573295017993108020321021575502138549823602695n,
      0,
    ]);
    expect(state.pos).toBe(64);
    expect(readInt32(state)).toBe(9);
    expect(state.pos).toBe(bytes.length);
  });
});
