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

  async function select(
    format: "JSONEachRow" | "JSON",
    clickhouse_settings?: ClickHouseSettings,
    queryClient: ClickHouseClient = client,
  ): Promise<unknown[]> {
    if (format === "JSON") {
      const rs = await queryClient.query({
        query,
        format,
        clickhouse_settings,
      });
      return (await rs.json()).data;
    }
    const rs = await queryClient.query({ query, format, clickhouse_settings });
    return rs.json();
  }

  // The server default is 0 since ClickHouse 25.8. A user profile can select
  // the older default with the `compatibility` setting.
  async function quotesByDefault(): Promise<boolean> {
    if (!(await isClickHouseVersionAtLeast(client, 25, 8))) {
      return true;
    }
    const rs = await client.query({
      query: "SELECT getSetting('compatibility') AS compatibility",
      format: "JSONEachRow",
    });
    const [row] = await rs.json<{ compatibility: string }>();
    // The value can also be a major version only, for example '24'.
    const match = row?.compatibility.match(/^(\d+)(?:\.(\d+))?/);
    if (!match) {
      return false;
    }
    const major = Number(match[1]);
    const minor = Number(match[2] ?? 0);
    return major < 25 || (major === 25 && minor < 8);
  }

  describe.each(["JSONEachRow", "JSON"] as const)("%s", (format) => {
    it("returns the server default: numbers since ClickHouse 25.8", async () => {
      const expected = (await quotesByDefault()) ? asStrings : asNumbers;
      expect(await select(format)).toEqual([expected]);
    });

    it("returns numbers with output_format_json_quote_64bit_integers = 0", async () => {
      // This client sets 1, so a query setting 0 that is lost gives strings.
      const quotingClient = createTestClient();
      try {
        expect(
          await select(
            format,
            { output_format_json_quote_64bit_integers: 0 },
            quotingClient,
          ),
        ).toEqual([asNumbers]);
      } finally {
        await quotingClient.close();
      }
    });

    it("returns the exact values as strings with output_format_json_quote_64bit_integers = 1", async () => {
      expect(
        await select(format, { output_format_json_quote_64bit_integers: 1 }),
      ).toEqual([asStrings]);
    });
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
