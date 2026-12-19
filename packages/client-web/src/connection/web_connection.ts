import type {
  ClickHouseSummary,
  ConnBaseQueryParams,
  ConnCommandResult,
  Connection,
  ConnectionParams,
  ConnInsertParams,
  ConnInsertResult,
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
  isSuccessfulResponse,
  parseError,
  toSearchParams,
  transformUrl,
  withCompressionHeaders,
  withHttpSettings,
  withoutHeader,
  FORMAT_HEADER_NAME,
} from "../common/index";
import { getAsText } from "../utils";

type WebInsertParams<T> = Omit<
  ConnInsertParams<ReadableStream<T>>,
  "values"
> & {
  values: string;
};

export type WebConnectionParams = ConnectionParams & {
  fetch?: typeof fetch;
};

export class WebConnection implements Connection<ReadableStream> {
  private readonly defaultAuthHeader: string;
  private readonly params: WebConnectionParams;
  constructor(params: WebConnectionParams) {
    this.params = params;
    if (params.auth.type === "JWT") {
      this.defaultAuthHeader = `Bearer ${params.auth.access_token}`;
    } else if (params.auth.type === "Credentials") {
      this.defaultAuthHeader = `Basic ${btoa(`${params.auth.username}:${params.auth.password}`)}`;
    } else {
      throw new Error(`Unknown auth type: ${(params.auth as any).type}`);
    }
  }

  async query(
    params: ConnBaseQueryParams,
  ): Promise<ConnQueryResult<ReadableStream<Uint8Array>>> {
    const query_id = getQueryId(params.query_id);
    const clickhouse_settings = withHttpSettings(
      params.clickhouse_settings,
      this.params.compression.decompress_response,
    );

    const { useMultipart, urlParamEntries } =
      this.getQueryParamsTransport(params);

    const searchParams = toSearchParams({
      database: this.params.database,
      clickhouse_settings,
      query_params: useMultipart ? undefined : params.query_params,
      param_entries: urlParamEntries,
      session_id: params.session_id,
      role: params.role,
      query_id,
    });

    let body: string = params.query;
    // The `default_format` setting gives the format of a query(). The server
    // uses a custom `X-ClickHouse-Format` header instead of that setting.
    // For this reason, the client does not send the header.
    let headers = withoutHeader(
      this.defaultHeadersWithOverride(params),
      FORMAT_HEADER_NAME,
    );
    if (useMultipart && params.query_params !== undefined) {
      const multipart = buildMultipartQueryBody(
        params.query,
        params.query_params,
      );
      body = multipart.body;
      headers = withMultipartContentType(headers, multipart.content_type);
    }

    const response = await this.request({
      body,
      params,
      searchParams,
      headers,
    });
    return {
      query_id,
      stream: response.body || new ReadableStream<Uint8Array>(),
      summary: this.getSummary(response),
      response_headers: getResponseHeaders(response),
      http_status_code: response.status,
    };
  }

  async exec(
    params: ConnBaseQueryParams,
  ): Promise<ConnQueryResult<ReadableStream<Uint8Array>>> {
    const result = await this.runExec(params);
    return {
      query_id: result.query_id,
      stream: result.stream || new ReadableStream<Uint8Array>(),
      summary: result.summary,
      response_headers: result.response_headers,
      http_status_code: result.http_status_code,
    };
  }

  async command(params: ConnBaseQueryParams): Promise<ConnCommandResult> {
    const { stream, query_id, summary, response_headers, http_status_code } =
      await this.runExec(params);
    if (stream !== null) {
      await stream.cancel();
    }
    return { query_id, summary, response_headers, http_status_code };
  }

  async insert<T = unknown>(
    params: WebInsertParams<T>,
  ): Promise<ConnInsertResult> {
    const query_id = getQueryId(params.query_id);
    const searchParams = toSearchParams({
      database: this.params.database,
      clickhouse_settings: params.clickhouse_settings,
      query_params: params.query_params,
      query: params.query,
      session_id: params.session_id,
      role: params.role,
      query_id,
    });
    const response = await this.request({
      body: params.values,
      params,
      searchParams,
    });
    if (response.body !== null) {
      await response.text(); // drain the response (it's empty anyway)
    }
    return {
      query_id,
      summary: this.getSummary(response),
      response_headers: getResponseHeaders(response),
      http_status_code: response.status,
    };
  }

