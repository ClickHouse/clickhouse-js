import { describe, it, expect, afterEach } from "vitest";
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
    await client?.close();
    client = undefined;
    if (server !== undefined) {
      const s = server;
      server = undefined;
      await new Promise<void>((resolve, reject) =>
        s.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  // The server accepts only TLS 1.3 and the given group, so that the
  // handshake completes only if the client offers this group.
  async function startServer(ecdhCurve: string): Promise<number> {
    server = Https.createServer(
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
    const s = server;
    await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
    return (s.address() as AddressInfo).port;
  }

  function createTlsClient(port: number): ClickHouseClient {
    client = createClient({
      url: `https://127.0.0.1:${port}`,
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
      const port = await startServer("X25519MLKEM768");
      expect(await createTlsClient(port).ping()).toEqual({ success: true });
    },
  );

  // Makes sure that the server of the test above does not accept a
  // classical group, so that the test above cannot pass for another reason.
  it.skipIf(!isMLKEMSupported())(
    "should refuse a client that offers only X25519 on a server that accepts only X25519MLKEM768",
    async () => {
      const port = await startServer("X25519MLKEM768");
      // SAFETY: the startServer call above assigns server
      const serverError = nextTlsClientError(server!);
      const clientError = await new Promise<Error | undefined>((resolve) => {
        const socket = Tls.connect(
          { host: "127.0.0.1", port, ca: cert, ecdhCurve: "X25519" },
          () => {
            socket.end();
            resolve(undefined);
          },
        );
        socket.on("error", resolve);
      });
      expect(clientError).toBeInstanceOf(Error);
      expect(await serverError).toEqual(
        expect.objectContaining({ code: "ERR_SSL_NO_SUITABLE_KEY_SHARE" }),
      );
    },
  );

  it("should connect to a server that accepts only X25519", async () => {
    const port = await startServer("X25519");
    expect(await createTlsClient(port).ping()).toEqual({ success: true });
  });
});
