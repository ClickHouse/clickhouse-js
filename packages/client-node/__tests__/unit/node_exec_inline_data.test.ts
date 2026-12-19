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
    ["INSERT INTO t FORMAT JSONEachRow\n;", "INSERT INTO t FORMAT JSONEachRow"],
    ["INSERT INTO t VALUES;", "INSERT INTO t VALUES"],
    ["INSERT INTO t FORMAT CSV ;", "INSERT INTO t FORMAT CSV"],
    [
      "INSERT INTO t SELECT format FROM input('format String') FORMAT CSV;",
      "INSERT INTO t SELECT format FROM input('format String') FORMAT CSV",
    ],
    [
      "INSERT INTO t /* FORMAT CSV x */ FORMAT CSV;",
      "INSERT INTO t /* FORMAT CSV x */ FORMAT CSV",
    ],
    [
      "-- FORMAT TSV rows\nINSERT INTO t FORMAT TSV;",
      "-- FORMAT TSV rows\nINSERT INTO t FORMAT TSV",
    ],
    [
      "INSERT INTO t SELECT * FROM input('s String') WHERE s != 'FORMAT CSV x' FORMAT CSV;",
      "INSERT INTO t SELECT * FROM input('s String') WHERE s != 'FORMAT CSV x' FORMAT CSV",
    ],
    ["INSERT INTO t VALUES (1, 'a');", "INSERT INTO t VALUES (1, 'a')"],
    [
      "INSERT INTO t VALUES (1, 'a;'), (2, ')') ;;\n",
      "INSERT INTO t VALUES (1, 'a;'), (2, ')')",
    ],
    [
      "insert into t (id, `values`) values (1, ['x', 'y']);",
      "insert into t (id, `values`) values (1, ['x', 'y'])",
    ],
    [
      "INSERT INTO t (format, values) VALUES (1, 2);",
      "INSERT INTO t (format, values) VALUES (1, 2)",
    ],
    [
      "INSERT INTO t /* FORMAT TSV */ VALUES (1, 'it''s', 'a\\'b');",
      "INSERT INTO t /* FORMAT TSV */ VALUES (1, 'it''s', 'a\\'b')",
    ],
    [
      "INSERT INTO t SELECT values FROM input('values String') FORMAT Values ('a');",
      "INSERT INTO t SELECT values FROM input('values String') FORMAT Values ('a')",
    ],
    [
      "INSERT INTO t SELECT format FROM input('format String') FORMAT Values ('a');",
      "INSERT INTO t SELECT format FROM input('format String') FORMAT Values ('a')",
    ],
    [
      "INSERT INTO t SELECT format FROM input('format String') WHERE format FORMAT Values ('a');",
      "INSERT INTO t SELECT format FROM input('format String') WHERE format FORMAT Values ('a')",
    ],
    [
      "INSERT INTO t VALUES /* first */ (1, 'a') -- next\n, (2, 'b') /* end */;",
      "INSERT INTO t VALUES /* first */ (1, 'a') -- next\n, (2, 'b') /* end */",
    ],
    [
      "INSERT INTO t FORMAT Values (1, 'a');",
      "INSERT INTO t FORMAT Values (1, 'a')",
    ],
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
    "INSERT INTO t /* FORMAT CSV */ FORMAT TSV\n1\tabc;",
    "INSERT INTO t FORMAT TSV\n1\tFORMAT CSV x;",
    'INSERT INTO t FORMAT CSV\n1,"FORMAT CSV"\n2,abc ',
    "INSERT INTO t FORMAT TSV\nVALUES (1);",
    "INSERT INTO t (values) FORMAT TSV\n1\tabc;",
    "INSERT INTO t -- VALUES (1)\nFORMAT TSV\n1\tabc;",
    "INSERT INTO t FORMAT TSV\n1\t(abc);",
    "INSERT INTO t SELECT format FROM input('format String') FORMAT TSV\nVALUES (1);",
  ])(
    "sends inline data after the format name as written: %j",
    async (query) => {
      expect(await sentQuery(query)).toBe(query);
    },
  );
});
