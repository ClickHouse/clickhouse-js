import type {
  BaseClickHouseClientConfigOptions,
  ClickHouseSettings,
  Connection,
  ConnectionParams,
  ConnExecResult,
  IsSame,
  MakeResultSet,
  WithClickHouseSummary,
  ResponseHeaders,
  WithResponseHeaders,
  DataFormat,
} from "./index";
import { defaultJSONHandling } from "./parse";
import { FORMAT_HEADER_NAME } from "./utils";
import { DefaultLogger, ClickHouseLogLevel } from "./logger";
import type {
  InsertValues,
  NonEmptyArray,
  WithHttpStatusCode,
} from "./clickhouse_types";
import type { ImplementationDetails, ValuesEncoder } from "./config";
import { getConnectionParams, prepareConfigWithURL } from "./config";
import type { ConnPingResult } from "./connection";
import type { JSONHandling } from "./parse/json_handling";
import type { BaseResultSet } from "./result";
import type {
  ClickHouseSpan,
  ClickHouseSpanAttributes,
  ClickHouseTracer,
} from "./tracing";
import {
  ClickHouseSpanKind,
  ClickHouseSpanNames,
  NoopClickHouseTracer,
  recordSpanError,
} from "./tracing";

export interface BaseQueryParams {
  /** ClickHouse's settings that can be applied on query level. */
  clickhouse_settings?: ClickHouseSettings;
  /**
   * Extra attributes to attach to the tracing span emitted for this request
   * (when a {@link BaseClickHouseClientConfigOptions.tracer} is configured).
   * Useful for enriching spans with application-level context - e.g. mirroring
   * the values you also send via the ClickHouse `log_comment` setting (route,
   * tenant, surface, etc.) so that they are visible in your traces.
   *
   * These attributes never override the client's own semantic-convention
   * attributes (`db.*`, `server.*`, `clickhouse.*`) on key collisions.
   * Ignored when no tracer is configured. */
  span_attributes?: Record<string, string | number | boolean>;
  /** Parameters for query binding. https://clickhouse.com/docs/en/interfaces/http/#cli-queries-with-parameters */
  query_params?: Record<string, unknown>;
  /** AbortSignal instance to cancel a request in progress. */
  abort_signal?: AbortSignal;
  /** A specific `query_id` that will be sent with this request.
   *  If it is not set, a random identifier will be generated automatically by the client. */
  query_id?: string;
  /** A specific ClickHouse Session id for this query.
   *  If it is not set, {@link BaseClickHouseClientConfigOptions.session_id} will be used.
   *  @default undefined (no override) */
  session_id?: string;
  /** A specific list of roles to use for this query.
   *  If it is not set, {@link BaseClickHouseClientConfigOptions.role} will be used.
   *  @default undefined (no override) */
  role?: string | Array<string>;
  /** When defined, overrides {@link BaseClickHouseClientConfigOptions.auth} for this particular request.
   *  @default undefined (no override) */
  auth?:
    | {
        username: string;
        password: string;
      }
    | { access_token: string };
  /** Additional HTTP headers to attach to this particular request.
   *  Overrides the headers set in {@link BaseClickHouseClientConfigOptions.http_headers}.
   *  @default empty object */
  http_headers?: Record<string, string>;
  /** When defined, overrides {@link BaseClickHouseClientConfigOptions.use_multipart_params}
   *  for this particular request.
   *  @default undefined (no override) */
  use_multipart_params?: boolean;
  /** When defined, overrides {@link BaseClickHouseClientConfigOptions.use_multipart_params_auto}
   *  for this particular request.
   *  @default undefined (no override) */
  use_multipart_params_auto?: boolean;
}

export interface QueryParams extends BaseQueryParams {
  /** Statement to execute. */
  query: string;
  /** Format of the resulting dataset. */
  format?: DataFormat;
}

/** Same parameters as {@link QueryParams}, but with `format` field as a type */
export type QueryParamsWithFormat<Format extends DataFormat> = Omit<
  QueryParams,
  "format"
> & { format?: Format };

/** If the Format is not a literal type, fall back to the default behavior of the ResultSet,
 *  allowing to call all methods with all data shapes variants,
 *  and avoiding generated types that include all possible DataFormat literal values. */
export type QueryResult<Stream, Format extends DataFormat> =
  IsSame<Format, DataFormat> extends true
    ? BaseResultSet<Stream, unknown>
    : BaseResultSet<Stream, Format>;

