import { describe, it, expect, afterEach } from "vitest";
import type { ClickHouseClient } from "@clickhouse/client-common";
import { createTestClient, guid, TestEnv, isOnEnv } from "@test/utils";

describe("sessions settings", () => {
  let client: ClickHouseClient;
  afterEach(async () => {
    await client.close();
  });

  it.skipIf(!isOnEnv(TestEnv.LocalSingleNode))(
    "should use sessions",
    async () => {
      client = createTestClient({
        session_id: `test-session-${guid()}`,
      });

      const tableName = `temp_table_${guid()}`;
      await client.command({
        query: getTempTableDDL(tableName),
      });
      await client.insert({
        table: tableName,
        values: [{ id: 42, name: "foo" }],
        format: "JSONEachRow",
      });
      await client.exec({
        query: `INSERT INTO ${tableName} VALUES (43, 'bar')`,
      });
      const rs = await client.query({
        query: `SELECT * FROM ${tableName} ORDER BY id ASC`,
        format: "JSONEachRow",
      });
      expect(await rs.json()).toEqual([
        { id: 42, name: "foo" },
        { id: 43, name: "bar" },
      ]);
    },
  );

  it.skipIf(!isOnEnv(TestEnv.LocalSingleNode))(
    "should use the URL session instead of the configured session",
    async () => {
      const sessionId = "test-session-" + guid();
      const url = new URL("http://127.0.0.1:8123");
      url.searchParams.set("session_id", sessionId);
      client = createTestClient({
        url: url.toString(),
        session_id: "test-session-" + guid(),
      });

      const tableName = "temp_table_" + guid();
      await client.command({
        query: getTempTableDDL(tableName),
        session_id: sessionId,
      });
      const result = await client.query({
        query: "SELECT id FROM " + tableName,
        format: "JSONEachRow",
      });
      expect(await result.json()).toEqual([]);
    },
  );

  it.skipIf(!isOnEnv(TestEnv.LocalSingleNode))(
    "should use session override",
    async () => {
      // no session_id by default
      client = createTestClient();

      const sessionId = `test-session-${guid()}`;
      const tableName = `temp_table_${guid()}`;
      await client.command({
        query: getTempTableDDL(tableName),
        session_id: sessionId,
      });
      await client.insert({
        table: tableName,
        values: [{ id: 144, name: "qaz" }],
        format: "JSONEachRow",
        session_id: sessionId,
      });
      await client.exec({
        query: `INSERT INTO ${tableName} VALUES (255, 'qux')`,
        session_id: sessionId,
      });
      const rs = await client.query({
        query: `SELECT * FROM ${tableName} ORDER BY id ASC`,
        format: "JSONEachRow",
        session_id: sessionId,
      });
      expect(await rs.json()).toEqual([
        { id: 144, name: "qaz" },
        { id: 255, name: "qux" },
      ]);
    },
  );

  function getTempTableDDL(tableName: string) {
    return `
      CREATE TEMPORARY TABLE ${tableName}
      (id Int32, name String)
    `;
  }
});