  async ping(): Promise<ConnPingResult> {
    // ClickHouse /ping endpoint does not support CORS,
    // so we are using a simple SELECT as a workaround
    try {
      const response = await this.request({
        body: null,
        searchParams: toSearchParams({
          database: undefined,
          query: `SELECT 'ping'`,
          query_id: getQueryId(undefined),
        }),
        method: "GET",
      });
      if (response.body !== null) {
        await response.body.cancel();
      }
      return { success: true };
    } catch (error) {
      if (error instanceof Error) {
        return {
          success: false,
          error,
        };
      }
      throw error; // should never happen
    }
  }

  async close(): Promise<void> {
    return;
  }

  private async request({
    body,
    params,
    searchParams,
    pathname,
    method,
    headers: prebuiltHeaders,
  }: {
    body: string | null;
    params?: ConnBaseQueryParams;
    searchParams?: URLSearchParams;
    pathname?: string;
    method?: "GET" | "POST";
    headers?: Record<string, string>;
  }): Promise<Response> {
    const url = transformUrl({
      url: this.params.url,
      pathname,
      searchParams,
    }).toString();

    const abortController = new AbortController();

    let isTimedOut = false;
    const timeout = setTimeout(() => {
      isTimedOut = true;
      abortController.abort();
    }, this.params.request_timeout);

    let isAborted = false;
    if (params?.abort_signal !== undefined) {
      params.abort_signal.onabort = () => {
        isAborted = true;
        abortController.abort();
      };
    }

    try {
      const headers = withCompressionHeaders({
        headers: prebuiltHeaders ?? this.defaultHeadersWithOverride(params),
        // It is not currently working as expected in all major browsers
        request_compression_codec: undefined,
        response_compression_codec:
          this.params.compression.decompress_response?.codec,
      });

      // avoiding "fetch called on an object that does not implement interface Window" error
      const fetchFn = this.params.fetch ?? fetch;
      const response = await fetchFn(url, {
        body,
        headers,
        keepalive: this.params.keep_alive.enabled,
        method: method ?? "POST",
        signal: abortController.signal,
      });
      clearTimeout(timeout);
      if (
        isSuccessfulResponse(response.status) &&
        !response.headers.has("x-clickhouse-exception-code")
      ) {
        return response;
      } else {
        return Promise.reject(
          parseError(
            await getAsText(response.body || new ReadableStream<Uint8Array>()),
          ),
        );
      }
    } catch (err) {
      clearTimeout(timeout);
      if (isAborted) {
        return Promise.reject(new Error("The user aborted a request."));
      }
      if (isTimedOut) {
        return Promise.reject(new Error("Timeout error."));
      }
      if (err instanceof Error) {
        // maybe it's a ClickHouse error
        return Promise.reject(parseError(err));
      }
      // shouldn't happen
      throw err;
    }
  }

  /** Decides how the query_params of a request travel. With
   *  `use_multipart_params`, or with `use_multipart_params_auto` when their
   *  URL-encoded length exceeds the URL budget, they go in a
   *  multipart/form-data body (`useMultipart`). Otherwise they go in the URL
   *  as `param_*` entries. In auto mode, `urlParamEntries` holds the entries
   *  that were serialized for the budget check, for reuse in the URL. */
  private getQueryParamsTransport(params: ConnBaseQueryParams): {
    useMultipart: boolean;
    urlParamEntries: [string, string][] | undefined;
  } {
    const queryParams = params.query_params;
    if (queryParams === undefined || Object.keys(queryParams).length === 0) {
      return { useMultipart: false, urlParamEntries: undefined };
    }
    if (params.use_multipart_params ?? this.params.use_multipart_params) {
      return { useMultipart: true, urlParamEntries: undefined };
    }
    if (
      params.use_multipart_params_auto ??
      this.params.use_multipart_params_auto
    ) {
      // Serialize the params for the URL once, with an early return:
      // a null result means they exceed the URL budget.
      const entries = serializeQueryParamsForUrl(queryParams);
      return entries === null
        ? { useMultipart: true, urlParamEntries: undefined }
        : { useMultipart: false, urlParamEntries: entries };
    }
    return { useMultipart: false, urlParamEntries: undefined };
  }