export type ExecParams = BaseQueryParams & {
  /** Statement to execute (including the FORMAT clause). By default, the query will be sent in the request body;
   *  If {@link ExecParamsWithValues.values} are defined, the query is sent as a request parameter,
   *  and the values are sent in the request body instead. */
  query: string;
  /** If set to `false`, the client _will not_ decompress the response stream, even if the response compression
   *  was requested by the client via the {@link BaseClickHouseClientConfigOptions.compression.response } setting.
   *  This could be useful if the response stream is passed to another application as-is,
   *  and the decompression is handled there.
   *  @note 1) Node.js only. This setting will have no effect on the Web version.
   *  @note 2) In case of an error, the stream will be decompressed anyway, regardless of this setting.
   *  @default true */
  decompress_response_stream?: boolean;
  /**
   * If set to `true`, the client will ignore error responses from the server and return them as-is in the response stream.
   * This could be useful if you want to handle error responses manually.
   * @note 1) Node.js only. This setting will have no effect on the Web version.
   * @note 2) Default behavior is to not ignore error responses, and throw an error when an error response
   *          is received. This includes decompressing the error response stream if it is compressed.
   * @default false
   */
  ignore_error_response?: boolean;
};
export type ExecParamsWithValues<Stream> = ExecParams & {
  /** If you have a custom INSERT statement to run with `exec`, the data from this stream will be inserted.
   *
   *  NB: the data in the stream is expected to be serialized accordingly to the FORMAT clause
   *  used in {@link ExecParams.query} in this case.
   *
   *  @see https://clickhouse.com/docs/en/interfaces/formats */
  values: Stream;
};

export type CommandParams = ExecParams;
export type CommandResult = { query_id: string } & WithClickHouseSummary &
  WithResponseHeaders &
  WithHttpStatusCode;

export type InsertResult = {
  /**
   * Indicates whether the INSERT statement was executed on the server.
   * Will be `false` if there was no data to insert.
   * For example, if {@link InsertParams.values} was an empty array,
   * the client does not send any requests to the server, and {@link executed} is false.
   */
  executed: boolean;
  /**
   * Empty string if {@link executed} is false.
   * Otherwise, either {@link InsertParams.query_id} if it was set, or the id that was generated by the client.
   */
  query_id: string;
} & WithClickHouseSummary &
  WithResponseHeaders &
  WithHttpStatusCode;

export type ExecResult<Stream> = ConnExecResult<Stream>;

/** {@link except} field contains a non-empty list of columns to exclude when generating `(* EXCEPT (...))` clause */
export interface InsertColumnsExcept {
  except: NonEmptyArray<string>;
}

export interface InsertParams<
  Stream = unknown,
  T = unknown,
> extends BaseQueryParams {
  /** Name of a table to insert into. */
  table: string;
  /** A dataset to insert. */
  values: InsertValues<Stream, T>;
  /** Format of the dataset to insert. Default: `JSONCompactEachRow` */
  format?: DataFormat;
  /**
   * Allows specifying which columns the data will be inserted into.
   * Accepts either an array of strings (column names) or an object of {@link InsertColumnsExcept} type.
   * Examples of generated queries:
   *
   * - An array such as `['a', 'b']` will generate: `INSERT INTO table (a, b) FORMAT DataFormat`
   * - An object such as `{ except: ['a', 'b'] }` will generate: `INSERT INTO table (* EXCEPT (a, b)) FORMAT DataFormat`
   *
   * By default, the data is inserted into all columns of the {@link InsertParams.table},
   * and the generated statement will be: `INSERT INTO table FORMAT DataFormat`.
   *
   * See also: https://clickhouse.com/docs/en/sql-reference/statements/insert-into */
  columns?: NonEmptyArray<string> | InsertColumnsExcept;
}

/** Parameters for the health-check request - using the built-in `/ping` endpoint.
 *  This is the default behavior for the Node.js version. */
export type PingParamsWithEndpoint = { select: false } & Pick<
  BaseQueryParams,
  "abort_signal" | "http_headers" | "span_attributes"
>;
/** Parameters for the health-check request - using a SELECT query.
 *  This is the default behavior for the Web version, as the `/ping` endpoint does not support CORS.
 *  Most of the standard `query` method params, e.g., `query_id`, `abort_signal`, `http_headers`, etc. will work,
 *  except for `query_params`, which does not make sense to allow in this method. */
