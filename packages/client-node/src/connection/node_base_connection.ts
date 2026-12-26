import type {
  ClickHouseSummary,
  ConnBaseQueryParams,
  ConnCommandResult,
  Connection,
  ConnectionParams,
  ConnExecParams,
  ConnExecResult,
  ConnInsertParams,
  ConnInsertResult,
  ConnOperation,
  ConnPingResult,
  ConnQueryResult,
  ResponseHeaders,
} from "../common/index";
import {
  buildMultipartBody,
  serializeQueryParamsForUrl,
  formatQueryParams,
  isCredentialsAuth,
  isJWTAuth,
  toSearchParams,
  transformUrl,
  withHttpSettings,
  withoutHeader,
  FORMAT_HEADER_NAME,
  ClickHouseLogLevel,
} from "../common/index";
import { type ConnPingParams } from "../common/index";
import crypto from "crypto";
import type Http from "http";
import type Https from "node:https";
import type Stream from "stream";
import { getUserAgent } from "../utils";
import { drainStreamInternal } from "./stream";
import { type RequestParams, SocketPool } from "./socket_pool";

export type NodeConnectionParams = ConnectionParams & {
  tls?: TLSParams;
  http_agent?: Http.Agent | Https.Agent;
  set_basic_auth_header: boolean;
  capture_enhanced_stack_trace: boolean;
  keep_alive: {
    enabled: boolean;
    idle_socket_ttl: number;
  };
  log_level: ClickHouseLogLevel;
  /**
   * Eagerly destroy the sockets that are considered stale (idle for more than `idle_socket_ttl`), without waiting for the timeout to trigger. This allows to free up the stale sockets in case of longer event loop delays.
   */
  eagerly_destroy_stale_sockets: boolean;
  /**
   * Optional override for {@link Http.RequestOptions.maxHeaderSize} forwarded to
   * `http(s).request`. Useful for long-running queries that accumulate many
   * `X-ClickHouse-Progress` headers and would otherwise hit the Node.js default
   * (~16 KB) total response header limit.
   *
   * When `undefined`, the Node.js default applies.
   */
  max_response_headers_size?: number;
};

export type TLSParams =
  | {
      ca_cert: Buffer;
      type: "Basic";
    }
  | {
      ca_cert: Buffer;
      cert: Buffer;
      key: Buffer;
      type: "Mutual";
    };

export abstract class NodeBaseConnection implements Connection<Stream.Readable> {
  protected readonly defaultAuthHeader: string;
  protected readonly defaultHeaders: Http.OutgoingHttpHeaders;

  private readonly connectionId: string = crypto.randomUUID();
  private readonly socketPool: SocketPool;
  protected readonly params: NodeConnectionParams;
  protected readonly agent: Http.Agent;

  protected constructor(params: NodeConnectionParams, agent: Http.Agent) {
    this.params = params;
    this.agent = agent;
    this.socketPool = new SocketPool(
      this.connectionId,
      this.params,
      this.createClientRequest.bind(this),
      this.agent,
    );
    if (params.auth.type === "Credentials") {
      this.defaultAuthHeader = `Basic ${Buffer.from(
        `${params.auth.username}:${params.auth.password}`,
      ).toString("base64")}`;
    } else if (params.auth.type === "JWT") {
      this.defaultAuthHeader = `Bearer ${params.auth.access_token}`;
    } else {
      throw new Error(`Unknown auth type: ${(params.auth as any).type}`);
    }
    this.defaultHeaders = {
      // Node.js HTTP agent, for some reason, does not set this on its own when KeepAlive is enabled
      Connection: this.params.keep_alive.enabled ? "keep-alive" : "close",
      "User-Agent": getUserAgent(this.params.application_id),
    };
  }

