import { describe, it, expect, vi } from "vitest";
import Http from "http";
import type { AddressInfo } from "net";
import Stream from "stream";
import Zlib from "zlib";
import { finished } from "stream/promises";
import { setTimeout as sleep } from "timers/promises";
import { ClickHouseLogLevel, LogWriter } from "@clickhouse/client-common";
import { TestLogger } from "../../../client-common/__tests__/utils/test_logger";
import { ClickHouseError, ResultSet } from "../../src";
import {
  decompressResponse,
  isDecompressionError,
  zstdReportsTruncation,
} from "../../src/connection/compression";
import { createSimpleNodeTestClient } from "../utils/simple_node_client";

// See https://github.com/ClickHouse/clickhouse-js/issues/1167 and
// https://github.com/ClickHouse/clickhouse-js/issues/1249

const zstdSupported = typeof Zlib.zstdCompressSync === "function";

const compressors = {
  gzip: (bytes: Buffer) => Zlib.gzipSync(bytes),
  br: (bytes: Buffer) => Zlib.brotliCompressSync(bytes),
  ...(zstdSupported
    ? { zstd: (bytes: Buffer) => Zlib.zstdCompressSync(bytes) }
    : {}),
};

const text = Array.from({ length: 1000 }, (_, n) => `{"n":${n}}\n`).join("");
const message =
  "Code: 395. DB::Exception: boom. (FUNCTION_THROW_IF_VALUE_IS_NON_ZERO)";
const errorRow = `{"exception": "${message}"}\n`;

function abortError() {
  return Object.assign(new Error("aborted"), { code: "ECONNRESET" });
}

/** A response with all the bytes in its buffer, like an `IncomingMessage`
 *  that the consumer did not read yet. */
function response(codec: string, bytes: Buffer) {
  const res = new Stream.Readable({ read() {} }) as Stream.Readable & {
    headers: Http.IncomingHttpHeaders;
  };
  res.headers = { "content-encoding": codec };
  for (let i = 0; i < bytes.length; i += 100) {
    res.push(bytes.subarray(i, i + 100));
  }
  return res;
}

function decompress(
  res: Stream.Readable,
  log_level: ClickHouseLogLevel = ClickHouseLogLevel.ERROR,
  zstd_reports_truncation?: boolean,
) {
  const logger = new TestLogger();
  const errorSpy = vi.spyOn(logger, "error");
  const result = decompressResponse(
    res as Http.IncomingMessage,
    new LogWriter(logger, "test", log_level),
    log_level,
    zstd_reports_truncation,
  );
  if (isDecompressionError(result)) throw result.error;
  return { stream: result.response, errorSpy };
}

async function readAll(stream: Stream.Readable) {
  const parts: Buffer[] = [];
  try {
    for await (const part of stream) parts.push(part);
  } catch (error) {
    return { text: Buffer.concat(parts).toString(), error };
  }
  return { text: Buffer.concat(parts).toString(), error: undefined };
}