export type PingParamsWithSelectQuery = { select: true } & Omit<
  BaseQueryParams,
  "query_params"
>;
export type PingParams = PingParamsWithEndpoint | PingParamsWithSelectQuery;
export type PingResult = ConnPingResult;

export class ClickHouseClient<Stream = unknown> {
  private readonly clientClickHouseSettings: ClickHouseSettings;
  private readonly connectionParams: ConnectionParams;
  private readonly connection: Connection<Stream>;
  private readonly makeResultSet: MakeResultSet<Stream>;
  private readonly valuesEncoder: ValuesEncoder<Stream>;
  private readonly sessionId?: string;
  private readonly role?: string | Array<string>;
  private readonly jsonHandling: JSONHandling;
  private readonly tracer: ClickHouseTracer;

  constructor(
    config: BaseClickHouseClientConfigOptions & ImplementationDetails<Stream>,
  ) {
    const logger = config?.log?.LoggerClass
      ? new config.log.LoggerClass()
      : new DefaultLogger();
    const configWithURL = prepareConfigWithURL(
      config,
      logger,
      config.impl.handle_specific_url_params ?? null,
    );
    this.connectionParams = getConnectionParams(configWithURL, logger);
    this.clientClickHouseSettings = this.connectionParams.clickhouse_settings;
    this.sessionId = config.session_id;
    this.role = config.role;
    this.connection = config.impl.make_connection(
      configWithURL,
      this.connectionParams,
    );
    // Using the connection params log level as it does the parsing.
    // TODO: it would be better to parse the log level in the client itself.
    this.makeResultSet = config.impl.make_result_set;
    this.jsonHandling = {
      ...defaultJSONHandling,
      ...config.json,
    };

    this.valuesEncoder = config.impl.values_encoder(this.jsonHandling);
    // Assigned once at client creation: when no tracer is configured, the
    // shared no-op tracer keeps the hot path branch-free.
    this.tracer = config.tracer ?? NoopClickHouseTracer;
  }

