import type { ClickHouseClient } from "@clickhouse/client-common";
import { describe, it, beforeEach, afterEach, expect } from "vitest";
import { createSimpleTable } from "@test/fixtures/simple_table";
import { createTestClient } from "@test/utils/client";
import { guid } from "@test/utils/guid";
import { isOnEnv, TestEnv } from "@test/utils/test_env";
import Stream from "stream";

describe("[Node.js] insert", () => {
  let client: ClickHouseClient;
  let tableName: string;

  afterEach(async () => {
    await client.close();
  });

  // #1351 needs a direct connection. A proxy can buffer the whole upload.
  it.skipIf(!isOnEnv(TestEnv.LocalSingleNode))(
    "reports a missing table before the input stream ends",
    async () => {
      client = createTestClient({
        keep_alive: { enabled: false },
        request_timeout: 5000,
      });
      const values = new Stream.PassThrough();
      const closed = new Promise<void>((resolve) =>
        values.once("close", resolve),
      );
      // Send more than max_query_size so ClickHouse can parse the query
      // without waiting for the end of the input.
      values.write(Buffer.alloc(16 * 1024, "1\n"));
      try {
        await expect(
          client.insert({
            table: `missing_${guid()}`,
            format: "CSV",
            values,
            clickhouse_settings: { max_query_size: "4096" },
          }),
        ).rejects.toMatchObject({ code: "60", type: "UNKNOWN_TABLE" });
        await closed;
      } finally {
        values.destroy();
      }
    },
  );

  describe("without request compression", () => {
    beforeEach(async () => {
      client = createTestClient();
      tableName = `node_insert_test_${guid()}`;
      await createSimpleTable(client, tableName);
    });

    it("should provide error details about a dataset with an invalid type", async () => {
      await expect(
        client.insert({
          table: tableName,
          values: Stream.Readable.from(['42,foobar,"[1,2]"'], {
            objectMode: false,
          }),
          format: "TabSeparated",
        }),
      ).rejects.toMatchObject({
        message: expect.stringContaining("Cannot parse input"),
        code: "27",
        type: "CANNOT_PARSE_INPUT_ASSERTION_FAILED",
      });
    });
  });

  describe("with request compression", () => {
    beforeEach(async () => {
      client = createTestClient({
        compression: {
          request: true,
        },
      });
      tableName = `node_insert_test_${guid()}`;
      await createSimpleTable(client, tableName);
    });

    it("should not fail if the values array is empty", async () => {
      const result = await client.insert({
        table: tableName,
        values: [],
        format: "JSONEachRow",
      });
      expect(result).toEqual({
        executed: false,
        query_id: "",
        response_headers: {},
      });
    });
  });
});
