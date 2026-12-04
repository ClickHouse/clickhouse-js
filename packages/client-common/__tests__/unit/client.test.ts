import { vi, describe, it, expect } from "vitest";
import { sleep } from "../utils/sleep";
import { ClickHouseClient } from "../../src/client";
import { createSimpleTestClient } from "../utils/simple_client";

function isAwaitUsingStatementSupported(): boolean {
  try {
    eval(`
      (async () => {
          await using c = null;
      })
    `);
    return true;
  } catch {
    return false;
  }
}

function mockImpl(): any {
  return {
    make_connection: () => {
      return {} as any;
    },
    values_encoder: () => {
      return {} as any;
    },
  };
}

describe("client", () => {
  it.each([
    {
      urlSession: "",
      configSession: undefined,
      requestSession: undefined,
      expected: undefined,
    },
    {
      urlSession: "",
      configSession: "config",
      requestSession: undefined,
      expected: "config",
    },
    {
      urlSession: "?session_id=url%2Bvalue",
      configSession: undefined,
      requestSession: undefined,
      expected: "url+value",
    },
    {
      urlSession: "?session_id=url",
      configSession: "config",
      requestSession: undefined,
      expected: "url",
    },
    {
      urlSession: "?session_id=url",
      configSession: "config",
      requestSession: "request",
      expected: "request",
    },
  ])(
    "uses session $expected with URL $urlSession, config $configSession, and request $requestSession",
    async ({ urlSession, configSession, requestSession, expected }) => {
      const command = vi.fn().mockResolvedValue({
        query_id: "query",
        response_headers: {},
      });
      const client = new ClickHouseClient({
        url: "http://localhost/" + urlSession,
        session_id: configSession,
        impl: {
          ...mockImpl(),
          make_connection: () => ({ command }),
        },
      });

      await client.command({ query: "SELECT 1", session_id: requestSession });

      expect(command).toHaveBeenCalledWith(
        expect.objectContaining({ session_id: expected }),
      );
    },
  );

  it("createSimpleTestClient creates a client without requiring ClickHouse", async () => {
    // Imported from the side-effect-free `simple_client` module, so it does not
    // register the shared `beforeAll` test-env init and needs no ClickHouse.
    const client = createSimpleTestClient();
    expect(client).toBeDefined();
    await client.close();
  });

  it.skipIf(!isAwaitUsingStatementSupported())(
    "closes the client when used with using statement",
    async () => {
      const client = new ClickHouseClient({
        url: "http://localhost",
        impl: mockImpl(),
      });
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

      expect(isClosed).toBeTruthy();
    },
  );
});