  /**
   * Used for most statements that can have a response, such as `SELECT`.
   * Returns an implementation of {@link BaseResultSet}.
   *
   * The output format is a separate parameter, {@link QueryParams.format} (the default is `JSON`).
   * The client sends {@link QueryParams.query} as written. It sends the format to the server as the
   * `default_format` setting. This setting replaces a `default_format` in {@link BaseQueryParams.clickhouse_settings}.
   * Do not add a `FORMAT` clause to the query. The server uses that clause instead of {@link QueryParams.format}.
   * The server reports the format of the response in the `X-ClickHouse-Format` header. If this format is not
   * the format in {@link QueryParams.format}, the method throws an error. It does not return a result that
   * the client cannot parse.
   * Use {@link ClickHouseClient.insert} for data insertion, {@link ClickHouseClient.command} for DDLs,
   * or {@link ClickHouseClient.exec} when you must write the full SQL, with the `FORMAT` clause, yourself.
   *
   * See {@link DataFormat} for the formats supported by the client.
   */
  async query<Format extends DataFormat = "JSON">(
    params: QueryParamsWithFormat<Format>,
  ): Promise<QueryResult<Stream, Format>> {
    const format = params.format ?? "JSON";
    // The client sends the query as written. The server applies
    // `default_format` to the output. A FORMAT clause is not necessary.
    const query = params.query;
    const queryParams = this.withClientQueryParams(params);
    queryParams.clickhouse_settings = {
      ...queryParams.clickhouse_settings,
      default_format: format,
    };
    const { log_writer, log_level } = this.connectionParams;
    return this.tracer.startActiveSpan(
      ClickHouseSpanNames.query,
      {
        kind: ClickHouseSpanKind.CLIENT,
        attributes: this.withBaseSpanAttributes(
          {
            "clickhouse.response.format": format,
            "clickhouse.request.query_id": queryParams.query_id,
            "clickhouse.request.session_id": queryParams.session_id,
          },
          params,
          query,
        ),
      },
      async (span) => {
        let queryResult;
        try {
          queryResult = await this.connection.query({
            query,
            ...queryParams,
          });
        } catch (err) {
          recordSpanError(span, err);
          span.end();
          throw err;
        }
        const {
          stream,
          query_id,
          summary,
          response_headers,
          http_status_code,
        } = queryResult;
        // The query_id may have been generated by the connection layer.
        span.setAttributes({ "clickhouse.request.query_id": query_id });
        setResponseSpanAttributes(span, { http_status_code, summary });
        // The clickhouse.query span covers the HTTP request lifetime only:
        // it ends here, once response headers are received.  A separate
        // clickhouse.query.stream child span is started and handed to the
        // ResultSet to track the response stream consumption (decoded bytes,
        // returned rows, streaming errors).  Separating the two spans makes
        // it easy to distinguish the original request duration from a stream
        // that may never end (e.g. tailing a live table).
        span.end();
        return this.tracer.startActiveSpan(
          ClickHouseSpanNames.query_stream,
          { kind: ClickHouseSpanKind.CLIENT },
          (streamSpan) => {
            // Set once the ResultSet exists: from then on it owns the
            // streamSpan and ends it exactly once (on consumption, failure
            // or close()), so the catch block below must not end it again.
            let spanOwnedByResultSet = false;
            try {
              const resultSet = this.makeResultSet(
                stream,
                format,
                query_id,
                (err) => {
                  if (log_level <= ClickHouseLogLevel.ERROR) {
                    log_writer.error({
                      err,
                      module: "Client",
                      message: "Error while processing the ResultSet.",
                      args: {
                        session_id: queryParams.session_id,
                        role: queryParams.role,
                        query_id,
                      },
                    });
                  }
                },
                response_headers,
                this.jsonHandling,
                streamSpan,
              );
              spanOwnedByResultSet = true;
              // The query can have its own FORMAT clause. The server uses that
              // clause instead of `default_format`. Throw an error now. The
              // client cannot parse a response in a different format.
              const serverFormat = getServerFormat(response_headers);
              if (
                serverFormat !== undefined &&
                serverFormat.toLowerCase() !== format.toLowerCase()
              ) {
                const err = new Error(
                  `The server responded in the ${serverFormat} format, but the ${format} format was requested. ` +
                    `The query probably has its own FORMAT ${serverFormat} clause: remove it and use the \`format\` option instead, ` +
                    `or use \`exec()\` if you need to write the full SQL yourself.`,
                );
                // Record the error before close(): close() ends the span, and
                // nothing recorded on an ended span is kept.
                recordSpanError(streamSpan, err);
                // close() is synchronous on Node.js and asynchronous on Web,
                // where cancelling the response stream can reject (e.g. when
                // the stream has already errored). That cleanup failure must
                // not surface as an unhandled rejection: the error thrown
                // here is the one the caller needs to see.
                Promise.resolve(resultSet.close()).catch(() => {
                  // ignored, see above
                });
                throw err;
              }
              return resultSet;
            } catch (err) {
              if (!spanOwnedByResultSet) {
                recordSpanError(streamSpan, err);
                streamSpan.end();
              }
              throw err;
            }
            // streamSpan is NOT ended here - the ResultSet owns its lifetime.
          },
        );
      },
    );
  }

  /**
   * It should be used for statements that do not have any output,
   * when the format clause is not applicable, or when you are not interested in the response at all.
   * The response stream is destroyed immediately as we do not expect useful information there.
   * Examples of such statements are DDLs or custom inserts.
   *
   * @note if you have a custom query that does not work with {@link ClickHouseClient.query},
   * and you are interested in the response data, consider using {@link ClickHouseClient.exec}.
   */
  async command(params: CommandParams): Promise<CommandResult> {
    // The client sends the query as written. The server accepts trailing
    // semicolons and comments.
    const query = params.query;
    const ignore_error_response = params.ignore_error_response ?? false;
    const queryParams = this.withClientQueryParams(params);
    return this.tracer.startActiveSpan(
      ClickHouseSpanNames.command,
      {
        kind: ClickHouseSpanKind.CLIENT,
        attributes: this.withBaseSpanAttributes(
          {
            "clickhouse.request.query_id": queryParams.query_id,
            "clickhouse.request.session_id": queryParams.session_id,
          },
          params,
          query,
        ),
      },
      async (span) => {
        try {
          const result = await this.connection.command({
            query,
            ignore_error_response,
            ...queryParams,
          });
          span.setAttributes({
            "clickhouse.request.query_id": result.query_id,
          });
          setResponseSpanAttributes(span, result);
          return result;
        } catch (err) {
          recordSpanError(span, err);
          throw err;
        } finally {
          span.end();
        }
      },
    );
  }

