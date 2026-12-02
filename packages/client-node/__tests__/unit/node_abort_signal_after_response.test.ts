import { describe, it, expect, afterEach, vi } from "vitest";
import * as http from "http";
import type { AddressInfo } from "net";
import type Stream from "stream";
import type { ClickHouseClient } from "@clickhouse/client-common";
import { ClickHouseLogLevel } from "@clickhouse/client-common";
import { createClient } from "../../src";

// `abort_signal` must cancel the request while the caller reads the response
// of `query()` or `exec()`, not only until the response headers arrive.
describe("[Node.js] abort_signal after the response headers arrived", () => {
  let server: http.Server | undefined;
  let client: ClickHouseClient<Stream.Readable> | undefined;

  afterEach(async () => {
    await client?.close();
    client = undefined;
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
  });

  async function startServer(
    mode: "endless" | "finite",
  ): Promise<{ url: string; responseClosed: Promise<void> }> {
    let onClosed!: () => void;
    const responseClosed = new Promise<void>((resolve) => (onClosed = resolve));
    server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "text/tab-separated-values" });
        if (mode === "finite") {
          res.end("1\n2\n3\n");
          return;
        }
        const timer = setInterval(() => res.write("1\n".repeat(1000)), 5);
        res.on("close", () => {
          clearInterval(timer);
          onClosed();
        });
      });
    });
    await new Promise<void>((resolve) =>
      server!.listen(0, "127.0.0.1", resolve),
    );
    const { port } = server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${port}`, responseClosed };
  }

  function spyOnAbortListeners(signal: AbortSignal) {
    const add = vi.spyOn(signal, "addEventListener");
    const remove = vi.spyOn(signal, "removeEventListener");
    return {
      added: () => add.mock.calls.filter(([type]) => type === "abort").length,
      removed: () =>
        remove.mock.calls.filter(([type]) => type === "abort").length,
    };
  }

  it("rejects ResultSet.stream() and closes the response when aborted after query() resolved", async () => {
    const { url, responseClosed } = await startServer("endless");
    client = createClient({ url });
    const controller = new AbortController();
    const rs = await client.query({
      query: "SELECT 1",
      format: "TabSeparated",
      abort_signal: controller.signal,
    });

    let batches = 0;
    const reading = (async () => {
      for await (const _rows of rs.stream()) {
        batches++;
        if (batches === 3) {
          controller.abort();
        }
      }
    })();

    await expect(reading).rejects.toThrow();
    // the server sees the closed connection
    await responseClosed;
    expect(batches).toBeLessThan(1000);
  });

  it("rejects ResultSet.text() when aborted after query() resolved", async () => {
    const { url, responseClosed } = await startServer("endless");
    client = createClient({ url });
    const controller = new AbortController();
    const rs = await client.query({
      query: "SELECT 1",
      format: "TabSeparated",
      abort_signal: controller.signal,
    });
    const text = rs.text();
    setTimeout(() => controller.abort(), 50);
    await expect(text).rejects.toThrow();
    await responseClosed;
  });

  it("destroys the exec() stream when aborted after exec() resolved", async () => {
    const { url, responseClosed } = await startServer("endless");
    client = createClient({ url });
    const controller = new AbortController();
    const { stream } = await client.exec({
      query: "SELECT 1 FORMAT TabSeparated",
      abort_signal: controller.signal,
    });

    let chunks = 0;
    const reading = (async () => {
      for await (const _chunk of stream) {
        chunks++;
        if (chunks === 3) {
          controller.abort();
        }
      }
    })();

    await expect(reading).rejects.toThrow();
    await responseClosed;
    expect(stream.destroyed).toBe(true);
  });

  it("removes the abort listener after the response was read in full (query)", async () => {
    const { url } = await startServer("finite");
    client = createClient({ url });
    const controller = new AbortController();
    const listeners = spyOnAbortListeners(controller.signal);
    const rs = await client.query({
      query: "SELECT 1",
      format: "TabSeparated",
      abort_signal: controller.signal,
    });
    expect(listeners.added()).toBe(1);
    // the listener stays while the response is not consumed
    expect(listeners.removed()).toBe(0);
    expect(await rs.text()).toBe("1\n2\n3\n");
    await vi.waitFor(() => expect(listeners.removed()).toBe(1));
  });

  it("removes the abort listener after the response was read in full (exec)", async () => {
    const { url } = await startServer("finite");
    client = createClient({ url });
    const controller = new AbortController();
    const listeners = spyOnAbortListeners(controller.signal);
    const { stream } = await client.exec({
      query: "SELECT 1 FORMAT TabSeparated",
      abort_signal: controller.signal,
    });
    expect(listeners.removed()).toBe(0);
    stream.resume();
    await new Promise((resolve) => stream.once("close", resolve));
    await vi.waitFor(() => expect(listeners.removed()).toBe(1));
  });

  it("removes the abort listener after the caller closes the result set", async () => {
    const { url, responseClosed } = await startServer("endless");
    client = createClient({ url });
    const controller = new AbortController();
    const listeners = spyOnAbortListeners(controller.signal);
    const rs = await client.query({
      query: "SELECT 1",
      format: "TabSeparated",
      abort_signal: controller.signal,
    });
    expect(listeners.removed()).toBe(0);
    rs.close();
    await responseClosed;
    await vi.waitFor(() => expect(listeners.removed()).toBe(1));
  });

  it("removes the abort listener after command()", async () => {
    const { url } = await startServer("finite");
    client = createClient({ url });
    const controller = new AbortController();
    const listeners = spyOnAbortListeners(controller.signal);
    await client.command({
      query: "SELECT 1",
      abort_signal: controller.signal,
    });
    expect(listeners.added()).toBe(1);
    await vi.waitFor(() => expect(listeners.removed()).toBe(1));
  });

  it("removes the abort listener when the request fails", async () => {
    const { url } = await startServer("finite");
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
    client = createClient({ url, log: { level: ClickHouseLogLevel.OFF } });
    const controller = new AbortController();
    const listeners = spyOnAbortListeners(controller.signal);
    await expect(
      client.query({
        query: "SELECT 1",
        format: "TabSeparated",
        abort_signal: controller.signal,
      }),
    ).rejects.toThrow();
    expect(listeners.added()).toBe(1);
    expect(listeners.removed()).toBe(1);
  });
});
