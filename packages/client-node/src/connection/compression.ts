import type { LogWriter, RequestCompression } from "../common/index";
import { ClickHouseLogLevel } from "../common/index";
import type Http from "http";
import Stream from "stream";
import Zlib from "zlib";

type DecompressResponseResult =
  { response: Stream.Readable } | { error: Error };

/** The result of {@link zstdReportsTruncation} on this runtime, after the
 *  first zstd response. */
let runtime_zstd_reports_truncation: boolean | undefined;

/**
 * @param zstd_reports_truncation Whether the zstd decompressor of the runtime
 * fails on an incomplete frame. When not set, {@link zstdReportsTruncation}
 * gives it.
 */
export function decompressResponse(
  response: Http.IncomingMessage,
  log_writer: LogWriter,
  log_level: ClickHouseLogLevel,
  zstd_reports_truncation?: boolean,
): DecompressResponseResult {
  const encoding = response.headers["content-encoding"];

  // No `Content-Encoding`: nothing to decompress.
  if (encoding === undefined) {
    return { response };
  }

  if (encoding === "gzip") {
    return {
      response: decompress(
        response,
        Zlib.createGunzip(),
        log_writer,
        log_level,
      ),
    };
  }

  if (encoding === "zstd") {
    // zstd's zlib API was added in Node.js 22.15.0; on an older runtime the
    // codec is recognized but unusable, so report that explicitly rather than
    // falling through to a misleading "Unexpected encoding".
    if (typeof Zlib.createZstdDecompress !== "function") {
      return {
        error: new Error(
          "Received a zstd-compressed response, but this Node.js runtime (v" +
            process.versions.node +
            ") does not support zstd decompression: the built-in zlib module " +
            "does not provide the zstd APIs (added in Node.js 22.15.0). Use gzip " +
            "compression instead, or upgrade Node.js.",
        ),
      };
    }
    return {
      response: decompress(
        response,
        Zlib.createZstdDecompress(),
        log_writer,
        log_level,
        (zstd_reports_truncation ??
          (runtime_zstd_reports_truncation ??= zstdReportsTruncation()))
          ? undefined
          : new ZstdFrames(),
      ),
    };
  }

  if (encoding === "br") {
    return {
      response: decompress(
        response,
        Zlib.createBrotliDecompress(),
        log_writer,
        log_level,
      ),
    };
  }

  return { error: new Error(`Unexpected encoding: ${encoding}`) };
}

/**
 * Pipes `response` through `decompressor`, the same as `Stream.pipeline`,
 * but when `response` fails, `decompressor` first gives the output for the
 * bytes that were received. The server aborts the connection after a
 * mid-stream error. With a slow consumer, the end of the response, with the
 * server error, can still be in the buffer of `response` at that time, and
 * `Stream.pipeline` discards it.
 *
 * With `frames`, `decompressor` also fails, after the output for the bytes
 * that were received, when `response` ends in the middle of a zstd frame.
 */
function decompress(
  response: Stream.Readable,
  decompressor: Zlib.Gunzip | Zlib.ZstdDecompress | Zlib.BrotliDecompress,
  log_writer: LogWriter,
  log_level: ClickHouseLogLevel,
  frames?: ZstdFrames,
): Stream.Readable {
  if (frames !== undefined) {
    response.on("data", (chunk: Buffer) => frames.update(chunk));
    // `pipe` does not end `decompressor` (see below): this listener does.
    response.on("end", () => {
      if (frames.isComplete()) {
        decompressor.end();
        return;
      }
      // The response is incomplete: flush the output, then fail.
      decompressor.flush(() =>
        decompressor.destroy(
          Object.assign(new Error("unexpected end of file"), {
            errno: Zlib.constants.Z_BUF_ERROR,
            code: "Z_BUF_ERROR",
          }),
        ),
      );
    });
  }
  // `finished` also reports a response that is already destroyed, and a
  // response that closes with no error. It calls back in the 'error' event,
  // while the response has its buffer.
  Stream.finished(response, (err) => {
    if (!err || decompressor.destroyed || decompressor.writableEnded) {
      return;
    }
    response.unpipe(decompressor);
    // A destroyed stream discards its buffer, but still has it when it
    // emits 'error'.
    for (let chunk = response.read(); chunk !== null; chunk = response.read()) {
      decompressor.write(chunk);
    }
    // The response is incomplete: flush the output, then fail.
    decompressor.flush(() => decompressor.destroy(err));
  });
  decompressor.on("error", (err) => {
    // An `AbortError` is the caller's `abort_signal` stopping the response,
    // not a decompression failure.
    if (err.name !== "AbortError" && log_level <= ClickHouseLogLevel.ERROR) {
      log_writer.error({
        message: "An error occurred while decompressing the response",
        err,
      });
    }
  });
  // Releases the socket when the consumer stops before the end, or when the
  // decompression fails.
  decompressor.on("close", () => response.destroy());
  response.pipe(decompressor, { end: frames === undefined });
  return decompressor;
}

/**
 * Returns true when the zstd decompressor of this runtime fails on an
 * incomplete frame. The zstd decompressor of Node.js 22, of Node.js 24 before
 * 24.20.0 and of Node.js 26 before 26.6.0 ends with no error and gives a
 * partial result (https://github.com/nodejs/node/issues/64592, fixed in
 * https://github.com/nodejs/node/pull/64593). The check tests the behavior,
 * not the version.
 */
