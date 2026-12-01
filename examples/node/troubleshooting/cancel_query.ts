import { createClient, ClickHouseError } from "@clickhouse/client";
import * as crypto from "node:crypto";

/**
 * An example of cancelling a long-running query on the server side.
 * See https://clickhouse.com/docs/en/sql-reference/statements/kill
 */
const client = createClient();
const query_id = crypto.randomUUID();

try {
  // Assuming a long-running query on the server. This promise is not awaited yet.
  const selectPromise = client.query({
    // It will never end, unless it is cancelled. It sends no rows before it ends,
    // so the server sends the error as the response to this request.
    query: "SELECT count() FROM system.numbers",
    format: "JSONEachRow",
    query_id, // required in this case; should be unique.
  });

  // `KILL QUERY` cancels only a query that already runs on the server.
  // On ClickHouse 26.11+, a `KILL QUERY` that finds no query fails
  // (see the `kill_throw_if_noop` setting). Wait until the query runs.
  // If the query fails before that, stop waiting and throw its error.
  await Promise.race([waitUntilRunning(query_id), selectPromise]);

  // Similarly, a mutation can be cancelled.
  // See also: https://clickhouse.com/docs/en/sql-reference/statements/kill#kill-mutation
  await client.command({
    query: `KILL QUERY WHERE query_id = '${query_id}'`,
    clickhouse_settings: {
      wait_end_of_query: 1,
    },
  });

  // select promise will be rejected and print the error message
  await selectPromise.catch((err: unknown) => {
    // An overview of possible error codes is available in the `system.errors` ClickHouse table.
    // In this example, the expected error code is 394 (QUERY_WAS_CANCELLED).
    if (err instanceof ClickHouseError && err.code === "394") {
      console.error("Got an expected ClickHouse error:", err);
    } else {
      throw err;
    }
  });
} finally {
  await client.close();
}

async function waitUntilRunning(query_id: string): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const resultSet = await client.query({
      query:
        "SELECT 1 FROM system.processes WHERE query_id = {query_id: String}",
      query_params: { query_id },
      format: "JSONEachRow",
    });
    if ((await resultSet.json()).length > 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`The query ${query_id} did not start in 5 seconds`);
}
