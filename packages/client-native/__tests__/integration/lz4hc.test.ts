import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient as createHttpClient } from "../../../client-node/src";
import type { ClickHouseClient as HttpClient } from "../../../client-node/src";
import { createClient } from "../../src";
import { httpURL, nativeURL, uniqueName } from "./utils";

// LZ4HC is a slower LZ4 compressor with a better ratio. Its output is plain
// LZ4 blocks with the LZ4 method byte (0x82), so a client with
// compression: "lz4" reads the results of a server that uses LZ4HC.
describe("[Native] LZ4HC from the server", () => {
  let http: HttpClient;
  const query = `SELECT
      number,
      repeat(toString(number), 60) AS s,
      [number, number + 1] AS a,
      getSetting('network_compression_method') AS method
    FROM numbers(40000)
    SETTINGS max_block_size = 40000`;
  let expected: string;

  beforeAll(async () => {
    http = createHttpClient({ url: httpURL() });
    const rs = await http.query({
      query,
      format: "JSONEachRow",
      clickhouse_settings: { network_compression_method: "LZ4HC" },
    });
    expected = await rs.text();
    expect(expected).toContain('"method":"LZ4HC"');
  });

  afterAll(async () => {
    await http.close();
  });

  it("reads a large block with LZ4HC set for the query", async () => {
    const client = createClient({ url: nativeURL(), compression: "lz4" });
    try {
      const rs = await client.query({
        query,
        format: "JSONEachRow",
        clickhouse_settings: { network_compression_method: "LZ4HC" },
      });
      const text = await rs.text();
      expect(text.length).toBe(expected.length);
      expect(text === expected).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("reads a large block with LZ4HC set for the client", async () => {
    const client = createClient({
      url: nativeURL(),
      compression: "lz4",
      clickhouse_settings: { network_compression_method: "LZ4HC" },
    });
    try {
      const rs = await client.query({ query, format: "JSONEachRow" });
      const rows = await rs.json<{ number: string | number; method: string }>();
      expect(rows.length).toBe(40000);
      expect(Number(rows[39999]?.number)).toBe(39999);
      expect(new Set(rows.map((r) => r.method))).toEqual(new Set(["LZ4HC"]));
    } finally {
      await client.close();
    }
  });

  describe("read-only user with LZ4HC as the default", () => {
    const username = uniqueName("clickhousejs__lz4hc_default");
    const password = `CHJS_${uniqueName("pw")};`;

    beforeAll(async () => {
      // With readonly = 1 the client cannot set network_compression_method,
      // so the server answers in the user's default method.
      await http.command({
        query: `CREATE USER ${username} IDENTIFIED WITH sha256_password BY '${password}' SETTINGS network_compression_method = 'LZ4HC', readonly = 1`,
      });
      await http.command({ query: `GRANT SELECT ON system.* TO ${username}` });
    });

    afterAll(async () => {
      await http.command({ query: `DROP USER IF EXISTS ${username}` });
    });

    it("reads the results", async () => {
      const client = createClient({
        url: nativeURL(),
        username,
        password,
        compression: "lz4",
      });
      try {
        const rs = await client.query({
          query: `SELECT number, repeat(toString(number), 20) AS s,
              getSetting('network_compression_method') AS method
            FROM system.numbers LIMIT 50000`,
          format: "JSONEachRow",
        });
        const rows = await rs.json<{
          number: string | number;
          s: string;
          method: string;
        }>();
        expect(rows.length).toBe(50000);
        expect(Number(rows[49999]?.number)).toBe(49999);
        expect(rows[49999]?.s).toBe("49999".repeat(20));
        expect(rows[0]?.method).toBe("LZ4HC");
      } finally {
        await client.close();
      }
    });
  });
});
