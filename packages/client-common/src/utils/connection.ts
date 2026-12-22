import type { CompressionMethod } from "../connection";
import type { ClickHouseSettings } from "../settings";

export type HttpHeader = number | string | string[];
export type HttpHeaders = Record<string, HttpHeader | undefined>;

export function withCompressionHeaders({
  headers,
  request_compression_codec,
  response_compression_codec,
}: {
  headers: HttpHeaders;
  // The codec name is also the `Content-Encoding` / `Accept-Encoding` value;
  // `undefined` disables the corresponding header.
  request_compression_codec: CompressionMethod | undefined;
  response_compression_codec: CompressionMethod | undefined;
}): Record<string, string> {
  const compressionHeaders = {
    ...(response_compression_codec
      ? { "Accept-Encoding": response_compression_codec }
      : {}),
    ...(request_compression_codec
      ? { "Content-Encoding": request_compression_codec }
      : {}),
  };
  return {
    ...(request_compression_codec || response_compression_codec
      ? withoutHeader(headers, ...Object.keys(compressionHeaders))
      : headers),
    ...compressionHeaders,
  };
}

export function withHttpSettings(
  clickhouse_settings?: ClickHouseSettings,
  compression?: { codec: CompressionMethod } | undefined,
): ClickHouseSettings {
  return {
    ...(compression
      ? {
          enable_http_compression: 1,
        }
      : {}),
    ...clickhouse_settings,
  };
}

export function isSuccessfulResponse(statusCode?: number): boolean {
  return Boolean(statusCode && 200 <= statusCode && statusCode < 300);
}

export function isJWTAuth(auth: unknown): auth is { access_token: string } {
  return auth !== null && typeof auth === "object" && "access_token" in auth;
}

export function isCredentialsAuth(
  auth: unknown,
): auth is { username: string; password: string } {
  return (
    auth !== null &&
    typeof auth === "object" &&
    "username" in auth &&
    "password" in auth
  );
}

export const EXCEPTION_TAG_HEADER_NAME = "x-clickhouse-exception-tag";

/** The format of the response. In a request, this header replaces the `default_format` setting. */
export const FORMAT_HEADER_NAME = "x-clickhouse-format";

/** Returns a copy of `headers` without the specified names, ignoring case. */
export function withoutHeader<H extends HttpHeaders>(
  headers: H,
  ...names: string[]
): H {
  const lowerNames = names.map((name) => name.toLowerCase());
  // SAFETY: Filtering entries does not change the type of any remaining value.
  return Object.fromEntries(
    Object.entries(headers).filter(
      ([key]) => !lowerNames.includes(key.toLowerCase()),
    ),
  ) as H;
}