  async ping(params: ConnPingParams): Promise<ConnPingResult> {
    const { log_writer, log_level } = this.params;
    const query_id = this.getQueryId(params.query_id);
    const { controller, controllerCleanup } = this.getAbortController(params);
    try {
      let result: RequestResult;
      if (params.select) {
        const searchParams = toSearchParams({
          database: undefined,
          query: PingQuery,
          query_id,
        });
        result = await this.request(
          {
            query: PingQuery,
            method: "GET",
            url: transformUrl({ url: this.params.url, searchParams }),
            abort_signal: controller.signal,
            headers: this.buildRequestHeaders(),
            query_id,
            log_writer,
            log_level,
          },
          "Ping",
        );
      } else {
        result = await this.request(
          {
            query: "ping",
            method: "GET",
            url: transformUrl({ url: this.params.url, pathname: "/ping" }),
            abort_signal: controller.signal,
            headers: this.buildRequestHeaders(),
            query_id,
            log_writer,
            log_level,
          },
          "Ping",
        );
      }
      await drainStreamInternal(
        {
          op: "Ping" as const,
          log_writer,
          query_id,
          log_level,
        },
        result.stream,
      );
      return { success: true };
    } catch (error) {
      // it is used to ensure that the outgoing request is terminated,
      // and we don't get unhandled error propagation later
      controller.abort("Ping failed");
      // not an error, as this might be semi-expected
      if (log_level <= ClickHouseLogLevel.WARN) {
        log_writer.warn({
          message: this.httpRequestErrorMessage("Ping"),
          err: error as Error,
          args: {
            connection_id: this.connectionId,
            query_id,
          },
        });
      }
      return {
        success: false,
        error: error as Error, // should NOT be propagated to the user
      };
    } finally {
      controllerCleanup();
    }
  }

  async query(
    params: ConnBaseQueryParams,
  ): Promise<ConnQueryResult<Stream.Readable>> {
    const { log_writer, log_level } = this.params;
    const query_id = this.getQueryId(params.query_id);
    const clickhouse_settings = withHttpSettings(
      params.clickhouse_settings,
      this.params.compression.decompress_response,
    );

    const queryParams = params.query_params;
    const hasQueryParams =
      queryParams !== undefined && Object.keys(queryParams).length > 0;
    let useMultipart =
      hasQueryParams &&
      (params.use_multipart_params ?? this.params.use_multipart_params);
    // In auto mode, serialize the params for the URL once with an early
    // return: a null result means they exceed the URL budget and should be
    // promoted to a multipart body; otherwise the entries are reused below.
    let urlParamEntries: [string, string][] | undefined;
    if (
      hasQueryParams &&
      !useMultipart &&
      (params.use_multipart_params_auto ??
        this.params.use_multipart_params_auto)
    ) {
      const entries = serializeQueryParamsForUrl(queryParams);
      if (entries === null) {
        useMultipart = true;
      } else {
        urlParamEntries = entries;
      }
    }

    const searchParams = toSearchParams({
      database: this.params.database,
      // When using multipart, query_params are sent in the multipart body
      query_params: useMultipart ? undefined : params.query_params,
      param_entries: urlParamEntries,
      session_id: params.session_id,
      clickhouse_settings,
      query_id,
      role: params.role,
    });
    const { controller, controllerCleanup, attachResponse } =
      this.getAbortController(params);
    // Accept-Encoding is sent whenever the server is asked to compress
    // (enable_http_compression), independent of whether the client decompresses;
    // the codec is the explicitly configured one, defaulting to gzip.
    const responseCompressionCodec =
      clickhouse_settings.enable_http_compression === 1
        ? (this.params.compression.decompress_response?.codec ?? "gzip")
        : undefined;

    let body: string = params.query;
    // The `default_format` setting gives the format of a query(). The server
    // uses a custom `X-ClickHouse-Format` header instead of that setting.
    // For this reason, the client does not send the header.
    let headers = withoutHeader(
      this.buildRequestHeaders(params),
      FORMAT_HEADER_NAME,
    );
    if (useMultipart && params.query_params !== undefined) {
      const boundary = `----clickhouse-js-${crypto.randomUUID()}`;
      const parts: Record<string, string> = { query: params.query };
      for (const [key, value] of Object.entries(params.query_params)) {
        parts[`param_${key}`] = formatQueryParams({ value });
      }
      body = buildMultipartBody(parts, boundary);
      headers = withMultipartContentType(
        headers,
        `multipart/form-data; boundary=${boundary}`,
      );
    }

    try {
      const { response_headers, stream, summary, http_status_code } =
        await this.request(
          {
            method: "POST",
            url: transformUrl({ url: this.params.url, searchParams }),
            body,
            abort_signal: controller.signal,
            response_compression_codec: responseCompressionCodec,
            parse_summary: true,
            headers,
            query: params.query,
            query_id,
            log_writer,
            log_level,
          },
          "Query",
        );
      // The caller can abort while reading the response, so the listener stays
      // until the response stream is closed.
      attachResponse(stream);
      cleanupWhenClosed(stream, controllerCleanup);
      return {
        stream,
        summary,
        response_headers,
        query_id,
        http_status_code,
      };
    } catch (err) {
      controllerCleanup();
      controller.abort("Query HTTP request failed");
      this.logRequestError({
        op: "Query",
        query_id: query_id,
        session_id: params.session_id,
        with_abort_signal: params.abort_signal !== undefined,
        query: params.query,
        err: err as Error,
        extra_args: {
          decompress_response: responseCompressionCodec,
          clickhouse_settings,
        },
      });
      throw err; // should be propagated to the user
    }
  }

