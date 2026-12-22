import { describe, it, expect, afterEach } from "vitest";
import type {
  ClickHouseClient,
  ClickHouseClientConfigOptions,
} from "@clickhouse/client";
import { createNodeTestClient } from "../utils/node_client";

describe("[Node.js] multipart query params", () => {
  let client: ClickHouseClient;
  afterEach(async () => {
    await client.close();
  });

  it.each<{
    option: string;
    config: ClickHouseClientConfigOptions;
    ids: number[];
  }>([
    {
      option: "use_multipart_params",
      config: { use_multipart_params: true },
      ids: [1, 2, 3],
    },
    {
      option: "use_multipart_params_auto",
      config: { use_multipart_params_auto: true },
      ids: [...Array(3000).keys()],
    },
  ])(
    "sends the multipart body with $option when the custom headers set Content-Type in different cases",
    async ({ config, ids }) => {
      client = createNodeTestClient({
        ...config,
        http_headers: { "Content-Type": "text/plain" },
      });
      const rs = await client.query({
        query:
          "SELECT count() FROM numbers(5000) WHERE number IN {ids:Array(UInt64)}",
        query_params: { ids },
        format: "CSV",
        http_headers: { "content-type": "text/plain; charset=utf-8" },
      });
      expect(await rs.text()).toBe(`${ids.length}\n`);
    },
  );
});