describe.each(Object.entries(compressors))(
  "[Node.js] decompressResponse (%s) when the response fails",
  (codec, compress) => {
    it("gives the output for the bytes in the buffer of the response, then the error", async () => {
      const res = response(codec, compress(Buffer.from(text)));
      const { stream, errorSpy } = decompress(res);
      const error = abortError();
      res.destroy(error);
      const result = await readAll(stream);
      expect(result.text).toBe(text);
      expect(result.error).toBe(error);
      expect(errorSpy).toHaveBeenCalledTimes(1);
    });

    it("gives the output for an incomplete compressed body, then the error", async () => {
      const compressed = compress(Buffer.from(text));
      const res = response(
        codec,
        compressed.subarray(0, compressed.length - 5),
      );
      const { stream } = decompress(res);
      res.destroy(abortError());
      const result = await readAll(stream);
      // zstd gives no output for an incomplete frame.
      expect(text.startsWith(result.text)).toBe(true);
      expect(result.error).toMatchObject({ code: "ECONNRESET" });
    });

    it("fails when the response closes with no error", async () => {
      const res = response(codec, compress(Buffer.from(text)));
      const { stream } = decompress(res);
      res.destroy();
      const result = await readAll(stream);
      expect(result.text).toBe(text);
      expect(result.error).toMatchObject({
        code: "ERR_STREAM_PREMATURE_CLOSE",
      });
    });

    it("fails when the response is already destroyed", async () => {
      const res = response(codec, compress(Buffer.from(text)));
      const error = abortError();
      // Nothing listens yet: without a listener, the error is uncaught.
      res.on("error", () => {});
      res.destroy(error);
      await sleep(0);
      const { stream } = decompress(res);
      const result = await readAll(stream);
      expect(result.error).toBe(error);
    });

    it("ends with no error when the response ends", async () => {
      const res = response(codec, compress(Buffer.from(text)));
      res.push(null);
      const { stream, errorSpy } = decompress(res);
      const result = await readAll(stream);
      expect(result).toEqual({ text, error: undefined });
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it("destroys the response when the consumer stops before the end", async () => {
      const res = response(codec, compress(Buffer.from(text)));
      const { stream } = decompress(res);
      for await (const _ of stream) break;
      await sleep(0);
      expect(res.destroyed).toBe(true);
    });

    it("does not log an error when the ResultSet is closed", async () => {
      const res = response(codec, compress(Buffer.from(text)));
      const { stream, errorSpy } = decompress(res);
      const rs = new ResultSet(stream, "JSONEachRow", "test");
      const closed = finished(stream).catch(() => {});
      rs.close();
      await closed;
      expect(errorSpy).not.toHaveBeenCalled();
      expect(res.destroyed).toBe(true);
    });

    it("gives a slow ResultSet consumer all rows, then the server error, when the response is aborted after the error", async () => {
      const res = response(codec, compress(Buffer.from(text + errorRow)));
      const { stream } = decompress(res);
      setImmediate(() => res.destroy(abortError()));
      const rs = ResultSet.instance({
        stream,
        format: "JSONEachRow",
        query_id: "test",
        log_error: () => {},
        response_headers: {},
      });
      let rows = 0;
      const consume = async () => {
        for await (const batch of rs.stream()) {
          rows += batch.length;
          await sleep(1);
        }
      };
      await expect(consume()).rejects.toBeInstanceOf(ClickHouseError);
      expect(rows).toBe(1000);
    });
  },
);

describe.each(Object.entries(compressors))(
  "[Node.js] decompressResponse (%s) when the response ends before the end of the compressed body",
  (codec, compress) => {
    it.each([
      { missing: "the last byte", length: (n: number) => n - 1 },
      { missing: "the last 8 bytes", length: (n: number) => n - 8 },
      { missing: "half of the body", length: (n: number) => n >> 1 },
      { missing: "the whole body", length: () => 0 },
    ])("fails when $missing is missing", async ({ length }) => {
      const compressed = compress(Buffer.from(text));
      const res = response(
        codec,
        compressed.subarray(0, length(compressed.length)),
      );
      res.push(null);
      const { stream, errorSpy } = decompress(res);
      const result = await readAll(stream);
      expect(text.startsWith(result.text)).toBe(true);
      expect(result.error).toMatchObject({
        code: "Z_BUF_ERROR",
        message: "unexpected end of file",
      });
      expect(errorSpy).toHaveBeenCalledTimes(1);
    });
  },
);

describe.skipIf(!zstdSupported)(
  "[Node.js] decompressResponse (zstd) with each frame layout",
  () => {
    const rows = text.slice(0, 1000);
    const frame = () => Zlib.zstdCompressSync(Buffer.from(rows));

    /** Flushed blocks and a checksum, as the server sends them: a block for
     *  each part (compressed, RLE or raw), then an empty last block. */
    async function flushedFrame(parts: string[]) {
      const compressor = Zlib.createZstdCompress({
        params: { [Zlib.constants.ZSTD_c_checksumFlag]: 1 },
      });
      const output: Buffer[] = [];
      compressor.on("data", (part: Buffer) => output.push(part));
      const ended = new Promise((resolve) => compressor.on("end", resolve));
      for (const part of parts) {
        compressor.write(part);
        await new Promise<void>((resolve) =>
          compressor.flush(Zlib.constants.ZSTD_e_flush, () => resolve()),
        );
      }
      compressor.end();
      await ended;
      return Buffer.concat(output);
    }

    const skippableFrame = Buffer.from([
      0x50, 0x2a, 0x4d, 0x18, 3, 0, 0, 0, 1, 2, 3,
    ]);

    // Some releases, for example Node.js 22, decode only the first frame of
    // the body.
    const decodesAllFrames =
      zstdSupported &&
      Zlib.zstdDecompressSync(Buffer.concat([frame(), frame()])).toString() ===
        rows + rows;

    async function expectEndOfEachFrame(
      parts: Buffer[],
      content: string,
      zstd_reports_truncation: boolean | undefined,
    ) {
      const body = Buffer.concat(parts);
      const frameEnds = new Set(
        parts.map((_, i) => Buffer.concat(parts.slice(0, i + 1)).length),
      );
      for (let length = 1; length <= body.length; length++) {
        const res = response("zstd", body.subarray(0, length));
        res.push(null);
        const result = await readAll(
          decompress(res, ClickHouseLogLevel.OFF, zstd_reports_truncation)
            .stream,
        );
        expect(content.startsWith(result.text), `length ${length}`).toBe(true);
        if (length === body.length) {
          expect(result).toEqual({ text: content, error: undefined });
        } else if (frameEnds.has(length)) {
          expect(result.error, `length ${length}`).toBeUndefined();
        } else {
          expect(result.error, `length ${length}`).toMatchObject({
            code: "Z_BUF_ERROR",
          });
        }
      }
    }

    // The default: the frame check only when the decompressor of the runtime
    // does not report an incomplete frame (see zstdReportsTruncation).
    describe.each([
      { path: "the frame check", zstd_reports_truncation: false },
      {
        path: "the default of this runtime",
        zstd_reports_truncation: undefined,
      },
    ])("with $path", ({ zstd_reports_truncation }) => {
      // The server sends one frame for each response.
      it.each([
        {
          layout: "a frame with its content size",
          frames: async () => [frame()],
          content: rows,
        },
        {
          layout: "a frame of flushed blocks with a checksum",
          frames: async () => [
            await flushedFrame([rows, "a".repeat(1000), "b"]),
          ],
          content: rows + "a".repeat(1000) + "b",
        },
        {
          layout: "a frame with a Dictionary_ID of 0",
          // A single-segment frame header with a 4-byte Dictionary_ID of 0 (no
          // dictionary), then a last raw block of 5 bytes.
          frames: async () => [
            Buffer.concat([
              Buffer.from([
                0x28, 0xb5, 0x2f, 0xfd, 0x23, 0, 0, 0, 0, 5, 0x29, 0, 0,
              ]),
              Buffer.from("hello"),
            ]),
          ],
          content: "hello",
        },
        {
          layout: "a skippable frame",
          frames: async () => [skippableFrame],
          content: "",
        },
      ])(
        "ends with no error at the end of $layout, and fails for each other length",
        async ({ frames, content }) => {
          await expectEndOfEachFrame(
            await frames(),
            content,
            zstd_reports_truncation,
          );
        },
      );

      it("gives the output of the complete blocks, then the error, when the response ends inside a block", async () => {
        const first = rows.slice(0, 500);
        const body = await flushedFrame([first, rows.slice(500)]);
        // Without the checksum, the empty last block and the end of the second
        // block.
        const res = response("zstd", body.subarray(0, body.length - 8));
        res.push(null);
        const result = await readAll(
          decompress(res, undefined, zstd_reports_truncation).stream,
        );
        expect(result.text).toBe(first);
        expect(result.error).toMatchObject({ code: "Z_BUF_ERROR" });
      });

      it.each([
        {
          data: "data that is not zstd",
          body: Buffer.from(rows),
          code: "ZSTD_error_prefix_unknown",
        },
        {
          data: "a block of the reserved type",
          // A single-segment frame header, then a last block of type 3.
          body: Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x20, 5, 0x07, 0, 0]),
          code: "ZSTD_error_corruption_detected",
        },
        {
          data: "a frame with a dictionary ID",
          // A single-segment frame header with a 4-byte Dictionary_ID, then a
          // last raw block of 5 bytes.
          body: Buffer.concat([
            Buffer.from([
              0x28, 0xb5, 0x2f, 0xfd, 0x23, 1, 0, 0, 0, 5, 0x29, 0, 0,
            ]),
            Buffer.from("hello"),
          ]),
          code: "ZSTD_error_dictionary_wrong",
        },
      ])(
        "gives the error of the decompressor for $data",
        async ({ body, code }) => {
          const res = response("zstd", body);
          res.push(null);
          const { stream, errorSpy } = decompress(
            res,
            undefined,
            zstd_reports_truncation,
          );
          const result = await readAll(stream);
          expect(result).toEqual({
            text: "",
            error: expect.objectContaining({ code }),
          });
          expect(errorSpy).toHaveBeenCalledTimes(1);
        },
      );
    });

    // Only with the frame check: the decompressor of Node.js 24 and later
    // does not fail when the body ends in the magic number of a second frame.
    it.skipIf(!decodesAllFrames).each([
      {
        layout: "two frames",
        frames: async () => [frame(), frame()],
        content: rows + rows,
      },
      {
        layout: "a frame and a skippable frame",
        frames: async () => [frame(), skippableFrame],
        content: rows,
      },
    ])(
      "with the frame check, ends with no error at the end of each frame of $layout, and fails for each other length",
      async ({ frames, content }) => {
        await expectEndOfEachFrame(await frames(), content, false);
      },
    );
  },
);

