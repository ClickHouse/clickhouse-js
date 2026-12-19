import { describe, it, expect, afterEach } from "vitest";
import { once } from "node:events";
import * as fs from "node:fs";
import type { AddressInfo } from "node:net";
import Tls from "node:tls";
import { createClient, type ClickHouseClient } from "../../src";

// The same cases as client-node/__tests__/unit/node_post_quantum_tls.test.ts,
// for the TLS connection of the native protocol (`tcps://`). The test server
// speaks only TLS, not the native protocol: a case passes when the TLS
// handshake completes. The ping then fails, because the server sends no Hello.
const certsPath = "packages/client-node/__tests__/fixtures";
const cert = fs.readFileSync(`${certsPath}/localhost.crt`);
const key = fs.readFileSync(`${certsPath}/localhost.key`);

// The client does not set the TLS groups: it offers the default groups of the
// OpenSSL that Node.js links. OpenSSL 3.5 is the first release that supports
// the hybrid post-quantum group X25519MLKEM768 (Node.js 22.20+ and 24.5+).
// Bun links BoringSSL and reports the fixed OpenSSL version 1.1.0, so this
// check also skips the hybrid cases on Bun.
function isMLKEMSupported(): boolean {
  const [major = 0, minor = 0] = (process.versions.openssl ?? "")
    .split(".")
    .map((part) => parseInt(part, 10));
  return major > 3 || (major === 3 && minor >= 5);
}

describe("[Native] TLS 1.3 key exchange", () => {
  let server: Tls.Server | undefined;
  let client: ClickHouseClient | undefined;

  afterEach(async () => {
    const c = client;
    const s = server;
    client = undefined;
    server = undefined;
    try {
      await c?.close();
    } finally {
      if (s !== undefined) {
        await new Promise<void>((resolve, reject) =>
          s.close((err) => (err ? reject(err) : resolve())),
        );
      }
    }
  });

  // The server accepts only TLS 1.3 and the given group, so that the
  // handshake completes only if the client offers this group. It closes each
  // connection after the handshake.
  async function startServer(ecdhCurve: string): Promise<Tls.Server> {
    const s = Tls.createServer(
      {
        cert,
        key,
        minVersion: "TLSv1.3",
        maxVersion: "TLSv1.3",
        ecdhCurve,
      },
      (socket) => socket.destroy(),
    );
    s.listen(0, "127.0.0.1");
    // once() rejects if the server emits "error" (a failed bind) first.
    await once(s, "listening");
    server = s;
    return s;
  }

  function portOf(s: Tls.Server): number {
    // SAFETY: startServer listens on a TCP address, so address() is an AddressInfo
    return (s.address() as AddressInfo).port;
  }

  // Resolves with true when the server completes a TLS handshake, and with
  // false when the handshake fails or the client gives up first.
  async function completesHandshake(s: Tls.Server): Promise<boolean> {
    const handshake = new Promise<boolean>((resolve) => {
      s.once("secureConnection", () => resolve(true));
      s.once("tlsClientError", () => resolve(false));
    });
    client = createClient({
      url: `tcps://127.0.0.1:${portOf(s)}`,
      tls: { ca_cert: cert },
      request_timeout: 5_000,
    });
    const ping = await client.ping();
    // The server sends no Hello of the native protocol.
    expect(ping.success).toBe(false);
    return Promise.race([handshake, Promise.resolve(false)]);
  }

  it.skipIf(!isMLKEMSupported())(
    "should complete the handshake with a server that accepts only X25519MLKEM768",
    async () => {
      const s = await startServer("X25519MLKEM768");
      expect(await completesHandshake(s)).toBe(true);
    },
  );

  // Makes sure that the server of the test above does not accept a
  // classical group, so that the test above cannot pass for another reason.
  it.skipIf(!isMLKEMSupported())(
    "should refuse a client that offers only X25519 on a server that accepts only X25519MLKEM768",
    async () => {
      const s = await startServer("X25519MLKEM768");
      const serverError = new Promise<Error>((resolve) =>
        s.once("tlsClientError", resolve),
      );
      const clientError = await new Promise<Error | undefined>((resolve) => {
        const socket = Tls.connect(
          { host: "127.0.0.1", port: portOf(s), ca: cert, ecdhCurve: "X25519" },
          () => {
            socket.end();
            resolve(undefined);
          },
        );
        socket.on("error", resolve);
        // A handshake that stalls fails after 5 s, so that the test ends.
        socket.setTimeout(5_000, () =>
          socket.destroy(new Error("TLS handshake timed out")),
        );
      });
      expect(clientError).toBeInstanceOf(Error);
      expect(await serverError).toEqual(
        expect.objectContaining({ code: "ERR_SSL_NO_SUITABLE_KEY_SHARE" }),
      );
    },
  );

  it("should complete the handshake with a server that accepts only X25519", async () => {
    const s = await startServer("X25519");
    expect(await completesHandshake(s)).toBe(true);
  });
});
