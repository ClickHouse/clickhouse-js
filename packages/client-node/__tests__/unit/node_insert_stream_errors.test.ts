import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type MockInstance,
} from "vitest";
import Http from "node:http";
import type net from "node:net";
import Stream from "stream";
import {
  ClickHouseLogLevel,
  type ClickHouseClient,
  type ErrorLogParams,
  type Logger,
  type LogParams,
} from "@clickhouse/client";
import { createSimpleNodeTestClient } from "../utils/simple_node_client";

interface Server {
  url: string;
  /** Resolves when the first part of the request body arrives. */
  firstData: Promise<void>;
  close: () => Promise<void>;
}

/** An HTTP server that reads the request body and does not answer. */
async function startServer(): Promise<Server> {
  let onFirstData: () => void = () => {};
  const firstData = new Promise<void>((resolve) => {
    onFirstData = resolve;
  });
  const sockets = new Set<net.Socket>();
  const server = Http.createServer((request) => {
    request.on("error", () => {
      // the client closes the connection when the insert fails
    });
    request.once("data", () => onFirstData());
    request.resume();
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    firstData,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) {
          socket.destroy();
        }
        server.close(() => resolve());
      }),
  };
}

/** Resolves when the insert pipeline has closed the source stream and has
 *  called its callbacks. */
async function sourceClosed(values: Stream.Readable): Promise<void> {
  await Stream.promises.finished(values).catch(() => {
    // the source fails in these tests
  });
  await new Promise((resolve) => setImmediate(resolve));
}

const isBun = "bun" in process.versions;

describe("[Node.js] insert from an object-mode stream that fails does not write to console.error", () => {
  let server: Server;
  let client: ClickHouseClient;
  let consoleErrorSpy: MockInstance<typeof console.error>;

  beforeEach(async () => {
    consoleErrorSpy = vi.spyOn(console, "error");
    server = await startServer();
    client = createSimpleNodeTestClient({
      url: server.url,
      log: { level: ClickHouseLogLevel.OFF },
    });
  });

  afterEach(async () => {
    consoleErrorSpy.mockRestore();
    await client.close();
    await server.close();
  });

  it("when a row cannot be encoded", { timeout: 10_000 }, async () => {
    const values = Stream.Readable.from([{ id: 1n }]);
    await expect(
      client.insert({ table: "t", values, format: "JSONEachRow" }),
    ).rejects.toThrow(/BigInt/);
    await sourceClosed(values);
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it(
    "when a row cannot be encoded and a custom logger has the default level",
    { timeout: 10_000 },
    async () => {
      const loggedErrors: string[] = [];
      class CapturingLogger implements Logger {
        trace(_params: LogParams): void {}
        debug(_params: LogParams): void {}
        info(_params: LogParams): void {}
        warn(_params: LogParams): void {}
        error({ message }: ErrorLogParams): void {
          loggedErrors.push(message);
        }
      }
      const clientWithLogger = createSimpleNodeTestClient({
        url: server.url,
        log: { LoggerClass: CapturingLogger },
      });
      try {
        const values = Stream.Readable.from([{ id: 1n }]);
        await expect(
          clientWithLogger.insert({
            table: "t",
            values,
            format: "JSONEachRow",
          }),
        ).rejects.toThrow(/BigInt/);
        await sourceClosed(values);
      } finally {
        await clientWithLogger.close();
      }
      expect(consoleErrorSpy).not.toHaveBeenCalled();
      expect(loggedErrors).toEqual(["Insert: HTTP request error."]);
    },
  );

  it("when the source stream fails", { timeout: 10_000 }, async () => {
    const error = new Error("source failed");
    const values = new Stream.Readable({ objectMode: true, read() {} });
    values.push({ id: 1 });
    const result = client.insert({
      table: "t",
      values,
      format: "JSONEachRow",
    });
    await server.firstData;
    values.destroy(error);
    // On Bun, insert() rejects with a socket error instead of the source
    // error, so there the test checks only that the insert fails.
    await expect(result).rejects.toThrow(isBun ? undefined : "source failed");
    await sourceClosed(values);
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it("when the insert is aborted", { timeout: 10_000 }, async () => {
    const controller = new AbortController();
    const values = new Stream.Readable({ objectMode: true, read() {} });
    values.push({ id: 1 });
    const result = client.insert({
      table: "t",
      values,
      format: "JSONEachRow",
      abort_signal: controller.signal,
    });
    await server.firstData;
    controller.abort();
    await expect(result).rejects.toThrow("The user aborted a request.");
    await sourceClosed(values);
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it("when the request times out", { timeout: 10_000 }, async () => {
    const timeoutClient = createSimpleNodeTestClient({
      url: server.url,
      request_timeout: 200,
      log: { level: ClickHouseLogLevel.OFF },
    });
    const values = new Stream.Readable({ objectMode: true, read() {} });
    values.push({ id: 1 });
    try {
      const result = timeoutClient.insert({
        table: "t",
        values,
        format: "JSONEachRow",
      });
      await expect(result).rejects.toThrow("Timeout error.");
      await sourceClosed(values);
    } finally {
      await timeoutClient.close();
    }
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });
});
