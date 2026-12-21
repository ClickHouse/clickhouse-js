import { describe, it, expect, beforeEach, vi } from "vitest";

import type {
  BaseClickHouseClientConfigOptions,
  ConnectionParams,
} from "@clickhouse/client-common";
import {
  DefaultLogger,
  LogWriter,
  ClickHouseLogLevel,
} from "@clickhouse/client-common";
import { createClient } from "../../src";
import {
  type CreateConnectionParams,
  NodeConnectionFactory,
} from "../../src/connection";
import { sleep } from "../utils/sleep";
import { isAwaitUsingStatementSupported } from "../utils/feature_detection";
import { createSimpleNodeTestClient } from "../utils/simple_node_client";

describe("[Node.js] createClient", () => {
  it("createSimpleNodeTestClient creates a client without requiring ClickHouse", async () => {
    // Imported from the side-effect-free `simple_node_client` module, so it does
    // not register the shared `beforeAll` test-env init and needs no ClickHouse.
    const client = createSimpleNodeTestClient();
    expect(client).toBeDefined();
    await client.close();
  });

  it('throws on incorrect "url" config value', () => {
    expect(() => createClient({ url: "foobar" })).toThrow(
      expect.objectContaining({
        message: expect.stringContaining("ClickHouse URL is malformed."),
      }),
    );
  });

  it("throws on a tls option with only one of cert and key", () => {
    expect(() =>
      createClient({
        url: "https://localhost:8443",
        tls: {
          ca_cert: Buffer.from("my_ca_cert"),
          key: Buffer.from("my_key"),
        },
      }),
    ).toThrow(
      "tls.key is set but tls.cert is not. " +
        "Set both for mutual TLS, or only tls.ca_cert for basic TLS.",
    );
  });

  it("should not mutate provided configuration", async () => {
    const config: BaseClickHouseClientConfigOptions = {
      url: "https://localhost:8443",
    };
    createClient(config);
    // initial configuration is not overridden by the defaults we assign
    // when we transform the specified config object to the connection params
    expect(config).toEqual({
      url: "https://localhost:8443",
    });
  });

  describe("URL parameters parsing", () => {
    const params: ConnectionParams = {
      url: new URL("https://my.host:8443"),
      request_timeout: 42_000,
      max_open_connections: 10,
      compression: {
        compress_request: undefined,
        decompress_response: undefined,
      },
      auth: { username: "bob", password: "secret", type: "Credentials" },
      database: "analytics",
      clickhouse_settings: {},
      log_writer: new LogWriter(
        new DefaultLogger(),
        "Connection",
        ClickHouseLogLevel.WARN,
      ),
      log_level: ClickHouseLogLevel.WARN,
      keep_alive: { enabled: true },
      http_headers: {
        "X-ClickHouse-Auth": "secret_token",
      },
      application_id: "my_app",
    };

    const createConnectionStub = vi.spyOn(NodeConnectionFactory, "create");
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it("should parse URL parameters and create a valid connection", async () => {
      createClient({
        url:
          "https://bob:secret@my.host:8443/analytics?" +
          [
            // base config parameters
            "application=my_app",
            "request_timeout=42000",
            "http_header_X-ClickHouse-Auth=secret_token",
            // Node.js specific
            "keep_alive_idle_socket_ttl=1500",
          ].join("&"),
      });
      expect(createConnectionStub).toHaveBeenCalledWith({
        connection_params: {
          ...params,
          json: {
            parse: JSON.parse,
            stringify: JSON.stringify,
          },
        },
        tls: undefined,
        keep_alive: {
          enabled: true,
          idle_socket_ttl: 1500,
        },
        eagerly_destroy_stale_sockets: false,
        set_basic_auth_header: true,
        http_agent: undefined,
        capture_enhanced_stack_trace: false,
      } satisfies CreateConnectionParams);
      expect(createConnectionStub).toHaveBeenCalledTimes(1);
    });

    it("should parse pathname and db from the URL and create a valid connection", async () => {
      createClient({
        url:
          "https://bob:secret@my.host:8443/analytics?" +
          [
            // base config parameters
            "application=my_app",
            "pathname=my_proxy",
            "request_timeout=42000",
            "http_header_X-ClickHouse-Auth=secret_token",
            // Node.js specific
            "keep_alive_idle_socket_ttl=1500",
          ].join("&"),
      });
      expect(createConnectionStub).toHaveBeenCalledWith({
        connection_params: {
          ...params,
          url: new URL("https://my.host:8443/my_proxy"),
          json: {
            parse: JSON.parse,
            stringify: JSON.stringify,
          },
        },
        tls: undefined,
        keep_alive: {
          enabled: true,
          idle_socket_ttl: 1500,
        },
        eagerly_destroy_stale_sockets: false,
        set_basic_auth_header: true,
        http_agent: undefined,
        capture_enhanced_stack_trace: false,
      } satisfies CreateConnectionParams);
      expect(createConnectionStub).toHaveBeenCalledTimes(1);
    });

    it("should parse username and password with special characters", async () => {
      const username = "! $";
      const password = "(#%%@) ";
      const auth = `${encodeURIComponent(username)}:${encodeURIComponent(password)}`;
      createClient({
        url:
          `https://${auth}@my.host:8443/analytics?` +
          [
            // base config parameters
            "application=my_app",
            "pathname=my_proxy",
            "request_timeout=42000",
            "http_header_X-ClickHouse-Auth=secret_token",
            // Node.js specific
            "keep_alive_idle_socket_ttl=1500",
          ].join("&"),
      });
      expect(createConnectionStub).toHaveBeenCalledWith({
        connection_params: {
          ...params,
          url: new URL("https://my.host:8443/my_proxy"),
          auth: { username, password, type: "Credentials" },
          json: {
            parse: JSON.parse,
            stringify: JSON.stringify,
          },
        },
        tls: undefined,
        keep_alive: {
          enabled: true,
          idle_socket_ttl: 1500,
        },
        eagerly_destroy_stale_sockets: false,
        set_basic_auth_header: true,
        http_agent: undefined,
        capture_enhanced_stack_trace: false,
      } satisfies CreateConnectionParams);
      expect(createConnectionStub).toHaveBeenCalledTimes(1);
    });
  });

  it("closes the client when used with using statement", async (context) => {
    if (!isAwaitUsingStatementSupported()) {
      context.skip("using statement is not supported in this environment");
      return;
    }
    const client = createClient();
    let isClosed = false;
    vi.spyOn(client, "close").mockImplementation(async () => {
      // Simulate some delay in closing
      await sleep(0);
      isClosed = true;
    });

    // Wrap in eval to allow using statement syntax without
    // syntax error in older Node.js versions. Might want to
    // consider using a separate test file for this in the future.
    await eval(`
      (async (value) => {
          await using c = value;
          // do nothing, just testing the disposal at the end of the block
      })
    `)(client);

    expect(isClosed).toBe(true);
  });
});