  /**
   * Similar to {@link ClickHouseClient.command}, but for the cases where the output _is expected_,
   * but format clause is not applicable. The caller of this method _must_ consume the stream,
   * as the underlying socket will not be released until then, and the request will eventually be timed out.
   *
   * @note it is not intended to use this method to execute the DDLs, such as `CREATE TABLE` or similar;
   * use {@link ClickHouseClient.command} instead.
   */
  async exec(
    params: ExecParams | ExecParamsWithValues<Stream>,
  ): Promise<ExecResult<Stream>> {
    const values = "values" in params ? params.values : undefined;
    // The client sends the query as written, unless values follow it. Then,
    // the server reads the data directly after the statement
    // (`INSERT ... FORMAT CSV`) and rejects a `;` before the data. For this
    // reason, the client removes trailing semicolons in that case, also after
    // inline `VALUES` tuples. When the query itself holds rows after another
    // format name, its end is data, and the client sends it as written.
    const query =
      values === undefined ? params.query : queryBeforeValues(params.query);
    const decompress_response_stream =
      params.decompress_response_stream ?? true;
    const ignore_error_response = params.ignore_error_response ?? false;
    const queryParams = this.withClientQueryParams(params);
    return this.tracer.startActiveSpan(
      ClickHouseSpanNames.exec,
      {
        kind: ClickHouseSpanKind.CLIENT,
        attributes: this.withBaseSpanAttributes(
          {
            "clickhouse.request.query_id": queryParams.query_id,
            "clickhouse.request.session_id": queryParams.session_id,
          },
          params,
          query,
        ),
      },
      async (span) => {
        try {
          const result = await this.connection.exec({
            query,
            values,
            decompress_response_stream,
            ignore_error_response,
            ...queryParams,
          });
          span.setAttributes({
            "clickhouse.request.query_id": result.query_id,
          });
          setResponseSpanAttributes(span, result);
          return result;
        } catch (err) {
          recordSpanError(span, err);
          throw err;
        } finally {
          span.end();
        }
      },
    );
  }

  /**
   * The primary method for data insertion. It is recommended to avoid arrays in case of large inserts
   * to reduce application memory consumption and consider streaming for most of such use cases.
   * As the insert operation does not provide any output, the response stream is immediately destroyed.
   *
   * @note in case of a custom insert operation (e.g., `INSERT FROM SELECT`),
   * consider using {@link ClickHouseClient.command}, passing the entire raw query there
   * (including the `FORMAT` clause).
   */
  async insert<T>(params: InsertParams<Stream, T>): Promise<InsertResult> {
    if (Array.isArray(params.values) && params.values.length === 0) {
      return { executed: false, query_id: "", response_headers: {} };
    }

    const format = params.format || "JSONCompactEachRow";
    this.valuesEncoder.validateInsertValues(params.values, format);

    const query = getInsertQuery(params, format);
    const queryParams = this.withClientQueryParams(params);
    return this.tracer.startActiveSpan(
      ClickHouseSpanNames.insert,
      {
        kind: ClickHouseSpanKind.CLIENT,
        attributes: this.withBaseSpanAttributes(
          {
            "db.operation.name": "INSERT",
            "db.collection.name": params.table,
            "clickhouse.request.format": format,
            "clickhouse.request.query_id": queryParams.query_id,
            "clickhouse.request.session_id": queryParams.session_id,
            // Only known up front for array-based inserts; for streamed
            // inserts, the row count is not observable by the client.
            "clickhouse.request.sent_rows": Array.isArray(params.values)
              ? params.values.length
              : undefined,
          },
          params,
          query,
        ),
      },
      async (span) => {
        try {
          const values = this.valuesEncoder.encodeValues(params.values, format);
          // TODO: record `clickhouse.request.encoded_bytes` (the
          // pre-compression request body size) here. This is a
          // post-common-deprecation feature: once `client-common` is
          // deprecated and the Node.js / Web clients are fully independent,
          // each client can measure the encoded payload using its own
          // platform-native byte-length primitive (e.g. `Buffer.byteLength`)
          // instead of a hand-rolled common implementation.
          const result = await this.connection.insert({
            query,
            values,
            ...queryParams,
          });
          span.setAttributes({
            "clickhouse.request.query_id": result.query_id,
          });
          setResponseSpanAttributes(span, result);
          return { ...result, executed: true };
        } catch (err) {
          recordSpanError(span, err);
          throw err;
        } finally {
          span.end();
        }
      },
    );
  }