  async insert(
    params: ConnInsertParams<Stream.Readable>,
  ): Promise<ConnInsertResult> {
    const { log_writer, log_level } = this.params;
    const query_id = this.getQueryId(params.query_id);
    const searchParams = toSearchParams({
      database: this.params.database,
      clickhouse_settings: params.clickhouse_settings,
      query_params: params.query_params,
      query: params.query,
      session_id: params.session_id,
      role: params.role,
      query_id,
    });
    const { controller, controllerCleanup } = this.getAbortController(params);
    try {
      const { stream, summary, response_headers, http_status_code } =
        await this.request(
          {
            method: "POST",
            url: transformUrl({ url: this.params.url, searchParams }),
            body: params.values,
            abort_signal: controller.signal,
            request_compression: this.params.compression.compress_request,
            parse_summary: true,
            headers: this.buildRequestHeaders(params),
            query: params.query,
            query_id,
            log_writer,
            log_level,
          },
          "Insert",
        );
      await drainStreamInternal(
        {
          op: "Insert",
          log_writer,
          query_id,
          log_level,
        },
        stream,
      );
      return { query_id, summary, response_headers, http_status_code };
    } catch (err) {
      controller.abort("Insert HTTP request failed");
      this.logRequestError({
        op: "Insert",
        query_id: query_id,
        session_id: params.session_id,
        with_abort_signal: params.abort_signal !== undefined,
        query: params.query,
        err: err as Error,
        extra_args: {
          clickhouse_settings: params.clickhouse_settings ?? {},
        },
      });
      throw err; // should be propagated to the user
    } finally {
      controllerCleanup();
    }
  }

  async exec(
    params: ConnExecParams<Stream.Readable>,
  ): Promise<ConnExecResult<Stream.Readable>> {
    const query_id = this.getQueryId(params.query_id);
    return this.runExec({
      ...params,
      query_id,
      op: "Exec",
    });
  }

  async command(params: ConnBaseQueryParams): Promise<ConnCommandResult> {
    const { log_writer, log_level } = this.params;
    const query_id = this.getQueryId(params.query_id);
    const commandStartTime = Date.now();
    if (log_level <= ClickHouseLogLevel.TRACE) {
      log_writer.trace({
        message: "Command: operation started",
        args: {
          operation: "Command",
          connection_id: this.connectionId,
          query_id,
        },
      });
    }

    const { stream, summary, response_headers } = await this.runExec({
      ...params,
      query_id,
      op: "Command",
    });

    const runExecDuration = Date.now() - commandStartTime;
    if (log_level <= ClickHouseLogLevel.TRACE) {
      log_writer.trace({
        message: "Command: runExec completed, starting stream drain",
        args: {
          operation: "Command",
          connection_id: this.connectionId,
          query_id,
          runExec_duration_ms: runExecDuration,
          stream_state: {
            readable: stream.readable,
            readableEnded: stream.readableEnded,
            readableLength: stream.readableLength,
          },
        },
      });
    }

    // ignore the response stream and release the socket immediately
    const drainStartTime = Date.now();
    await drainStreamInternal(
      {
        op: "Command",
        log_writer,
        query_id,
        log_level,
      },
      stream,
    );

    if (log_level <= ClickHouseLogLevel.TRACE) {
      const drainDuration = Date.now() - drainStartTime;
      const totalDuration = Date.now() - commandStartTime;

      log_writer.trace({
        message: "Command: operation completed",
        args: {
          operation: "Command",
          connection_id: this.connectionId,
          query_id,
          drain_duration_ms: drainDuration,
          total_duration_ms: totalDuration,
        },
      });
    }

    return { query_id, summary, response_headers };
  }

  async close(): Promise<void> {
    if (this.agent !== undefined && this.agent.destroy !== undefined) {
      this.agent.destroy();
    }
  }

