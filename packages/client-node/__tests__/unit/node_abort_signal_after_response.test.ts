import { describe, it, expect, afterEach, vi } from "vitest";
import * as http from "http";
import * as zlib from "zlib";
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
      const closing = server;
      server = undefined;
      await new Promise<void>((resolve) => closing.close(() => resolve()));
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
    const listening = server;
    await new Promise<void>((resolve) =>
      listening.listen(0, "127.0.0.1", resolve),
    );
    // SAFETY: listen() has completed above, so address() is an AddressInfo
    // (it is a string only for pipes and unix sockets)
    const { port } = listening.address() as AddressInfo;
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
    // SAFETY: startServer() above assigned `server`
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
  describe("response fully received but not consumed", () => {
    async function queryAndAbort() {
      const { url } = await startServer("finite");
      client = createClient({ url });
      const controller = new AbortController();
      const rs = await client.query({
        query: "SELECT 1",
        format: "JSONEachRow",
        abort_signal: controller.signal,
      });
      // let the whole response arrive and get buffered
      await new Promise((resolve) => setTimeout(resolve, 100));
      controller.abort();
      return rs;
    }

    it("rejects ResultSet.text() instead of resolving with an empty string", async () => {
      const rs = await queryAndAbort();
      await expect(rs.text()).rejects.toMatchObject({ name: "AbortError" });
    });

    it("rejects ResultSet.json() instead of resolving with no rows", async () => {
      const rs = await queryAndAbort();
      await expect(rs.json()).rejects.toMatchObject({ name: "AbortError" });
    });

    it("rejects ResultSet.stream() instead of yielding no rows", async () => {
      const rs = await queryAndAbort();
      const reading = (async () => {
        for await (const _rows of rs.stream()) {
          // consume
        }
      })();
      await expect(reading).rejects.toMatchObject({ name: "AbortError" });
    });

    it("rejects the exec() stream instead of ending it normally", async () => {
      const { url } = await startServer("finite");
      client = createClient({ url });
      const controller = new AbortController();
      const { stream } = await client.exec({
        query: "SELECT 1 FORMAT JSONEachRow",
        abort_signal: controller.signal,
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      controller.abort();
      const reading = (async () => {
        for await (const _chunk of stream) {
          // consume
        }
      })();
      await expect(reading).rejects.toMatchObject({ name: "AbortError" });
    });

    it("still returns all the rows when not aborted", async () => {
      const { url } = await startServer("finite");
      client = createClient({ url });
      const controller = new AbortController();
      const rs = await client.query({
        query: "SELECT 1",
        format: "TabSeparated",
        abort_signal: controller.signal,
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(await rs.text()).toBe("1\n2\n3\n");
    });
  });

  it("does not touch the timeout of another request that reuses the socket of an unread compressed response", async () => {
    let requests = 0;
    server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        requests++;
        if (requests > 1) {
          // the second request never gets a response
          return;
        }
        res.writeHead(200, {
          "Content-Type": "text/tab-separated-values",
          "Content-Encoding": "gzip",
        });
        res.end(zlib.gzipSync("1\n2\n3\n"));
      });
    });
    const listening = server;
    await new Promise<void>((resolve) =>
      listening.listen(0, "127.0.0.1", resolve),
    );
    // SAFETY: listen() has completed above, so address() is an AddressInfo
    const { port } = listening.address() as AddressInfo;
    client = createClient({
      url: `http://127.0.0.1:${port}`,
      max_open_connections: 1,
      request_timeout: 300,
      compression: { response: true },
      log: { level: ClickHouseLogLevel.OFF },
    });

    const controller = new AbortController();
    const first = await client.query({
      query: "SELECT 1",
      format: "TabSeparated",
      abort_signal: controller.signal,
    });
    // the first response is complete and its socket is back in the pool
    await new Promise((resolve) => setTimeout(resolve, 100));

    const second = client.query({ query: "SELECT 2", format: "TabSeparated" });
    const secondResult = second.then(
      () => "resolved",
      (err: Error) => err.message,
    );
    await vi.waitFor(() => expect(requests).toBe(2));

    // aborting the unread first result must not reset the second request's timeout
    controller.abort();
    await expect(first.text()).rejects.toMatchObject({ name: "AbortError" });
    expect(await secondResult).toMatch(/timeout/i);
  });
});
