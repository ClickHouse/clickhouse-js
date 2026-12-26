import Http from "http";
import { once } from "events";
import { Socket } from "net";
import Stream from "stream";
import Zlib from "zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClickHouseError } from "../../src";
import { buildHttpConnection, stubClientRequest } from "../utils/http_stubs";

const exception =
  "Code: 60. DB::Exception: Table default.missing_table does not exist. (UNKNOWN_TABLE)\n";

function writeReset() {
  return Object.assign(new Error("write ECONNRESET"), {
    code: "ECONNRESET",
    syscall: "write",
  });
}

// Start the real upload pipeline. Control the two sides of the HTTP exchange
// separately so that a write can fail while the client reads the error body.
async function startInsert(
  compressed = false,
  signal?: AbortSignal,
  values: Stream.Readable = new Stream.PassThrough(),
) {
  const request = stubClientRequest();
  const socket = new Socket();
  Object.assign(request, { socket });
  if (!(values instanceof Stream.Readable)) {
    // ClientRequest.abort() closes the request without re-emitting
    // the producer's error on it.
    Object.assign(request, {
      setHeader: () => request,
      abort: () => request.destroy(),
    });
  }
  const piped = new Promise<void>((resolve) =>
    request.once("pipe", () => resolve()),
  );
  const closed = new Promise<void>((resolve) => values.once("close", resolve));
  vi.spyOn(Http, "request").mockImplementationOnce(() => {
    queueMicrotask(() => request.emit("socket", socket));
    return request;
  });
  const connection = buildHttpConnection({
    compression: {
      compress_request: compressed ? { codec: "gzip" } : undefined,
      decompress_response: undefined,
    },
  });
  const result = connection
    .insert({
      query: "INSERT INTO missing_table FORMAT CSV",
      values,
      abort_signal: signal,
    })
    .catch((error: unknown) => error);
  await piped;
  const response = Object.assign(new Stream.PassThrough(), {
    statusCode: compressed ? 200 : 404,
    headers: compressed
      ? { "content-encoding": "gzip", "x-clickhouse-exception-code": "60" }
      : {},
  });
  return { request, socket, values, response, result, closed };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("[Node.js] insert with an early server error", () => {
  it.each(["end", "close"])(
    "handles input %s after a real HTTP response starts",
    async (event) => {
      const server = Http.createServer((incoming, outgoing) => {
        outgoing.writeHead(404);
        if (event === "end") {
          // Some servers drain the request before sending the exception.
          outgoing.flushHeaders();
          incoming.on("end", () => outgoing.end(exception));
          incoming.resume();
        } else {
          outgoing.end(exception);
        }
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No port");
      const values = new Stream.PassThrough();
      const createRequest = Http.request;
      vi.spyOn(Http, "request").mockImplementationOnce((...args) => {
        const request = createRequest(...args);
        request.once("response", () => {
          process.nextTick(() => {
            if (event === "end") values.end();
            else values.destroy();
          });
        });
        return request;
      });
      const connection = buildHttpConnection({
        url: new URL(`http://127.0.0.1:${address.port}`),
        request_timeout: 1500,
      });
      try {
        values.write(Buffer.from("one\n"));
        const result = connection.insert({
          query: "INSERT INTO missing_table FORMAT CSV",
          values,
        });
        await expect(result).rejects.toMatchObject({
          code: event === "end" ? "60" : "ERR_STREAM_PREMATURE_CLOSE",
        });
      } finally {
        values.destroy();
        server.closeAllConnections();
        server.close();
        await connection.close();
      }
    },
  );

  it.each(["error", "close"])(
    "keeps a legacy input %s while reading the response",
    async (event) => {
      // Legacy streams don't implement destroyed or errored.
      const legacy = Object.assign(new Stream.Stream(), { readable: true });
      const { request, response, result } = await startInsert(
        false,
        undefined,
        legacy as Stream.Readable,
      );
      const closed = new Promise<void>((resolve) =>
        request.once("close", resolve),
      );
      request.emit("response", response);
      const inputError = writeReset();
      if (event === "close") {
        legacy.emit("close");
        request.destroy();
      } else {
        legacy.emit("error", inputError);
      }
      await closed;
      response.end(exception);
      if (event === "error") expect(await result).toBe(inputError);
      else
        expect(await result).toMatchObject({
          code: "ERR_STREAM_PREMATURE_CLOSE",
        });
    },
  );

  it.each([false, true])(
    "reports the server exception when the upload fails (gzip: %s)",
    async (compressed) => {
      const { request, response, result, closed } =
        await startInsert(compressed);
      request.emit("response", response);
      request.destroy(writeReset());
      await closed;
      response.end(compressed ? Zlib.gzipSync(exception) : exception);
      const error = await result;
      expect(error).toBeInstanceOf(ClickHouseError);
      expect(error).toMatchObject({ code: "60", type: "UNKNOWN_TABLE" });
    },
  );

  it("reports the server exception when the upload pipeline closes first", async () => {
    const { request, response, result, closed } = await startInsert();
    request.emit("response", response);
    request.destroy();
    await closed;
    response.end(exception);
    expect(await result).toMatchObject({ code: "60", type: "UNKNOWN_TABLE" });
  });

  it("keeps the write error when no response arrived", async () => {
    const { request, result } = await startInsert();
    const reset = writeReset();
    request.destroy(reset);
    expect(await result).toBe(reset);
  });

  it("preserves the exception code if a write cuts off the error body", async () => {
    const { request, response, result, closed } = await startInsert();
    Object.assign(response.headers, { "x-clickhouse-exception-code": "60" });
    request.emit("response", response);
    response.write("Code: 60. DB::");
    request.destroy(writeReset());
    await closed;
    response.destroy(new Error("aborted"));
    const error = await result;
    expect(error).toBeInstanceOf(ClickHouseError);
    expect(error).toMatchObject({ code: "60", type: undefined });
  });

  it.each([undefined, "invalid"])(
    "keeps the write error if the body is incomplete and the code is %s",
    async (code) => {
      const { request, response, result, closed } = await startInsert();
      Object.assign(response.headers, { "x-clickhouse-exception-code": code });
      request.emit("response", response);
      response.write("Code: 60. DB::");
      const reset = writeReset();
      request.destroy(reset);
      await closed;
      response.destroy(new Error("aborted"));
      expect(await result).toBe(reset);
    },
  );

  it.each(["read", "write", "close", "upstream pipeline"])(
    "propagates a failure from the input (%s) while reading the server error",
    async (syscall) => {
      const { request, values, response, result } = await startInsert();
      request.emit("response", response);
      const closed = new Promise<void>((resolve) =>
        request.once("close", resolve),
      );
      const inputError =
        syscall === "close"
          ? undefined
          : syscall === "upstream pipeline"
            ? Object.assign(new Error("upstream closed"), {
                code: "ERR_STREAM_PREMATURE_CLOSE",
              })
            : Object.assign(new Error(syscall + " ECONNRESET"), {
                code: "ECONNRESET",
                syscall,
              });
      values.destroy(inputError);
      await closed;
      response.end(exception);
      if (inputError) {
        expect(await result).toBe(inputError);
      } else {
        expect(await result).toMatchObject({
          code: "ERR_STREAM_PREMATURE_CLOSE",
        });
      }
    },
  );

  it("keeps the code when a close-delimited response ends with a partial error", async () => {
    const server = Http.createServer((incoming, outgoing) => {
      incoming.on("end", () => {
        // Without chunking or Content-Length, EOF looks like a complete response.
        outgoing.useChunkedEncodingByDefault = false;
        outgoing.writeHead(404, {
          Connection: "close",
          "X-ClickHouse-Exception-Code": "60",
        });
        outgoing.write("Code: 60. DB::");
        outgoing.end();
      });
      incoming.resume();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No port");
    const connection = buildHttpConnection({
      url: new URL(`http://127.0.0.1:${address.port}`),
      request_timeout: 1500,
    });
    try {
      const result = connection.insert({
        query: "INSERT INTO missing_table FORMAT CSV",
        values: Stream.Readable.from([Buffer.from("one\n")]),
      });
      await expect(result).rejects.toBeInstanceOf(ClickHouseError);
      await expect(result).rejects.toMatchObject({
        code: "60",
        message: "Code: 60. DB::",
      });
    } finally {
      server.closeAllConnections();
      server.close();
      await connection.close();
    }
  });

  it("uses the received exception code before async input cleanup finishes", async () => {
    let finishCleanup!: () => void;
    const input = new Stream.Readable({
      read() {},
      destroy(error, done) {
        finishCleanup = () => done(error);
      },
    });
    const { request, response, result, closed } = await startInsert(
      false,
      undefined,
      input,
    );
    Object.assign(response.headers, { "x-clickhouse-exception-code": "60" });
    request.emit("response", response);
    response.write("Code: 60. DB::");
    request.destroy();
    await once(request, "close");
    try {
      expect(input.destroyed).toBe(true);
      expect(input.closed).toBe(false);
      response.destroy(new Error("aborted"));
      const error = await result;
      expect(error).toBeInstanceOf(ClickHouseError);
      expect(error).toMatchObject({ code: "60", type: undefined });
    } finally {
      finishCleanup();
      await closed;
    }
  });

  it("keeps a server exception after input EOF with request writes outstanding", async () => {
    const input = Stream.Readable.from([Buffer.from("one\n")]);
    const { request, response, result, closed } = await startInsert(
      false,
      undefined,
      input,
    );
    await closed;
    expect(input.readableEnded).toBe(true);
    expect(input.errored).toBeNull();
    expect(request.writableFinished).toBe(false);
    request.emit("response", response);
    request.destroy();
    await once(request, "close");
    await new Promise<void>((resolve) => setImmediate(resolve));
    response.end(exception);
    expect(await result).toMatchObject({ code: "60", type: "UNKNOWN_TABLE" });
  });

  it("can time out while reading the server error", async () => {
    const { request, socket, response, result } = await startInsert();
    request.emit("response", response);
    socket.emit("timeout");
    expect(await result).toMatchObject({ message: "Timeout error." });
    response.destroy();
  });

  it("can abort while reading the server error", async () => {
    const controller = new AbortController();
    const { request, response, result } = await startInsert(
      false,
      controller.signal,
    );
    request.emit("response", response);
    controller.abort();
    expect(await result).toMatchObject({
      message: "The user aborted a request.",
    });
    request.destroy();
    response.destroy();
  });
});