  protected defaultHeadersWithOverride(
    params?: ConnBaseQueryParams,
  ): Http.OutgoingHttpHeaders {
    return {
      // Custom HTTP headers from the client configuration
      ...(this.params.http_headers ?? {}),
      // Custom HTTP headers for this particular request; it will override the client configuration with the same keys
      ...(params?.http_headers ?? {}),
      // Includes the `Connection` + `User-Agent` headers which we do not allow to override
      // An appropriate `Authorization` header might be added later
      // It is not always required - see the TLS headers in `node_https_connection.ts`
      ...this.defaultHeaders,
    };
  }

  protected buildRequestHeaders(
    params?: ConnBaseQueryParams,
  ): Http.OutgoingHttpHeaders {
    const headers = this.defaultHeadersWithOverride(params);
    if (isJWTAuth(params?.auth)) {
      return {
        ...headers,
        Authorization: `Bearer ${params.auth.access_token}`,
      };
    }
    if (this.params.set_basic_auth_header) {
      if (isCredentialsAuth(params?.auth)) {
        return {
          ...headers,
          Authorization: `Basic ${Buffer.from(`${params.auth.username}:${params.auth.password}`).toString("base64")}`,
        };
      } else {
        return {
          ...headers,
          Authorization: this.defaultAuthHeader,
        };
      }
    }
    return {
      ...headers,
    };
  }

  protected abstract createClientRequest(
    params: RequestParams,
  ): Http.ClientRequest;

  private getQueryId(query_id: string | undefined): string {
    return query_id || crypto.randomUUID();
  }

  // A wrapper over the user's signal. While the HTTP request is in flight, an
  // abort cancels the request through `controller`. After the request is done
  // (see `attachResponse`), the request and its socket are no longer touched
  // (the socket may already belong to another request). Instead, an abort
  // destroys the returned response stream with an `AbortError`, so that the
  // consumer rejects even if the response was fully buffered.
  private getAbortController(params: { abort_signal?: AbortSignal }): {
    controller: AbortController;
    controllerCleanup: () => void;
    attachResponse: (stream: Stream.Readable) => void;
  } {
    const controller = new AbortController();
    let responseStream: Stream.Readable | undefined;
    function failResponse(stream: Stream.Readable) {
      if (stream.destroyed) {
        return;
      }
      const err = new Error("The user aborted a request.", {
        cause: params.abort_signal?.reason,
      });
      err.name = "AbortError";
      // The caller may not be reading the stream yet (`query()` and `exec()`
      // resolve before the body is consumed). Without an `error` listener,
      // the error emitted by `destroy()` would be an uncaught exception.
      // The error is still stored on the stream, so a later `text()`,
      // `json()` or iteration rejects with it.
      stream.on("error", () => {
        // intentionally ignored: see above
      });
      stream.destroy(err);
    }
    function onAbort() {
      if (responseStream === undefined) {
        controller.abort();
      } else {
        failResponse(responseStream);
      }
    }
    params.abort_signal?.addEventListener("abort", onAbort);
    return {
      controller,
      controllerCleanup: () => {
        params.abort_signal?.removeEventListener("abort", onAbort);
      },
      attachResponse: (stream) => {
        responseStream = stream;
        // aborted after the request was resolved, but before this point
        if (params.abort_signal?.aborted) {
          failResponse(stream);
        }
      },
    };
  }

  private logRequestError({
    op,
    err,
    query_id,
    session_id,
    with_abort_signal,
    query,
    extra_args,
  }: LogRequestErrorParams) {
    if (this.params.log_level <= ClickHouseLogLevel.ERROR) {
      this.params.log_writer.error({
        message: this.httpRequestErrorMessage(op),
        err: err as Error,
        args: {
          operation: op,
          connection_id: this.connectionId,
          query_id,
          with_abort_signal,
          session_id,
          // The raw SQL is only ever logged when the caller has explicitly
          // opted in. Bound `query_params` values and credentials are never
          // logged, regardless of this setting.
          ...(this.params.dangerously_log_query_text && query !== undefined
            ? { query }
            : {}),
          ...extra_args,
        },
      });
    }
  }

  private httpRequestErrorMessage(op: ConnOperation): string {
    return `${op}: HTTP request error.`;
  }

