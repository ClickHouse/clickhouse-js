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
// TLS library of the runtime. OpenSSL 3.5 is the first OpenSSL release that
// supports the hybrid post-quantum group X25519MLKEM768 (Node.js 22.20+ and
// 24.5+). Bun links BoringSSL and reports the fixed OpenSSL version 1.1.0, so
// the test does not read a version. It skips when the TLS library refuses the
// group, and on a Bun whose https server accepts a classical client.
const bun = process.versions["bun"];
const runtime =
  bun !== undefined
    ? `Bun ${bun}`
    : `Node.js ${process.versions.node} with OpenSSL ${process.versions.openssl}`;

function noHybridGroupReason(): string | undefined {
  try {
    Tls.createSecureContext({ ecdhCurve: "X25519MLKEM768" });
    return undefined;
  } catch (err) {
    const cause = err instanceof Error ? err.message : String(err);
    return `${runtime} does not support X25519MLKEM768 (${cause}), see #1358`;
  }
}

// Resolves with true when a client that offers only X25519 completes a
// handshake with the server (the certificate is not checked here).
function acceptsClassicalClient(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = Tls.connect(
      {
        host: "127.0.0.1",
        port,
        rejectUnauthorized: false,
        ecdhCurve: "X25519",
      },
      () => {
        socket.destroy();
        resolve(true);
      },
    );
    socket.on("error", () => resolve(false));
    // A handshake that stalls fails after 5 s, so that the test ends.
    socket.setTimeout(5_000, () =>
      socket.destroy(new Error("TLS handshake timed out")),
    );
  });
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

  // Node.js 22 and Bun cannot report the negotiated hybrid group
  // (getEphemeralKeyInfo() returns {}). So the server accepts only TLS 1.3 and
  // X25519MLKEM768, and the handshake completes only if the client uses it.
  it("should use X25519MLKEM768 with a server that accepts only this group", async (ctx) => {
    const reason = noHybridGroupReason();
    ctx.skip(reason !== undefined, reason);
    const s = Https.createServer(
      {
        cert,
        key,
        minVersion: "TLSv1.3",
        maxVersion: "TLSv1.3",
        ecdhCurve: "X25519MLKEM768",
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
    // SAFETY: the server listens on a TCP address, so address() is an AddressInfo
    const { port } = s.address() as AddressInfo;
    // The https server of Bun before 1.4.4 does not apply ecdhCurve.
    const classical = await acceptsClassicalClient(port);
    ctx.skip(
      classical && bun !== undefined,
      `${runtime}: the https server accepts a client that offers only X25519, see #1358`,
    );
    expect(classical, "a client that offers only X25519 connects").toBe(false);
    client = createClient({
      url: `https://127.0.0.1:${port}`,
      tls: { ca_cert: cert },
    });
    expect(await client.ping()).toEqual({ success: true });
  });
});
