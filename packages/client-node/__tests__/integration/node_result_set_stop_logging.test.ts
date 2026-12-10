import { describe, expect, it, vi } from "vitest";
import {
  ClickHouseLogLevel,
  type ErrorLogParams,
  type Logger,
  type LogParams,
} from "@clickhouse/client-common";
import { createTestClient } from "@test/utils/client";
import type { Readable } from "stream";

describe("[Node.js] caller-requested result stops", () => {
  it.each([
    { compression: false, stop: "destroy" },
    { compression: true, stop: "destroy" },
    { compression: true, stop: "close" },
  ])(
    "does not log an error for $stop with compression=$compression",
    async ({ compression, stop }) => {
      const errors: ErrorLogParams[] = [];
      const warnings: LogParams[] = [];
      class CapturingLogger implements Logger {
        trace(_params: LogParams) {}
        debug(_params: LogParams) {}
        info(_params: LogParams) {}
        warn(params: LogParams) {
          warnings.push(params);
        }
        error(params: ErrorLogParams) {
          errors.push(params);
        }
      }
      const client = createTestClient<Readable>({
        compression: { response: compression },
        log: { level: ClickHouseLogLevel.WARN, LoggerClass: CapturingLogger },
      });
      try {
        const result = await client.query({
          query: "SELECT number FROM numbers(3000000000)",
          format: "JSONEachRow",
        });
        const rows = result.stream();
        rows.on("error", () => {});
        await new Promise<void>((resolve) => {
          rows.once("close", resolve);
          rows.once("data", () => {
            if (stop === "destroy") rows.destroy();
            else result.close();
          });
        });
        await vi.waitFor(() => {
          expect(
            warnings.some(({ message }) =>
              message.includes(
                "socket was closed or ended before the response was fully read",
              ),
            ),
          ).toBe(true);
        });
        expect(errors).toEqual([]);
      } finally {
        await client.close();
      }
    },
  );
});
