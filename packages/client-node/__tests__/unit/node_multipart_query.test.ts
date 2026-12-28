import { describe, it, expect, beforeEach, vi } from "vitest";
import Http from "http";
import Stream from "stream";
import {
  buildHttpConnection,
  emitResponseBody,
  stubClientRequest,
} from "../utils/http_stubs";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("[Node.js] Multipart query params", () => {
  describe("when use_multipart_params is true", () => {
    it("should move query_params from URL into multipart body parts", async () => {
      const adapter = buildHttpConnection({
        use_multipart_params: true,
      });

      const request = stubClientRequest();
      const httpRequestStub = vi
        .spyOn(Http, "request")
        .mockReturnValue(request);

      const query = "SELECT * FROM t WHERE x IN {values:Array(String)}";
      const selectPromise = adapter.query({
        query,
        query_params: {
          values: ["a@b.com", "c@d.com"],
        },
      });
      await emitResponseBody(request, "ok");
      await selectPromise;

      // URL should NOT contain param_values
      const [url, options] = httpRequestStub.mock.calls[0];
      expect(url.search).not.toContain("param_values");
      expect(url.search).toContain("query_id=");

      // Content-Type should be multipart/form-data with a boundary
      expect(options.headers["Content-Type"]).toMatch(
        /^multipart\/form-data; boundary=/,
      );
    });

    it("should set Content-Type with a boundary when using multipart", async () => {
      const adapter = buildHttpConnection({
        use_multipart_params: true,
      });

      const request = stubClientRequest();
      const httpRequestStub = vi
        .spyOn(Http, "request")
        .mockReturnValue(request);

      const selectPromise = adapter.query({
        query: "SELECT * FROM t WHERE x = {v:String}",
        query_params: { v: "hello" },
      });
      await emitResponseBody(request, "ok");
      await selectPromise;

      const [_url, options] = httpRequestStub.mock.calls[0];
      const contentType = options.headers["Content-Type"] as string;
      expect(contentType).toBeDefined();
      // Boundary should contain the clickhouse-js prefix
      expect(contentType).toMatch(
        /^multipart\/form-data; boundary=----clickhouse-js-/,
      );
    });

    it.each<{
      headers: string;
      client: Record<string, string>;
      request: Record<string, string>;
    }>([
      {
        headers: "client and request headers in a different case",
        client: { "Content-Type": "text/plain", FromInstance: "foo" },
        request: { "content-type": "text/plain; charset=utf-8" },
      },
      {
        headers: "request headers in two cases",
        client: { FromInstance: "foo" },
        request: { "Content-Type": "text/plain", "content-type": "text/csv" },
      },
      {
        headers: "a request header in upper case",
        client: { FromInstance: "foo" },
        request: { "CONTENT-TYPE": "text/plain" },
      },
    ])(
      "should send only the multipart Content-Type with $headers",
      async ({ client, request: requestHeaders }) => {
        const adapter = buildHttpConnection({
          use_multipart_params: true,
          http_headers: client,
        });

        const request = stubClientRequest();
        const httpRequestStub = vi
          .spyOn(Http, "request")
          .mockReturnValue(request);

        const selectPromise = adapter.query({
          query: "SELECT {v:Int32}",
          query_params: { v: 42 },
          http_headers: requestHeaders,
        });
        await emitResponseBody(request, "ok");
        await selectPromise;

        const [_url, options] = httpRequestStub.mock.calls[0];
        const contentTypes = Object.entries(options.headers ?? {}).filter(
          ([name]) => name.toLowerCase() === "content-type",
        );
        expect(contentTypes).toEqual([
          [
            "Content-Type",
            expect.stringMatching(
              /^multipart\/form-data; boundary=----clickhouse-js-/,
            ),
          ],
        ]);
        expect(options.headers).toMatchObject({ FromInstance: "foo" });
      },
    );

    it("should keep non-param search params (database, query_id, session_id, settings) in URL", async () => {
      const adapter = buildHttpConnection({
        database: "my_db",
        compression: {
          decompress_response: undefined,
          compress_request: undefined,
        },
        use_multipart_params: true,
      });

      const request = stubClientRequest();
      const httpRequestStub = vi
        .spyOn(Http, "request")
        .mockReturnValue(request);

      const selectPromise = adapter.query({
        query: "SELECT {v:Int32}",
        query_params: { v: 42 },
        session_id: "my-session",
        clickhouse_settings: {
          extremes: 1,
        },
      });
      await emitResponseBody(request, "ok");
      await selectPromise;

      const [url] = httpRequestStub.mock.calls[0];
      const search = url.search as string;
      expect(search).toContain("query_id=");
      expect(search).toContain("database=my_db");
      expect(search).toContain("extremes=1");
      expect(search).toContain("session_id=my-session");
      // param_v should NOT be in URL
      expect(search).not.toContain("param_v");
    });

    it("should not include param entries in URL when multiple params are provided", async () => {
      const adapter = buildHttpConnection({
        use_multipart_params: true,
      });

      const request = stubClientRequest();
      const httpRequestStub = vi
        .spyOn(Http, "request")
        .mockReturnValue(request);

      const selectPromise = adapter.query({
        query: "SELECT {a:Int32}, {b:String}, {c:Array(String)}",
        query_params: {
          a: 1,
          b: "two",
          c: ["x", "y", "z"],
        },
      });
      await emitResponseBody(request, "ok");
      await selectPromise;

      const [url] = httpRequestStub.mock.calls[0];
      const search = url.search as string;
      expect(search).not.toContain("param_a");
      expect(search).not.toContain("param_b");
      expect(search).not.toContain("param_c");
    });

    it("should fall back to normal behavior when query_params is undefined", async () => {
      const adapter = buildHttpConnection({
        use_multipart_params: true,
      });

      const request = stubClientRequest();
      const httpRequestStub = vi
        .spyOn(Http, "request")
        .mockReturnValue(request);

      const selectPromise = adapter.query({
        query: "SELECT 1",
      });
      await emitResponseBody(request, "ok");
      await selectPromise;

      const [_url, options] = httpRequestStub.mock.calls[0];
      // Should NOT use multipart when there are no query_params
      expect(options.headers["Content-Type"]).toBeUndefined();
    });

    it("should fall back to normal behavior when query_params is empty object", async () => {
      const adapter = buildHttpConnection({
        use_multipart_params: true,
      });

      const request = stubClientRequest();
      const httpRequestStub = vi
        .spyOn(Http, "request")
        .mockReturnValue(request);

      const selectPromise = adapter.query({
        query: "SELECT 1",
        query_params: {},
      });
      await emitResponseBody(request, "ok");
      await selectPromise;

      const [_url, options] = httpRequestStub.mock.calls[0];
      // Should NOT use multipart when query_params is empty
      expect(options.headers["Content-Type"]).toBeUndefined();
    });
  });

  describe("when use_multipart_params is false (default)", () => {
    it("should send query_params as URL search params", async () => {
      const adapter = buildHttpConnection({
        use_multipart_params: false,
      });

      const request = stubClientRequest();
      const httpRequestStub = vi
        .spyOn(Http, "request")
        .mockReturnValue(request);

      const selectPromise = adapter.query({
        query: "SELECT {v:Int32}",
        query_params: { v: 42 },
      });
      await emitResponseBody(request, "ok");
      await selectPromise;

      const [url, options] = httpRequestStub.mock.calls[0];
      // param_v should be in URL
      expect(url.search).toContain("param_v=42");
      // Should NOT set multipart content type
      expect(options.headers["Content-Type"]).toBeUndefined();
    });

    it("should keep the custom Content-Type headers", async () => {
      const adapter = buildHttpConnection({
        use_multipart_params: false,
        http_headers: { "Content-Type": "text/plain" },
      });

      const request = stubClientRequest();
      const httpRequestStub = vi
        .spyOn(Http, "request")
        .mockReturnValue(request);

      const selectPromise = adapter.query({
        query: "SELECT {v:Int32}",
        query_params: { v: 42 },
        http_headers: { "content-type": "text/plain; charset=utf-8" },
      });
      await emitResponseBody(request, "ok");
      await selectPromise;

      const [_url, options] = httpRequestStub.mock.calls[0];
      expect(options.headers).toMatchObject({
        "Content-Type": "text/plain",
        "content-type": "text/plain; charset=utf-8",
      });
    });
  });

  describe("when use_multipart_params_auto is true", () => {
    it("should keep small query_params in the URL", async () => {
      const adapter = buildHttpConnection({
        use_multipart_params_auto: true,
      });

      const request = stubClientRequest();
      const httpRequestStub = vi
        .spyOn(Http, "request")
        .mockReturnValue(request);

      const selectPromise = adapter.query({
        query: "SELECT {v:Int32}",
        query_params: { v: 42 },
      });
      await emitResponseBody(request, "ok");
      await selectPromise;

      const [url, options] = httpRequestStub.mock.calls[0];
      expect(url.search).toContain("param_v=42");
      expect(options.headers["Content-Type"]).toBeUndefined();
    });

    it("should promote large query_params to a multipart body", async () => {
      const adapter = buildHttpConnection({
        use_multipart_params_auto: true,
      });

      const request = stubClientRequest();
      const httpRequestStub = vi
        .spyOn(Http, "request")
        .mockReturnValue(request);

      const ids = [...Array(3000).keys()];
      const selectPromise = adapter.query({
        query:
          "SELECT count() FROM numbers(5000) WHERE number IN {ids:Array(UInt64)}",
        query_params: { ids },
      });
      await emitResponseBody(request, "ok");
      await selectPromise;

      const [url, options] = httpRequestStub.mock.calls[0];
      expect(url.search).not.toContain("param_ids");
      expect(url.search).toContain("query_id=");
      expect(options.headers["Content-Type"]).toMatch(
        /^multipart\/form-data; boundary=/,
      );
    });

    it("should respect a per-request use_multipart_params_auto override", async () => {
      const adapter = buildHttpConnection({});

      const request = stubClientRequest();
      const httpRequestStub = vi
        .spyOn(Http, "request")
        .mockReturnValue(request);

      const selectPromise = adapter.query({
        query: "SELECT {big:String}",
        query_params: { big: "x".repeat(5000) },
        use_multipart_params_auto: true,
      });
      await emitResponseBody(request, "ok");
      await selectPromise;

      const [url, options] = httpRequestStub.mock.calls[0];
      expect(url.search).not.toContain("param_big");
      expect(options.headers["Content-Type"]).toMatch(
        /^multipart\/form-data; boundary=/,
      );
    });
  });

  describe("when use_multipart_params_auto is false (default)", () => {
    it("should keep large query_params in the URL", async () => {
      const adapter = buildHttpConnection({});

      const request = stubClientRequest();
      const httpRequestStub = vi
        .spyOn(Http, "request")
        .mockReturnValue(request);

      const selectPromise = adapter.query({
        query: "SELECT {big:String}",
        query_params: { big: "x".repeat(5000) },
      });
      await emitResponseBody(request, "ok");
      await selectPromise;

      const [url, options] = httpRequestStub.mock.calls[0];
      expect(url.search).toContain("param_big");
      expect(options.headers["Content-Type"]).toBeUndefined();
    });
  });
});

