import { describe, it, expect, vi } from "vitest";
import type Stream from "stream";
import { Readable } from "stream";

import { createClient } from "../../src/client";
import type { Connection, ConnExecParams } from "../../src/common/index";

function makeStubConnection(): Connection<Stream.Readable> & {
  sentQueries: string[];
} {
  const sentQueries: string[] = [];
  return {
    connectionName: "stub",
    sentQueries,
    close: vi.fn().mockResolvedValue(undefined),
    ping: vi.fn().mockResolvedValue({ success: true as const }),
    query: vi.fn(),
    insert: vi.fn(),
    command: vi.fn(),
    exec: vi.fn((p: ConnExecParams<Stream.Readable>) => {
      sentQueries.push(p.query);
      return Promise.resolve({
        stream: Readable.from([]),
        query_id: "stub-exec-id",
        response_headers: {},
        http_status_code: 200,
      });
    }),
  } as unknown as Connection<Stream.Readable> & { sentQueries: string[] };
}

async function sentQuery(query: string): Promise<string | undefined> {
  const stub = makeStubConnection();
  const client = createClient({ connection: stub });
  await client.exec({ query, values: Readable.from([]) });
  return stub.sentQueries[0];
}

describe("[Node.js] exec() with values", () => {
  it.each([
    ["INSERT INTO t FORMAT CSV;", "INSERT INTO t FORMAT CSV"],
    ["INSERT INTO t FORMAT CSV;;", "INSERT INTO t FORMAT CSV"],
    ["  INSERT INTO t FORMAT CSV \n", "INSERT INTO t FORMAT CSV"],
    [
      "INSERT INTO t FORMAT JSONEachRow\n;",
      "INSERT INTO t FORMAT JSONEachRow\n",
    ],
    ["INSERT INTO t VALUES;", "INSERT INTO t VALUES"],
  ])(
    "removes the semicolons that end the statement: %j",
    async (query, expected) => {
      expect(await sentQuery(query)).toBe(expected);
    },
  );

  it.each([
    "INSERT INTO t FORMAT TSV\n1\tabc;",
    "INSERT INTO t FORMAT TSV\n3\t;",
    "INSERT INTO t FORMAT TSV\n4\tabc ",
    "insert into t format CSV\n1,abc;;",
  ])(
    "sends inline data after the format name as written: %j",
    async (query) => {
      expect(await sentQuery(query)).toBe(query);
    },
  );
});