  private async runExec(
    params: RunExecParams,
  ): Promise<ConnExecResult<Stream.Readable>> {
    const { log_writer, log_level } = this.params;
    const query_id = params.query_id;
    const sendQueryInParams = params.values !== undefined;
    const clickhouse_settings = withHttpSettings(
      params.clickhouse_settings,
      this.params.compression.decompress_response,
    );
    const toSearchParamsOptions = {
      query: sendQueryInParams ? params.query : undefined,
      database: this.params.database,
      query_params: params.query_params,
      session_id: params.session_id,
      role: params.role,
      clickhouse_settings,
      query_id,
    };
    const searchParams = toSearchParams(toSearchParamsOptions);
    const { controller, controllerCleanup, attachResponse } =
      this.getAbortController(params);
    const tryDecompressResponseStream =
      params.op === "Exec"
        ? // allows disabling stream decompression for the `Exec` operation only
          (params.decompress_response_stream ??
          Boolean(this.params.compression.decompress_response))
        : // there is nothing useful in the response stream for the `Command` operation,
          // and it is immediately destroyed; never decompress it
          false;
    const ignoreErrorResponse = params.ignore_error_response ?? false;
    try {
      const { stream, summary, response_headers, http_status_code } =
        await this.request(
          {
            method: "POST",
            url: transformUrl({ url: this.params.url, searchParams }),
            body: sendQueryInParams ? params.values : params.query,
            abort_signal: controller.signal,
            parse_summary: true,
            request_compression: this.params.compression.compress_request,
            response_compression_codec:
              this.params.compression.decompress_response?.codec,
            try_decompress_response_stream: tryDecompressResponseStream,
            ignore_error_response: ignoreErrorResponse,
            headers: this.buildRequestHeaders(params),
            query: params.query,
            query_id,
            log_writer,
            log_level,
          },
          params.op,
        );
      if (params.op === "Command") {
        // The response of `command()` is drained internally right away and the
        // caller never reads it, so the listener is not needed after the headers.
        controllerCleanup();
      } else {
        // The caller can abort while reading the response, so the listener
        // stays until the response stream is closed.
        attachResponse(stream);
        cleanupWhenClosed(stream, controllerCleanup);
      }
      return {
        stream,
        query_id,
        summary,
        response_headers,
        http_status_code,
      };
    } catch (err) {
      controllerCleanup();
      controller.abort(`${params.op} HTTP request failed`);
      this.logRequestError({
        op: params.op,
        query_id: query_id,
        session_id: params.session_id,
        with_abort_signal: params.abort_signal !== undefined,
        query: params.query,
        err: err as Error,
        extra_args: {
          clickhouse_settings: params.clickhouse_settings ?? {},
        },
      });
      throw err; // should be propagated to the user
    }
  }

  private async request(
    params: RequestParams,
    op: ConnOperation,
  ): Promise<RequestResult> {
    return this.socketPool.request(params, op);
  }
}

/** Runs `cleanup` once the stream is closed (ended, errored or destroyed). */
function cleanupWhenClosed(stream: Stream.Readable, cleanup: () => void) {
  if (stream.closed || stream.destroyed) {
    cleanup();
  } else {
    stream.once("close", cleanup);
  }
}

interface RequestResult {
  stream: Stream.Readable;
  response_headers: ResponseHeaders;
  http_status_code?: number;
  summary?: ClickHouseSummary;
}

interface LogRequestErrorParams {
  op: ConnOperation;
  err: Error;
  query_id: string;
  session_id: string | undefined;
  with_abort_signal: boolean;
  /** Raw SQL text. Passed through unconditionally by callers, but only ever
   *  written to the log when
   *  {@link ConnectionParams.dangerously_log_query_text} is enabled. */
  query: string | undefined;
  extra_args: Record<string, unknown>;
}

type RunExecParams = ConnBaseQueryParams & {
  query_id: string;
  op: "Exec" | "Command";
  values?: ConnExecParams<Stream.Readable>["values"];
  decompress_response_stream?: boolean;
  ignore_error_response?: boolean;
};

const PingQuery = `SELECT 'ping'`;

// Node.js applies the request headers in order, and a later header replaces an
// earlier one whose name differs only in case. For this reason, a custom
// `content-type` header is removed before the multipart one is set.
function withMultipartContentType(
  headers: Http.OutgoingHttpHeaders,
  content_type: string,
): Http.OutgoingHttpHeaders {
  return {
    ...withoutHeader(headers, "Content-Type"),
    "Content-Type": content_type,
  };
}
