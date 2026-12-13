import { describe, it, expect, afterEach } from "vitest";
import { once } from "node:events";
import * as fs from "node:fs";
import Https from "node:https";
import type { AddressInfo } from "node:net";
import Tls from "node:tls";
import { createClient, type ClickHouseClient } from "../../src";

// A self-signed certificate for localhost and 127.0.0.1. To make a new one:
// openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
//   -days 36500 -subj "/CN=localhost" \
//   -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" \
//   -keyout localhost.key -out localhost.crt
const certsPath = "packages/client-node/__tests__/fixtures";
const cert = fs.readFileSync(`${certsPath}/localhost.crt`);
const key = fs.readFileSync(`${certsPath}/localhost.key`);

// The client does not set the TLS groups: it offers the default groups of the
// OpenSSL that Node.js links. OpenSSL 3.5 is the first release that supports
// the hybrid post-quantum group X25519MLKEM768 (Node.js 22.20+ and 24.5+).
// Bun links BoringSSL and reports the fixed OpenSSL version 1.1.0, so this
// check also skips the hybrid cases on Bun. (Bun's https server also emits no
// tlsClientError event, which the refusal case below needs.)
function isMLKEMSupported(): boolean {
  const [major = 0, minor = 0] = (process.versions.openssl ?? "")
    .split(".")
    .map((part) => parseInt(part, 10));
  return major > 3 || (major === 3 && minor >= 5);
}

describe("[Node.js] TLS 1.3 key exchange", () => {
  let server: Https.Server | undefined;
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
  // handshake completes only if the client offers this group.
  async function startServer(ecdhCurve: string): Promise<Https.Server> {
    const s = Https.createServer(
      {
        cert,
        key,
        minVersion: "TLSv1.3",
        maxVersion: "TLSv1.3",
        ecdhCurve,
      },
      (_req, res) => {
        res.writeHead(200, { "Content-Type": "text/plain; charset=UTF-8" });
        res.end("Ok.\n");
      },
    );
    s.listen(0, "127.0.0.1");
    // once() rejects if the server emits "error" (a failed bind) first.
    await once(s, "listening");
    server = s;
    return s;
  }

  function portOf(s: Https.Server): number {
    // SAFETY: startServer listens on a TCP address, so address() is an AddressInfo
    return (s.address() as AddressInfo).port;
  }

  function createTlsClient(s: Https.Server): ClickHouseClient {
    client = createClient({
      url: `https://127.0.0.1:${portOf(s)}`,
      tls: { ca_cert: cert },
    });
    return client;
  }

  // Resolves with undefined when the server reports no TLS error in time.
  function nextTlsClientError(s: Https.Server): Promise<Error | undefined> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(undefined), 5_000);
      s.once("tlsClientError", (err: Error) => {
        clearTimeout(timer);
        resolve(err);
      });
    });
  }

  it.skipIf(!isMLKEMSupported())(
    "should connect to a server that accepts only X25519MLKEM768",
    async () => {
      const s = await startServer("X25519MLKEM768");
      expect(await createTlsClient(s).ping()).toEqual({ success: true });
    },
  );

  // Makes sure that the server of the test above does not accept a
  // classical group, so that the test above cannot pass for another reason.
  it.skipIf(!isMLKEMSupported())(
    "should refuse a client that offers only X25519 on a server that accepts only X25519MLKEM768",
    async () => {
      const s = await startServer("X25519MLKEM768");
      const serverError = nextTlsClientError(s);
      const clientError = await new Promise<Error | undefined>((resolve) => {
        const socket = Tls.connect(
          { host: "127.0.0.1", port: portOf(s), ca: cert, ecdhCurve: "X25519" },
          () => {
            socket.end();
            resolve(undefined);
          },
        );
        socket.on("error", resolve);
        // A handshake that stalls closes the socket, so that the test and
        // server.close() end.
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

  it("should connect to a server that accepts only X25519", async () => {
    const s = await startServer("X25519");
    expect(await createTlsClient(s).ping()).toEqual({ success: true });
  });
});