  /**
   * A health-check request. It does not throw if an error occurs - the error is returned inside the result object.
   *
   * By default, Node.js version uses the built-in `/ping` endpoint, which does not verify credentials.
   * Optionally, it can be switched to a `SELECT` query (see {@link PingParamsWithSelectQuery}).
   * In that case, the server will verify the credentials.
   *
   * **NOTE**: Since the `/ping` endpoint does not support CORS, the Web version always uses a `SELECT` query.
   */
  async ping(params?: PingParams): Promise<PingResult> {
    const select = params?.select ?? false;
    return this.tracer.startActiveSpan(
      ClickHouseSpanNames.ping,
      {
        kind: ClickHouseSpanKind.CLIENT,
        attributes: this.withBaseSpanAttributes(
          {
            "clickhouse.ping.select": select,
          },
          params,
        ),
      },
      async (span) => {
        try {
          return await this.connection.ping(
            params ?? { select: false as const },
          );
        } catch (err) {
          recordSpanError(span, err);
          throw err;
        } finally {
          span.end();
        }
      },
    );
  }

  /**
   * Shuts down the underlying connection.
   * This method should ideally be called only once per application lifecycle,
   * for example, during the graceful shutdown phase.
   */
  async close(): Promise<void> {
    return await this.connection.close();
  }

  /**
   * Closes the client connection.
   *
   * Automatically called when using `using` statement in supported environments.
   * @see {@link ClickHouseClient.close}
   * @see https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Statements/using
   */
  async [Symbol.asyncDispose]() {
    await this.close();
  }

  /**
   * Builds the common span attributes shared by every operation, merging in the
   * operation-specific `extra` attributes and any caller-provided
   * {@link BaseQueryParams.span_attributes}. Precedence (lowest to highest):
   * caller `span_attributes` -> base semantic-convention attributes -> `extra`,
   * so core attributes always win over user-provided ones on key collisions.
   *
   * When {@link BaseClickHouseClientConfigOptions.dangerously_log_query_text}
   * is enabled and a `query` is provided, the raw SQL is attached as
   * `db.query.text`.
   */
  private withBaseSpanAttributes(
    extra: ClickHouseSpanAttributes,
    params?: BaseQueryParams,
    query?: string,
  ): ClickHouseSpanAttributes {
    const url = this.connectionParams.url;
    const attrs: ClickHouseSpanAttributes = {};
    // User-provided attributes go in first so that core attributes below
    // (and the operation-specific `extra`) take precedence on key collisions.
    if (params?.span_attributes !== undefined) {
      for (const [k, v] of Object.entries(params.span_attributes)) {
        // `db.query.text` is reserved: it must only ever be set through the
        // `dangerously_log_query_text` path below, so a caller cannot smuggle
        // the raw SQL onto the span via span_attributes and bypass the
        // safe-by-default guarantee.
        if (v !== undefined && k !== "db.query.text") attrs[k] = v;
      }
    }
    attrs["db.system.name"] = "clickhouse";
    attrs["server.address"] = url.hostname;
    attrs["server.port"] = getServerPort(url);
    attrs["db.namespace"] = this.connectionParams.database;
    if (this.connectionParams.application_id !== undefined) {
      attrs["clickhouse.application"] = this.connectionParams.application_id;
    }
    if (
      this.connectionParams.dangerously_log_query_text &&
      query !== undefined
    ) {
      attrs["db.query.text"] = query;
    }
    for (const [k, v] of Object.entries(extra)) {
      if (v !== undefined) attrs[k] = v;
    }
    return attrs;
  }

  private withClientQueryParams(params: BaseQueryParams): BaseQueryParams {
    return {
      clickhouse_settings: {
        ...this.clientClickHouseSettings,
        ...params.clickhouse_settings,
      },
      query_params: params.query_params,
      abort_signal: params.abort_signal,
      query_id: params.query_id,
      session_id: params.session_id ?? this.sessionId,
      role: params.role ?? this.role,
      auth: params.auth,
      http_headers: params.http_headers,
      use_multipart_params: params.use_multipart_params,
      use_multipart_params_auto: params.use_multipart_params_auto,
    };
  }
}

function getServerPort(url: URL): number {
  if (url.port !== "") {
    return Number(url.port);
  }
  return url.protocol === "https:" ? 443 : 80;
}

