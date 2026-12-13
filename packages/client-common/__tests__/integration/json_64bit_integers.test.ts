import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type {
  ClickHouseClient,
  ClickHouseSettings,
} from "@clickhouse/client-common";
import { createTestClient, isClickHouseVersionAtLeast } from "../utils";

// createTestClient() sets output_format_json_quote_64bit_integers to 1. These
// tests remove that setting, so that the server default applies.
describe("64-bit and wider integers in JSON formats", () => {
  let client: ClickHouseClient;
  beforeEach(() => {
    client = createTestClient({
      clickhouse_settings: {
        output_format_json_quote_64bit_integers: undefined,
      },
    });
  });
  afterEach(async () => {
    await client.close();
  });

  const query = `
    SELECT
      toInt64(-42) AS i64,
      toUInt64(42) AS u64,
      toInt128(-42) AS i128,
      toUInt128(42) AS u128,
      toInt256(-42) AS i256,
      toUInt256(42) AS u256,
      toUInt64(9007199254740993) AS above_safe_integer
  `;
  const asNumbers = {
    i64: -42,
    u64: 42,
    i128: -42,
    u128: 42,
    i256: -42,
    u256: 42,
    // JSON.parse rounds a value above Number.MAX_SAFE_INTEGER with no error.
    above_safe_integer: 9007199254740992,
  };
  const asStrings = {
    i64: "-42",
    u64: "42",
    i128: "-42",
    u128: "42",
    i256: "-42",
    u256: "42",
    above_safe_integer: "9007199254740993",
  };

  async function selectJSONEachRow(clickhouse_settings?: ClickHouseSettings) {
    const rs = await client.query({
      query,
      format: "JSONEachRow",
      clickhouse_settings,
    });
    return rs.json();
  }

  it("returns numbers in JSONEachRow and JSON with the server default", async ({
    skip,
  }) => {
    if (!(await isClickHouseVersionAtLeast(client, 25, 8))) {
      skip("the server default quotes these integers before ClickHouse 25.8");
    }
    expect(await selectJSONEachRow()).toEqual([asNumbers]);
    const rs = await client.query({ query, format: "JSON" });
    const { data } = await rs.json();
    expect(data).toEqual([asNumbers]);
  });

  it("returns numbers with output_format_json_quote_64bit_integers = 0", async () => {
    expect(
      await selectJSONEachRow({ output_format_json_quote_64bit_integers: 0 }),
    ).toEqual([asNumbers]);
  });

  it("returns the exact values as strings with output_format_json_quote_64bit_integers = 1", async () => {
    expect(
      await selectJSONEachRow({ output_format_json_quote_64bit_integers: 1 }),
    ).toEqual([asStrings]);
  });

  it.each([
    { format: "JSONStringsEachRow", expected: [asStrings] },
    {
      format: "JSONCompactStringsEachRow",
      expected: [Object.values(asStrings)],
    },
  ] as const)(
    "returns strings in $format with the server default",
    async ({ format, expected }) => {
      const rs = await client.query({ query, format });
      expect(await rs.json()).toEqual(expected);
    },
  );
});
