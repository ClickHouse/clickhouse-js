import { describe, expect, it, vi } from "vitest";
import { createClient } from "../../src";

// Regression coverage: every in-flight request that shares one abort signal
// must observe the abort. Assigning `abort_signal.onabort` per request used
// to replace the handler of earlier in-flight requests, so aborting the
// shared signal cancelled only the newest request.
describe("shared abort signal", () => {
  it("cancels every in-flight ping that shares one signal", async () => {
    const controller = new AbortController();
    const signals: AbortSignal[] = [];
    const fetchStub = vi.fn<typeof fetch>(async (_url, init) => {
      const signal = init?.signal;
      if (!signal) {
        throw new Error("fetch called without a signal");
      }
      signals.push(signal);
      await new Promise<void>((_resolve, reject) => {
        const onAbort = (): void =>
          reject(new DOMException("The user aborted a request.", "AbortError"));
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener("abort", onAbort, { once: true });
        }
      });
      return new Response("Ok.");
    });
    const client = createClient({ fetch: fetchStub });

    const first = client.ping({
      select: true,
      abort_signal: controller.signal,
    });
    const second = client.ping({
      select: true,
      abort_signal: controller.signal,
    });
    await vi.waitFor(() => expect(signals).toHaveLength(2));

    controller.abort();

    await expect(first).resolves.toMatchObject({
      success: false,
      error: { message: "The user aborted a request." },
    });
    await expect(second).resolves.toMatchObject({
      success: false,
      error: { message: "The user aborted a request." },
    });
    await client.close();
  });

  it("cancels a streamed response body while it is being read", async () => {
    const controller = new AbortController();
    const encoder = new TextEncoder();
    const client = createClient({
      fetch: async (_url, init) => {
        const signal = init?.signal;
        const body = new ReadableStream<Uint8Array>({
          start(streamController) {
            streamController.enqueue(encoder.encode("1\n"));
            const onAbort = (): void =>
              streamController.error(
                new DOMException("The user aborted a request.", "AbortError"),
              );
            if (signal?.aborted) {
              onAbort();
            } else {
              signal?.addEventListener("abort", onAbort, { once: true });
            }
            // The second chunk is never produced on its own: the pending
            // read keeps the stream open until the reader aborts.
          },
          pull() {
            // Intentionally empty: keeps the next read pending.
          },
        });
        return new Response(body, {
          headers: { "content-type": "text/plain" },
        });
      },
    });

    const resultSet = await client.query({
      query: "SELECT number",
      format: "CSV",
      abort_signal: controller.signal,
    });
    const reader = resultSet.stream().getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);

    controller.abort();

    await expect(reader.read()).rejects.toThrow(/aborted/i);
    await client.close();
  });
});