describe.skipIf(!zstdSupported)("[Node.js] zstdReportsTruncation", () => {
  it("agrees with the zstd decompressor of this runtime", async () => {
    const body = Zlib.zstdCompressSync(Buffer.from(text));
    const decompressor = Zlib.createZstdDecompress();
    decompressor.end(body.subarray(0, body.length - 1));
    const result = await readAll(decompressor);
    expect(zstdReportsTruncation()).toBe(result.error !== undefined);
  });

  it.each([
    {
      expected: true,
      decompressor: "fails with Z_BUF_ERROR",
      decompress: () => {
        throw Object.assign(new Error("unexpected end of file"), {
          code: "Z_BUF_ERROR",
        });
      },
    },
    {
      expected: false,
      decompressor: "gives a partial result",
      decompress: () => Buffer.from("hell"),
    },
    {
      expected: false,
      decompressor: "fails with another error",
      decompress: () => {
        throw Object.assign(new Error("Unknown frame descriptor"), {
          code: "ZSTD_error_prefix_unknown",
        });
      },
    },
  ])(
    "returns $expected when the decompressor $decompressor for an incomplete frame",
    ({ expected, decompress }) => {
      const spy = vi
        .spyOn(Zlib, "zstdDecompressSync")
        .mockImplementation(decompress);
      try {
        expect(zstdReportsTruncation()).toBe(expected);
        expect(spy).toHaveBeenCalledTimes(1);
      } finally {
        spy.mockRestore();
      }
    },
  );
});

