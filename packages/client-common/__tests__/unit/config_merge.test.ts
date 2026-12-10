import { describe, expect, it } from "vitest";
import type { BaseClickHouseClientConfigOptions } from "../../src/config";
import { mergeConfigs, prepareConfigWithURL } from "../../src/config";
import { ClickHouseLogLevel } from "../../src/logger";
import { TestLogger } from "../utils/test_logger";
import { createClient as createNodeClient } from "../../../client-node/src/index";
import { createClient as createWebClient } from "../../../client-web/src/index";

describe("URL configuration merge", () => {
  for (const [name, createClient] of [
    ["Node", createNodeClient],
    ["Web", createWebClient],
  ] as const) {
    it(`${name} preserves nested config objects when creating a client`, async () => {
      const defaults = {
        compression: { request: false, response: false },
        keep_alive: { enabled: true },
        clickhouse_settings: { async_insert: 0 },
        http_headers: { "X-Custom": "base" },
        log: { level: ClickHouseLogLevel.OFF, LoggerClass: TestLogger },
      } satisfies BaseClickHouseClientConfigOptions;
      const original = {
        compression: { request: false, response: false },
        keep_alive: { enabled: true },
        clickhouse_settings: { async_insert: 0 },
        http_headers: { "X-Custom": "base" },
        log: { level: ClickHouseLogLevel.OFF, LoggerClass: TestLogger },
      };
      const client = createClient({
        ...defaults,
        url:
          "http://localhost:8123?compression_request=true&keep_alive_enabled=false&" +
          "ch_async_insert=1&http_header_X-Custom=url&log_level=ERROR",
      });
      try {
        expect(defaults).toEqual(original);
      } finally {
        await client.close();
      }
    });

    it(`${name} accepts frozen nested defaults with URL overrides`, async () => {
      const client = createClient({
        url: "http://localhost:8123?keep_alive_enabled=false&http_header_X-Custom=url",
        keep_alive: Object.freeze({ enabled: true }),
        http_headers: Object.freeze({ "X-Custom": "base" }),
        log: { level: ClickHouseLogLevel.OFF, LoggerClass: TestLogger },
      });
      await client.close();
    });
  }

  it("does not carry the first client's URL settings into reused defaults", () => {
    const defaults = {
      clickhouse_settings: { async_insert: 0 },
    } satisfies BaseClickHouseClientConfigOptions;
    const first = prepareConfigWithURL(
      { ...defaults, url: "http://localhost:8123?ch_async_insert=1" },
      new TestLogger(),
      null,
    );
    const second = prepareConfigWithURL(
      { ...defaults, url: "http://localhost:8123" },
      new TestLogger(),
      null,
    );
    expect(first.clickhouse_settings).toEqual({ async_insert: "1" });
    expect(second.clickhouse_settings).toEqual({ async_insert: 0 });
    expect(defaults.clickhouse_settings).toEqual({ async_insert: 0 });
  });

  it("keeps URL precedence and siblings without changing either input", () => {
    const base = { compression: { request: true, response: false } };
    const fromURL = { compression: { request: false } };
    const result = mergeConfigs(base, fromURL, new TestLogger());
    expect(result.compression).toEqual({ request: false, response: false });
    expect(base).toEqual({ compression: { request: true, response: false } });
    expect(fromURL).toEqual({ compression: { request: false } });
  });

  it("preserves the untouched logger class and value objects", () => {
    const jsonHandling = { parse: JSON.parse, stringify: JSON.stringify };
    const config = {
      log: { level: ClickHouseLogLevel.OFF, LoggerClass: TestLogger },
      json: jsonHandling,
    };
    const result = mergeConfigs(config, {}, new TestLogger());
    expect(result.log?.LoggerClass).toBe(TestLogger);
    expect(result.json).toBe(jsonHandling);
    expect(config.log).toEqual({
      level: ClickHouseLogLevel.OFF,
      LoggerClass: TestLogger,
    });
  });

  it("merges new nested keys without changing defaults", () => {
    const base = {
      clickhouse_settings: { async_insert: 1 },
    } satisfies BaseClickHouseClientConfigOptions;
    const result = mergeConfigs(
      base,
      { clickhouse_settings: { wait_for_async_insert: 0 } },
      new TestLogger(),
    );
    expect(result.clickhouse_settings).toEqual({
      async_insert: 1,
      wait_for_async_insert: 0,
    });
    expect(base.clickhouse_settings).toEqual({ async_insert: 1 });
  });
});