/** Records HTTP status and the `X-ClickHouse-Summary` counters on the span
 *  once the response (headers) arrived. Every key present in the parsed
 *  summary is recorded as `clickhouse.summary.<key>` - the set is not
 *  hardcoded, so server-side additions (e.g. `memory_usage`,
 *  `real_time_microseconds`) are picked up automatically. The summary values
 *  are complete only when the query was executed with `wait_end_of_query=1`;
 *  see {@link ClickHouseSummary}. */
function setResponseSpanAttributes(
  span: ClickHouseSpan,
  result: WithHttpStatusCode & WithClickHouseSummary,
): void {
  const attributes: ClickHouseSpanAttributes = {};
  if (result.http_status_code !== undefined) {
    attributes["db.response.status_code"] = result.http_status_code;
  }
  const summary = result.summary;
  if (summary !== undefined) {
    for (const [key, value] of Object.entries(summary)) {
      // `ClickHouseSummary` values are strings; guard against unexpected
      // non-primitive shapes so a malformed header can never break tracing.
      if (
        value !== undefined &&
        (typeof value === "string" ||
          typeof value === "number" ||
          typeof value === "boolean")
      ) {
        attributes[`clickhouse.summary.${key}`] = value;
      }
    }
  }
  span.setAttributes(attributes);
}

/** The format of the response, from the `X-ClickHouse-Format` header. The server
 *  does not send this header for a statement without output. */
function getServerFormat(headers: ResponseHeaders): string | undefined {
  const value = headers[FORMAT_HEADER_NAME];
  return Array.isArray(value) ? value[0] : value;
}

// The statement ends at `FORMAT <name>` or `VALUES` when the data follows
// in the request body. Inline tuples after `VALUES`, such as
// `INSERT INTO t VALUES (1, 'a');`, are in the Values format, where a string
// value is always in quotes, so a final `;` ends the statement there too.
// Anything else at the end is inline data, such as the rows of
// `INSERT INTO t FORMAT TSV\n1\tabc;`, where a final `;` or space belongs to
// the last value.
const STATEMENT_ENDS_BEFORE_DATA = /\b(?:FORMAT\s+\w+|VALUES)$/i;

function queryBeforeValues(query: string): string {
  const statement = removeTrailingSemi(query.trim()).trimEnd();
  return STATEMENT_ENDS_BEFORE_DATA.test(statement) ||
    endsWithValuesTuples(statement)
    ? statement
    : query;
}

const IDENTIFIER = /[A-Za-z_][A-Za-z0-9_]*/y;

// Keywords that can follow a column named `format` in a `SELECT`, such as
// `SELECT format FROM input('format String')` or `SELECT format FORMAT CSV`.
// No data format has one of these names, so `FORMAT` before them is not
// the format clause.
const NOT_FORMAT_NAMES = new Set([
  "AND",
  "AS",
  "ASC",
  "BETWEEN",
  "DESC",
  "FORMAT",
  "FROM",
  "GLOBAL",
  "GROUP",
  "HAVING",
  "ILIKE",
  "IN",
  "IS",
  "JOIN",
  "LIKE",
  "LIMIT",
  "NOT",
  "OFFSET",
  "OR",
  "ORDER",
  "SETTINGS",
  "UNION",
  "WHERE",
  "WITH",
]);

// True when the statement holds inline data in the Values format: the
// `VALUES` keyword (or `FORMAT Values`), then only tuples up to the end.
// The scan skips comments, quoted strings and identifiers, and text inside
// parentheses, such as a column list. A `values` that is not followed by
// tuples is a column name, and the scan continues. The scan stops at the
// format clause `FORMAT <name>`, because the data after it is in that format.
function endsWithValuesTuples(statement: string): boolean {
  let depth = 0;
  let i = 0;
  while (i < statement.length) {
    const next = skipCommentOrQuoted(statement, i);
    if (next !== i) {
      i = next;
      continue;
    }
    const char = statement[i];
    if (char === "(") {
      depth++;
      i++;
      continue;
    }
    if (char === ")") {
      depth--;
      i++;
      continue;
    }
    IDENTIFIER.lastIndex = i;
    const match = IDENTIFIER.exec(statement);
    if (match === null) {
      i++;
      continue;
    }
    i = IDENTIFIER.lastIndex;
    if (depth !== 0) {
      continue;
    }
    const word = match[0].toUpperCase();
    if (word === "VALUES" && isTupleList(statement, i)) {
      return true;
    }
    if (word === "FORMAT") {
      const nameStart = skipSpace(statement, i);
      IDENTIFIER.lastIndex = nameStart;
      const name = nameStart > i ? IDENTIFIER.exec(statement) : null;
      if (name !== null && !NOT_FORMAT_NAMES.has(name[0].toUpperCase())) {
        return (
          name[0].toUpperCase() === "VALUES" &&
          isTupleList(statement, IDENTIFIER.lastIndex)
        );
      }
    }
  }
  return false;
}