describe.skipIf(!zstdSupported)(
  "[Node.js] query with a zstd response that has a Content-Length",
  () => {
    const rows = Array.from({ length: 1000 }, (_, n) => ({ n }));

    async function respond<T>(
      body: Buffer,
      missing: number,
      use: (
        client: ReturnType<typeof createSimpleNodeTestClient>,
      ) => Promise<T>,
    ) {
      const server = Http.createServer((_req, res) => {
        const sent = body.subarray(0, body.length - missing);
        res.writeHead(200, {
          "Content-Encoding": "zstd",
          "Content-Length": sent.length,
        });
        res.end(sent);
      });
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const { port } = server.address() as AddressInfo;
      const client = createSimpleNodeTestClient({
        url: `http://127.0.0.1:${port}`,
        compression: { response: { codec: "zstd" } },
      });
      try {
        return await use(client);
      } finally {
        await client.close();
        server.close();
      }
    }

    function query(missing: number) {
      const body = Zlib.zstdCompressSync(
        Buffer.from(rows.map((row) => JSON.stringify(row) + "\n").join("")),
      );
      return respond(body, missing, async (client) => {
        const rs = await client.query({
          query: "SELECT n FROM numbers(1000)",
          format: "JSONEachRow",
        });
        return await rs.json();
      });
    }

    it("gives all rows when the body is complete", async () => {
      await expect(query(0)).resolves.toEqual(rows);
    });

    it("rejects when the body ends before the end of the frame", async () => {
      await expect(query(8)).rejects.toMatchObject({
        code: "Z_BUF_ERROR",
        message: "unexpected end of file",
      });
    });

    // With the frame check (see zstdReportsTruncation), this consumer gets only
    // the error.
    it.skipIf(!zstdReportsTruncation())(
      "gives the output to an exec() consumer that reads after the end of the response, then the error",
      async () => {
        const result = await respond(
          Zlib.zstdCompressSync(Buffer.from(text), {
            params: { [Zlib.constants.ZSTD_c_checksumFlag]: 1 },
          }),
          // The last byte of the checksum.
          1,
          async (client) => {
            const { stream } = await client.exec({
              query: "SELECT n FROM numbers(1000) FORMAT JSONEachRow",
            });
            await finished(stream, { readable: false }).catch(() => {});
            return readAll(stream);
          },
        );
        expect(result.text).toBe(text);
        expect(result.error).toMatchObject({ code: "Z_BUF_ERROR" });
      },
    );
  },
);
