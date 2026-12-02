import { describe, it, expect, vi } from "vitest";
import type { Row } from "@clickhouse/client-common";
import { guid } from "@test/utils";
import { ResultSet } from "../../src";
import { isAwaitUsingStatementSupported } from "../utils/feature_detection";
import { sleep } from "../utils/sleep";

describe("[Web] ResultSet", () => {
  const expectedText = `{"foo":"bar"}\n{"qaz":"qux"}\n`;
  const expectedJson = [{ foo: "bar" }, { qaz: "qux" }];

  const errMsg = "Stream has been already consumed";
  const err = expect.objectContaining({
    message: expect.stringContaining(errMsg),
  });

  it("should consume the response as text only once", async () => {
    const rs = makeResultSet();

    expect(await rs.text()).toEqual(expectedText);
    await expect(rs.text()).rejects.toMatchObject(err);
    await expect(rs.json()).rejects.toMatchObject(err);
  });

  it("should consume the response as JSON only once", async () => {
    const rs = makeResultSet();

    expect(await rs.json()).toEqual(expectedJson);
    await expect(rs.json()).rejects.toMatchObject(err);
    await expect(rs.text()).rejects.toMatchObject(err);
  });

  it.each(["text", "json"] as const)(
    "can dispose the result after reading it with %s()",
    async (read) => {
      const rs = makeResultSet();
      await rs[read]();

      await expect(rs[Symbol.asyncDispose]()).resolves.toBeUndefined();
      await expect(rs.close()).resolves.toBeUndefined();
      await expect(rs.text()).rejects.toMatchObject(err);
    },
  );

  it("can dispose a non-streaming JSON result and still enforces one read", async () => {
    const body = new Response('{"data":[{"n":1}],"rows":1}').body;
    if (body === null) throw new Error("Expected a response body");
    const rs = new ResultSet(body, "JSON", guid());

    expect(await rs.json()).toEqual({ data: [{ n: 1 }], rows: 1 });
    await expect(rs.close()).resolves.toBeUndefined();
    await expect(rs.json()).rejects.toMatchObject(err);
  });

  it("cancels the response when a caller closes a result with a locked reader", async () => {
    const cancel = vi.fn<() => void>();
    const secondChunk = Promise.withResolvers<void>();
    const chunk = new TextEncoder().encode('{"foo":"bar"}\n');
    let pulled = 0;
    const body = new ReadableStream(
      {
        pull(controller) {
          controller.enqueue(chunk);
          pulled += 1;
          if (pulled === 2) {
            secondChunk.resolve();
          }
          if (pulled === 3) {
            controller.close();
          }
        },
        cancel,
      },
      { highWaterMark: 0 },
    );
    const rs = new ResultSet(body, "JSONEachRow", guid());
    const reader = rs.stream().getReader();
    expect((await reader.read()).value?.map((row) => row.json())).toEqual([
      { foo: "bar" },
    ]);
    // Leave the second chunk waiting inside the transform for a reader.
    await secondChunk.promise;

    await Promise.all([rs.close(), rs[Symbol.asyncDispose]()]);

    expect(cancel).toHaveBeenCalledTimes(1);
    await expect(reader.read()).rejects.toMatchObject({ name: "AbortError" });
    expect(body.locked).toBe(false);
  }, 5_000);

  it("cancels a pending text read without returning a partial result", async () => {
    const cancel = vi.fn<() => void>();
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("partial"));
      },
      cancel,
    });
    const rs = new ResultSet(body, "CSV", guid());
    const read = rs.text().catch((error: unknown) => error);

    await rs.close();

    expect(await read).toMatchObject({ name: "AbortError" });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
  });

  it("cancels an unread result exactly once even if closed concurrently", async () => {
    const cancel = vi.fn<() => void>();
    const rs = new ResultSet(
      new ReadableStream({ cancel }),
      "JSONEachRow",
      guid(),
    );

    await Promise.all([rs.close(), rs[Symbol.asyncDispose]()]);
    await rs.close();

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(() => rs.stream()).toThrow(errMsg);
  });

  it.each(["close", "dispose"] as const)(
    "records a fresh response's real cancellation failure without rejecting %s",
    async (method) => {
      const cancelError = new Error("body cancellation failed");
      const cancel = vi
        .fn<() => Promise<void>>()
        .mockRejectedValue(cancelError);
      const span = makeSpan();
      const rs = new ResultSet(
        new ReadableStream({ cancel }),
        "JSONEachRow",
        guid(),
        undefined,
        undefined,
        span,
      );

      const firstClose =
        method === "close" ? rs.close() : rs[Symbol.asyncDispose]();
      await expect(firstClose).resolves.toBeUndefined();
      await expect(rs.close()).resolves.toBeUndefined();

      expect(cancel).toHaveBeenCalledTimes(1);
      expect(span.recordException).toHaveBeenCalledExactlyOnceWith(cancelError);
      expect(span.end).toHaveBeenCalledTimes(1);
    },
  );

  it("can dispose after a failed read without replacing or recording the error twice", async () => {
    const readError = new Error("response interrupted");
    const body = new ReadableStream({
      start(controller) {
        controller.error(readError);
      },
    });
    const span = makeSpan();
    const rs = new ResultSet(body, "CSV", guid(), undefined, undefined, span);

    await expect(rs.text()).rejects.toBe(readError);
    await expect(rs.close()).resolves.toBeUndefined();
    await expect(rs[Symbol.asyncDispose]()).resolves.toBeUndefined();

    expect(span.recordException).toHaveBeenCalledExactlyOnceWith(readError);
    expect(span.end).toHaveBeenCalledTimes(1);
  });

  it("records a real cancellation failure after an interrupted text read", async () => {
    const cancelError = new Error("body cancellation failed");
    const cancellation = Promise.withResolvers<void>();
    const body = new ReadableStream({ cancel: () => cancellation.promise });
    const span = makeSpan();
    const rs = new ResultSet(body, "CSV", guid(), undefined, undefined, span);
    const read = rs.text().catch((error: unknown) => error);
    const closing = rs.close().catch((error: unknown) => error);

    await expect(Promise.race([read, closing])).resolves.toMatchObject({
      name: "AbortError",
    });
    cancellation.reject(cancelError);
    await expect(closing).resolves.toBeUndefined();

    expect(span.recordException).toHaveBeenCalledExactlyOnceWith(cancelError);
    expect(span.end).toHaveBeenCalledTimes(1);
  });

  it("preserves the block error when await using disposes a result", async ({
    skip,
  }) => {
    if (!isAwaitUsingStatementSupported()) {
      skip("using statement is not supported in this environment");
      return;
    }
    const result = makeResultSet();
    const blockError = new Error("error in the using block");
    const readAndThrow = eval(`
      (async (result, blockError) => {
        await using rs = result;
        await rs.json();
        throw blockError;
      })
    `);

    await expect(readAndThrow(result, blockError)).rejects.toBe(blockError);
  });

  it("should consume the response as a stream of Row instances", async () => {
    const rs = makeResultSet();
    const stream = rs.stream();

    const result: unknown[] = [];
    const reader = stream.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      value.forEach((row) => {
        result.push(row.json());
      });
    }

    expect(result).toEqual(expectedJson);
    expect(() => rs.stream()).toThrow(new Error(errMsg));
    await expect(rs.json()).rejects.toMatchObject(err);
    await expect(rs.text()).rejects.toMatchObject(err);
  });

  it("should be able to call Row.text and Row.json multiple times", async () => {
    const rs = new ResultSet(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"foo":"bar"}\n'));
          controller.close();
        },
      }),
      "JSONEachRow",
      guid(),
    );

    const allRows: Row[] = [];
    const reader = rs.stream().getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      allRows.push(...value);
    }
    expect(allRows.length).toEqual(1);

    const [row] = allRows;
    expect(row.text).toEqual('{"foo":"bar"}');
    expect(row.text).toEqual('{"foo":"bar"}');
    expect(row.json()).toEqual({ foo: "bar" });
    expect(row.json()).toEqual({ foo: "bar" });
  });

  it("closes the ResultSet when used with using statement", async ({
    skip,
  }) => {
    if (!isAwaitUsingStatementSupported()) {
      skip("using statement is not supported in this environment");
      return;
    }
    const rs = makeResultSet();
    let isClosed = false;
    vi.spyOn(rs, "close").mockImplementation(async () => {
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
    `)(rs);

    expect(isClosed).toBeTruthy();
  });

  function makeResultSet() {
    return new ResultSet(
      new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode('{"foo":"bar"}\n'));
          controller.enqueue(encoder.encode('{"qaz":"qux"}\n'));
          controller.close();
        },
      }),
      "JSONEachRow",
      guid(),
    );
  }

  function makeSpan() {
    return {
      setAttributes: vi.fn(),
      setStatus: vi.fn(),
      recordException: vi.fn(),
      end: vi.fn(),
    };
  }
});