// True when the text from `start` to the end is one or more tuples,
// separated by commas, such as ` (1, 'a'), (2, 'b')`. Whitespace and
// comments can come between them.
function isTupleList(text: string, start: number): boolean {
  let i = skipSpace(text, start);
  for (;;) {
    if (text[i] !== "(") {
      return false;
    }
    let depth = 0;
    while (i < text.length) {
      const next = skipCommentOrQuoted(text, i);
      if (next !== i) {
        i = next;
        continue;
      }
      if (text[i] === "(") {
        depth++;
      } else if (text[i] === ")") {
        depth--;
      }
      i++;
      if (depth === 0) {
        break;
      }
    }
    if (depth !== 0) {
      return false;
    }
    i = skipSpace(text, i);
    if (i === text.length) {
      return true;
    }
    if (text[i] !== ",") {
      return false;
    }
    i = skipSpace(text, i + 1);
  }
}

const WHITESPACE = /\s*/y;

// Returns the index after the whitespace and comments that start at `i`.
function skipSpace(text: string, i: number): number {
  for (;;) {
    WHITESPACE.lastIndex = i;
    WHITESPACE.exec(text);
    const next = skipComment(text, WHITESPACE.lastIndex);
    if (next === i) {
      return i;
    }
    i = next;
  }
}

// Returns the index after a comment that starts at `i`, or `i` when there
// is none. An unclosed comment ends the text.
function skipComment(text: string, i: number): number {
  if (text[i] === "-" && text[i + 1] === "-") {
    const end = text.indexOf("\n", i + 2);
    return end === -1 ? text.length : end + 1;
  }
  if (text[i] === "/" && text[i + 1] === "*") {
    const end = text.indexOf("*/", i + 2);
    return end === -1 ? text.length : end + 2;
  }
  return i;
}

// Returns the index after a comment or a quoted string or identifier that
// starts at `i`, or `i` when there is none. An unclosed one ends the text.
function skipCommentOrQuoted(text: string, i: number): number {
  const afterComment = skipComment(text, i);
  if (afterComment !== i) {
    return afterComment;
  }
  const char = text[i];
  if (char === "'" || char === '"' || char === "`") {
    let j = i + 1;
    while (j < text.length) {
      if (text[j] === "\\") {
        j += 2;
      } else if (text[j] === char) {
        return j + 1;
      } else {
        j++;
      }
    }
    return text.length;
  }
  return i;
}

function removeTrailingSemi(query: string) {
  let lastNonSemiIdx = query.length;
  for (let i = lastNonSemiIdx; i > 0; i--) {
    if (query[i - 1] !== ";") {
      lastNonSemiIdx = i;
      break;
    }
  }
  if (lastNonSemiIdx !== query.length) {
    return query.slice(0, lastNonSemiIdx);
  }
  return query;
}

function isInsertColumnsExcept(obj: unknown): obj is InsertColumnsExcept {
  return (
    obj !== undefined &&
    obj !== null &&
    typeof obj === "object" &&
    // Avoiding ESLint no-prototype-builtins error
    Object.prototype.hasOwnProperty.call(obj, "except")
  );
}

function getInsertQuery<T>(
  params: InsertParams<T>,
  format: DataFormat,
): string {
  let columnsPart = "";
  if (params.columns !== undefined) {
    if (Array.isArray(params.columns) && params.columns.length > 0) {
      columnsPart = ` (${params.columns.join(", ")})`;
    } else if (
      isInsertColumnsExcept(params.columns) &&
      params.columns.except.length > 0
    ) {
      columnsPart = ` (* EXCEPT (${params.columns.except.join(", ")}))`;
    }
  }
  return `INSERT INTO ${params.table.trim()}${columnsPart} FORMAT ${format}`;
}