export function zstdReportsTruncation(): boolean {
  try {
    // The frame of "hello" (a raw block of 5 bytes), without its last byte.
    Zlib.zstdDecompressSync(
      Buffer.from([
        0x28, 0xb5, 0x2f, 0xfd, 0x20, 0x05, 0x29, 0x00, 0x00, 0x68, 0x65, 0x6c,
        0x6c,
      ]),
    );
    return false;
  } catch (err) {
    return err instanceof Error && "code" in err && err.code === "Z_BUF_ERROR";
  }
}

const ZSTD_FIELD_SIZES = {
  magic_number: 4,
  frame_header_descriptor: 1,
  block_header: 3,
  frame_size: 4,
} as const;

/**
 * Follows the zstd frames of a response (RFC 8878, section 3.1), to find a
 * response that ends in the middle of a frame, when the zstd decompressor of
 * the runtime does not report it (see {@link zstdReportsTruncation}).
 * It reads only the fields that give the sizes of the frame parts, and skips
 * the other bytes. The decompressor validates the data.
 */
class ZstdFrames {
  /** The next field to read. `undefined`: the data is not zstd frames, and
   *  the tracker stops. */
  private field: keyof typeof ZSTD_FIELD_SIZES | undefined = "magic_number";
  private readonly bytes = Buffer.alloc(4);
  /** The number of bytes of `field` that are in `bytes`. */
  private length = 0;
  /** The number of bytes to skip before `field`. */
  private skip = 0;
  private checksum = false;
  /** An empty body is not a frame. The server sends no `Content-Encoding`
   *  for an empty response. */
  private empty = true;

  update(chunk: Buffer): void {
    this.empty &&= chunk.length === 0;
    let pos = 0;
    while (pos < chunk.length && this.field !== undefined) {
      if (this.skip > 0) {
        const n = Math.min(this.skip, chunk.length - pos);
        this.skip -= n;
        pos += n;
        continue;
      }
      const n = Math.min(
        ZSTD_FIELD_SIZES[this.field] - this.length,
        chunk.length - pos,
      );
      chunk.copy(this.bytes, this.length, pos, pos + n);
      this.length += n;
      pos += n;
      if (this.length === ZSTD_FIELD_SIZES[this.field]) {
        this.length = 0;
        this.readField(this.field);
      }
    }
  }

  /** Returns true when the data ends at the end of a frame, or is not zstd
   *  frames. */
  isComplete(): boolean {
    return (
      this.field === undefined ||
      (!this.empty &&
        this.field === "magic_number" &&
        this.length === 0 &&
        this.skip === 0)
    );
  }

  private readField(field: keyof typeof ZSTD_FIELD_SIZES): void {
    switch (field) {
      case "magic_number": {
        const magic = this.bytes.readUInt32LE(0);
        if (magic === 0xfd2fb528) {
          this.field = "frame_header_descriptor";
        } else if (magic >>> 4 === 0x184d2a5) {
          // A skippable frame: its size, then data that is not zstd.
          this.field = "frame_size";
        } else {
          this.field = undefined;
        }
        return;
      }
      case "frame_header_descriptor": {
        const descriptor = this.bytes.readUInt8(0);
        const single_segment = (descriptor & 0x20) !== 0;
        const dictionary_id_flag = descriptor & 0x03;
        const frame_content_size_flag = descriptor >> 6;
        this.checksum = (descriptor & 0x04) !== 0;
        // Window_Descriptor, Dictionary_ID and Frame_Content_Size.
        this.skip =
          (single_segment ? 0 : 1) +
          (dictionary_id_flag === 3 ? 4 : dictionary_id_flag) +
          (frame_content_size_flag === 0
            ? single_segment
              ? 1
              : 0
            : 1 << frame_content_size_flag);
        this.field = "block_header";
        return;
      }
      case "block_header": {
        const header = this.bytes.readUIntLE(0, 3);
        const last_block = (header & 0x01) !== 0;
        const block_type = (header >> 1) & 0x03;
        if (block_type === 3) {
          // Reserved.
          this.field = undefined;
          return;
        }
        // An RLE block has one byte, the other blocks have Block_Size bytes.
        this.skip = block_type === 1 ? 1 : header >> 3;
        if (last_block) {
          if (this.checksum) {
            this.skip += 4;
          }
          this.field = "magic_number";
        }
        return;
      }
      case "frame_size":
        this.skip = this.bytes.readUInt32LE(0);
        this.field = "magic_number";
        return;
    }
  }
}

export function isDecompressionError(result: any): result is { error: Error } {
  return result.error !== undefined;
}

/** Returns the request-body compressor for the given config. Each codec carries
 *  its own optional tuning option - a `level` for gzip/zstd, a `quality` for
 *  Brotli; when omitted, the codec default is used (Brotli defaults to quality 4
 *  rather than zlib's slow default of 11, which is impractical for a streaming
 *  insert body). The exhaustive switch fails the build if a codec is added to
 *  {@link RequestCompression} without a corresponding case here. */
export function createRequestCompressor(
  compression: RequestCompression,
): Stream.Transform {
  switch (compression.codec) {
    case "gzip":
      return Zlib.createGzip(
        compression.level !== undefined
          ? { level: compression.level }
          : undefined,
      );
    case "zstd":
      return Zlib.createZstdCompress(
        compression.level !== undefined
          ? {
              params: {
                [Zlib.constants.ZSTD_c_compressionLevel]: compression.level,
              },
            }
          : undefined,
      );
    case "br":
      return Zlib.createBrotliCompress({
        params: {
          [Zlib.constants.BROTLI_PARAM_QUALITY]: compression.quality ?? 4,
        },
      });
    default: {
      const exhaustiveCheck: never = compression;
      throw new Error(
        `Unsupported request compression codec: ${String((exhaustiveCheck as { codec?: unknown }).codec)}`,
      );
    }
  }
}