  private async runExec(params: ConnBaseQueryParams): Promise<RunExecResult> {
    const query_id = getQueryId(params.query_id);
    const { useMultipart, urlParamEntries } =
      this.getQueryParamsTransport(params);
    const searchParams = toSearchParams({
      database: this.params.database,
      clickhouse_settings: params.clickhouse_settings,
      // When using multipart, query_params are sent in the multipart body
      query_params: useMultipart ? undefined : params.query_params,
      param_entries: urlParamEntries,
      session_id: params.session_id,
      role: params.role,
      query_id,
    });
    let body: string = params.query;
    let headers: Record<string, string> | undefined;
    if (useMultipart && params.query_params !== undefined) {
      const multipart = buildMultipartQueryBody(
        params.query,
        params.query_params,
      );
      body = multipart.body;
      headers = withMultipartContentType(
        this.defaultHeadersWithOverride(params),
        multipart.content_type,
      );
    }
    const response = await this.request({
      body,
      params,
      searchParams,
      headers,
    });
    return {
      stream: response.body,
      summary: this.getSummary(response),
      response_headers: getResponseHeaders(response),
      query_id,
      http_status_code: response.status,
    };
  }

  /** Parse the `X-ClickHouse-Summary` response header into a
   *  {@link ClickHouseSummary}, or `undefined` if the header is absent or
   *  cannot be parsed. Parsing failures are logged and swallowed - the summary
   *  is optional diagnostic metadata and must never fail a request. */
  private getSummary(response: Response): ClickHouseSummary | undefined {
    const summaryHeader = response.headers.get("x-clickhouse-summary");
    if (summaryHeader === null) {
      return undefined;
    }
    const parse = this.params.json?.parse ?? JSON.parse;
    try {
      return parse(summaryHeader) as ClickHouseSummary;
    } catch (err) {
      this.params.log_writer.warn({
        module: "WebConnection",
        message: "Failed to parse X-ClickHouse-Summary header.",
        args: {
          "X-ClickHouse-Summary": summaryHeader,
          error: String(err),
        },
      });
      return undefined;
    }
  }

  private defaultHeadersWithOverride(
    params?: ConnBaseQueryParams,
  ): Record<string, string> {
    let authHeader: string;
    if (isJWTAuth(params?.auth)) {
      authHeader = `Bearer ${params?.auth.access_token}`;
    } else if (isCredentialsAuth(params?.auth)) {
      authHeader = `Basic ${btoa(`${params?.auth.username}:${params?.auth.password}`)}`;
    } else {
      authHeader = this.defaultAuthHeader;
    }
    return {
      // Custom HTTP headers from the client configuration
      ...(this.params.http_headers ?? {}),
      // Custom HTTP headers for this particular request; it will override the client configuration with the same keys
      ...(params?.http_headers ?? {}),
      Authorization: authHeader,
    };
  }
}

function getQueryId(query_id: string | undefined): string {
  return query_id || crypto.randomUUID();
}

function getResponseHeaders(response: Response): ResponseHeaders {
  const headers: ResponseHeaders = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  return headers;
}

interface RunExecResult {
  stream: ReadableStream<Uint8Array> | null;
  query_id: string;
  summary?: ClickHouseSummary;
  response_headers: ResponseHeaders;
  http_status_code: number;
}

// fetch() joins the values of headers whose names differ only in case, so a
// custom `content-type` header is removed before the multipart one is set.
function withMultipartContentType(
  headers: Record<string, string>,
  content_type: string,
): Record<string, string> {
  return {
    ...withoutHeader(headers, "Content-Type"),
    "Content-Type": content_type,
  };
}

/** The multipart/form-data body that carries the statement in a `query` part
 *  and each query parameter in a `param_<name>` part. */
function buildMultipartQueryBody(
  query: string,
  query_params: Record<string, unknown>,
): { body: string; content_type: string } {
  const boundary = `----clickhouse-js-${crypto.randomUUID()}`;
  const parts: Record<string, string> = { query };
  for (const [key, value] of Object.entries(query_params)) {
    parts[`param_${key}`] = formatQueryParams({ value });
  }
  return {
    body: buildMultipartBody(parts, boundary),
    content_type: `multipart/form-data; boundary=${boundary}`,
  };
}
