import { describe, it, expect, beforeEach, vi } from "vitest";

import type {
  BaseClickHouseClientConfigOptions,
  ConnectionParams,
} from "@clickhouse/client-common";
import { ClickHouseLogLevel, LogWriter } from "@clickhouse/client-common";
import { TestLogger } from "../../../client-common/__tests__/utils/test_logger";
import { Buffer } from "buffer";
import http from "http";
import https from "https";
import Zlib from "zlib";
import type { NodeClickHouseClientConfigOptions } from "../../src/config";
import { NodeConfigImpl } from "../../src/config";
import {
  type CreateConnectionParams,
  type NodeBaseConnection,
  NodeConnectionFactory,
} from "../../src/connection";

describe("[Node.js] Config implementation details", () => {
  describe("HandleImplSpecificURLParams", () => {
    it("should handle known URL params", async () => {
      const url = new URL(
        "http://localhost:8123/?" +
          ["keep_alive_idle_socket_ttl=2500"].join("&"),
      );
      const config: BaseClickHouseClientConfigOptions = {
        keep_alive: {
          enabled: false,
        },
      };
      const res = NodeConfigImpl.handle_specific_url_params(config, url);
      expect(res.config).toEqual({
        keep_alive: {
          enabled: false, // kept the value from the initial config
          idle_socket_ttl: 2500,
        },
      } as unknown as BaseClickHouseClientConfigOptions);
      expect([...res.unknown_params]).toEqual([]);
      expect([...res.handled_params]).toEqual(["keep_alive_idle_socket_ttl"]);
    });

    it("should indicate that one of the URL parameters is unknown without throwing an error", async () => {
      const url = new URL("http://localhost:8123?unknown_param=true");
      const config: BaseClickHouseClientConfigOptions = {
        username: "alice",
      };
      const res = NodeConfigImpl.handle_specific_url_params(config, url);
      expect(res.config).toEqual({ username: "alice" });
      expect([...res.unknown_params]).toEqual(["unknown_param"]);
      expect([...res.handled_params]).toEqual([]);
    });

    it("should do nothing if there are no parameters to parse", async () => {
      const url = new URL("http://localhost:8123");
      const config: BaseClickHouseClientConfigOptions = {
        application: "my_app",
      };
      const res = NodeConfigImpl.handle_specific_url_params(config, url);
      expect(res.config).toEqual({
        application: "my_app",
      } as unknown as BaseClickHouseClientConfigOptions);
      expect([...res.unknown_params]).toEqual([]);
      expect([...res.handled_params]).toEqual([]);
    });
  });

  describe("MakeConnection", () => {
    const params: ConnectionParams = {
      url: new URL("http://localhost:8123"),
      request_timeout: 1000,
      max_open_connections: 10,
      compression: {
        compress_request: { codec: "gzip" },
        decompress_response: { codec: "gzip" },
      },
      auth: {
        username: "alice",
        password: "qwerty",
        type: "Credentials",
      },
      database: "default",
      clickhouse_settings: {},
      log_writer: new LogWriter(
        new TestLogger(),
        "MakeConnectionTest",
        ClickHouseLogLevel.OFF,
      ),
      log_level: ClickHouseLogLevel.OFF,
      keep_alive: { enabled: false },
    };

    const fakeConnection = { test: true } as unknown as NodeBaseConnection;
    const createConnectionStub = vi
      .spyOn(NodeConnectionFactory, "create")
      .mockReturnValue(fakeConnection);
    beforeEach(() => {
      vi.clearAllMocks();
    });

    describe("compression codec guard", () => {
      function withMissingZlibFn(
        name: "createZstdCompress" | "createZstdDecompress",
        fn: () => void,
      ) {
        const descriptor = Object.getOwnPropertyDescriptor(Zlib, name);
        Object.defineProperty(Zlib, name, {
          value: undefined,
          configurable: true,
          writable: true,
        });
        try {
          fn();
        } finally {
          if (descriptor) {
            Object.defineProperty(Zlib, name, descriptor);
          } else {
            delete (Zlib as unknown as Record<string, unknown>)[name];
          }
        }
      }

      const nodeConfig: NodeClickHouseClientConfigOptions = {
        url: new URL("http://localhost:8123"),
      };

      it("throws when zstd request compression is unsupported by the runtime", () => {
        withMissingZlibFn("createZstdCompress", () => {
          expect(() =>
            NodeConfigImpl.make_connection(nodeConfig as any, {
              ...params,
              compression: {
                compress_request: { codec: "zstd" },
                decompress_response: undefined,
              },
            }),
          ).toThrow(/zstd compression is not supported/);
        });
      });

      it("throws when zstd response decompression is unsupported by the runtime", () => {
        withMissingZlibFn("createZstdDecompress", () => {
          expect(() =>
            NodeConfigImpl.make_connection(nodeConfig as any, {
              ...params,
              compression: {
                compress_request: undefined,
                decompress_response: { codec: "zstd" },
              },
            }),
          ).toThrow(/zstd compression is not supported/);
        });
      });

      it("does not throw for gzip / boolean compression", () => {
        expect(() =>
          NodeConfigImpl.make_connection(nodeConfig as any, {
            ...params,
            compression: {
              compress_request: { codec: "gzip" },
              decompress_response: { codec: "gzip" },
            },
          }),
        ).not.toThrow();
      });

      it("throws for an unknown codec", () => {
        expect(() =>
          NodeConfigImpl.make_connection(nodeConfig as any, {
            ...params,
            compression: {
              compress_request: { codec: "lz4" } as any,
              decompress_response: undefined,
            },
          }),
        ).toThrow(/Unknown request compression codec/);
      });

      it("does not throw for br compression", () => {
        expect(() =>
          NodeConfigImpl.make_connection(nodeConfig as any, {
            ...params,
            compression: {
              compress_request: { codec: "br" },
              decompress_response: { codec: "br" },
            },
          }),
        ).not.toThrow();
      });
    });

    describe("tls cert and key check", () => {
      const ca_cert = Buffer.from("my_ca_cert");
      const cert = Buffer.from("my_cert");
      const key = Buffer.from("my_key");
      const httpsParams: ConnectionParams = {
        ...params,
        url: new URL("https://localhost:8443"),
      };

      it.each([
        {
          name: "tls.cert without tls.key",
          tls: { ca_cert, cert },
          error: "tls.cert is set but tls.key is not.",
        },
        {
          name: "tls.key without tls.cert",
          tls: { ca_cert, key },
          error: "tls.key is set but tls.cert is not.",
        },
        {
          name: "tls.cert with an undefined tls.key",
          tls: { ca_cert, cert, key: undefined },
          error: "tls.cert is set but tls.key is not.",
        },
        {
          name: "tls.key with an undefined tls.cert",
          tls: { ca_cert, cert: undefined, key },
          error: "tls.key is set but tls.cert is not.",
        },
      ])("throws on $name", ({ tls, error }) => {
        expect(() =>
          NodeConfigImpl.make_connection({ tls } as any, httpsParams),
        ).toThrow(error);
      });

      it.each([
        {
          name: "an http_agent",
          http_agent: new https.Agent(),
          connectionParams: httpsParams,
        },
        {
          name: "an http:// URL",
          http_agent: undefined,
          connectionParams: params,
        },
      ])(
        "does not throw with $name, as tls is not used",
        ({ http_agent, connectionParams }) => {
          const tls = { ca_cert, key };
          expect(() =>
            NodeConfigImpl.make_connection(
              { tls, http_agent } as any,
              connectionParams,
            ),
          ).not.toThrow();
        },
      );
    });

    it("should create a connection with default KeepAlive settings", async () => {
      const nodeConfig: NodeClickHouseClientConfigOptions = {
        url: new URL("http://localhost:8123"),
      };
      const res = NodeConfigImpl.make_connection(nodeConfig as any, params);
      expect(createConnectionStub).toHaveBeenCalledWith({
        connection_params: params,
        tls: undefined,
        keep_alive: {
          enabled: true,
          idle_socket_ttl: 2500,
        },
        http_agent: undefined,
        set_basic_auth_header: true,
        capture_enhanced_stack_trace: false,
        eagerly_destroy_stale_sockets: false,
      } satisfies CreateConnectionParams);
      expect(createConnectionStub).toHaveBeenCalledTimes(1);
      expect(res).toEqual(fakeConnection);
    });

    it("should create a connection with basic TLS", async () => {
      const nodeConfig: NodeClickHouseClientConfigOptions = {
        url: new URL("https://localhost:8123"),
        tls: {
          ca_cert: Buffer.from("my_ca_cert"),
        },
      };
      const res = NodeConfigImpl.make_connection(nodeConfig as any, params);
      expect(createConnectionStub).toHaveBeenCalledWith({
        connection_params: params,
        tls: {
          type: "Basic",
          ca_cert: Buffer.from("my_ca_cert"),
        },
        keep_alive: {
          enabled: true,
          idle_socket_ttl: 2500,
        },
        http_agent: undefined,
        set_basic_auth_header: true,
        capture_enhanced_stack_trace: false,
        eagerly_destroy_stale_sockets: false,
      } satisfies CreateConnectionParams);
      expect(createConnectionStub).toHaveBeenCalledTimes(1);
      expect(res).toEqual(fakeConnection);
    });

    it("should create a connection with mutual TLS", async () => {
      const nodeConfig: NodeClickHouseClientConfigOptions = {
        url: new URL("https://localhost:8123"),
        tls: {
          ca_cert: Buffer.from("my_ca_cert"),
          cert: Buffer.from("my_cert"),
          key: Buffer.from("my_key"),
        },
      };
      const res = NodeConfigImpl.make_connection(nodeConfig as any, params);
      expect(createConnectionStub).toHaveBeenCalledWith({
        connection_params: params,
        tls: {
          type: "Mutual",
          ca_cert: Buffer.from("my_ca_cert"),
          cert: Buffer.from("my_cert"),
          key: Buffer.from("my_key"),
        },
        keep_alive: {
          enabled: true,
          idle_socket_ttl: 2500,
        },
        http_agent: undefined,
        set_basic_auth_header: true,
        capture_enhanced_stack_trace: false,
        eagerly_destroy_stale_sockets: false,
      } satisfies CreateConnectionParams);
      expect(createConnectionStub).toHaveBeenCalledTimes(1);
      expect(res).toEqual(fakeConnection);
    });

    it("should create a connection with custom KeepAlive and TLS", async () => {
      const nodeConfig: NodeClickHouseClientConfigOptions = {
        url: new URL("https://localhost:8123"),
        keep_alive: {
          enabled: false,
          idle_socket_ttl: 42_000,
        },
        tls: {
          ca_cert: Buffer.from("my_ca_cert"),
        },
      };
      const res = NodeConfigImpl.make_connection(nodeConfig as any, params);
      expect(createConnectionStub).toHaveBeenCalledWith({
        connection_params: params,
        tls: {
          type: "Basic",
          ca_cert: Buffer.from("my_ca_cert"),
        },
        keep_alive: {
          enabled: false,
          idle_socket_ttl: 42_000,
        },
        http_agent: undefined,
        set_basic_auth_header: true,
        capture_enhanced_stack_trace: false,
        eagerly_destroy_stale_sockets: false,
      } satisfies CreateConnectionParams);
      expect(createConnectionStub).toHaveBeenCalledTimes(1);
      expect(res).toEqual(fakeConnection);
    });

    it("should create a connection with a custom agent and disabled auth header", async () => {
      const agent = new http.Agent({
        keepAlive: true,
        maxSockets: 2,
      });
      const nodeConfig: NodeClickHouseClientConfigOptions = {
        url: new URL("https://localhost:8123"),
        keep_alive: {
          enabled: true,
        },
        set_basic_auth_header: false,
        http_agent: agent,
      };
      const res = NodeConfigImpl.make_connection(nodeConfig as any, params);
      expect(createConnectionStub).toHaveBeenCalledWith({
        connection_params: params,
        tls: undefined,
        keep_alive: {
          enabled: true,
          idle_socket_ttl: 2500,
        },
        http_agent: agent,
        set_basic_auth_header: false,
        capture_enhanced_stack_trace: false,
        eagerly_destroy_stale_sockets: false,
      } satisfies CreateConnectionParams);
      expect(createConnectionStub).toHaveBeenCalledTimes(1);
      expect(res).toEqual(fakeConnection);
    });

    it("should create a connection with enhanced stack traces option", async () => {
      const nodeConfig: NodeClickHouseClientConfigOptions = {
        url: new URL("https://localhost:8123"),
        capture_enhanced_stack_trace: true,
      };
      const res = NodeConfigImpl.make_connection(nodeConfig as any, params);
      expect(createConnectionStub).toHaveBeenCalledWith({
        connection_params: params,
        tls: undefined,
        keep_alive: {
          enabled: true,
          idle_socket_ttl: 2500,
        },
        http_agent: undefined,
        set_basic_auth_header: true,
        capture_enhanced_stack_trace: true,
        eagerly_destroy_stale_sockets: false,
      } satisfies CreateConnectionParams);
      expect(createConnectionStub).toHaveBeenCalledTimes(1);
      expect(res).toEqual(fakeConnection);
    });

    it("should create a connection with eagerly_destroy_stale_sockets enabled", async () => {
      const nodeConfig: NodeClickHouseClientConfigOptions = {
        url: new URL("http://localhost:8123"),
        keep_alive: {
          eagerly_destroy_stale_sockets: true,
        },
      };
      const res = NodeConfigImpl.make_connection(nodeConfig as any, params);
      expect(createConnectionStub).toHaveBeenCalledWith({
        connection_params: params,
        tls: undefined,
        keep_alive: {
          enabled: true,
          idle_socket_ttl: 2500,
        },
        http_agent: undefined,
        set_basic_auth_header: true,
        capture_enhanced_stack_trace: false,
        eagerly_destroy_stale_sockets: true,
      } satisfies CreateConnectionParams);
      expect(createConnectionStub).toHaveBeenCalledTimes(1);
      expect(res).toEqual(fakeConnection);
    });

    it("should forward max_response_headers_size to the connection factory", async () => {
      const nodeConfig: NodeClickHouseClientConfigOptions = {
        url: new URL("http://localhost:8123"),
        max_response_headers_size: 64 * 1024,
      };
      const res = NodeConfigImpl.make_connection(nodeConfig as any, params);
      expect(createConnectionStub).toHaveBeenCalledWith({
        connection_params: params,
        tls: undefined,
        keep_alive: {
          enabled: true,
          idle_socket_ttl: 2500,
        },
        http_agent: undefined,
        set_basic_auth_header: true,
        capture_enhanced_stack_trace: false,
        eagerly_destroy_stale_sockets: false,
        max_response_headers_size: 64 * 1024,
      } satisfies CreateConnectionParams);
      expect(createConnectionStub).toHaveBeenCalledTimes(1);
      expect(res).toEqual(fakeConnection);
    });
  });
});