describe("[Node.js] Multipart query params in command() and exec()", () => {
  it("command() sends the params in a multipart body with use_multipart_params", async () => {
    const adapter = buildHttpConnection({
      use_multipart_params: true,
    });

    const request = stubClientRequest();
    const httpRequestStub = vi.spyOn(Http, "request").mockReturnValue(request);

    const query =
      "INSERT INTO t SELECT number FROM numbers(10) WHERE number IN {ids:Array(UInt64)}";
    const commandPromise = adapter.command({
      query,
      query_params: { ids: [1, 2, 3] },
    });
    await emitResponseBody(request, "");
    await commandPromise;

    const [url, options] = httpRequestStub.mock.calls[0];
    expect(url.search).not.toContain("param_ids");
    expect(url.search).not.toContain("query=");
    expect(options.headers["Content-Type"]).toMatch(
      /^multipart\/form-data; boundary=----clickhouse-js-/,
    );
  });

  it("command() promotes large params to a multipart body with use_multipart_params_auto", async () => {
    const adapter = buildHttpConnection({
      use_multipart_params_auto: true,
    });

    const request = stubClientRequest();
    const httpRequestStub = vi.spyOn(Http, "request").mockReturnValue(request);

    const commandPromise = adapter.command({
      query:
        "INSERT INTO t SELECT number FROM numbers(5000) WHERE number IN {ids:Array(UInt64)}",
      query_params: { ids: [...Array(3000).keys()] },
    });
    await emitResponseBody(request, "");
    await commandPromise;

    const [url, options] = httpRequestStub.mock.calls[0];
    expect(url.search).not.toContain("param_ids");
    expect(url.search).toContain("query_id=");
    expect(options.headers["Content-Type"]).toMatch(
      /^multipart\/form-data; boundary=/,
    );
  });

  it("command() keeps small params in the URL with use_multipart_params_auto", async () => {
    const adapter = buildHttpConnection({
      use_multipart_params_auto: true,
    });

    const request = stubClientRequest();
    const httpRequestStub = vi.spyOn(Http, "request").mockReturnValue(request);

    const commandPromise = adapter.command({
      query: "INSERT INTO t VALUES ({v:Int32})",
      query_params: { v: 42 },
    });
    await emitResponseBody(request, "");
    await commandPromise;

    const [url, options] = httpRequestStub.mock.calls[0];
    expect(url.search).toContain("param_v=42");
    expect(options.headers["Content-Type"]).toBeUndefined();
  });

  it("command() respects a per-request use_multipart_params_auto override", async () => {
    const adapter = buildHttpConnection({});

    const request = stubClientRequest();
    const httpRequestStub = vi.spyOn(Http, "request").mockReturnValue(request);

    const commandPromise = adapter.command({
      query: "INSERT INTO t VALUES ({big:String})",
      query_params: { big: "x".repeat(5000) },
      use_multipart_params_auto: true,
    });
    await emitResponseBody(request, "");
    await commandPromise;

    const [url, options] = httpRequestStub.mock.calls[0];
    expect(url.search).not.toContain("param_big");
    expect(options.headers["Content-Type"]).toMatch(
      /^multipart\/form-data; boundary=/,
    );
  });

  it("exec() promotes large params to a multipart body with use_multipart_params_auto", async () => {
    const adapter = buildHttpConnection({
      use_multipart_params_auto: true,
    });

    const request = stubClientRequest();
    const httpRequestStub = vi.spyOn(Http, "request").mockReturnValue(request);

    const execPromise = adapter.exec({
      query: "SELECT {big:String}",
      query_params: { big: "x".repeat(5000) },
    });
    await emitResponseBody(request, "");
    await execPromise;

    const [url, options] = httpRequestStub.mock.calls[0];
    expect(url.search).not.toContain("param_big");
    expect(options.headers["Content-Type"]).toMatch(
      /^multipart\/form-data; boundary=/,
    );
  });

  it("exec() with values keeps the params in the URL, as the values are the request body", async () => {
    const adapter = buildHttpConnection({
      use_multipart_params: true,
    });

    const request = stubClientRequest();
    const httpRequestStub = vi.spyOn(Http, "request").mockReturnValue(request);

    const execPromise = adapter.exec({
      query: "INSERT INTO t SELECT * FROM input('x Int32') WHERE x > {v:Int32}",
      query_params: { v: 1 },
      values: Stream.Readable.from(["1\n2\n"]),
    });
    await emitResponseBody(request, "");
    await execPromise;

    const [url, options] = httpRequestStub.mock.calls[0];
    expect(url.search).toContain("param_v=1");
    expect(url.search).toContain("query=");
    expect(options.headers["Content-Type"]).toBeUndefined();
  });

  it("command() sends a multipart body uncompressed with request compression on", async () => {
    const adapter = buildHttpConnection({
      use_multipart_params: true,
      compression: {
        decompress_response: { codec: "gzip" },
        compress_request: { codec: "gzip" },
      },
    });

    const request = stubClientRequest();
    const httpRequestStub = vi.spyOn(Http, "request").mockReturnValue(request);

    const commandPromise = adapter.command({
      query: "INSERT INTO t VALUES ({v:Int32})",
      query_params: { v: 42 },
    });
    await emitResponseBody(request, "");
    await commandPromise;

    const [, options] = httpRequestStub.mock.calls[0];
    expect(options.headers["Content-Type"]).toMatch(
      /^multipart\/form-data; boundary=/,
    );
    expect(options.headers["Content-Encoding"]).toBeUndefined();
  });

  it("command() sends only the multipart Content-Type with custom headers in a different case", async () => {
    const adapter = buildHttpConnection({
      use_multipart_params: true,
      http_headers: { "Content-Type": "text/plain", FromInstance: "foo" },
    });

    const request = stubClientRequest();
    const httpRequestStub = vi.spyOn(Http, "request").mockReturnValue(request);

    const commandPromise = adapter.command({
      query: "INSERT INTO t SELECT {v:Int32}",
      query_params: { v: 42 },
      http_headers: { "content-type": "text/plain; charset=utf-8" },
    });
    await emitResponseBody(request, "");
    await commandPromise;

    const [_url, options] = httpRequestStub.mock.calls[0];
    const contentTypes = Object.entries(options.headers ?? {}).filter(
      ([name]) => name.toLowerCase() === "content-type",
    );
    expect(contentTypes).toEqual([
      [
        "Content-Type",
        expect.stringMatching(
          /^multipart\/form-data; boundary=----clickhouse-js-/,
        ),
      ],
    ]);
    expect(options.headers).toMatchObject({ FromInstance: "foo" });
  });

  it("exec() with values keeps request compression with use_multipart_params", async () => {
    const adapter = buildHttpConnection({
      use_multipart_params: true,
      compression: {
        decompress_response: { codec: "gzip" },
        compress_request: { codec: "gzip" },
      },
    });

    const request = stubClientRequest();
    const httpRequestStub = vi.spyOn(Http, "request").mockReturnValue(request);

    const execPromise = adapter.exec({
      query: "INSERT INTO t SELECT * FROM input('x Int32') WHERE x > {v:Int32}",
      query_params: { v: 1 },
      values: Stream.Readable.from(["1\n2\n"]),
    });
    await emitResponseBody(request, "");
    await execPromise;

    const [, options] = httpRequestStub.mock.calls[0];
    expect(options.headers["Content-Encoding"]).toBe("gzip");
  });
});
